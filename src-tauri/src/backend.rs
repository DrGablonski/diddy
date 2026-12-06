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
//! (`app_data_dir/backend/<homeserver>__<user>`). The access token, the
//! refresh token and the sqlite store passphrase never sit in a plaintext
//! file next to the store: on macOS they go into the Keychain (the `keyring`
//! crate, `apple-native` feature); on every other target they fall back to a
//! `secrets.json` file with mode 0600 (docs/rust-backend.md).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use matrix_sdk::{
    authentication::matrix::MatrixSession,
    config::SyncSettings,
    deserialized_responses::TimelineEvent,
    ruma::{
        api::client::{error::ErrorKind, filter::FilterDefinition, sync::sync_events::v3::Filter as SyncFilter},
        events::room::{
            message::RoomMessageEventContent, name::RoomNameEventContent, topic::RoomTopicEventContent,
        },
        RoomOrAliasId,
    },
    room::MessagesOptions,
    Client, EncryptionState, SessionMeta, SessionTokens,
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
/// sanitised, so two accounts on the same homeserver never share a store. At
/// login the user part starts out as the typed name; `backend_login` re-keys
/// the directory by the user id the server returned when they differ.
fn store_dir_name(homeserver: &str, user: &str) -> String {
    format!("{}__{}", slug(homeserver), slug(localpart(user)))
}

fn store_dir_path(app: &AppHandle, homeserver: &str, user: &str) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(base.join("backend").join(store_dir_name(homeserver, user)))
}

fn store_dir(app: &AppHandle, homeserver: &str, user: &str) -> Result<PathBuf, String> {
    let dir = store_dir_path(app, homeserver, user)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("backend store dir: {e}"))?;
    Ok(dir)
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

/// Builds a client on the persistent sqlite store in `dir`, encrypted with
/// the session's passphrase.
async fn build_client(homeserver: &str, dir: &Path, passphrase: &str) -> Result<Client, String> {
    Client::builder()
        .homeserver_url(homeserver)
        .user_agent(concat!("Diddy/", env!("CARGO_PKG_VERSION"), " (rust-backend)"))
        .sqlite_store(dir.join("diddy-sdk.db"), Some(passphrase))
        .build()
        .await
        .map_err(|e| format!("backend client build: {e}"))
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
/// Returns the dropped client and the store directory in use (logout deletes
/// it; login and restore keep it — the same user's data survives a re-login).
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

/// Moves the store directory of a fresh login to its canonical name
/// (`<homeserver>__<canonical-user>`), so `backend_restore` finds it by the
/// user id the server returned even when the server canonicalises the typed
/// name (e.g. a different case). A directory that already carries the
/// canonical name is kept aside as `<name>.prev` rather than lost.
fn move_store_dir(from: &Path, homeserver: &str, canonical: &str) -> Result<PathBuf, String> {
    let base = from.parent().ok_or("store dir has no parent")?;
    let to = base.join(store_dir_name(homeserver, canonical));
    if to == from {
        return Ok(to);
    }
    if to.exists() {
        let prev_name = format!(
            "{}.prev",
            to.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        );
        let prev = base.join(prev_name);
        let _ = std::fs::remove_dir_all(&prev);
        std::fs::rename(&to, &prev).map_err(|e| format!("backend store dir aside: {e}"))?;
    }
    std::fs::rename(from, &to).map_err(|e| format!("backend store dir move: {e}"))?;
    Ok(to)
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
/// The store directory is keyed by homeserver and the typed user name; after
/// a successful login the directory is re-keyed by the user id the server
/// returned when they differ, so `backend_restore` can find it by the
/// canonical user id. Any session that was running is stopped first (its sync
/// task aborted, its feed stopped, its client dropped) before the new client
/// opens the store.
#[tauri::command]
pub async fn backend_login(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
) -> Result<SessionInfo, String> {
    {
        let mut inner = inner_of(&state)?;
        stop_running(&mut inner);
    }

    let typed_dir = store_dir(&app, &homeserver, &user)?;
    let passphrase = new_store_passphrase();
    let client = build_client(&homeserver, &typed_dir, &passphrase).await?;
    let response = client
        .matrix_auth()
        .login_username(&user, &password)
        .initial_device_display_name(&device_name)
        .send()
        .await
        .map_err(|e| format!("login: {e}"))?;

    // Key the directory by the canonical user id when it differs from the
    // typed one; the store and everything in it moves with the directory.
    let dir = if response.user_id.localpart() == localpart(&user) {
        typed_dir
    } else {
        move_store_dir(&typed_dir, &homeserver, response.user_id.localpart())?
    };

    let stored = StoredSession {
        homeserver: homeserver.clone(),
        user_id: response.user_id.to_string(),
        device_id: response.device_id.to_string(),
    };
    write_session(&dir, &stored)?;
    SecretStore::new(dir.clone()).save(&SessionSecrets {
        access_token: response.access_token.clone(),
        refresh_token: response.refresh_token.clone(),
        store_passphrase: passphrase,
    })?;

    let info = SessionInfo {
        user_id: stored.user_id.clone(),
        device_id: stored.device_id.clone(),
        homeserver,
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

/// Restores a persisted session (next app start) and starts the sync loop.
/// `user` only serves to find the store directory (it is keyed by homeserver
/// and user); the session itself comes from the files and secrets stored
/// there. Any session that was running is stopped first.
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

    let client = build_client(&stored.homeserver, &dir, &secrets.store_passphrase).await?;
    let session = MatrixSession {
        meta: SessionMeta {
            user_id: stored.user_id.parse().map_err(|e| format!("user id: {e}"))?,
            device_id: matrix_sdk::ruma::OwnedDeviceId::from(stored.device_id.as_str()),
        },
        tokens: SessionTokens {
            access_token: secrets.access_token.clone(),
            refresh_token: secrets.refresh_token.clone(),
        },
    };
    client
        .restore_session(session)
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
        // Best effort: the local session is gone either way.
        let _ = client.matrix_auth().logout().await;
    }
    if let Some(dir) = dir {
        SecretStore::new(dir.clone()).delete();
        let _ = std::fs::remove_dir_all(&dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        let dir = std::env::temp_dir().join(format!("diddy-secrets-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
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