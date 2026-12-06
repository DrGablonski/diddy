//! Rust backend on top of matrix-rust-sdk: the replacement for the network,
//! state and crypto layer of matrix-js-sdk (stage 1 of the backend migration,
//! see docs/rust-backend.md). The UI keeps its own client facade; this module
//! is the transport underneath it: login and session restore, a sync loop that
//! queues room deltas for the frontend (`backend_wait_sync`), and commands for
//! the room list, message history, sending, joining and leaving.
//!
//! Deltas travel through a queue instead of Tauri events, so the frontend
//! contract is a plain `invoke` call — the same bridge the Electron shell
//! emulates (electron/preload.cjs). Until the frontend facade lands, these
//! commands are the integration test bed: `backend_login` + `backend_rooms` +
//! `backend_send_message` + `backend_room_messages` exercise the same paths
//! the UI will use.
//!
//! A `backend_wait_sync` call answers with exactly one of:
//! - a sync delta (`nextBatch`, `invites`, `rooms`, or `error` for a failed
//!   sync the loop recovers from),
//! - `{ "idle": true }` when nothing arrived within the 60 s ceiling (the
//!   frontend simply calls again),
//! - `{ "stopped": true }` (plus `error` on an unrecoverable auth failure)
//!   when the backend logged out, the session was replaced or the token died
//!   server-side — the frontend wait loop then ends.
//!
//! Sessions live in one store directory per homeserver **and** user
//! (`app_data_dir/backend/<homeserver>__<user>`), keyed by the localpart of
//! the user id the *server* returned — never by the name typed at login. A
//! successful login replaces that user's whole directory: the new device gets
//! a new encrypted crypto store, so the old one cannot be reused (see
//! [`backend_login`]). The access token, the refresh token and the sqlite
//! store passphrase never sit in a plaintext file next to the store: on macOS
//! they go into the Keychain (the `keyring` crate, `apple-native` feature); on
//! every other target they fall back to a `secrets.json` file with mode 0600
//! (docs/rust-backend.md).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use matrix_sdk::{
    authentication::matrix::MatrixSession,
    config::{RequestConfig, SyncSettings},
    deserialized_responses::TimelineEvent,
    ruma::{
        api::client::{
            error::ErrorKind,
            filter::FilterDefinition,
            session::login::v3::{LoginInfo, Password},
            sync::sync_events::v3::Filter as SyncFilter,
            uiaa::UserIdentifier,
        },
        events::room::{
            message::RoomMessageEventContent, name::RoomNameEventContent, topic::RoomTopicEventContent,
        },
        assign, RoomOrAliasId,
    },
    room::MessagesOptions,
    Client, ClientBuildError, EncryptionState, SessionMeta, SessionTokens,
};
use rand::{rngs::OsRng, TryRngCore};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::diag;

/// Managed by Tauri: the client, the running sync task and its delta feed.
#[derive(Default)]
pub struct BackendState {
    inner: Mutex<BackendInner>,
}

#[derive(Default)]
struct BackendInner {
    client: Option<Client>,
    sync_task: Option<tauri::async_runtime::JoinHandle<()>>,
    sync_feed: Option<Arc<SyncFeed>>,
    /// The store directory of the running session; logout deletes it.
    store_dir: Option<PathBuf>,
}

/// Carries sync deltas from the sync loop to the frontend. Deltas queue up
/// (at most 32, oldest dropped) so none is lost while no `backend_wait_sync`
/// call is pending; `notify` wakes the pending call right away.
#[derive(Default)]
struct SyncFeed {
    queue: Mutex<VecDeque<serde_json::Value>>,
    notify: tokio::sync::Notify,
    /// Set when the feed will never produce another delta: the sync loop ended
    /// (logout, replaced session or a dead token) or `stop_running` replaced
    /// it. Waiters return `{"stopped": true}` instead of hanging on a feed
    /// that is done.
    stopped: AtomicBool,
}

impl SyncFeed {
    fn push(&self, delta: serde_json::Value) {
        {
            let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            if queue.len() >= 32 {
                queue.pop_front();
            }
            queue.push_back(delta);
        }
        self.notify.notify_one();
    }

    /// Marks the feed as done and wakes every waiter. `notify_waiters` wakes
    /// the calls registered right now; `notify_one` stores a permit for a call
    /// that is between the queue check and `notified()` in `wait_sync`, so no
    /// stop is ever missed.
    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
        self.notify.notify_one();
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
}

/// What the frontend needs to know about the current session.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    user_id: String,
    device_id: String,
    homeserver: String,
}

/// Joined-room summary for the frontend room list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSummary {
    room_id: String,
    name: Option<String>,
    topic: Option<String>,
    encrypted: bool,
}

/// One timeline event, reduced to what the UI can display directly.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    event_id: String,
    sender: String,
    event_type: String,
    msgtype: Option<String>,
    body: Option<String>,
    timestamp_ms: Option<u64>,
    utd: bool,
}

/// The persisted session metadata. The access token, the refresh token and
/// the store passphrase are *not* here — see [`SessionSecrets`].
#[derive(Deserialize, Serialize)]
struct StoredSession {
    homeserver: String,
    user_id: String,
    device_id: String,
}

/// The secrets of a session. On macOS they live in the Keychain (the
/// `keyring` crate, `apple-native`); on every other target they fall back to
/// a `secrets.json` file with mode 0600 next to the store (docs/rust-backend.md).
/// Either way they never end up in `session.json` or in the plaintext parts
/// of the store.
#[derive(Deserialize, Serialize, PartialEq, Debug)]
struct SessionSecrets {
    access_token: String,
    refresh_token: Option<String>,
    /// Encrypts the sqlite store; generated fresh per session.
    store_passphrase: String,
}

/// Keychain service holding the backend secrets (macOS only).
#[cfg(target_os = "macos")]
const KEYRING_SERVICE: &str = "diddy-backend";

/// Reads and writes the session secrets: Keychain on macOS, a mode-0600 file
/// everywhere else. If the Keychain is unavailable (locked, headless), macOS
/// falls back to the file as well and logs it, so a broken Keychain degrades
/// storage but never blocks a session.
struct SecretStore {
    dir: PathBuf,
}

impl SecretStore {
    fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn save(&self, secrets: &SessionSecrets) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            let json = serde_json::to_string(secrets).map_err(|e| e.to_string())?;
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                match entry.set_password(&json) {
                    Ok(()) => return Ok(()),
                    Err(e) => diag::diag_log(format!("backend: keychain write failed, using file: {e}")),
                }
            }
        }
        self.save_to_file(secrets)
    }

    fn load(&self) -> Option<SessionSecrets> {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                if let Ok(json) = entry.get_password() {
                    if let Some(secrets) = parse_secrets(&json) {
                        return Some(secrets);
                    }
                }
            }
        }
        self.load_from_file()
    }

    fn delete(&self) {
        #[cfg(target_os = "macos")]
        {
            let name = self.dir_name();
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &name) {
                let _ = entry.delete_credential();
            }
        }
        let _ = std::fs::remove_file(self.dir.join(SECRETS_FILE));
    }

    #[cfg(target_os = "macos")]
    fn dir_name(&self) -> String {
        self.dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    fn save_to_file(&self, secrets: &SessionSecrets) -> Result<(), String> {
        use std::io::Write;
        let json = serde_json::to_string_pretty(secrets).map_err(|e| e.to_string())?;
        let path = self.dir.join(SECRETS_FILE);
        let mut file = std::fs::File::create(&path).map_err(|e| format!("write secrets: {e}"))?;
        file.write_all(json.as_bytes())
            .and_then(|()| file.flush())
            .map_err(|e| format!("write secrets: {e}"))?;
        // The file holds the access token and the store passphrase: owner only.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("secrets permissions: {e}"))?;
        }
        Ok(())
    }

    fn load_from_file(&self) -> Option<SessionSecrets> {
        parse_secrets(&std::fs::read_to_string(self.dir.join(SECRETS_FILE)).ok()?)
    }
}

/// The file the secrets fall back to (non-macOS, or a broken Keychain).
const SECRETS_FILE: &str = "secrets.json";

fn parse_secrets(json: &str) -> Option<SessionSecrets> {
    serde_json::from_str(json).ok()
}

/// Sanitises a string for use as one component of a directory name.
fn slug(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// The localpart of a user identifier: `@alice:example.com`, `@alice` and
/// `alice` all give `alice`. Store directories are keyed by it.
fn localpart(user: &str) -> &str {
    let user = user.trim_start_matches('@');
    user.split(':').next().unwrap_or(user)
}

/// The store directory name of one session: the homeserver and the user, both
/// sanitised, so two accounts on the same homeserver never share a store. The
/// user part is the localpart of a user id, so `@alice:example.com`, `@alice`
/// and `alice` all name the same directory — `backend_login` passes the user
/// id the server returned, `backend_restore` the one stored there.
fn store_dir_name(homeserver: &str, user: &str) -> String {
    format!("{}__{}", slug(homeserver), slug(localpart(user)))
}

/// The store directory of a session. It is *not* created here: a login only
/// learns the canonical user id after the server answered, and creating the
/// directory before that is what left encrypted stores behind whose passphrase
/// was never saved (see [`backend_login`]).
fn store_dir_path(app: &AppHandle, homeserver: &str, user: &str) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(base.join("backend").join(store_dir_name(homeserver, user)))
}

fn session_path(dir: &Path) -> PathBuf {
    dir.join("session.json")
}

fn write_session(dir: &Path, session: &StoredSession) -> Result<(), String> {
    let json = serde_json::to_string_pretty(session).map_err(|e| e.to_string())?;
    std::fs::write(session_path(dir), json).map_err(|e| format!("write session: {e}"))
}

fn read_session(dir: &Path) -> Option<StoredSession> {
    serde_json::from_str(&std::fs::read_to_string(session_path(dir)).ok()?).ok()
}

/// A fresh random store passphrase (hex) for one session, so the sqlite store
/// is encrypted at rest and the passphrase is not derived from anything
/// readable on disk.
fn new_store_passphrase() -> String {
    let mut bytes = [0u8; 32];
    // rand 0.9: OsRng only implements TryRngCore (fallible); getrandom fails
    // only when the OS has no randomness source at all.
    OsRng.try_fill_bytes(&mut bytes).expect("OS randomness unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The user agent every backend client sends.
const USER_AGENT: &str = concat!("Diddy/", env!("CARGO_PKG_VERSION"), " (rust-backend)");

fn client_builder(homeserver: &str) -> matrix_sdk::ClientBuilder {
    Client::builder().homeserver_url(homeserver).user_agent(USER_AGENT)
}

/// Builds a client on the persistent sqlite store in `dir`, encrypted with
/// the session's passphrase. Only used once a session exists — a login does
/// not know its directory yet, so it logs in through [`build_login_client`]
/// and only then builds this client.
async fn build_client(homeserver: &str, dir: &Path, passphrase: &str) -> Result<Client, ClientBuildError> {
    client_builder(homeserver)
        .sqlite_store(dir.join("diddy-sdk.db"), Some(passphrase))
        .build()
        .await
}

/// Builds a client for one thing only: sending the password login request. It
/// has **no** sqlite store, so the login itself has no side effects on disk
/// and no crypto state:
///
/// * `ClientBuilder` defaults to `StoreConfig::new(...)`, whose state, crypto,
///   event-cache and media stores are all in-memory
///   (`matrix-sdk-base-0.16.1/src/store/mod.rs`, `StoreConfig::new`), so
///   nothing is created under the session directory. In particular no `cipher`
///   row is written: that row is what ties a store to the passphrase which
///   encrypted it (`matrix-sdk-sqlite-0.16.1/src/utils.rs`,
///   `get_or_create_store_cipher`) — the row a wrong password used to orphan.
/// * `Client::send` only performs the HTTP call: `send_inner` takes the access
///   token from the in-memory auth context and sends
///   (`matrix-sdk-0.16.1/src/client/mod.rs`, `send_inner`).
/// * It never calls `activate`, so no `OlmMachine` exists: `BaseClient::new`
///   leaves the field as `Arc<RwLock<Option<OlmMachine>>>::default()`, i.e.
///   `None`, and only `activate` → `regenerate_olm` fills it
///   (`matrix-sdk-base-0.16.1/src/client.rs`).
/// * No session is attached and nothing is uploaded: the device keys, the
///   cross-signing bootstrap, the key backup and the recovery setup all hang
///   off `Encryption::spawn_initialization_task`, reachable only from
///   `MatrixAuth::set_session` — i.e. from `receive_login_response` (what
///   `login_username(..).send()` does *after* `client.send`) or from
///   `restore_session` (`matrix-sdk-0.16.1/src/encryption/mod.rs`,
///   `matrix-sdk-0.16.1/src/authentication/matrix/mod.rs`).
///
/// The trade-off is that the response is not applied by the SDK: the caller
/// builds the persistent client and restores the session there
/// ([`create_session_store`]).
async fn build_login_client(homeserver: &str) -> Result<Client, String> {
    client_builder(homeserver)
        .build()
        .await
        .map_err(|e| format!("backend client build: {e}"))
}

/// True only when the sqlite store on disk cannot be decrypted with the
/// passphrase saved for it (`OpenStoreError::InitCipher`): then the store is
/// useless and `backend_restore` deletes it. Every other failure — a full
/// disk, a locked database, a pool or migration error, a network error during
/// discovery, an unparsable URL — may be transient, and deleting the store
/// would throw away the device's E2EE keys, so the session is kept.
fn store_is_unusable(error: &ClientBuildError) -> bool {
    matches!(
        error,
        ClientBuildError::SqliteStore(matrix_sdk_sqlite::OpenStoreError::InitCipher(_))
    )
}

fn client_of(state: &BackendState) -> Result<Client, String> {
    state
        .inner
        .lock()
        .map_err(|_| "backend state poisoned".to_string())?
        .client
        .clone()
        .ok_or_else(|| "backend not started".to_string())
}

fn inner_of(state: &BackendState) -> Result<std::sync::MutexGuard<'_, BackendInner>, String> {
    state.inner.lock().map_err(|_| "backend state poisoned".to_string())
}

/// Stops the session that is currently running: aborts its sync task, marks
/// its feed stopped (pending `backend_wait_sync` callers return
/// `{"stopped": true}` instead of hanging on a feed that will never produce
/// another delta) and drops the client, so login and restore can build a new
/// client without two of them sharing one sqlite store at the same time.
/// Returns the dropped client and the store directory in use, which callers
/// delete once the client is gone: logout always does, and a login does when
/// the new session is for the same user (its device is replaced). A restore
/// keeps it — the same user's data survives an app restart.
fn stop_running(inner: &mut BackendInner) -> (Option<Client>, Option<PathBuf>) {
    if let Some(task) = inner.sync_task.take() {
        task.abort();
    }
    if let Some(feed) = inner.sync_feed.take() {
        feed.stop();
    }
    (inner.client.take(), inner.store_dir.take())
}

/// True when a sync error means the session is dead server-side and retrying
/// cannot help: the token is gone (`M_UNKNOWN_TOKEN` / `M_MISSING_TOKEN`,
/// HTTP 401) or the client holds no session tokens any more.
fn is_auth_error(error: &matrix_sdk::Error) -> bool {
    if let matrix_sdk::Error::Http(http) = error {
        if let Some(kind) = http.client_api_error_kind() {
            return matches!(kind, ErrorKind::UnknownToken { .. } | ErrorKind::MissingToken);
        }
    }
    matches!(error, matrix_sdk::Error::AuthenticationRequired)
        // Belt and braces: some error paths only surface the errcode in the message.
        || error.to_string().contains("M_UNKNOWN_TOKEN")
        || error.to_string().contains("M_MISSING_TOKEN")
}

/// Long-polling sync loop: queues one delta per sync response for the
/// frontend. Transient errors back off exponentially (5 s doubling up to
/// 60 s) and are queued as `{ error }` deltas; the loop keeps running so a
/// hiccup does not kill the session. Errors that mean the token is dead
/// server-side end the loop with a terminal `{ stopped: true, error }` delta
/// instead of retrying forever, and the loop ends as soon as its feed is
/// stopped (logout or a replaced session).
fn start_sync(client: Client, feed: Arc<SyncFeed>) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        // Lazy-loading members keeps sync responses small: the server only
        // sends membership events for the rooms that actually changed.
        let settings = SyncSettings::default()
            .timeout(Duration::from_secs(30))
            .filter(SyncFilter::from(FilterDefinition::with_lazy_loading()));
        let mut backoff = Duration::from_secs(5);
        loop {
            if feed.is_stopped() {
                break;
            }
            match client.sync_once(settings.clone()).await {
                Ok(response) => {
                    backoff = Duration::from_secs(5);
                    let rooms: Vec<serde_json::Value> = response
                        .rooms
                        .joined
                        .iter()
                        .map(|(room_id, joined)| {
                            serde_json::json!({
                                "roomId": room_id.as_str(),
                                "newEvents": joined.timeline.events.len(),
                                "limited": joined.timeline.limited,
                            })
                        })
                        .collect();
                    feed.push(serde_json::json!({
                        "nextBatch": response.next_batch,
                        "invites": response.rooms.invited.len(),
                        "rooms": rooms,
                    }));
                }
                Err(error) => {
                    diag::diag_log(format!("backend: sync error: {error}"));
                    if is_auth_error(&error) {
                        // The token is dead: a terminal delta, then stop.
                        feed.push(serde_json::json!({
                            "stopped": true,
                            "error": error.to_string(),
                        }));
                        feed.stop();
                        break;
                    }
                    feed.push(serde_json::json!({ "error": error.to_string() }));
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                }
            }
        }
    })
}

/// Removes one delta from the feed, if any.
fn pop_delta(feed: &SyncFeed) -> Result<Option<serde_json::Value>, String> {
    Ok(feed
        .queue
        .lock()
        .map_err(|_| "backend state poisoned".to_string())?
        .pop_front())
}

/// The body of `backend_wait_sync` with the ceiling injectable, so the
/// queued-delta / idle / stopped behaviour can be unit-tested.
async fn wait_sync(feed: &SyncFeed, timeout: Duration) -> Result<serde_json::Value, String> {
    loop {
        // Fast path: a delta that queued up while nobody was waiting. Queued
        // deltas are always delivered before a stop is reported.
        if let Some(delta) = pop_delta(feed)? {
            return Ok(delta);
        }
        // The feed is done and drained: end the wait instead of hanging on a
        // feed that will never produce another delta.
        if feed.is_stopped() {
            return Ok(serde_json::json!({ "stopped": true }));
        }
        // `notify_one`/`notify_waiters` store a permit while no call is
        // pending, so a delta or a stop that arrives between the checks above
        // and the wait still wakes us.
        let notified = feed.notify.notified();
        tokio::select! {
            _ = notified => {}
            _ = tokio::time::sleep(timeout) => {
                // Nothing arrived within the ceiling: answer `idle` instead
                // of holding the caller forever; the frontend calls again.
                if let Some(delta) = pop_delta(feed)? {
                    return Ok(delta);
                }
                return Ok(serde_json::json!({ "idle": true }));
            }
        }
    }
}

/// Blocks until the next sync delta arrives; the frontend keeps one call in
/// flight at all times (see `onBackendSync` in cinny/src/client/rustBackend.ts).
/// Answers with the delta, with `{ "idle": true }` after 60 s without one (the
/// frontend simply calls again) and with `{ "stopped": true }` once the feed is
/// done and drained.
#[tauri::command]
pub async fn backend_wait_sync(state: State<'_, BackendState>) -> Result<serde_json::Value, String> {
    let feed = {
        let inner = inner_of(&state)?;
        inner
            .sync_feed
            .clone()
            .ok_or_else(|| "backend not started".to_string())?
    };
    wait_sync(&feed, Duration::from_secs(60)).await
}

/// Reads the `name`/`topic` state events of a room. Only the synced (joined)
/// variant is read — stripped state belongs to invite previews, which the
/// room list does not show.
async fn room_titles(room: &matrix_sdk::Room) -> (Option<String>, Option<String>) {
    let name = room
        .get_state_event_static::<RoomNameEventContent>()
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.deserialize().ok())
        .and_then(|state| {
            state
                .as_sync()
                .and_then(|sync| sync.as_original())
                .map(|original| original.content.name.clone())
        });
    let topic = room
        .get_state_event_static::<RoomTopicEventContent>()
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.deserialize().ok())
        .and_then(|state| {
            state
                .as_sync()
                .and_then(|sync| sync.as_original())
                .map(|original| original.content.topic.clone())
        });
    (name, topic)
}

/// Pulls the display fields out of an event's raw JSON. Split out from
/// `summarize_event` so the extraction can be unit-tested without a synced
/// timeline.
fn summarize_fields(
    event_id: &str,
    sender: &str,
    event_type: &str,
    content: Option<&serde_json::Value>,
    timestamp_ms: Option<u64>,
    utd: bool,
) -> MessageSummary {
    let text = |key: &str| {
        content
            .and_then(|c| c.get(key))
            .and_then(|v| v.as_str())
            .map(str::to_owned)
    };
    MessageSummary {
        event_id: event_id.to_owned(),
        sender: sender.to_owned(),
        event_type: event_type.to_owned(),
        msgtype: text("msgtype"),
        body: text("body"),
        timestamp_ms,
        utd,
    }
}

/// Reduces one timeline event to display fields. Works off the raw JSON so it
/// survives event types the facade does not model yet.
fn summarize_event(event: &TimelineEvent) -> MessageSummary {
    let raw = event.kind.raw();
    let field = |name: &str| raw.get_field::<serde_json::Value>(name).ok().flatten();
    let text_field = |name: &str| raw.get_field::<String>(name).ok().flatten().unwrap_or_default();
    summarize_fields(
        &text_field("event_id"),
        &text_field("sender"),
        &text_field("type"),
        field("content").as_ref(),
        event.timestamp.map(|t| i64::from(t.0) as u64),
        event.kind.is_utd(),
    )
}

/// Puts message summaries in timeline order: the SDK's backward pagination
/// returns newest first, the API hands out oldest first, newest last.
fn chronological(mut summaries: Vec<MessageSummary>) -> Vec<MessageSummary> {
    summaries.reverse();
    summaries
}

fn room_of(state: &BackendState, room_id: &str) -> Result<matrix_sdk::Room, String> {
    let client = client_of(state)?;
    let id: matrix_sdk::ruma::OwnedRoomId =
        room_id.parse().map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    client
        .get_room(&id)
        .ok_or_else(|| format!("room not found or not synced: {room_id}"))
}

/// Deletes a session store: its directory (the sqlite store with its WAL/SHM
/// files and `session.json`) together with its secrets — the Keychain entry on
/// macOS, `secrets.json` elsewhere.
///
/// Both halves matter. A store encrypted with a passphrase that was never
/// saved can never be opened again, so leaving one behind breaks every later
/// login for that user; and a leftover secret would hand the next session a
/// token that matches nothing on disk.
///
/// An already missing directory is not an error. A directory that *survives*
/// the removal is: building a new session on top of a half-deleted store would
/// mix two devices' data.
fn remove_session_store(dir: &Path) -> Result<(), String> {
    SecretStore::new(dir.to_path_buf()).delete();
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("backend: could not remove {}: {error}", dir.display())),
    }
}

/// The store directories a login for `user_id` replaces.
///
/// Always the canonical one: this login just created a new device server-side,
/// and a new device means a new crypto store, so the old one is dropped instead
/// of being reused with a fresh passphrase. Plus any leftover directory that
/// also holds a session for the same user under a different name — an older
/// build keyed the directory by the name typed at login, and one user must not
/// end up with two stores. The directory of a *different* user is kept:
/// switching accounts does not delete the other account's data.
fn replaced_store_dirs(canonical: &Path, previous: Option<&Path>, user_id: &str) -> Vec<PathBuf> {
    let mut dirs = vec![canonical.to_path_buf()];
    if let Some(previous) = previous {
        let holds_same_user = read_session(previous).map(|session| session.user_id).as_deref() == Some(user_id);
        if previous != canonical && holds_same_user {
            dirs.push(previous.to_path_buf());
        }
    }
    dirs
}

/// The `SessionMeta` of a stored session: the user and device ids the server
/// handed out.
fn session_meta_of(stored: &StoredSession) -> Result<SessionMeta, String> {
    Ok(SessionMeta {
        user_id: stored.user_id.parse().map_err(|e| format!("user id: {e}"))?,
        device_id: matrix_sdk::ruma::OwnedDeviceId::from(stored.device_id.as_str()),
    })
}

/// The ruma request behind a password login: the identifier and the password
/// the user typed, plus the display name of the device the server shall create.
/// No `device_id` is set — the server picks it, and [`backend_login`] keys the
/// store directory by the user id from the response.
fn password_login_request(
    user: &str,
    password: &str,
    device_name: &str,
) -> matrix_sdk::ruma::api::client::session::login::v3::Request {
    assign!(
        matrix_sdk::ruma::api::client::session::login::v3::Request::new(LoginInfo::Password(Password::new(
            UserIdentifier::UserIdOrLocalpart(user.to_owned()),
            password.to_owned(),
        ))),
        { initial_device_display_name: Some(device_name.to_owned()) }
    )
}

/// Sends the password login request and returns the server's answer.
///
/// This is the whole login: a [`build_login_client`] client — no sqlite store,
/// no crypto — sends `POST /_matrix/client/v3/login` and nothing else. The
/// session is deliberately *not* attached to that client, so a wrong password
/// or any other error costs nothing on disk and leaves the running session
/// untouched; [`backend_login`] stops it only once the server has answered.
async fn password_login(
    homeserver: &str,
    user: &str,
    password: &str,
    device_name: &str,
) -> Result<matrix_sdk::ruma::api::client::session::login::v3::Response, String> {
    let client = build_login_client(homeserver).await?;
    client
        .send(password_login_request(user, password, device_name))
        .with_request_config(RequestConfig::short_retry())
        .await
        .map_err(|e| format!("login: {e}"))
}

/// Builds the persistent session of a successful login in `dir`.
///
/// The caller has removed any older store of this user already; this creates
/// the directory fresh, generates a new passphrase, builds the encrypted client
/// on it, restores the session and writes `session.json` plus the secrets.
/// Everything from the directory onwards is undone on failure
/// ([`remove_session_store`]), so a login that fails half way never leaves an
/// encrypted store behind whose passphrase was never saved — the orphan store
/// that made every later login for that user fail forever.
async fn create_session_store(
    homeserver: &str,
    dir: &Path,
    stored: &StoredSession,
    tokens: SessionTokens,
) -> Result<Client, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("backend store dir: {e}"))?;
    match build_persistent_session(homeserver, dir, stored, tokens).await {
        Ok(client) => Ok(client),
        Err(error) => {
            let cleanup = remove_session_store(dir);
            Err(match cleanup {
                Ok(()) => error,
                Err(cleanup_error) => format!("{error} (cleanup also failed: {cleanup_error})"),
            })
        }
    }
}

/// Builds the encrypted client on the store in `dir`, restores `tokens` on it
/// and writes the session metadata and the secrets. The caller removes `dir`
/// again when this fails.
async fn build_persistent_session(
    homeserver: &str,
    dir: &Path,
    stored: &StoredSession,
    tokens: SessionTokens,
) -> Result<Client, String> {
    let passphrase = new_store_passphrase();
    let client = build_client(homeserver, dir, &passphrase)
        .await
        .map_err(|e| format!("backend client build: {e}"))?;
    client
        .restore_session(MatrixSession {
            meta: session_meta_of(stored)?,
            tokens: SessionTokens {
                access_token: tokens.access_token.clone(),
                refresh_token: tokens.refresh_token.clone(),
            },
        })
        .await
        .map_err(|e| format!("restore: {e}"))?;
    write_session(dir, stored)?;
    SecretStore::new(dir.to_path_buf()).save(&SessionSecrets {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        store_passphrase: passphrase,
    })?;
    Ok(client)
}

/// The `via` servers for a join. An alias must be resolved through a server
/// that knows it — the account's own server is always a valid guess. A room
/// id carries its own server (or none when the id has no server part) and
/// never the account's server, which need not be in the room at all.
fn join_via_servers(
    id: &RoomOrAliasId,
    own_server: Option<&matrix_sdk::ruma::ServerName>,
) -> Vec<matrix_sdk::ruma::OwnedServerName> {
    if id.as_str().starts_with('#') {
        own_server.map(|server| vec![server.to_owned()]).unwrap_or_default()
    } else {
        id.server_name().map(|server| vec![server.to_owned()]).unwrap_or_default()
    }
}

/// Logs in with a password, persists the session and starts the sync loop.
///
/// The order matters, and it is the opposite of the obvious one:
///
/// 1. **Log in first, with no store at all.** [`password_login`] sends the
///    ruma `session::login::v3::Request` through a client built without a
///    sqlite store and without an attached session, so the request has no
///    side effects on disk and creates no crypto state (see
///    [`build_login_client`] for the SDK code paths this rules out). A wrong
///    password therefore leaves nothing behind.
/// 2. **Only now the directory is known.** The store directory is keyed by the
///    homeserver and the *canonical* user id from the response, never by the
///    name typed at login — so a server that canonicalises the typed name
///    (different case, a third-party id) cannot leave the session under a name
///    `backend_restore` never looks for.
/// 3. **Then stop the running session.** Aborting the old sync task and
///    dropping its client before the login *succeeded* used to kill a healthy
///    session on a typo; dropping it before its directory is touched is what
///    makes the deletion below safe (no sqlite file is open any more).
/// 4. **Replace, don't reuse.** The login created a new device server-side, so
///    the old store — encrypted with a passphrase of its own and holding the
///    old device's crypto state — is deleted together with its secrets
///    ([`replaced_store_dirs`], [`remove_session_store`]) and a fresh
///    directory, passphrase and client take its place. Nothing is renamed
///    while the database is open.
/// 5. **Restore and persist**, then start the sync loop. Any failure between
///    step 4's directory creation and the end deletes the directory and the
///    secrets again ([`create_session_store`]), so no orphan encrypted store
///    survives a failed login.
///
/// The store directory of a *different* user is kept, so switching accounts
/// does not lose the other account's data. Logging the old device out
/// server-side is not attempted: the local session is gone either way.
#[tauri::command]
pub async fn backend_login(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
) -> Result<SessionInfo, String> {
    // 1. The login request itself: no store, no session, no crypto.
    let response = password_login(&homeserver, &user, &password, &device_name).await?;

    // 2. Canonical identity from the response.
    let stored = StoredSession {
        homeserver: homeserver.clone(),
        user_id: response.user_id.to_string(),
        device_id: response.device_id.to_string(),
    };
    let tokens = SessionTokens {
        access_token: response.access_token.clone(),
        refresh_token: response.refresh_token.clone(),
    };
    let dir = store_dir_path(&app, &homeserver, response.user_id.as_str())?;

    // 3. The server answered: the old session can go, and its database has to
    //    be closed before its directory is deleted.
    let (_, previous_dir) = {
        let mut inner = inner_of(&state)?;
        stop_running(&mut inner)
    };

    // 4. This device replaces the stored one.
    for stale in replaced_store_dirs(&dir, previous_dir.as_deref(), &stored.user_id) {
        remove_session_store(&stale)?;
    }

    // 5. Fresh encrypted store, restored session, persisted metadata.
    let client = create_session_store(&homeserver, &dir, &stored, tokens).await?;

    let feed = Arc::new(SyncFeed::default());
    let task = start_sync(client.clone(), feed.clone());
    let mut inner = inner_of(&state)?;
    inner.sync_task = Some(task);
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
    inner.store_dir = Some(dir);
    Ok(SessionInfo {
        user_id: stored.user_id.clone(),
        device_id: stored.device_id.clone(),
        homeserver,
    })
}

/// Restores a persisted session (next app start) and starts the sync loop.
/// `user` only serves to find the store directory (it is keyed by homeserver
/// and user); the session itself comes from the files and secrets stored
/// there. Any session that was running is stopped first.
///
/// A store that cannot be opened with the saved passphrase is unusable for
/// good: every value in it is encrypted with a key derived from a passphrase
/// nobody has any more. Such a session reports "stored session unusable, log
/// in again" and its directory and secrets are deleted, so the next login
/// starts from an empty directory instead of meeting the same store again.
/// Other build failures (a network error during discovery, an unparsable URL)
/// say nothing about the store and keep it.
#[tauri::command]
pub async fn backend_restore(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
) -> Result<SessionInfo, String> {
    let dir = store_dir_path(&app, &homeserver, &user)?;
    let stored =
        read_session(&dir).ok_or_else(|| "no saved session for this homeserver and user".to_string())?;
    let secrets = SecretStore::new(dir.clone()).load().ok_or_else(|| {
        "no saved secrets for this session (keychain entry or secrets file lost?)".to_string()
    })?;

    {
        let mut inner = inner_of(&state)?;
        stop_running(&mut inner);
    }

    let client = match build_client(&stored.homeserver, &dir, &secrets.store_passphrase).await {
        Ok(client) => client,
        Err(error) if store_is_unusable(&error) => {
            // The passphrase no longer matches the store: drop both halves.
            remove_session_store(&dir)?;
            return Err(format!("stored session unusable, log in again ({error})"));
        }
        Err(error) => return Err(format!("backend client build: {error}")),
    };
    client
        .restore_session(MatrixSession {
            meta: session_meta_of(&stored)?,
            tokens: SessionTokens {
                access_token: secrets.access_token.clone(),
                refresh_token: secrets.refresh_token.clone(),
            },
        })
        .await
        .map_err(|e| format!("restore: {e}"))?;

    let info = SessionInfo {
        user_id: stored.user_id.clone(),
        device_id: stored.device_id.clone(),
        homeserver: stored.homeserver.clone(),
    };
    let feed = Arc::new(SyncFeed::default());
    let task = start_sync(client.clone(), feed.clone());
    let mut inner = inner_of(&state)?;
    inner.sync_task = Some(task);
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
    inner.store_dir = Some(dir);
    Ok(info)
}

#[tauri::command]
pub async fn backend_whoami(state: State<'_, BackendState>) -> Result<SessionInfo, String> {
    let client = client_of(&state)?;
    let user_id = client
        .user_id()
        .ok_or_else(|| "backend not logged in".to_string())?
        .to_string();
    let device_id = client
        .device_id()
        .ok_or_else(|| "backend not logged in".to_string())?
        .to_string();
    Ok(SessionInfo {
        user_id,
        device_id,
        homeserver: client.homeserver().to_string(),
    })
}

/// Joined rooms with name, topic and encryption state.
#[tauri::command]
pub async fn backend_rooms(state: State<'_, BackendState>) -> Result<Vec<RoomSummary>, String> {
    let client = client_of(&state)?;
    let mut rooms = Vec::new();
    for room in client.joined_rooms() {
        let (name, topic) = room_titles(&room).await;
        rooms.push(RoomSummary {
            room_id: room.room_id().to_string(),
            name,
            topic,
            encrypted: matches!(room.encryption_state(), EncryptionState::Encrypted),
        });
    }
    Ok(rooms)
}

/// The latest messages of a room, decrypted by the SDK, in chronological
/// order (oldest first, newest last). The SDK paginates backward from the end
/// of the timeline and returns newest first; this reverses that so callers
/// get timeline order.
#[tauri::command]
pub async fn backend_room_messages(
    state: State<'_, BackendState>,
    room_id: String,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    let room = room_of(&state, &room_id)?;
    let mut options = MessagesOptions::backward();
    let limit = limit.unwrap_or(30).clamp(1, 100);
    options.limit = matrix_sdk::ruma::UInt::try_from(i64::from(limit))
        .map_err(|e| format!("limit: {e}"))?;
    let messages = room.messages(options).await.map_err(|e| format!("messages: {e}"))?;
    Ok(chronological(messages.chunk.iter().map(summarize_event).collect()))
}

/// Sends a plain-text message; returns the event id.
#[tauri::command]
pub async fn backend_send_message(
    state: State<'_, BackendState>,
    room_id: String,
    body: String,
) -> Result<String, String> {
    let room = room_of(&state, &room_id)?;
    let response = room
        .send(RoomMessageEventContent::text_plain(body))
        .await
        .map_err(|e| format!("send: {e}"))?;
    Ok(response.event_id.to_string())
}

/// Joins by room id or alias; returns the canonical room id.
#[tauri::command]
pub async fn backend_join(state: State<'_, BackendState>, room: String) -> Result<String, String> {
    let client = client_of(&state)?;
    let id = RoomOrAliasId::parse(&room).map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    let via = join_via_servers(&id, client.user_id().map(|user| user.server_name()));
    let joined = client
        .join_room_by_id_or_alias(&id, &via)
        .await
        .map_err(|e| format!("join: {e}"))?;
    Ok(joined.room_id().to_string())
}

#[tauri::command]
pub async fn backend_leave(state: State<'_, BackendState>, room_id: String) -> Result<(), String> {
    let room = room_of(&state, &room_id)?;
    room.leave().await.map_err(|e| format!("leave: {e}"))?;
    Ok(())
}

/// Stops the sync loop, wakes pending `backend_wait_sync` callers (they get
/// the queued deltas first, then `{"stopped": true}`), logs the session out
/// server-side and deletes the whole store directory — session file, secrets
/// and the sqlite store of this device — so a later restore cannot reuse the
/// now-dead token.
#[tauri::command]
pub async fn backend_logout(state: State<'_, BackendState>) -> Result<(), String> {
    let (client, dir) = {
        let mut inner = inner_of(&state)?;
        stop_running(&mut inner)
    };
    if let Some(client) = client {
        // Best effort: the local session is gone either way. The client goes
        // out of scope here, so no sqlite file is still open when the
        // directory below is deleted.
        let _ = client.matrix_auth().logout().await;
    }
    if let Some(dir) = dir {
        remove_session_store(&dir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicU32;

    // --- store directory naming -------------------------------------------------

    #[test]
    fn store_dir_name_keys_by_homeserver_and_user() {
        assert_eq!(store_dir_name("https://matrix.org", "alice"), "https___matrix_org__alice");
        // The typed user may be a localpart or a full user id: same directory.
        assert_eq!(store_dir_name("matrix.org", "@bob:example.com"), "matrix_org__bob");
        assert_eq!(store_dir_name("matrix.org", "bob"), "matrix_org__bob");
        // Two accounts on one homeserver never collide.
        assert_ne!(store_dir_name("matrix.org", "alice"), store_dir_name("matrix.org", "bob"));
    }

    #[test]
    fn localpart_extraction() {
        assert_eq!(localpart("@alice:example.com"), "alice");
        assert_eq!(localpart("@alice"), "alice");
        assert_eq!(localpart("alice"), "alice");
        assert_eq!(localpart(""), "");
    }

    #[test]
    fn passphrase_is_random_hex() {
        let a = new_store_passphrase();
        let b = new_store_passphrase();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    // --- login request and session store lifecycle ---------------------------------

    /// A unique, empty temporary directory.
    fn temp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let slot = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("diddy-backend-{tag}-{}-{slot}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a temporary directory");
        dir
    }

    fn stored_session(user_id: &str, device_id: &str) -> StoredSession {
        StoredSession {
            homeserver: "https://matrix.org".to_owned(),
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
        }
    }

    #[test]
    fn password_login_request_carries_identifier_password_and_device_name() {
        let request = password_login_request("alice", "s3cret", "Diddy test device");
        // The server creates the device: no device id is preset. The store
        // directory is keyed by the user id from the response instead.
        assert!(request.device_id.is_none());
        assert_eq!(request.initial_device_display_name.as_deref(), Some("Diddy test device"));
        // Same identifier form as `MatrixAuth::login_username`: a typed
        // localpart or a full user id, never a third-party id.
        match &request.login_info {
            LoginInfo::Password(password) => {
                assert_eq!(password.password, "s3cret");
                assert_eq!(
                    password.identifier,
                    Some(UserIdentifier::UserIdOrLocalpart("alice".to_owned()))
                );
            }
            other => panic!("expected a password login, got {other:?}"),
        }
    }

    #[test]
    fn replaced_store_dirs_covers_the_canonical_and_same_user_leftovers() {
        let base = temp_dir("replaced");
        let canonical = base.join("matrix_org__alice");
        let typed = base.join("matrix_org__Ali");
        let other_user = base.join("matrix_org__bob");
        let empty = base.join("matrix_org__unknown");
        for dir in [&canonical, &typed, &other_user, &empty] {
            std::fs::create_dir_all(dir).unwrap();
        }
        write_session(&canonical, &stored_session("@alice:example.com", "DEV1")).unwrap();
        write_session(&typed, &stored_session("@alice:example.com", "DEV0")).unwrap();
        write_session(&other_user, &stored_session("@bob:example.com", "DEV2")).unwrap();

        // The canonical directory always goes (this login created a new
        // device), and so does a leftover of the *same* user under the typed
        // name — one user must not end up with two stores. Another user's
        // store survives an account switch.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&typed), "@alice:example.com"),
            vec![canonical.clone(), typed.clone()]
        );
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&other_user), "@alice:example.com"),
            vec![canonical.clone()]
        );
        // A previous session that *is* the canonical directory is listed once.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&canonical), "@alice:example.com"),
            vec![canonical.clone()]
        );
        // No previous session, and a leftover with no session.json.
        assert_eq!(
            replaced_store_dirs(&canonical, None, "@alice:example.com"),
            vec![canonical.clone()]
        );
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&empty), "@alice:example.com"),
            vec![canonical.clone()]
        );

        for dir in [&canonical, &typed, &other_user, &empty] {
            let _ = std::fs::remove_dir_all(dir);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remove_session_store_deletes_the_directory_and_the_secrets() {
        let dir = temp_dir("cleanup");
        std::fs::write(dir.join("matrix-sdk-state.sqlite3"), b"store").unwrap();
        write_session(&dir, &stored_session("@alice:example.com", "DEV1")).unwrap();
        let secrets = SecretStore::new(dir.clone());
        secrets
            .save(&SessionSecrets {
                access_token: "tok".to_owned(),
                refresh_token: None,
                store_passphrase: "0123456789abcdef".repeat(4),
            })
            .expect("the secrets save");

        remove_session_store(&dir).expect("a store directory can be removed");
        assert!(!dir.exists(), "the directory is gone");
        // The secrets went with it: the Keychain entry on macOS, the
        // `secrets.json` file (which lived inside the removed directory)
        // everywhere else.
        assert_eq!(SecretStore::new(dir.clone()).load(), None);
        // Removing a store that is not there is not an error.
        remove_session_store(&dir).expect("a missing directory is fine");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_store_tied_to_one_passphrase_cannot_be_opened_with_another() {
        let dir = temp_dir("passphrase");
        // Building a store writes a `cipher` row encrypted with the passphrase
        // (`get_or_create_store_cipher`), so the store can only ever be opened
        // with that same passphrase. This is the orphan store a failed login
        // used to leave behind: its passphrase was never saved, so every later
        // login for the user failed while building the client — forever.
        drop(build_client("http://localhost:1", &dir, "passphrase-a")
            .await
            .expect("a fresh store builds"));

        let error = build_client("http://localhost:1", &dir, "passphrase-b")
            .await
            .expect_err("a wrong passphrase cannot open the store");
        assert!(
            store_is_unusable(&error),
            "a wrong passphrase is a store error, so the session is dropped: {error}"
        );
        // And it fails on the cipher, not on something incidental (a locked
        // database would also be a `SqliteStore` error).
        assert!(
            error.to_string().contains("cipher"),
            "the store cipher rejects the wrong passphrase: {error}"
        );

        // The store is not corrupt: the right passphrase still opens it.
        drop(
            build_client("http://localhost:1", &dir, "passphrase-a")
                .await
                .expect("the right passphrase opens the store"),
        );

        // Removing the store makes the directory usable from scratch again.
        remove_session_store(&dir).expect("the store is removed");
        assert!(!dir.exists());
        drop(
            build_client("http://localhost:1", &dir, "passphrase-c")
                .await
                .expect("a fresh store builds"),
        );
        remove_session_store(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_build_failure_that_is_not_the_store_keeps_the_session() {
        // An unparsable homeserver URL fails the build as well, but says
        // nothing about the store: `backend_restore` must keep it.
        let error = client_builder("not a url").build().await.unwrap_err();
        assert!(!store_is_unusable(&error), "a bad URL is not a store problem: {error}");
    }

    #[tokio::test]
    async fn the_login_client_has_no_store_and_writes_nothing() {
        let dir = temp_dir("login-client");
        // A client without a sqlite store creates no files — that is what keeps
        // a failed login from leaving an encrypted store behind.
        drop(build_login_client("http://localhost:1").await.expect("builds without network"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "a storeless client writes nothing");
        // The persistent client on the very same directory does write its
        // stores: the difference the login flow relies on.
        drop(build_client("http://localhost:1", &dir, "passphrase").await.expect("a store builds"));
        assert!(std::fs::read_dir(&dir).unwrap().count() > 0, "the sqlite stores appear");
        remove_session_store(&dir).unwrap();
    }

    // --- join `via` selection ----------------------------------------------------

    #[test]
    fn join_via_alias_uses_own_server_room_id_uses_its_own() {
        let alias = RoomOrAliasId::parse("#diddy:example.com").unwrap();
        assert_eq!(
            join_via_servers(&alias, Some(&matrix_sdk::ruma::server_name!("matrix.org"))),
            vec![matrix_sdk::ruma::server_name!("matrix.org").to_owned()]
        );
        // A room id keeps its own server, never the account's.
        let room = RoomOrAliasId::parse("!abc:other.org").unwrap();
        assert_eq!(
            join_via_servers(&room, Some(&matrix_sdk::ruma::server_name!("matrix.org"))),
            vec![matrix_sdk::ruma::server_name!("other.org").to_owned()]
        );
        // A room id without a server part gets no `via` at all.
        let room_no_server = RoomOrAliasId::parse("!abc").unwrap();
        assert!(join_via_servers(&room_no_server, Some(&matrix_sdk::ruma::server_name!("matrix.org"))).is_empty());
    }

    // --- auth error detection ------------------------------------------------------

    #[test]
    fn auth_errors_are_recognised() {
        use matrix_sdk::ruma::api::client::error::{ErrorBody, StandardErrorBody};
        // A client without session tokens (e.g. a soft logout the app never handled).
        assert!(is_auth_error(&matrix_sdk::Error::AuthenticationRequired));
        // The server rejects the token: `M_UNKNOWN_TOKEN` over HTTP 401.
        let client_error = matrix_sdk::ruma::api::client::Error::new(
            "401".parse().unwrap(),
            ErrorBody::Standard(StandardErrorBody::new(
                ErrorKind::UnknownToken { soft_logout: false },
                "Invalid token".to_owned(),
            )),
        );
        let http_error = matrix_sdk::Error::Http(Box::new(matrix_sdk::HttpError::Api(Box::new(
            matrix_sdk::ruma::api::error::FromHttpResponseError::Server(
                matrix_sdk::RumaApiError::ClientApi(client_error),
            ),
        ))));
        assert!(is_auth_error(&http_error));
        // Anything else keeps retrying.
        assert!(!is_auth_error(&matrix_sdk::Error::Io(std::io::Error::other("disk"))));
    }

    // --- sync feed and wait behaviour ----------------------------------------------

    #[tokio::test]
    async fn feed_queues_in_order_and_drops_oldest_beyond_32() {
        let feed = SyncFeed::default();
        for i in 0..33u32 {
            feed.push(json!({ "seq": i }));
        }
        assert_eq!(pop_delta(&feed).unwrap().unwrap(), json!({ "seq": 1 }));
        assert_eq!(pop_delta(&feed).unwrap().unwrap(), json!({ "seq": 2 }));
    }

    #[tokio::test]
    async fn wait_returns_queued_deltas_first() {
        let feed = SyncFeed::default();
        feed.push(json!({ "seq": 1 }));
        feed.push(json!({ "seq": 2 }));
        let ceiling = Duration::from_secs(60);
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 1 }));
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 2 }));
    }

    #[tokio::test]
    async fn wait_times_out_with_idle() {
        let feed = SyncFeed::default();
        let delta = wait_sync(&feed, Duration::from_millis(80)).await.unwrap();
        assert_eq!(delta, json!({ "idle": true }));
    }

    #[tokio::test]
    async fn wait_drains_the_queue_before_reporting_stopped() {
        let feed = SyncFeed::default();
        feed.push(json!({ "seq": 1 }));
        feed.stop();
        let ceiling = Duration::from_secs(60);
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "seq": 1 }));
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "stopped": true }));
        // Still stopped: every later call ends immediately.
        assert_eq!(wait_sync(&feed, ceiling).await.unwrap(), json!({ "stopped": true }));
    }

    #[tokio::test]
    async fn stop_wakes_a_blocked_waiter() {
        let feed = Arc::new(SyncFeed::default());
        let waiting_feed = feed.clone();
        let waiter = tokio::spawn(async move { wait_sync(&waiting_feed, Duration::from_secs(60)).await });
        // Let the waiter register before stopping it.
        tokio::time::sleep(Duration::from_millis(50)).await;
        feed.stop();
        let delta = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("waiter wakes on stop")
            .unwrap()
            .unwrap();
        assert_eq!(delta, json!({ "stopped": true }));
    }

    #[tokio::test]
    async fn push_wakes_a_blocked_waiter() {
        let feed = Arc::new(SyncFeed::default());
        let waiting_feed = feed.clone();
        let waiter = tokio::spawn(async move { wait_sync(&waiting_feed, Duration::from_secs(60)).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        feed.push(json!({ "seq": 7 }));
        let delta = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("waiter wakes on push")
            .unwrap()
            .unwrap();
        assert_eq!(delta, json!({ "seq": 7 }));
    }

    // --- stop_running ----------------------------------------------------------------

    #[tokio::test]
    async fn stop_running_stops_feed_and_returns_client_and_dir() {
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        let mut inner = BackendInner {
            client: Some(client),
            sync_task: None,
            sync_feed: Some(feed.clone()),
            store_dir: Some(PathBuf::from("/tmp/diddy-store-test")),
        };
        let (returned_client, returned_dir) = stop_running(&mut inner);
        assert!(returned_client.is_some());
        assert_eq!(returned_dir, Some(PathBuf::from("/tmp/diddy-store-test")));
        assert!(inner.client.is_none());
        assert!(inner.sync_feed.is_none());
        assert!(inner.store_dir.is_none());
        assert!(feed.is_stopped());
    }

    #[tokio::test]
    async fn sync_loop_ends_when_its_feed_is_stopped() {
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        feed.stop();
        let task = start_sync(client, feed.clone());
        for _ in 0..50 {
            if task.inner().is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(task.inner().is_finished(), "the loop ends on a stopped feed");
        assert!(pop_delta(&feed).unwrap().is_none(), "a stopped feed stays empty");
    }

    #[tokio::test]
    async fn sync_loop_queues_errors_and_ends_when_stopped() {
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        let task = start_sync(client, feed.clone());
        // Nothing listens on port 1: the first sync fails and the error is queued.
        let delta = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(delta) = pop_delta(&feed).unwrap() {
                    return delta;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a sync error is queued");
        assert!(delta.get("error").is_some(), "the delta carries the error: {delta}");
        // The loop backs off, then notices the stopped feed and ends.
        feed.stop();
        for _ in 0..500 {
            if task.inner().is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(task.inner().is_finished(), "the loop ends once its feed is stopped");
    }

    // --- event summarizing and ordering -----------------------------------------------

    fn message(event_id: &str) -> MessageSummary {
        MessageSummary {
            event_id: event_id.to_owned(),
            sender: "@a:e".to_owned(),
            event_type: "m.room.message".to_owned(),
            msgtype: Some("m.text".to_owned()),
            body: Some(event_id.to_owned()),
            timestamp_ms: None,
            utd: false,
        }
    }

    #[test]
    fn chronological_reverses_to_timeline_order() {
        // Backward pagination hands out newest first.
        let newest_first = vec![message("$c"), message("$b"), message("$a")];
        let ordered = chronological(newest_first);
        let ids: Vec<&str> = ordered.iter().map(|m| m.event_id.as_str()).collect();
        assert_eq!(ids, ["$a", "$b", "$c"]);
    }

    #[test]
    fn summarize_fields_reads_the_content() {
        let content = json!({ "msgtype": "m.text", "body": "hi" });
        let summary = summarize_fields("$e:e", "@a:e", "m.room.message", Some(&content), Some(1700000000000), false);
        assert_eq!(summary.event_id, "$e:e");
        assert_eq!(summary.sender, "@a:e");
        assert_eq!(summary.event_type, "m.room.message");
        assert_eq!(summary.msgtype.as_deref(), Some("m.text"));
        assert_eq!(summary.body.as_deref(), Some("hi"));
        assert_eq!(summary.timestamp_ms, Some(1700000000000));
        assert!(!summary.utd);

        // Missing or non-string fields stay null; UTD events are flagged.
        let odd = json!({ "body": 42 });
        let summary = summarize_fields("$x:e", "@b:e", "m.room.message", Some(&odd), None, true);
        assert_eq!(summary.msgtype, None);
        assert_eq!(summary.body, None);
        assert_eq!(summary.timestamp_ms, None);
        assert!(summary.utd);

        // No content at all (e.g. a redaction) is fine.
        let summary = summarize_fields("$y:e", "@c:e", "m.room.redaction", None, None, false);
        assert_eq!(summary.body, None);
    }

    // --- secrets file fallback -----------------------------------------------------------

    #[test]
    fn secrets_file_roundtrip_and_removal() {
        let dir = temp_dir("secrets");
        let store = SecretStore::new(dir.clone());
        assert_eq!(store.load(), None);

        let secrets = SessionSecrets {
            access_token: "syt_token".to_owned(),
            refresh_token: Some("rft_token".to_owned()),
            store_passphrase: "0123456789abcdef".repeat(4),
        };
        store.save(&secrets).unwrap();
        // macOS reads the Keychain entry (or the file when the Keychain is
        // unavailable); other targets read the file. Either way the roundtrip
        // works and `delete` removes both storages.
        assert_eq!(store.load().unwrap(), secrets);

        store.delete();
        assert_eq!(store.load(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}