// Nativer Vodozemac-Durchsatz (das, was matrix-rust-sdk in Stufe 1 nutzt):
// gleiche Arbeit wie bench-wasm.mjs — Raumschlüssel erzeugen, N Nachrichten
// verschlüsseln und entschlüsseln, inklusive Base64-Verarbeitung.
use std::time::Instant;
use vodozemac::megolm::{GroupSession, InboundGroupSession, MegolmMessage, SessionConfig, SessionKey};

fn main() {
    let n = 2000usize;
    let plaintexts: Vec<String> = (0..n)
        .map(|i| {
            format!(
                r#"{{"msgtype":"m.text","body":"Hallo Welt Nummer {i} — etwas Text für eine realistische Nachrichtengröße"}}"#
            )
        })
        .collect();

    // Raumschlüssel erzeugen (wie beim share_room_key).
    let mut outbound = GroupSession::new(SessionConfig::default());
    let session_key_b64 = outbound.session_key().to_base64();

    // Verschlüsseln + Wire-Format (Base64), wie encryptRoomEvent.
    let mut encrypted_b64: Vec<String> = Vec::with_capacity(n);
    let t = Instant::now();
    for p in &plaintexts {
        let msg = outbound.encrypt(p.as_bytes());
        encrypted_b64.push(msg.to_base64());
    }
    let enc = t.elapsed();

    // Entschlüsseln wie decryptRoomEvent: Wire-Format dekodieren + Entschlüsseln.
    let session_key = SessionKey::from_base64(&session_key_b64).expect("session key");
    let mut inbound = InboundGroupSession::new(&session_key, SessionConfig::default());

    let mut messages: Vec<MegolmMessage> = Vec::with_capacity(n);
    let t = Instant::now();
    for b in &encrypted_b64 {
        messages.push(MegolmMessage::from_base64(b).expect("decode"));
    }
    let parse = t.elapsed();

    let t = Instant::now();
    let mut bytes = 0usize;
    for m in &messages {
        let dec = inbound.decrypt(m).expect("decrypt");
        bytes += dec.plaintext.len();
    }
    let dec = t.elapsed();

    let ms = |d: std::time::Duration| d.as_secs_f64() * 1e3;
    println!(
        "n={n} enc_total_ms={:.1} enc_ms_per_event={:.4} parse_total_ms={:.1} parse_ms_per_event={:.4} dec_total_ms={:.1} dec_ms_per_event={:.4} decrypt_plus_parse_ms_per_event={:.4} bytes={bytes}",
        ms(enc),
        ms(enc) / n as f64,
        ms(parse),
        ms(parse) / n as f64,
        ms(dec),
        ms(dec) / n as f64,
        (ms(dec) + ms(parse)) / n as f64,
    );
}