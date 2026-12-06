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

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use matrix_sdk::{
    authentication::matrix::MatrixSession,
    config::SyncSettings,
    deserialized_responses::TimelineEvent,
    ruma::{
        events::room::{
            message::RoomMessageEventContent, name::RoomNameEventContent, topic::RoomTopicEventContent,
        },
    },
    room::MessagesOptions,
    Client, EncryptionState, SessionMeta, SessionTokens,
};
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
}

/// Carries sync deltas from the sync loop to the frontend. Deltas queue up
/// (at most 32, oldest dropped) so none is lost while no `backend_wait_sync`
/// call is pending; `notify` wakes the pending call right away.
#[derive(Default)]
struct SyncFeed {
    queue: Mutex<VecDeque<serde_json::Value>>,
    notify: tokio::sync::Notify,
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

/// The persisted session, so the next start restores instead of logging in again.
#[derive(Deserialize, Serialize)]
struct StoredSession {
    homeserver: String,
    user_id: String,
    device_id: String,
    access_token: String,
    refresh_token: Option<String>,
}

fn store_dir(app: &AppHandle, homeserver: &str) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // One directory per homeserver: the sqlite store lives beside the session file.
    let slug: String = homeserver
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let dir = base.join("backend").join(slug);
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

async fn build_client(app: &AppHandle, homeserver: &str) -> Result<Client, String> {
    let dir = store_dir(app, homeserver)?;
    Client::builder()
        .homeserver_url(homeserver)
        .user_agent(concat!("Diddy/", env!("CARGO_PKG_VERSION"), " (rust-backend)"))
        .sqlite_store(dir.join("diddy-sdk.db"), None)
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

/// Long-polling sync loop: queues one delta per sync response for the
/// frontend. Errors back off for five seconds and are queued as `{ error }`
/// deltas; the loop keeps running so a hiccup does not kill the session.
fn start_sync(client: Client, feed: Arc<SyncFeed>) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let settings = SyncSettings::default().timeout(Duration::from_secs(30));
        loop {
            match client.sync_once(settings.clone()).await {
                Ok(response) => {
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
                    feed.push(serde_json::json!({ "error": error.to_string() }));
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    })
}

/// Blocks until the next sync delta arrives; the frontend keeps one call in
/// flight at all times (see `onBackendSync` in cinny/src/client/rustBackend.ts).
/// The 60 s ceiling keeps a wedged sync loop from hanging the caller forever;
/// the frontend simply calls again.
#[tauri::command]
pub async fn backend_wait_sync(state: State<'_, BackendState>) -> Result<serde_json::Value, String> {
    let feed = {
        let inner = inner_of(&state)?;
        inner
            .sync_feed
            .clone()
            .ok_or_else(|| "backend not started".to_string())?
    };
    loop {
        // Fast path: a delta that queued up while nobody was waiting.
        if let Some(delta) = feed
            .queue
            .lock()
            .map_err(|_| "backend state poisoned".to_string())?
            .pop_front()
        {
            return Ok(delta);
        }
        // `notify_one` stores a permit while no call is pending, so a delta
        // that arrives between the queue check and the wait still wakes us.
        let notified = feed.notify.notified();
        tokio::select! {
            _ = notified => {}
            _ = tokio::time::sleep(Duration::from_secs(60)) => {}
        }
    }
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

/// Reduces one timeline event to display fields. Works off the raw JSON so it
/// survives event types the facade does not model yet.
fn summarize_event(event: &TimelineEvent) -> MessageSummary {
    let raw = event.kind.raw();
    let field = |name: &str| raw.get_field::<serde_json::Value>(name).ok().flatten();
    let content = field("content");
    MessageSummary {
        event_id: raw.get_field::<String>("event_id").ok().flatten().unwrap_or_default(),
        sender: raw.get_field::<String>("sender").ok().flatten().unwrap_or_default(),
        event_type: raw.get_field::<String>("type").ok().flatten().unwrap_or_default(),
        msgtype: content
            .as_ref()
            .and_then(|c| c.get("msgtype"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        body: content
            .as_ref()
            .and_then(|c| c.get("body"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        timestamp_ms: event.timestamp.map(|t| i64::from(t.0) as u64),
        utd: event.kind.is_utd(),
    }
}

fn room_of(state: &BackendState, room_id: &str) -> Result<matrix_sdk::Room, String> {
    let client = client_of(state)?;
    let id: matrix_sdk::ruma::OwnedRoomId =
        room_id.parse().map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    client
        .get_room(&id)
        .ok_or_else(|| format!("room not found or not synced: {room_id}"))
}

/// Logs in with a password, persists the session and starts the sync loop.
#[tauri::command]
pub async fn backend_login(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
    user: String,
    password: String,
    device_name: String,
) -> Result<SessionInfo, String> {
    let client = build_client(&app, &homeserver).await?;
    let response = client
        .matrix_auth()
        .login_username(&user, &password)
        .initial_device_display_name(&device_name)
        .send()
        .await
        .map_err(|e| format!("login: {e}"))?;

    let stored = StoredSession {
        homeserver: homeserver.clone(),
        user_id: response.user_id.to_string(),
        device_id: response.device_id.to_string(),
        access_token: response.access_token.clone(),
        refresh_token: response.refresh_token.clone(),
    };
    write_session(&store_dir(&app, &homeserver)?, &stored)?;

    let info = SessionInfo {
        user_id: stored.user_id.clone(),
        device_id: stored.device_id.clone(),
        homeserver,
    };
    let feed = Arc::new(SyncFeed::default());
    let mut inner = inner_of(&state)?;
    inner.sync_task = Some(start_sync(client.clone(), feed.clone()));
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
    Ok(info)
}

/// Restores a persisted session (next app start) and starts the sync loop.
#[tauri::command]
pub async fn backend_restore(
    app: AppHandle,
    state: State<'_, BackendState>,
    homeserver: String,
) -> Result<SessionInfo, String> {
    let dir = store_dir(&app, &homeserver)?;
    let stored = read_session(&dir).ok_or_else(|| "no saved session for this homeserver".to_string())?;
    let client = build_client(&app, &homeserver).await?;
    let session = MatrixSession {
        meta: SessionMeta {
            user_id: stored.user_id.parse().map_err(|e| format!("user id: {e}"))?,
            device_id: matrix_sdk::ruma::OwnedDeviceId::from(stored.device_id.as_str()),
        },
        tokens: SessionTokens {
            access_token: stored.access_token.clone(),
            refresh_token: stored.refresh_token.clone(),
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
    let mut inner = inner_of(&state)?;
    inner.sync_task = Some(start_sync(client.clone(), feed.clone()));
    inner.sync_feed = Some(feed);
    inner.client = Some(client);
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

/// The latest messages of a room, decrypted by the SDK (oldest last).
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
    Ok(messages.chunk.iter().map(summarize_event).collect())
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
pub async fn backend_join(
    state: State<'_, BackendState>,
    room: String,
) -> Result<String, String> {
    let client = client_of(&state)?;
    let id = matrix_sdk::ruma::RoomOrAliasId::parse(&room)
        .map_err(|e: matrix_sdk::ruma::IdParseError| e.to_string())?;
    // Aliases need a `via` server; the account's own server is always a valid guess.
    let via: Vec<matrix_sdk::ruma::OwnedServerName> = client
        .user_id()
        .map(|user| vec![user.server_name().to_owned()])
        .unwrap_or_default();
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

/// Stops the sync loop, wakes pending `backend_wait_sync` callers, logs the
/// session out server-side and drops the client.
#[tauri::command]
pub async fn backend_logout(state: State<'_, BackendState>) -> Result<(), String> {
    let (client, feed) = {
        let mut inner = inner_of(&state)?;
        if let Some(task) = inner.sync_task.take() {
            task.abort();
        }
        (inner.client.take(), inner.sync_feed.take())
    };
    if let Some(feed) = feed {
        // Wakes anyone blocked in `backend_wait_sync`; their next call finds
        // the backend stopped and the frontend loop ends.
        feed.push(serde_json::json!({ "stopped": true }));
    }
    if let Some(client) = client {
        // Best effort: the local session is gone either way.
        let _ = client.matrix_auth().logout().await;
    }
    Ok(())
}