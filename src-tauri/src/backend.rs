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
//! (`app_data_dir/backend/<slug>-<hash>`), keyed by a collision-free hash of
//! the *normalised* homeserver URL and the *canonical* full user id
//! (`@local:server`) the *server* returned — never by the name typed at
//! login, and never by a lossy slug alone (`@alice-bob:hs` and
//! `@alice_bob:hs` are different accounts and used to collide;
//! [`store_dir_name`]). A successful login replaces that user's whole
//! directory — but only once its `session.json` says it is that user's: the
//! new device gets a new encrypted crypto store, so the old one cannot be
//! reused (see [`backend_login`]). Login, restore and logout are serialised
//! by one lifecycle lock ([`BackendState::lifecycle`]), so no two of them
//! ever touch the stores at the same time. The access token, the refresh
//! token and the sqlite store passphrase never sit in a plaintext file next
//! to the store: on macOS they go into the Keychain (the `keyring` crate,
//! `apple-native` feature); on every other target they fall back to a
//! `secrets.json` file with mode 0600 (docs/rust-backend.md).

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
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use url::Url;

use crate::diag;

/// Managed by Tauri: the client, the running sync task and its delta feed.
#[derive(Default)]
pub struct BackendState {
    inner: Mutex<BackendInner>,
    /// The lifecycle lock: login, restore and logout hold it for their whole
    /// operation, so no two of them interleave store deletion/creation and
    /// client build (see [`run_login`], [`run_restore`], [`run_logout`]).
    /// Data commands (rooms, messages, send, …) do *not* take it — they only
    /// read the cheap `inner` snapshot.
    lifecycle: tokio::sync::Mutex<()>,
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
#[derive(Debug, Serialize)]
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
#[derive(Clone, Serialize)]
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

/// Sanitises a string for use as one component of a directory name. Only used
/// for the human-readable *prefix* of a store directory name — uniqueness is
/// guaranteed by [`store_key_hash`], not by the slug.
fn slug(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// The canonical form of a homeserver URL: lowercased scheme and host, an
/// explicit port only when it is not the scheme default, and no path, query,
/// fragment or trailing slash. `matrix.org`, `https://matrix.org` and
/// `https://Matrix.ORG:443/` all normalise to `https://matrix.org`; a bare
/// hostname means `https`, the Matrix default. Store directories and Keychain
/// entries are keyed by it, so the same server typed differently never splits
/// one account into two stores.
fn normalize_homeserver(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        Url::parse(&with_scheme).map_err(|e| format!("invalid homeserver URL {raw:?}: {e}"))?;
    let scheme = parsed.scheme().to_lowercase();
    let host = parsed
        .host_str()
        .filter(|host| !host.is_empty())
        .map(|host| host.to_lowercase())
        .ok_or_else(|| format!("invalid homeserver URL {raw:?}: no host"))?;
    // `Url::port` is the *explicit* port and already drops the scheme default
    // (parsing `https://host:443` gives None), so this keeps exactly the
    // explicit non-default ports and drops everything else.
    match parsed.port() {
        Some(port) => Ok(format!("{scheme}://{host}:{port}")),
        None => Ok(format!("{scheme}://{host}")),
    }
}

/// The canonical full user id: `@localpart:server` with the localpart kept
/// verbatim (Matrix localparts are case-sensitive — `@Alice:hs` and
/// `@alice:hs` are *different* accounts) and the server name lowercased
/// (server names are case-insensitive). A bare localpart (`alice`) is *not*
/// canonical — it does not say which server the account lives on — so
/// [`canonical_user_id`] rejects it and [`run_restore`] demands a full id.
fn canonical_user_id(user: &str) -> Result<String, String> {
    let user = user.trim();
    let user = user.strip_prefix('@').unwrap_or(user);
    let (localpart, server) = user
        .split_once(':')
        .ok_or_else(|| format!("expected a full user id (@local:server), got {user:?}"))?;
    if localpart.is_empty() || server.is_empty() {
        return Err(format!("expected a full user id (@local:server), got {user:?}"));
    }
    Ok(format!("@{localpart}:{}", server.to_lowercase()))
}

/// The collision-free half of a store directory name: lowercase hex SHA-256
/// (first 16 bytes) over `"<normalised homeserver>\n<canonical user id>"`.
/// The slug prefix of a directory name is lossy — `@alice-bob:hs` and
/// `@alice_bob:hs` both slugged to `alice_bob`, and `@Alice:hs` and
/// `@alice:hs` too — so two accounts shared one directory *and* one Keychain
/// entry, and a login of one deleted the other's store and E2EE keys. The
/// hash input differs for every distinct (homeserver, user id) pair.
fn store_key_hash(homeserver: &str, user: &str) -> String {
    let digest = Sha256::digest(format!("{homeserver}\n{user}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).take(16).collect()
}

/// The store directory name of one session: a short human-readable slug of
/// the homeserver and the canonical user id (debugging only — slugs may
/// collide) plus the [`store_key_hash`] that guarantees uniqueness. Callers
/// pass the *normalised* homeserver and the *canonical* user id
/// ([`store_dir_at`] does that); the Keychain entry is keyed by this name too
/// ([`SecretStore::dir_name`]), so it is collision-free as well.
fn store_dir_name(homeserver: &str, user: &str) -> String {
    format!(
        "{}-{}-{}",
        slug(homeserver),
        slug(user.trim_start_matches('@')),
        store_key_hash(homeserver, user)
    )
}

/// The store directory of a session under `base` — the app data dir in the
/// real app, a temp dir in tests. Keyed by the normalised homeserver URL and
/// the canonical full user id (see [`store_dir_name`]). It is *not* created
/// here: a login only learns the canonical user id after the server answered,
/// and creating the directory before that is what left encrypted stores
/// behind whose passphrase was never saved (see [`run_login`]).
fn store_dir_at(base: &Path, homeserver: &str, user: &str) -> Result<PathBuf, String> {
    let homeserver = normalize_homeserver(homeserver)?;
    let user = canonical_user_id(user)?;
    Ok(base.join("backend").join(store_dir_name(&homeserver, &user)))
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
///
/// `abort()` alone does not stop the task *now*: cancellation lands at the
/// task's next await point, and until then the sync loop may still touch the
/// sqlite store. Awaiting the JoinHandle is what makes the store quiescent,
/// so the caller can delete or reopen its directory as soon as this returns.
/// The std-mutex guard is held only for taking the fields out — never across
/// the `.await` below.
async fn stop_running(state: &BackendState) -> Result<(Option<Client>, Option<PathBuf>), String> {
    let (task, feed, client, dir) = {
        let mut inner = inner_of(state)?;
        (
            inner.sync_task.take(),
            inner.sync_feed.take(),
            inner.client.take(),
            inner.store_dir.take(),
        )
    };
    if let Some(feed) = &feed {
        feed.stop();
    }
    if let Some(task) = task {
        task.abort();
        // The task was cancelled, so this resolves with a `JoinError` we
        // ignore — waiting for it is the point, not the result.
        let _ = task.await;
    }
    Ok((client, dir))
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

/// True when the `session.json` in `dir` names exactly `user_id` (canonically)
/// and `homeserver` (normalised). A directory is only ever deleted for an
/// account once this says the directory holds *that* account's session — a
/// path match alone never deletes anything.
fn session_matches(dir: &Path, user_id: &str, homeserver: &str) -> bool {
    let Ok(homeserver) = normalize_homeserver(homeserver) else {
        return false;
    };
    read_session(dir).is_some_and(|session| {
        canonical_user_id(&session.user_id).as_deref() == Ok(user_id)
            && normalize_homeserver(&session.homeserver).as_deref() == Ok(homeserver.as_str())
    })
}

/// The store directories a login for `user_id` on `homeserver` replaces.
///
/// The canonical one: this login just created a new device server-side, and a
/// new device means a new crypto store, so the old one is dropped instead of
/// being reused with a fresh passphrase. But only once it holds *this*
/// account — a directory is never deleted merely because the path matched:
/// a missing directory is a no-op (`remove_session_store` tolerates it), and
/// a directory whose `session.json` names another user or homeserver (or is
/// unreadable) is kept. Plus any leftover directory of the running session
/// that also holds a session for the same user. The directory of a
/// *different* user is always kept: switching accounts does not delete the
/// other account's data.
fn replaced_store_dirs(
    canonical: &Path,
    previous: Option<&Path>,
    user_id: &str,
    homeserver: &str,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if !canonical.exists() || session_matches(canonical, user_id, homeserver) {
        dirs.push(canonical.to_path_buf());
    } else {
        diag::diag_log(format!(
            "backend: keeping {}: its session is not {user_id} on {homeserver}",
            canonical.display()
        ));
    }
    if let Some(previous) = previous {
        if previous != canonical && session_matches(previous, user_id, homeserver) {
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

/// Test seams for the lifecycle operations. Default (production) is empty;
/// the regression tests set [`LifecycleHooks::logout_pause`] to freeze a
/// logout between stopping the session and deleting its store, so a login
/// can be interleaved.
#[derive(Default)]
struct LifecycleHooks {
    logout_pause: Option<LogoutPause>,
}

/// A oneshot handshake for [`LifecycleHooks::logout_pause`]: logout sends on
/// `paused` once it holds the client and directory of the old session (still
/// under the lifecycle lock) and then waits for `release` before it logs out
/// server-side and deletes the directory.
struct LogoutPause {
    paused: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

/// Logs in with a password, persists the session and starts the sync loop.
///
/// The whole operation — login request, store deletion, store creation and
/// client build — runs under [`BackendState::lifecycle`], so no concurrent
/// restore or logout can interleave with it.
///
/// The order inside matters, and it is the opposite of the obvious one:
///
/// 1. **Log in first, with no store at all.** [`password_login`] sends the
///    ruma `session::login::v3::Request` through a client built without a
///    sqlite store and without an attached session, so the request has no
///    side effects on disk and creates no crypto state (see
///    [`build_login_client`] for the SDK code paths this rules out). A wrong
///    password therefore leaves nothing behind.
/// 2. **Only now the directory is known.** The store directory is keyed by the
///    normalised homeserver and the *canonical* full user id from the response
///    (see [`store_dir_name`]), never by the name typed at login — so a server
///    that canonicalises the typed name (different case, a third-party id)
///    cannot leave the session under a name [`run_restore`] never looks for,
///    and two accounts whose slugs collide get different directories.
/// 3. **Then stop the running session.** [`stop_running`] aborts the old sync
///    task *and waits for it* before its directory is touched, and drops its
///    client. Doing this before the login *succeeded* used to kill a healthy
///    session on a typo; the login request above already answered by then.
/// 4. **Replace, don't reuse — but only what is provably this account.** The
///    login created a new device server-side, so the old store — encrypted
///    with a passphrase of its own and holding the old device's crypto state —
///    is deleted together with its secrets ([`replaced_store_dirs`],
///    [`remove_session_store`]) and a fresh directory, passphrase and client
///    take its place. A directory is only deleted once its `session.json`
///    names the same canonical user id and homeserver; a path match alone
///    never deletes. Nothing is renamed while the database is open.
/// 5. **Restore and persist**, then start the sync loop. Any failure between
///    step 4's directory creation and the end deletes the directory and the
///    secrets again ([`create_session_store`]), so no orphan encrypted store
///    survives a failed login.
///
/// The store directory of a *different* user is kept, so switching accounts
/// does not lose the other account's data. Logging the old device out
/// server-side is not attempted: the local session is gone either way.
async fn run_login(
    state: &BackendState,
    base: &Path,
    homeserver: &str,
    user: &str,
    password: &str,
    device_name: &str,
) -> Result<SessionInfo, String> {
    // The lifecycle lock: held for the whole operation, store deletion and
    // creation included. A concurrent logout or restore waits for it.
    let _lifecycle = state.lifecycle.lock().await;

    // 1. The login request itself: no store, no session, no crypto.
    let response = password_login(homeserver, user, password, device_name).await?;

    // 2. Canonical identity from the response: the store is keyed by the
    //    normalised homeserver and the canonical full user id.
    let homeserver = normalize_homeserver(homeserver)?;
    let user_id = canonical_user_id(&response.user_id.to_string())?;
    let stored = StoredSession {
        homeserver: homeserver.clone(),
        user_id: user_id.clone(),
        device_id: response.device_id.to_string(),
    };
    let tokens = SessionTokens {
        access_token: response.access_token.clone(),
        refresh_token: response.refresh_token.clone(),
    };
    let dir = store_dir_at(base, &homeserver, &user_id)?;

    // A directory at this path whose session.json does not prove this
    // account (corrupt or foreign) is never reused or deleted: opening it with
    // a fresh passphrase would fail and the cleanup would delete it. Refuse
    // before anything — the running session included — is touched.
    if dir.exists() && !session_matches(&dir, &user_id, &homeserver) {
        return Err(format!(
            "store directory {} exists but does not hold a session of {user_id} on {homeserver}; \
             refusing to touch it",
            dir.display()
        ));
    }

    // 3. The server answered: the old session can go, its sync task is
    //    awaited (the sqlite store is quiescent) and its client is dropped.
    let (_, previous_dir) = stop_running(state).await?;

    // 4. This device replaces the stored one — but only directories whose
    //    session.json proves they hold this account.
    for stale in replaced_store_dirs(&dir, previous_dir.as_deref(), &user_id, &homeserver) {
        remove_session_store(&stale)?;
    }

    // 5. Fresh encrypted store, restored session, persisted metadata.
    let client = create_session_store(&homeserver, &dir, &stored, tokens).await?;

    let feed = Arc::new(SyncFeed::default());
    let task = start_sync(client.clone(), feed.clone());
    let mut inner = inner_of(state)?;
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

#[tauri::command]
pub async fn backend_login(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
) -> Result<SessionInfo, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    run_login(&state, &base, &homeserver, &user, &password, &device_name).await
}

/// Restores a persisted session (next app start) and starts the sync loop.
///
/// `user` must be the **full canonical user id** (`@local:server`) of the
/// session: it keys the store directory ([`store_dir_at`]) and is verified
/// against the `session.json` found there — together with the normalised
/// `homeserver` — before anything is touched. A mismatch is an error and
/// changes nothing; a bare localpart is rejected outright.
///
/// The whole operation runs under [`BackendState::lifecycle`] like
/// [`run_login`], and [`stop_running`] awaits the old sync task before the
/// store is reopened.
///
/// A store that cannot be opened with the saved passphrase is unusable for
/// good: every value in it is encrypted with a key derived from a passphrase
/// nobody has any more. Such a session reports "stored session unusable, log
/// in again" and its directory and secrets are deleted — only after the
/// `session.json` check above proved the directory holds the requested
/// session — so the next login starts from an empty directory instead of
/// meeting the same store again. Other build failures (a network error during
/// discovery, an unparsable URL) say nothing about the store and keep it.
async fn run_restore(state: &BackendState, base: &Path, homeserver: &str, user: &str) -> Result<SessionInfo, String> {
    let _lifecycle = state.lifecycle.lock().await;

    let homeserver = normalize_homeserver(homeserver)?;
    // A full user id is required: a bare localpart does not say which server
    // the account lives on, so it could name more than one store.
    let user_id = canonical_user_id(user)?;
    let dir = store_dir_at(base, &homeserver, &user_id)?;

    // The saved session must name exactly the requested account. Verify
    // before stopping anything or deleting anything.
    let stored = read_session(&dir)
        .ok_or_else(|| format!("no saved session for {user_id} on {homeserver}"))?;
    if canonical_user_id(&stored.user_id)? != user_id || normalize_homeserver(&stored.homeserver)? != homeserver {
        return Err(format!(
            "saved session at {} belongs to {} on {}, not to {user_id} on {homeserver}",
            dir.display(),
            stored.user_id,
            stored.homeserver
        ));
    }
    if stored.device_id.is_empty() {
        return Err(format!("saved session at {} has no device id", dir.display()));
    }
    // The device id and user id must be usable by the SDK before the store is
    // touched, so a corrupt session.json fails here — not after a deletion.
    let meta = session_meta_of(&stored)?;
    let secrets = SecretStore::new(dir.clone()).load().ok_or_else(|| {
        "no saved secrets for this session (keychain entry or secrets file lost?)".to_string()
    })?;

    // The requested session is proven: the running one can be stopped, and
    // its sync task is awaited so the store is quiescent before reopening.
    let (_, _previous_dir) = stop_running(state).await?;

    let client = match build_client(&stored.homeserver, &dir, &secrets.store_passphrase).await {
        Ok(client) => client,
        Err(error) if store_is_unusable(&error) => {
            // The passphrase no longer matches the store: drop both halves.
            // Safe to delete: the session.json check above proved this
            // directory holds the requested session.
            remove_session_store(&dir)?;
            return Err(format!("stored session unusable, log in again ({error})"));
        }
        Err(error) => return Err(format!("backend client build: {error}")),
    };
    client
        .restore_session(MatrixSession {
            meta,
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
    let mut inner = inner_of(state)?;
    inner.sync_task = Some(task);
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
    inner.store_dir = Some(dir);
    Ok(info)
}

#[tauri::command]
pub async fn backend_restore(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
) -> Result<SessionInfo, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    run_restore(&state, &base, &homeserver, &user).await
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

/// The body of `backend_room_messages`: the latest messages of a room,
/// decrypted by the SDK, in chronological order (oldest first, newest last).
/// The SDK paginates backward from the end of the timeline and returns newest
/// first; this reverses that so callers get timeline order. Split out from
/// the command so the acceptance test drives the same code path.
async fn room_messages_core(
    state: &BackendState,
    room_id: &str,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    let room = room_of(state, room_id)?;
    let mut options = MessagesOptions::backward();
    let limit = limit.unwrap_or(30).clamp(1, 100);
    options.limit = matrix_sdk::ruma::UInt::try_from(i64::from(limit))
        .map_err(|e| format!("limit: {e}"))?;
    let messages = room.messages(options).await.map_err(|e| format!("messages: {e}"))?;
    Ok(chronological(messages.chunk.iter().map(summarize_event).collect()))
}

/// The latest messages of a room, decrypted by the SDK, in chronological
/// order (oldest first, newest last).
#[tauri::command]
pub async fn backend_room_messages(
    state: State<'_, BackendState>,
    room_id: String,
    limit: Option<u32>,
) -> Result<Vec<MessageSummary>, String> {
    room_messages_core(&state, &room_id, limit).await
}

/// The body of `backend_send_message`: sends a plain-text message and returns
/// the event id. Split out from the command so the acceptance test drives the
/// same code path.
async fn send_message_core(state: &BackendState, room_id: &str, body: &str) -> Result<String, String> {
    let room = room_of(state, room_id)?;
    let response = room
        .send(RoomMessageEventContent::text_plain(body))
        .await
        .map_err(|e| format!("send: {e}"))?;
    Ok(response.event_id.to_string())
}

/// Sends a plain-text message; returns the event id.
#[tauri::command]
pub async fn backend_send_message(
    state: State<'_, BackendState>,
    room_id: String,
    body: String,
) -> Result<String, String> {
    send_message_core(&state, &room_id, &body).await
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
///
/// The whole operation runs under [`BackendState::lifecycle`], and the
/// directory deleted is exactly the one [`stop_running`] took from the state:
/// because the lock is held until the deletion is done, a concurrent login
/// can no longer create a store at that path in the meantime and have it
/// deleted here (the old race), and the sync task is awaited before the
/// directory goes away.
async fn run_logout(state: &BackendState, hooks: LifecycleHooks) -> Result<(), String> {
    let _lifecycle = state.lifecycle.lock().await;
    // The sync task is aborted *and awaited*, and the client dropped only
    // when it goes out of scope below — the store is quiescent from here on.
    let (client, dir) = stop_running(state).await?;
    if let Some(pause) = hooks.logout_pause {
        // Test seam: freeze here, between taking the session apart and
        // touching the store, while still holding the lifecycle lock.
        let _ = pause.paused.send(());
        let _ = pause.release.await;
    }
    if let Some(client) = client {
        // Best effort: the local session is gone either way. The client is
        // dropped right here, so no sqlite file is still open when the
        // directory below is deleted.
        let _ = client.matrix_auth().logout().await;
        drop(client);
    }
    if let Some(dir) = dir {
        // Only the directory taken from the state above — never one that
        // appeared at the path in the meantime.
        remove_session_store(&dir)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn backend_logout(state: State<'_, BackendState>) -> Result<(), String> {
    run_logout(&state, LifecycleHooks::default()).await
}

/// The automated acceptance test of the documented Mac acceptance
/// (docs/rust-backend.md): three phases, each a separate `cargo test` process
/// (= an app restart), against a real Synapse homeserver and the real macOS
/// Keychain. See `.github/workflows/backend-acceptance.yml`.
#[cfg(test)]
#[path = "backend_acceptance.rs"]
mod backend_acceptance;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicU32;

    // --- homeserver normalisation and user id canonicalisation ----------------------

    #[test]
    fn homeserver_normalisation_is_stable_and_canonical() {
        // Scheme, host case, default port and trailing slash do not matter.
        assert_eq!(normalize_homeserver("https://matrix.org").unwrap(), "https://matrix.org");
        assert_eq!(normalize_homeserver("matrix.org").unwrap(), "https://matrix.org");
        assert_eq!(normalize_homeserver("https://Matrix.ORG").unwrap(), "https://matrix.org");
        assert_eq!(normalize_homeserver("https://matrix.org/").unwrap(), "https://matrix.org");
        assert_eq!(normalize_homeserver("https://matrix.org:443").unwrap(), "https://matrix.org");
        assert_eq!(normalize_homeserver("http://localhost:80/").unwrap(), "http://localhost");
        // An explicit non-default port matters.
        assert_eq!(normalize_homeserver("http://localhost:1").unwrap(), "http://localhost:1");
        assert_eq!(normalize_homeserver("https://matrix.org:8443").unwrap(), "https://matrix.org:8443");
        // The two ids that used to slug to the same directory keep distinct
        // normalised homeservers only when the servers differ.
        assert_ne!(
            normalize_homeserver("https://hs.example").unwrap(),
            normalize_homeserver("https://other.example").unwrap()
        );
        // Garbage is an error, not a silent key.
        assert!(normalize_homeserver("https://").is_err());
        assert!(normalize_homeserver("").is_err());
    }

    #[test]
    fn user_id_canonicalisation_keeps_localpart_case_and_requires_a_server() {
        assert_eq!(canonical_user_id("@alice:example.com").unwrap(), "@alice:example.com");
        // Server names are case-insensitive: lowercased.
        assert_eq!(canonical_user_id("@alice:Example.COM").unwrap(), "@alice:example.com");
        // Localparts are case-sensitive: `@Alice` and `@alice` are different
        // accounts and must get different keys.
        assert_eq!(canonical_user_id("@Alice:example.com").unwrap(), "@Alice:example.com");
        assert_ne!(
            canonical_user_id("@Alice:example.com").unwrap(),
            canonical_user_id("@alice:example.com").unwrap()
        );
        // A bare localpart does not say which server the account lives on.
        assert!(canonical_user_id("alice").is_err());
        assert!(canonical_user_id("@alice").is_err());
        assert!(canonical_user_id("@alice:").is_err());
        assert!(canonical_user_id("").is_err());
        // Canonicalisation is idempotent (login stores the canonical form).
        let canonical = canonical_user_id("@alice:example.com").unwrap();
        assert_eq!(canonical_user_id(&canonical).unwrap(), canonical);
    }

    // --- store directory naming -------------------------------------------------

    #[test]
    fn store_dir_name_keys_by_homeserver_and_full_user_id() {
        // The same account typed differently (scheme, server case, trailing
        // slash) lands on the same directory.
        let key = |hs: &str, user: &str| {
            store_dir_name(&normalize_homeserver(hs).unwrap(), &canonical_user_id(user).unwrap())
        };
        assert_eq!(key("https://matrix.org", "@alice:matrix.org"), key("matrix.org", "@alice:MATRIX.ORG"));
        // Two accounts on one homeserver never collide.
        assert_ne!(key("matrix.org", "@alice:matrix.org"), key("matrix.org", "@bob:matrix.org"));
    }

    #[test]
    fn store_dir_names_do_not_collide_when_slugs_do() {
        let key = |hs: &str, user: &str| {
            store_dir_name(&normalize_homeserver(hs).unwrap(), &canonical_user_id(user).unwrap())
        };
        // The original bug: `-` and `_` both slugged to `_`, so both accounts
        // shared one directory and one Keychain entry.
        assert_ne!(key("https://hs", "@alice-bob:hs"), key("https://hs", "@alice_bob:hs"));
        // Case differences in the localpart are different accounts too.
        assert_ne!(key("https://hs", "@Alice:hs"), key("https://hs", "@alice:hs"));
        // And the same account on two servers is two stores.
        assert_ne!(key("https://hs", "@alice:hs"), key("https://other", "@alice:other"));
        // The name stays human-readable for debugging: slug prefix + hash.
        let name = key("https://hs", "@alice-bob:hs");
        assert!(name.starts_with("https___hs-alice_bob"), "unexpected name {name}");
        assert_eq!(name.rsplit('-').next().unwrap().len(), 32, "the hash is 16 bytes of hex");
        // And the hash really is over homeserver + full user id: `@alice.bob`
        // and `@alice-bob` slug to the same prefix but hash differently.
        assert_ne!(name, key("https://hs", "@alice.bob:hs"));
    }

    #[test]
    fn store_dir_at_requires_a_full_user_id() {
        let base = temp_dir("store-dir-at");
        let dir = store_dir_at(&base, "https://hs", "@alice:hs").expect("a full user id works");
        assert!(dir.starts_with(&base.join("backend")));
        assert!(dir.exists() == false, "the directory is not created here");
        // A bare localpart cannot name the store: error, nothing created.
        assert!(store_dir_at(&base, "https://hs", "alice").is_err());
        let _ = std::fs::remove_dir_all(&base);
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
    fn replaced_store_dirs_only_deletes_provable_accounts() {
        let base = temp_dir("replaced");
        // `stored_session` writes sessions for https://matrix.org.
        let hs = "https://matrix.org";
        let alice = "@alice:matrix.org";
        let canonical = base.join("canonical");
        let leftover = base.join("leftover");
        let other_user = base.join("other-user");
        let wrong_server = base.join("wrong-server");
        let empty = base.join("empty");
        let missing = base.join("missing");
        for dir in [&canonical, &leftover, &other_user, &wrong_server, &empty] {
            std::fs::create_dir_all(dir).unwrap();
        }
        write_session(&canonical, &stored_session(alice, "DEV1")).unwrap();
        write_session(&leftover, &stored_session(alice, "DEV0")).unwrap();
        write_session(&other_user, &stored_session("@bob:example.com", "DEV2")).unwrap();
        // Same user id, but a session.json from a *different* homeserver.
        let mut foreign = stored_session(alice, "DEV3");
        foreign.homeserver = "https://other.org".to_owned();
        write_session(&wrong_server, &foreign).unwrap();

        // The canonical directory holds this account's session: it goes. A
        // leftover of the same account goes too — one user must not end up
        // with two stores.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&leftover), alice, hs),
            vec![canonical.clone(), leftover.clone()]
        );
        // Another user's store survives; a same-user store on another server
        // is not provably this account's and survives too.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&other_user), alice, hs),
            vec![canonical.clone()]
        );
        assert!(replaced_store_dirs(&wrong_server, None, alice, hs).is_empty());
        // A previous session that *is* the canonical directory is listed once.
        assert_eq!(
            replaced_store_dirs(&canonical, Some(&canonical), alice, hs),
            vec![canonical.clone()]
        );
        // No previous session: the canonical one alone.
        assert_eq!(replaced_store_dirs(&canonical, None, alice, hs), vec![canonical.clone()]);
        // A directory with no session.json is never deleted for a path match
        // alone; a missing one is listed (the deletion tolerates it).
        assert!(replaced_store_dirs(&empty, None, alice, hs).is_empty());
        assert_eq!(replaced_store_dirs(&missing, None, alice, hs), vec![missing.clone()]);

        for dir in [&canonical, &leftover, &other_user, &wrong_server, &empty, &missing] {
            let _ = std::fs::remove_dir_all(dir);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn session_matches_checks_user_id_and_homeserver() {
        let base = temp_dir("session-matches");
        let dir = base.join("store");
        std::fs::create_dir_all(&dir).unwrap();
        write_session(&dir, &stored_session("@alice:example.com", "DEV1")).unwrap();
        // The stored session says matrix.org; matching is canonical/normalised.
        // The user id argument is the canonical one (as every caller passes);
        // the homeserver argument may be typed any way and is normalised.
        assert!(session_matches(&dir, "@alice:example.com", "https://matrix.org"));
        assert!(session_matches(&dir, "@alice:example.com", "Matrix.ORG/"));
        // A different user, a different server, or no session: no match.
        assert!(!session_matches(&dir, "@bob:example.com", "https://matrix.org"));
        assert!(!session_matches(&dir, "@alice:example.com", "https://other.org"));
        assert!(!session_matches(&base.join("nowhere"), "@alice:example.com", "https://matrix.org"));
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
        let state = BackendState::default();
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .build()
            .await
            .expect("a client builds without network");
        let feed = Arc::new(SyncFeed::default());
        {
            let mut inner = state.inner.lock().unwrap();
            inner.client = Some(client);
            inner.sync_feed = Some(feed.clone());
            inner.store_dir = Some(PathBuf::from("/tmp/diddy-store-test"));
        }
        let (returned_client, returned_dir) = stop_running(&state).await.expect("no poison");
        assert!(returned_client.is_some());
        assert_eq!(returned_dir, Some(PathBuf::from("/tmp/diddy-store-test")));
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_none());
        assert!(inner.sync_feed.is_none());
        assert!(inner.store_dir.is_none());
        assert!(feed.is_stopped());
    }

    #[tokio::test]
    async fn stop_running_awaits_the_sync_task_before_returning() {
        // `abort()` only *requests* cancellation: until the task reaches its
        // next await point it may still touch the store. `stop_running`
        // awaits the JoinHandle, so once it returns the task is finished.
        let state = BackendState::default();
        let ticks = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let task_ticks = ticks.clone();
        let task = tauri::async_runtime::spawn(async move {
            loop {
                task_ticks.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
            }
        });
        {
            let mut inner = state.inner.lock().unwrap();
            inner.sync_task = Some(task);
        }
        // Give the task time to start (the runtime may not have polled it yet).
        for _ in 0..500 {
            if ticks.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(ticks.load(Ordering::SeqCst) > 0, "the task ran at all");
        let _ = stop_running(&state).await.expect("no poison");
        let after_stop = ticks.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            ticks.load(Ordering::SeqCst),
            after_stop,
            "the sync task is finished when stop_running returns"
        );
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

    // --- the lifecycle core against a mock homeserver --------------------------------

    /// A minimal HTTP/1.1 stand-in for a homeserver: every request is answered
    /// with 200; login requests consume the queued responses in order,
    /// everything else (sync, logout) gets a generic body. Enough to drive
    /// the real [`run_login`]/[`run_logout`]/[`run_restore`] code — including
    /// the sqlite store build — without a real homeserver.
    struct MockHomeserver {
        url: String,
        stop: Arc<AtomicBool>,
    }

    impl MockHomeserver {
        fn start(login_responses: Vec<serde_json::Value>) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a free port");
            let port = listener.local_addr().expect("the port").port();
            listener.set_nonblocking(true).expect("nonblocking listener");
            let responses = Arc::new(Mutex::new(VecDeque::from(login_responses)));
            let stop = Arc::new(AtomicBool::new(false));
            let thread_stop = stop.clone();
            let thread_responses = responses;
            std::thread::spawn(move || {
                while !thread_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => mock_serve_one(&mut stream, &thread_responses),
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url: format!("http://127.0.0.1:{port}"),
                stop,
            }
        }
    }

    impl Drop for MockHomeserver {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn mock_serve_one(stream: &mut std::net::TcpStream, responses: &Mutex<VecDeque<serde_json::Value>>) {
        use std::io::{Read, Write};
        stream.set_read_timeout(Some(Duration::from_millis(500))).ok();
        // Read the request head, then its body if a Content-Length is set, so
        // the client's write completes.
        let mut head: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break None,
                Ok(n) => {
                    head.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(pos + 4);
                    }
                    if head.len() > 65536 {
                        break None;
                    }
                }
            }
        };
        let head_str = String::from_utf8_lossy(&head).into_owned();
        let path = head_str
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/")
            .to_owned();
        if let Some(end) = head_end {
            let content_length: usize = head_str
                .lines()
                .find(|line| line.to_ascii_lowercase().starts_with("content-length:"))
                .and_then(|line| line.split_once(':').map(|(_, value)| value.trim().to_owned()))
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            let mut body_len = head.len() - end;
            while body_len < content_length {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => body_len += n,
                }
            }
        }
        let body = if path.contains("/login") {
            responses
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pop_front()
                .unwrap_or_else(|| json!({}))
        } else if path.contains("/versions") {
            // The SDK negotiates endpoint versions against this response.
            json!({ "versions": ["v1.11"], "unstable_features": {} })
        } else if path.contains("/sync") {
            // A minimal valid sync response: the sync loop keeps running.
            json!({ "next_batch": "s_mock", "rooms": { "join": {}, "invite": {}, "leave": {} } })
        } else {
            json!({})
        };
        let json = serde_json::to_string(&body).unwrap_or_default();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    /// The login response the mock server sends: the three fields ruma
    /// requires, plus a refresh token so the session tokens are realistic.
    fn login_response(user_id: &str, device_id: &str) -> serde_json::Value {
        json!({
            "user_id": user_id,
            "access_token": format!("tok-{device_id}"),
            "device_id": device_id,
            "refresh_token": format!("rft-{device_id}"),
        })
    }

    #[tokio::test]
    async fn one_accounts_lifecycle_leaves_the_other_accounts_store_alone() {
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-A1"),
            login_response("@bob:example.com", "DEV-B1"),
        ]);
        let base = temp_dir("two-accounts");
        let state = BackendState::default();

        // Account A logs in: its own store directory.
        let alice_dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        let info_a = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device A")
            .await
            .expect("A logs in");
        assert_eq!(info_a.user_id, "@alice:example.com");
        assert_eq!(info_a.device_id, "DEV-A1");
        assert!(alice_dir.join("session.json").exists());
        // A marker inside the store: any lifecycle of another account that
        // wrongly touches this directory removes it.
        std::fs::write(alice_dir.join("marker"), b"A").unwrap();

        // Account B logs in: a different directory, and A's store survives.
        let bob_dir = store_dir_at(&base, &mock.url, "@bob:example.com").unwrap();
        let info_b = run_login(&state, &base, &mock.url, "@bob:example.com", "pw", "device B")
            .await
            .expect("B logs in");
        assert_eq!(info_b.user_id, "@bob:example.com");
        assert_ne!(alice_dir, bob_dir);
        assert!(alice_dir.join("marker").exists(), "B's login kept A's store");

        // Logging out B deletes B's directory — and only B's.
        run_logout(&state, LifecycleHooks::default()).await.expect("B logs out");
        assert!(!bob_dir.exists(), "the logged-out account's store is gone");
        assert!(alice_dir.join("marker").exists(), "A's store survived B's logout");

        // Restoring A works from A's own files and leaves them intact.
        let restored = run_restore(&state, &base, &mock.url, "@alice:example.com")
            .await
            .expect("A restores");
        assert_eq!(restored.user_id, "@alice:example.com");
        assert_eq!(restored.device_id, "DEV-A1");
        assert!(alice_dir.join("marker").exists());
        let inner = state.inner.lock().unwrap();
        assert_eq!(inner.store_dir.as_deref(), Some(alice_dir.as_path()));
        assert!(inner.client.is_some());
    }

    #[tokio::test]
    async fn login_refuses_a_store_dir_that_does_not_prove_the_account() {
        let mock = MockHomeserver::start(vec![login_response("@alice:example.com", "DEV-A1")]);
        let base = temp_dir("login-foreign-dir");
        let state = BackendState::default();

        // Something already sits at alice's path, but its session.json is
        // unreadable: it must survive the login untouched.
        let alice_dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();
        std::fs::create_dir_all(&alice_dir).unwrap();
        std::fs::write(alice_dir.join("session.json"), b"not json").unwrap();
        std::fs::write(alice_dir.join("marker"), b"keep").unwrap();

        let error = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device A")
            .await
            .unwrap_err();
        assert!(error.contains("refusing to touch it"), "unexpected error: {error}");
        assert!(alice_dir.join("marker").exists(), "the foreign directory was kept");
        assert!(state.inner.lock().unwrap().client.is_none(), "no session was started");
    }

    #[tokio::test]
    async fn restore_verifies_the_session_before_touching_anything() {
        let base = temp_dir("restore-verify");
        let state = BackendState::default();
        let hs = "https://example.com";
        let alice = "@alice:example.com";

        // No store at all: an error, and nothing is created.
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("no saved session"), "unexpected error: {error}");
        assert!(!base.join("backend").exists(), "a failed restore creates nothing");

        // A bare localpart does not name one store: rejected outright.
        let error = run_restore(&state, &base, hs, "alice").await.unwrap_err();
        assert!(error.contains("full user id"), "unexpected error: {error}");

        // A store that belongs to a *different* account: the error names both
        // sides and the directory is untouched.
        let dir = store_dir_at(&base, hs, alice).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let mut bob = StoredSession {
            homeserver: hs.to_owned(),
            user_id: "@bob:example.com".to_owned(),
            device_id: "DEV-B".to_owned(),
        };
        write_session(&dir, &bob).unwrap();
        let before = std::fs::read_dir(&dir).unwrap().count();
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("belongs to"), "unexpected error: {error}");
        assert!(error.contains("@bob:example.com"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), before, "nothing was touched");
        assert_eq!(read_session(&dir).unwrap().user_id, bob.user_id);
        // The same store is found by the right user id.
        bob.user_id = alice.to_owned();
        write_session(&dir, &bob).unwrap();
        assert!(session_matches(&dir, alice, hs));

        // A session.json from a different *homeserver* is a mismatch too.
        bob.homeserver = "https://other.org".to_owned();
        write_session(&dir, &bob).unwrap();
        let error = run_restore(&state, &base, hs, alice).await.unwrap_err();
        assert!(error.contains("belongs to"), "unexpected error: {error}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_paused_logout_does_not_delete_a_concurrent_login_store() {
        // The old race: logout took client+dir, awaited the server logout,
        // and deleted the directory — while a new login had already created a
        // store at that path, which logout then deleted. With the lifecycle
        // lock the login waits for the paused logout, and its store survives.
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-1"),
            login_response("@alice:example.com", "DEV-2"),
        ]);
        let base = temp_dir("lifecycle-race");
        let state = Arc::new(BackendState::default());
        run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device 1")
            .await
            .expect("the first login");
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();

        // Logout, paused right before it deletes the store — still holding
        // the lifecycle lock.
        let (paused_tx, paused_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let logout_state = state.clone();
        let logout = tokio::spawn(async move {
            run_logout(
                &logout_state,
                LifecycleHooks {
                    logout_pause: Some(LogoutPause {
                        paused: paused_tx,
                        release: release_rx,
                    }),
                },
            )
            .await
        });
        paused_rx.await.expect("the logout reached the pause");

        // A login of the same account starts while the logout is paused: it
        // must wait for the lifecycle lock instead of interleaving.
        let login_state = state.clone();
        let login_base = base.clone();
        let login_url = mock.url.clone();
        let mut login = tokio::spawn(async move {
            run_login(&login_state, &login_base, &login_url, "@alice:example.com", "pw", "device 2").await
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(300), &mut login).await.is_err(),
            "the login waits for the paused logout"
        );
        // The old store is still on disk: the paused logout has not cleaned up.
        assert!(dir.join("session.json").exists());

        // Resume: the logout finishes, then the login proceeds.
        release_tx.send(()).expect("the release reaches the logout");
        logout.await.expect("the logout completes").expect("the logout succeeds");
        let info = tokio::time::timeout(Duration::from_secs(60), login)
            .await
            .expect("the login finishes once the logout is done")
            .expect("the login task was not cancelled")
            .expect("the login succeeds");
        assert_eq!(info.user_id, "@alice:example.com");
        assert_eq!(info.device_id, "DEV-2");

        // The login's store survived the logout and is the active session.
        let session = read_session(&dir).expect("the login wrote a session.json");
        assert_eq!(session.device_id, "DEV-2");
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_some(), "the login's client is active");
        assert_eq!(inner.store_dir.as_deref(), Some(dir.as_path()));
        assert!(dir.join("secrets.json").exists() || cfg!(target_os = "macos"));
    }

    #[tokio::test]
    async fn overlapping_login_and_restore_end_with_exactly_one_active_session() {
        let mock = MockHomeserver::start(vec![
            login_response("@alice:example.com", "DEV-1"),
            login_response("@alice:example.com", "DEV-2"),
        ]);
        let base = temp_dir("overlap");
        let state = Arc::new(BackendState::default());
        // Seed a first session so there is something to restore and replace.
        let first = run_login(&state, &base, &mock.url, "@alice:example.com", "pw", "device 1")
            .await
            .expect("the seed login");
        assert_eq!(first.device_id, "DEV-1");
        let dir = store_dir_at(&base, &mock.url, "@alice:example.com").unwrap();

        // Two lifecycle operations at once: whichever runs first, the other
        // waits for the lifecycle lock — they never share the store.
        let login_state = state.clone();
        let login_base = base.clone();
        let login_url = mock.url.clone();
        let login = tokio::spawn(async move {
            run_login(&login_state, &login_base, &login_url, "@alice:example.com", "pw", "device 2").await
        });
        let restore_state = state.clone();
        let restore_base = base.clone();
        let restore_url = mock.url.clone();
        let restore = tokio::spawn(async move {
            run_restore(&restore_state, &restore_base, &restore_url, "@alice:example.com").await
        });
        let login_info = tokio::time::timeout(Duration::from_secs(60), login)
            .await
            .expect("the login finishes")
            .expect("the login task was not cancelled")
            .expect("the login succeeds");
        let restore_info = tokio::time::timeout(Duration::from_secs(60), restore)
            .await
            .expect("the restore finishes")
            .expect("the restore task was not cancelled")
            .expect("the restore succeeds");

        // Exactly one active session, and its store was not deleted.
        let inner = state.inner.lock().unwrap();
        assert!(inner.client.is_some(), "one active client");
        assert!(inner.sync_feed.is_some(), "one active feed");
        assert!(inner.sync_task.is_some(), "one active sync task");
        let active = inner.store_dir.clone().expect("the active store directory");
        let active_user = inner.client.as_ref().unwrap().user_id().map(|id| id.to_string());
        drop(inner);
        assert_eq!(active, dir);
        assert!(dir.join("session.json").exists(), "the active store survived");
        // Whichever operation ran last, the active client is the same account
        // and the session.json on disk is a valid session of it.
        assert_eq!(active_user.as_deref(), Some("@alice:example.com"));
        let session = read_session(&dir).expect("a readable session.json");
        assert_eq!(session.user_id, "@alice:example.com");
        assert!(
            session.device_id == login_info.device_id || session.device_id == restore_info.device_id,
            "the last operation's session is the one on disk: {:?}",
            session.device_id
        );
    }
}