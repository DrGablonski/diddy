// Nativer Krypto-Durchsatz von matrix-sdk-crypto (OlmMachine) — das, was
// matrix-rust-sdk in Stufe 1 wirklich nutzt. Gleicher Zwei-Geräte-Flow ohne
// Server wie perf/bench-wasm.mjs: die nötigen Serverantworten (/keys/upload,
// /keys/query, /keys/claim) werden aus Bobs eigener Machine gebaut, damit
// Alice Bobs Geräte und One-Time-Keys "kennt". Danach: Raumschlüssel per
// To-Device teilen, N Nachrichten verschlüsseln und wieder entschlüsseln.
//
// Lauf:  cd perf/matrix-crypto-bench && cargo run --release
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use matrix_sdk_crypto::{
    types::events::room::encrypted::EncryptedEvent, types::requests::AnyOutgoingRequest,
    DecryptionSettings, EncryptionSettings, EncryptionSyncChanges, OlmMachine, TrustRequirement,
};
use ruma::{
    api::{
        client::{
            keys::{
                claim_keys::v3::Response as KeysClaimResponse,
                get_keys::v3::Response as KeysQueryResponse,
            },
            sync::sync_events::DeviceLists,
        },
        IncomingResponse,
    },
    device_id, room_id, user_id,
    encryption::{DeviceKeys, OneTimeKey},
    events::{room::message::RoomMessageEventContent, AnyToDeviceEvent},
    serde::Raw,
    OwnedOneTimeKeyId, OneTimeKeyAlgorithm, UInt,
};

const N: usize = 2000;

/// Holt Bobs frisch erzeugte Geräte- und One-Time-Keys aus der Machine, wie
/// ein /keys/upload sie dem Server melden würde.
async fn uploaded_keys(
    machine: &OlmMachine,
) -> (Raw<DeviceKeys>, BTreeMap<OwnedOneTimeKeyId, Raw<OneTimeKey>>) {
    for request in machine.outgoing_requests().await.expect("outgoing requests") {
        if let AnyOutgoingRequest::KeysUpload(upload) = request.request() {
            return (
                upload.device_keys.clone().expect("Geräte-Keys hochgeladen"),
                upload.one_time_keys.clone(),
            );
        }
    }
    panic!("KeysUploadRequest fehlt");
}

/// Ein leerer Sync mit One-Time-Key-Zählung (und ohne Geräteänderungen), wie
/// ihn ein Server nach dem Anmelden liefert.
fn empty_sync<'a>(
    counts: &'a BTreeMap<OneTimeKeyAlgorithm, UInt>,
    devices: &'a DeviceLists,
) -> EncryptionSyncChanges<'a> {
    EncryptionSyncChanges {
        to_device_events: Vec::new(),
        changed_devices: devices,
        one_time_keys_counts: counts,
        unused_fallback_keys: None,
        next_batch_token: None,
    }
}

/// Baut eine Server-Antwort aus JSON. Die Antwort-Typen der Client-API sind
/// `#[non_exhaustive]` und haben kein `Deserialize`; geparst werden sie über
/// `IncomingResponse` (was der HTTP-Client auch tut).
fn response_from_json<T>(json: serde_json::Value) -> T
where
    T: IncomingResponse,
{
    let body = serde_json::to_vec(&json).expect("Antwort-JSON");
    let http = ruma::exports::http::Response::builder()
        .status(200u16)
        .body(body)
        .expect("HTTP-Antwort");
    T::try_from_http_response(http).expect("Server-Antwort parsen")
}

#[tokio::main]
async fn main() {
    let alice_id = user_id!("@alice:example.com");
    let bob_id = user_id!("@bob:example.com");
    let alice_device = device_id!("ALICEDEV");
    let bob_device = device_id!("BOBDEV");
    let room = room_id!("!bench:example.com");

    let t0 = Instant::now();
    let alice = OlmMachine::new(alice_id, alice_device).await;
    let bob = OlmMachine::new(bob_id, bob_device).await;
    let init = t0.elapsed();

    let dec_settings =
        DecryptionSettings { sender_device_trust_requirement: TrustRequirement::Untrusted };

    // --- Server simulieren: Bobs Geräte-/One-Time-Keys aus seiner Machine holen.
    // Ein leerer Sync mit One-Time-Key-Zählung lässt Bob neue Keys erzeugen.
    let setup_t = Instant::now();
    let key_counts: BTreeMap<OneTimeKeyAlgorithm, UInt> =
        BTreeMap::from([(OneTimeKeyAlgorithm::SignedCurve25519, 1u8.into())]);
    let no_devices = DeviceLists::default();

    bob.receive_sync_changes(empty_sync(&key_counts, &no_devices), &dec_settings)
        .await
        .expect("Bobs Sync");
    let (bob_device_keys, bob_one_time_keys) = uploaded_keys(&bob).await;

    // --- Alice kennt Bobs Geräte jetzt über eine erfundene /keys/query-Antwort.
    alice
        .receive_sync_changes(empty_sync(&key_counts, &no_devices), &dec_settings)
        .await
        .expect("Alices Sync");
    let (alice_device_keys, _) = uploaded_keys(&alice).await;

    // Die Antworten werden wie am Server aus JSON gebaut (dieselbe Form wie
    // im WASM-Bench).
    let (query_id, _) = alice.query_keys_for_users([bob_id]);
    let query_response: KeysQueryResponse = response_from_json(serde_json::json!({
        "device_keys": {
            "@bob:example.com": {
                "BOBDEV": serde_json::to_value(&bob_device_keys).expect("Bob Geräte-Keys"),
            },
        },
    }));
    alice.mark_request_as_sent(&query_id, &query_response).await.expect("Alices Geräte-Query");

    // --- Umgekehrt: Bob kennt Alices Geräte (damit er deren Signatur prüfen kann).
    let (reverse_query_id, _) = bob.query_keys_for_users([alice_id]);
    let reverse_response: KeysQueryResponse = response_from_json(serde_json::json!({
        "device_keys": {
            "@alice:example.com": {
                "ALICEDEV": serde_json::to_value(&alice_device_keys).expect("Alice Geräte-Keys"),
            },
        },
    }));
    bob.mark_request_as_sent(&reverse_query_id, &reverse_response).await.expect("Bobs Geräte-Query");

    // --- Alice claimt Bobs One-Time-Key über eine erfundene /keys/claim-Antwort.
    let Some((claim_id, _)) =
        alice.get_missing_sessions([bob_id].into_iter()).await.expect("fehlende Sessions")
    else {
        panic!("Alice braucht eine Olm-Session zu Bob");
    };
    let claim_response: KeysClaimResponse = response_from_json(serde_json::json!({
        "one_time_keys": {
            "@bob:example.com": {
                "BOBDEV": serde_json::to_value(&bob_one_time_keys).expect("Bobs One-Time-Keys"),
            },
        },
    }));
    alice.mark_request_as_sent(&claim_id, &claim_response).await.expect("Alices Claim");

    // --- Raumschlüssel von Alice an Bob teilen (wie ein echtes To-Device-Paket).
    // Rotation wie im WASM-Bench: innerhalb von N Nachrichten rotiert nie.
    let enc_settings = EncryptionSettings {
        rotation_period: Duration::from_secs(86_400),
        rotation_period_msgs: 100_000,
        ..Default::default()
    };
    let requests = alice
        .share_room_key(room, [bob_id].into_iter(), enc_settings)
        .await
        .expect("Raumschlüssel teilen");
    let mut to_device_events: Vec<Raw<AnyToDeviceEvent>> = Vec::new();
    for request in &requests {
        let request = request.as_ref();
        for devices in request.messages.values() {
            for content in devices.values() {
                // Sync-Format: {type, sender, content} — receive_sync_changes
                // erwartet das.
                let event = serde_json::json!({
                    "type": request.event_type.to_string(),
                    "sender": alice_id.as_str(),
                    "content": serde_json::from_str::<serde_json::Value>(content.json().get())
                        .expect("To-Device-Inhalt"),
                });
                to_device_events.push(
                    serde_json::from_value(event).expect("To-Device-Ereignis"),
                );
            }
        }
    }
    let (processed, room_keys) = bob
        .receive_sync_changes(
            EncryptionSyncChanges {
                to_device_events,
                changed_devices: &DeviceLists::default(),
                one_time_keys_counts: &BTreeMap::new(),
                unused_fallback_keys: None,
                next_batch_token: None,
            },
            &dec_settings,
        )
        .await
        .expect("Bobs Schlüsselempfang");
    let key_arrived =
        processed.iter().any(|p| p.to_raw().json().get().contains("m.room_key"));
    if !key_arrived || room_keys.is_empty() {
        eprintln!(
            "Bob hat keinen Raumschlüssel erhalten: {:?}",
            processed.iter().map(|p| p.to_raw().json().get().to_string()).collect::<Vec<_>>()
        );
        std::process::exit(1);
    }
    let setup = setup_t.elapsed();

    // --- Messen.
    let contents: Vec<String> = (0..N)
        .map(|i| {
            format!("Hallo Welt Nummer {i} — etwas Text für eine realistische Nachrichtengröße")
        })
        .collect();

    let mut encrypted: Vec<Raw<EncryptedEvent>> = Vec::with_capacity(N);
    let mut enc_total = Duration::ZERO;
    for (i, body) in contents.iter().enumerate() {
        let t = Instant::now();
        let ev = alice
            .encrypt_room_event(room, RoomMessageEventContent::text_plain(body))
            .await
            .expect("Verschlüsselung");
        enc_total += t.elapsed();
        // decrypt_room_event erwartet das vollständige Event wie im Sync (mit
        // sender/event_id/origin_server_ts), nicht nur den m.room.encrypted-Content.
        let event = serde_json::json!({
            "type": "m.room.encrypted",
            "sender": alice_id.as_str(),
            "event_id": format!("$bench{i}:example.com"),
            "origin_server_ts": 1_700_000_000_000u64 + i as u64,
            "content": serde_json::from_str::<serde_json::Value>(ev.json().get())
                .expect("Verschlüsselungs-Inhalt"),
        });
        encrypted.push(serde_json::from_value(event).expect("Verschlüsselungs-Ereignis"));
    }

    let mut dec_total = Duration::ZERO;
    let mut ok = 0usize;
    let mut first_error: Option<String> = None;
    for ev in &encrypted {
        let t = Instant::now();
        match bob.decrypt_room_event(ev, room, &dec_settings).await {
            Ok(_) => {
                dec_total += t.elapsed();
                ok += 1;
            }
            Err(e) => {
                if first_error.is_none() {
                    first_error = Some(e.to_string());
                }
            }
        }
    }
    if let Some(e) = &first_error {
        eprintln!("Erster Entschlüsselungsfehler: {e}");
    }

    let ms = |d: Duration| (d.as_secs_f64() * 1e3 * 10.0).round() / 10.0;
    let per_event = |total: Duration| (total.as_secs_f64() * 1e3 / N as f64 * 1000.0).round() / 1000.0;
    println!(
        "{}",
        serde_json::json!({
            "n": N,
            "initMs": ms(init),
            "setupMs": ms(setup),
            "encTotalMs": ms(enc_total),
            "encMsPerEvent": per_event(enc_total),
            "decTotalMs": ms(dec_total),
            "decMsPerEvent": per_event(dec_total),
            "decryptedOk": ok,
            "keyDelivered": key_arrived,
            "roomKeysReceived": room_keys.len(),
        })
    );
}