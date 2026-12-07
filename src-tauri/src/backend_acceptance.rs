//! The automated acceptance test of the documented Mac acceptance
//! (docs/rust-backend.md, "Abnahme auf einem Mac — automatisiert").
//!
//! The reviewer's checklist — account A logs in and reads an encrypted
//! message, account B logs in, the app restarts, A is restored and the earlier
//! message is still readable, B logs out, A is still restorable — needs a real
//! homeserver, the real macOS Keychain and a real process restart. It runs as
//! a test on a GitHub `macos-latest` runner against a real Synapse homeserver
//! (`.github/workflows/backend-acceptance.yml`); it also runs on any other OS
//! against a local Synapse — there the secrets live in the mode-0600
//! `secrets.json` fallback, which the test asserts instead of the Keychain.
//!
//! "App restart" is a real new process: the acceptance is split into three
//! phases, each a separate `cargo test` invocation sharing
//! `DIDDY_ACCEPTANCE_BASE` (the persistent store base) plus a small JSON state
//! file (`acceptance-state.json`) in it:
//!
//! - **phase 1**: A logs in (new device), an encrypted room
//!   (`m.room.encryption`, `m.megolm.v1.aes-sha2`) is created through the SDK
//!   client of the running session, the test waits until the sync loop has
//!   synced the room, sends "Abnahme \<git sha or local\>" through the send
//!   core and reads it back through the room-messages core (plaintext,
//!   `utd: false`). Then B logs in (account switch) and A's store directory
//!   and its files must survive; the secrets must be in the Keychain on macOS
//!   (no `secrets.json` next to the store, the entry readable — that is what
//!   catches a silent fallback to the file) and in a mode-0600 `secrets.json`
//!   elsewhere.
//! - **phase 2** (new process = restart): A is restored by full user id and
//!   the phase-1 message must still be readable (plaintext, `utd: false`) —
//!   the E2EE keys survived the restart. Then B is restored and logged out;
//!   B's directory (and on macOS B's Keychain entry) is gone, A's is intact.
//! - **phase 3** (new process): A is restored again, the message is read again
//!   (plaintext, `utd: false`), and A is logged out — the cleanup: directory
//!   and Keychain entry gone, a later restore fails cleanly.
//!
//! Every phase prints `ACCEPTANCE STEP n <name>: OK` or
//! `ACCEPTANCE STEP n <name>: FAILED <detail>` lines, so the CI log is the
//! record of the acceptance. Waits are polls with timeouts (30 s), never fixed
//! sleeps. The test is `#[ignore]`d by default; the workflow runs it three
//! times, e.g.:
//!
//! ```sh
//! DIDDY_ACCEPTANCE_PHASE=1 cargo test --locked --lib backend_acceptance \
//!     -- --ignored --nocapture --test-threads=1
//! ```
//!
//! Environment (all required unless noted):
//! - `DIDDY_ACCEPTANCE_HS` — the homeserver URL, e.g. `http://127.0.0.1:8008`,
//! - `DIDDY_ACCEPTANCE_A_USER` / `DIDDY_ACCEPTANCE_A_PASS` — account A
//!   (localpart or full user id),
//! - `DIDDY_ACCEPTANCE_B_USER` / `DIDDY_ACCEPTANCE_B_PASS` — account B,
//! - `DIDDY_ACCEPTANCE_BASE` — the persistent store base directory; it must
//!   survive between the three phases,
//! - `DIDDY_ACCEPTANCE_PHASE` — `1`, `2` or `3`,
//! - `GITHUB_SHA` — optional; stamped into the message text (`local` if unset).
//!
//! What this proves and what it does not: the test drives the same cores the
//! Tauri commands use ([`super::run_login`], [`super::run_restore`],
//! [`super::run_logout`], [`super::room_messages_core`],
//! [`super::send_message_core`]) against a real homeserver and the real secret
//! storage — but there is no GUI and no user clicking; the commands are not
//! wired into the UI yet (that is stage 2). See docs/rust-backend.md.

use std::time::Instant;

use super::*;
use matrix_sdk::ruma::{
    api::client::room::create_room::v3::{self as create_room_api, RoomPreset},
    events::{InitialStateEvent, room::encryption::RoomEncryptionEventContent},
};

/// The acceptance configuration from the environment (see the module docs).
struct AcceptanceEnv {
    homeserver: String,
    a_user: String,
    a_pass: String,
    b_user: String,
    b_pass: String,
    base: PathBuf,
    phase: u32,
    sha: String,
}

fn env_config() -> AcceptanceEnv {
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| {
        panic!(
            "the acceptance test needs the environment variable {name}; \
             see the header of src-tauri/src/backend_acceptance.rs and \
             .github/workflows/backend-acceptance.yml"
        )
    });
    let phase = var("DIDDY_ACCEPTANCE_PHASE");
    AcceptanceEnv {
        homeserver: var("DIDDY_ACCEPTANCE_HS"),
        a_user: var("DIDDY_ACCEPTANCE_A_USER"),
        a_pass: var("DIDDY_ACCEPTANCE_A_PASS"),
        b_user: var("DIDDY_ACCEPTANCE_B_USER"),
        b_pass: var("DIDDY_ACCEPTANCE_B_PASS"),
        base: PathBuf::from(var("DIDDY_ACCEPTANCE_BASE")),
        phase: phase
            .parse()
            .unwrap_or_else(|_| panic!("DIDDY_ACCEPTANCE_PHASE must be 1, 2 or 3, got {phase:?}")),
        // The message text carries the git sha, so a CI log records which
        // commit was accepted; a local run stamps "local".
        sha: std::env::var("GITHUB_SHA").unwrap_or_else(|_| "local".to_owned()),
    }
}

// --- the CI log record ---------------------------------------------------------

/// Marks one acceptance step as passed; the CI log is the record.
fn pass(step: u32, name: &str, detail: &str) {
    println!("ACCEPTANCE STEP {step} {name}: OK — {detail}");
}

/// Marks one acceptance step as failed, prints the line and aborts the test.
fn fail(step: u32, name: &str, detail: &str) -> ! {
    println!("ACCEPTANCE STEP {step} {name}: FAILED — {detail}");
    panic!("acceptance step {step} {name} failed: {detail}");
}

/// Unwraps a Result into an acceptance step: the error becomes the FAILED
/// line of that step.
fn must<T>(step: u32, name: &str, result: Result<T, String>) -> T {
    match result {
        Ok(value) => value,
        Err(error) => fail(step, name, &error),
    }
}

/// Checks one condition of an acceptance step; silent on success, the FAILED
/// line on failure. The step's `pass` line comes after its checks.
fn check(step: u32, name: &str, condition: bool, detail: &str) {
    if !condition {
        fail(step, name, detail);
    }
}

/// The name of the platform's secret storage, for the log lines.
fn secrets_storage_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "Keychain"
    } else {
        "secrets.json (mode 0600)"
    }
}

// --- the shared state file -------------------------------------------------------

/// The small JSON state file the phases share: everything phase 2 and 3 need
/// to know about what phase 1 did. It lives in `DIDDY_ACCEPTANCE_BASE`, next
/// to the `backend/` store directories.
#[derive(Deserialize, Serialize)]
struct AcceptanceState {
    homeserver: String,
    a_user_id: String,
    a_device_id: String,
    b_user_id: String,
    b_device_id: String,
    room_id: String,
    event_id: String,
    message: String,
}

fn state_file_path(base: &Path) -> PathBuf {
    base.join("acceptance-state.json")
}

fn write_state_file(base: &Path, state: &AcceptanceState) -> Result<(), String> {
    let path = state_file_path(base);
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| format!("write {}: {e}", path.display()))
}

fn read_state_file(base: &Path, phase: u32) -> Result<AcceptanceState, String> {
    let path = state_file_path(base);
    let text = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "{}: {e} — phase {phase} needs the phase-1 state file; run phase 1 first",
            path.display()
        )
    })?;
    serde_json::from_str(&text).map_err(|e| format!("parse {}: {e}", path.display()))
}

// --- store and secrets assertions --------------------------------------------------

/// The store files every session must have: `session.json` and the encrypted
/// sqlite store. A directory that lost either is not an intact session.
fn assert_store_files(dir: &Path, who: &str) -> Result<(), String> {
    if !dir.exists() {
        return Err(format!("{who}: the store directory {} is gone", dir.display()));
    }
    if !dir.join("session.json").exists() {
        return Err(format!("{who}: {} has no session.json", dir.display()));
    }
    let has_store = std::fs::read_dir(dir)
        .map_err(|e| format!("{who}: could not read {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .any(|entry| entry.file_name().to_string_lossy().starts_with("diddy-sdk.db"));
    if !has_store {
        return Err(format!("{who}: {} holds no diddy-sdk.db store file", dir.display()));
    }
    Ok(())
}

/// The secrets of a session are in the platform's secure storage:
///
/// - macOS: the Keychain — no `secrets.json` may exist next to the store (that
///   file only appears when the Keychain write silently failed and fell back,
///   which is exactly what this check catches), and the Keychain entry keyed
///   by the store directory name must be readable and hold the session
///   secrets.
/// - every other target: the `secrets.json` file with mode 0600.
fn assert_secrets_stored(dir: &Path, who: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let fallback = dir.join(SECRETS_FILE);
        if fallback.exists() {
            return Err(format!(
                "{who}: {} exists — the Keychain write silently fell back to the file",
                fallback.display()
            ));
        }
        let name = dir
            .file_name()
            .ok_or_else(|| format!("{who}: the store directory {} has no name", dir.display()))?;
        let entry = keyring::Entry::new(KEYRING_SERVICE, &name.to_string_lossy())
            .map_err(|e| format!("{who}: keychain entry {name:?}: {e}"))?;
        let json = entry
            .get_password()
            .map_err(|e| format!("{who}: keychain entry {name:?} is unreadable: {e}"))?;
        let secrets: SessionSecrets = serde_json::from_str(&json)
            .map_err(|e| format!("{who}: the keychain secrets are unparsable: {e}"))?;
        if secrets.access_token.is_empty() || secrets.store_passphrase.is_empty() {
            return Err(format!("{who}: the Keychain entry holds empty secrets"));
        }
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let path = dir.join(SECRETS_FILE);
        let metadata =
            std::fs::metadata(&path).map_err(|e| format!("{who}: {}: {e}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = metadata.permissions().mode() & 0o777;
            if mode != 0o600 {
                return Err(format!("{who}: {} has mode {mode:04o}, expected 0600", path.display()));
            }
        }
        let secrets: SessionSecrets =
            serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
                .map_err(|e| format!("{who}: the secrets file is unparsable: {e}"))?;
        if secrets.access_token.is_empty() || secrets.store_passphrase.is_empty() {
            return Err(format!("{who}: the secrets file holds empty secrets"));
        }
        return Ok(());
    }
}

/// After a logout the secrets are gone with the store: the Keychain entry on
/// macOS (a leftover entry would hand the next session a token that matches
/// nothing on disk), the `secrets.json` file elsewhere (it lived inside the
/// removed directory, so the directory check covers it).
fn assert_secrets_gone(dir: &Path, who: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let name = dir
            .file_name()
            .ok_or_else(|| format!("{who}: the store directory {} has no name", dir.display()))?;
        let entry = keyring::Entry::new(KEYRING_SERVICE, &name.to_string_lossy())
            .map_err(|e| format!("{who}: keychain entry {name:?}: {e}"))?;
        match entry.get_password() {
            Ok(_) => {
                return Err(format!("{who}: the Keychain entry {name:?} still exists after the logout"))
            }
            Err(_) => return Ok(()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if dir.join(SECRETS_FILE).exists() {
            return Err(format!("{who}: the secrets file survived the logout"));
        }
        return Ok(());
    }
}

// --- waiting ------------------------------------------------------------------------

/// Polls the room-messages core until `event_id` shows up as the decrypted
/// plaintext `expected_body` and not UTD. The SDK can only decrypt once it
/// holds the room key, and the read is a fresh `/messages` call, so a first
/// failure is retried until the timeout — a poll, never a fixed sleep.
async fn wait_for_message(
    state: &BackendState,
    room_id: &str,
    event_id: &str,
    expected_body: &str,
    timeout: Duration,
) -> Result<MessageSummary, String> {
    let deadline = Instant::now() + timeout;
    #[allow(unused_assignments)]
    let mut last = "no read attempted yet".to_owned();
    loop {
        match room_messages_core(state, room_id, Some(50)).await {
            Ok(messages) => {
                if let Some(message) = messages.iter().find(|m| m.event_id == event_id) {
                    if message.body.as_deref() == Some(expected_body) && !message.utd {
                        return Ok(message.clone());
                    }
                    last = format!(
                        "the event is there but its body is {:?} and utd is {}",
                        message.body, message.utd
                    );
                } else {
                    last =
                        format!("the event is not among the {} messages read back", messages.len());
                }
            }
            Err(error) => last = format!("the room-messages core failed: {error}"),
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "no plaintext, non-UTD read-back within {} s ({last})",
                timeout.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Polls until the running sync loop has echoed the room back (`is_synced`),
/// so the room is fully usable for sending. A poll, never a fixed sleep.
async fn wait_room_synced(room: &matrix_sdk::Room, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while !room.is_synced() {
        if Instant::now() >= deadline {
            return Err(format!(
                "the room was not echoed back by the sync loop within {} s",
                timeout.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(())
}

// --- the three phases ----------------------------------------------------------------

/// Phase 1 — account A logs in on a new device, an encrypted room is created
/// through the SDK client of the running session and synced, the acceptance
/// message is sent and read back through the same cores the Tauri commands
/// use; account B then logs in (account switch) and A's store must survive.
async fn phase_1(env: &AcceptanceEnv) {
    let base = &env.base;
    std::fs::create_dir_all(base)
        .unwrap_or_else(|e| fail(1, "create the base directory", &format!("could not create {}: {e}", base.display())));
    let state = BackendState::default();

    // Step 1 — A logs in on a new device; the login persists the session.
    let info_a = must(
        1,
        "login A",
        run_login(&state, base, &env.homeserver, &env.a_user, &env.a_pass, "diddy acceptance A").await,
    );
    let a_dir = must(1, "A's store directory", store_dir_at(base, &env.homeserver, &info_a.user_id));
    must(1, "A's store files", assert_store_files(&a_dir, "A"));
    pass(
        1,
        "login A",
        &format!(
            "A logged in as {} on the new device {}; the store {} holds session.json and the encrypted store",
            info_a.user_id,
            info_a.device_id,
            a_dir.display()
        ),
    );

    // Step 2 — the encrypted room, created through the SDK client of the
    // running session, and the wait until the sync loop has synced it.
    let client = must(2, "the running session client", client_of(&state));
    let encryption = RoomEncryptionEventContent::with_recommended_defaults();
    let algorithm = serde_json::to_value(&encryption)
        .ok()
        .and_then(|value| {
            value
                .get("algorithm")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
    check(
        2,
        "the room encryption algorithm",
        algorithm.as_deref() == Some("m.megolm.v1.aes-sha2"),
        &format!(
            "the room encryption is m.megolm.v1.aes-sha2 (the initial state carries {algorithm:?})"
        ),
    );
    let mut request = create_room_api::Request::new();
    request.name = Some("Diddy acceptance".to_owned());
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    request.initial_state = vec![InitialStateEvent::with_empty_state_key(encryption).to_raw_any()];
    let room = must(
        2,
        "create the encrypted room",
        client.create_room(request).await.map_err(|e| e.to_string()),
    );
    let room_id = room.room_id().to_string();
    let room = must(
        2,
        "the created room in the client",
        client
            .get_room(room.room_id())
            .ok_or_else(|| "the client does not know the room it just created".to_string()),
    );
    must(2, "the room is synced", wait_room_synced(&room, Duration::from_secs(30)).await);
    let encryption_state = must(
        2,
        "the room encryption state",
        room.latest_encryption_state().await.map_err(|e| e.to_string()),
    );
    check(
        2,
        "the room is encrypted",
        matches!(encryption_state, EncryptionState::Encrypted),
        &format!("the client sees the room as encrypted ({encryption_state:?})"),
    );
    pass(
        2,
        "create the encrypted room",
        &format!("the encrypted room {room_id} is created (m.megolm.v1.aes-sha2) and synced"),
    );

    // Step 3 — the acceptance message, sent through the send core.
    let message = format!("Abnahme {}", env.sha);
    let event_id = must(3, "send the message", send_message_core(&state, &room_id, &message).await);
    pass(3, "send the message", &format!("\"{message}\" was sent as {event_id} through the send core"));

    // Step 4 — read it back through the room-messages core.
    let found = must(
        4,
        "read the message back",
        wait_for_message(&state, &room_id, &event_id, &message, Duration::from_secs(30)).await,
    );
    check(
        4,
        "read the message back",
        found.body.as_deref() == Some(message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        4,
        "read the message back",
        &format!(
            "the message reads back as plaintext \"{}\" with utd false (sender {})",
            found.body.as_deref().unwrap_or(""),
            found.sender
        ),
    );

    // Step 5 — B logs in: the account switch in the same process.
    let info_b = must(
        5,
        "login B",
        run_login(&state, base, &env.homeserver, &env.b_user, &env.b_pass, "diddy acceptance B").await,
    );
    pass(5, "login B", &format!("B logged in as {} on the device {}", info_b.user_id, info_b.device_id));

    // Step 6 — A's store survived the switch, and both sessions' secrets are
    // in the platform's secure storage.
    let b_dir = must(6, "B's store directory", store_dir_at(base, &env.homeserver, &info_b.user_id));
    must(6, "B's store files", assert_store_files(&b_dir, "B"));
    must(6, "A's store after B's login", assert_store_files(&a_dir, "A"));
    must(6, "A's secrets", assert_secrets_stored(&a_dir, "A"));
    must(6, "B's secrets", assert_secrets_stored(&b_dir, "B"));
    pass(
        6,
        "account switch keeps A",
        &format!(
            "A's store {} survived B's login; the secrets of both accounts are in the {}",
            a_dir.display(),
            secrets_storage_name()
        ),
    );

    // Step 7 — the state file for the restart phases.
    let shared = AcceptanceState {
        homeserver: must(7, "normalise the homeserver", normalize_homeserver(&env.homeserver)),
        a_user_id: info_a.user_id.clone(),
        a_device_id: info_a.device_id.clone(),
        b_user_id: info_b.user_id.clone(),
        b_device_id: info_b.device_id.clone(),
        room_id,
        event_id,
        message,
    };
    must(7, "write the state file", write_state_file(base, &shared));
    pass(
        7,
        "write the state file",
        &format!(
            "the state file {} records room {}, event {} and both accounts for the restart phases",
            state_file_path(base).display(),
            shared.room_id,
            shared.event_id
        ),
    );
}

/// Phase 2 — a new process, which is the app restart: A is restored by full
/// user id and the phase-1 message must still be readable (the E2EE keys
/// survived); B is restored and logged out, and only B's store goes away.
async fn phase_2(env: &AcceptanceEnv) {
    let base = &env.base;
    let state = BackendState::default();

    // Step 1 — restore A in this new process.
    let shared = must(1, "read the phase-1 state file", read_state_file(base, 2));
    let info_a = must(
        1,
        "restore A",
        run_restore(&state, base, &shared.homeserver, &shared.a_user_id).await,
    );
    check(
        1,
        "restore A",
        info_a.user_id == shared.a_user_id && info_a.device_id == shared.a_device_id,
        &format!(
            "A was restored as {} on device {} — phase 1 had {} on {}",
            info_a.user_id, info_a.device_id, shared.a_user_id, shared.a_device_id
        ),
    );
    pass(
        1,
        "restore A",
        &format!(
            "A was restored in this new process as {} on the same device {} as in phase 1",
            info_a.user_id, info_a.device_id
        ),
    );

    // Step 2 — the phase-1 message is still readable.
    let found = must(
        2,
        "read the message after the restart",
        wait_for_message(&state, &shared.room_id, &shared.event_id, &shared.message, Duration::from_secs(30))
            .await,
    );
    check(
        2,
        "read the message after the restart",
        found.body.as_deref() == Some(shared.message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        2,
        "read the message after the restart",
        &format!(
            "the phase-1 message \"{}\" is still readable with utd false — the E2EE keys survived the restart",
            shared.message
        ),
    );

    // Step 3 — restore B, then log B out.
    let info_b = must(
        3,
        "restore B",
        run_restore(&state, base, &shared.homeserver, &shared.b_user_id).await,
    );
    let b_dir = must(3, "B's store directory", store_dir_at(base, &shared.homeserver, &shared.b_user_id));
    must(3, "B's store files", assert_store_files(&b_dir, "B"));
    must(3, "logout B", run_logout(&state, LifecycleHooks::default()).await);
    pass(
        3,
        "restore and logout B",
        &format!("B was restored as {} and logged out", info_b.user_id),
    );

    // Step 4 — B's directory is gone ...
    check(
        4,
        "B's store is gone",
        !b_dir.exists(),
        &format!("B's store {} is gone after the logout", b_dir.display()),
    );
    must(4, "B's secrets are gone", assert_secrets_gone(&b_dir, "B"));
    pass(4, "B's store is gone", &format!("B's store directory {} is gone", b_dir.display()));

    // Step 5 — ... and A's survived.
    let a_dir = must(5, "A's store directory", store_dir_at(base, &shared.homeserver, &shared.a_user_id));
    must(5, "A's store after B's logout", assert_store_files(&a_dir, "A"));
    must(5, "A's secrets after B's logout", assert_secrets_stored(&a_dir, "A"));
    pass(
        5,
        "A's store survived",
        &format!(
            "A's store {} survived B's logout; the secrets are still in the {}",
            a_dir.display(),
            secrets_storage_name()
        ),
    );
}

/// Phase 3 — a second restart: A is restored again, the message is read again,
/// and A is logged out — the cleanup: directory and Keychain entry gone, a
/// later restore fails cleanly.
async fn phase_3(env: &AcceptanceEnv) {
    let base = &env.base;
    let state = BackendState::default();

    // Step 1 — restore A again.
    let shared = must(1, "read the phase-1 state file", read_state_file(base, 3));
    let info_a = must(
        1,
        "restore A again",
        run_restore(&state, base, &shared.homeserver, &shared.a_user_id).await,
    );
    check(
        1,
        "restore A again",
        info_a.user_id == shared.a_user_id && info_a.device_id == shared.a_device_id,
        &format!(
            "A was restored as {} on device {} — phase 1 had {} on {}",
            info_a.user_id, info_a.device_id, shared.a_user_id, shared.a_device_id
        ),
    );
    pass(
        1,
        "restore A again",
        &format!("A was restored again in this new process as {} on device {}", info_a.user_id, info_a.device_id),
    );

    // Step 2 — the message is still readable.
    let found = must(
        2,
        "read the message again",
        wait_for_message(&state, &shared.room_id, &shared.event_id, &shared.message, Duration::from_secs(30))
            .await,
    );
    check(
        2,
        "read the message again",
        found.body.as_deref() == Some(shared.message.as_str()) && !found.utd,
        &format!(
            "the read-back is the plaintext message (body {:?}, utd {})",
            found.body, found.utd
        ),
    );
    pass(
        2,
        "read the message again",
        &format!("the message \"{}\" is still readable with utd false", shared.message),
    );

    // Step 3 — log A out: the directory and the secrets go away.
    let a_dir = must(3, "A's store directory", store_dir_at(base, &shared.homeserver, &shared.a_user_id));
    must(3, "logout A", run_logout(&state, LifecycleHooks::default()).await);
    check(
        3,
        "logout A",
        !a_dir.exists(),
        &format!("A's store {} is gone after the logout", a_dir.display()),
    );
    must(3, "A's secrets after the logout", assert_secrets_gone(&a_dir, "A"));
    pass(
        3,
        "logout A",
        &format!(
            "A logged out: the store {} and the {} entry are gone",
            a_dir.display(),
            secrets_storage_name()
        ),
    );

    // Step 4 — a later restore of A fails cleanly.
    let error = run_restore(&state, base, &shared.homeserver, &shared.a_user_id)
        .await
        .expect_err("the logged-out account has no saved session any more");
    check(
        4,
        "restore after logout fails cleanly",
        error.contains("no saved session"),
        &format!("the restore after the logout fails cleanly (got: {error})"),
    );
    pass(
        4,
        "restore after logout fails cleanly",
        &format!("a later restore of A fails cleanly ({error})"),
    );
}

/// The automated acceptance (docs/rust-backend.md, "Abnahme auf einem Mac —
/// automatisiert"): one phase per `cargo test` process — that is what makes
/// "the app restarts" a real restart. `DIDDY_ACCEPTANCE_PHASE` selects the
/// phase; the workflow `.github/workflows/backend-acceptance.yml` runs the
/// three phases against a real Synapse on a macOS runner.
#[tokio::test]
#[ignore = "needs a homeserver and the acceptance environment; run via .github/workflows/backend-acceptance.yml"]
async fn acceptance() {
    let env = env_config();
    println!(
        "ACCEPTANCE PHASE {}: homeserver {}, base {}, message text \"Abnahme {}\"",
        env.phase,
        env.homeserver,
        env.base.display(),
        env.sha
    );
    match env.phase {
        1 => phase_1(&env).await,
        2 => phase_2(&env).await,
        3 => phase_3(&env).await,
        other => panic!("DIDDY_ACCEPTANCE_PHASE must be 1, 2 or 3, got {other}"),
    }
}