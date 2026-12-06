# Backend-Performance-Messungen

Findings zu `docs/rust-backend.md`. Beide Benchmarks simulieren einen
Zwei-Partei-E2EE-Flow (Megolm): Schlüssel-Upload/-Query/-Claim,
Raumschlüssel-Teilen per To-Device, danach 2000× verschlüsseln und 2000×
entschlüsseln. Kein Server nötig.

## Nativ (vodozemac 0.9, Rust) — was ein Rust-Backend nutzen würde

```sh
cd vodo-bench
cargo run --release
```

Ergebnis (Linux, Release): `n=2000`, Verschlüsseln **0,088 ms/Event**,
Entschlüsseln **0,206 ms/Event**. Ein frischer Checkout braucht einmal
Netzwerk für crates.io.

## WASM (matrix-sdk-crypto-wasm 18.3) — was Diddy heute nutzt (`initRustCrypto`)

Braucht die node_modules des Frontends (lokal verlinken, der Symlink ist
gitignored):

```sh
ln -s ../cinny/node_modules node_modules   # nur falls noch nicht vorhanden
node bench-wasm.mjs
```

Ergebnis: Init **71 ms**, Verschlüsseln **0,428 ms/Event**, Entschlüsseln
**1,953 ms/Event** (2000/2000 entschlüsselt).

Der WASM-Bench baut die nötigen Serverantworten (`/keys/upload`,
`/keys/query`, `/keys/claim`) aus Bobs eigener Machine und teilt den
Raumschlüssel als To-Device-Nachricht — danach wird normal verschlüsselt und
entschlüsselt.