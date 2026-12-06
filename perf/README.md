# Backend-Performance-Messungen

Findings zu `docs/rust-backend.md`. Alle Benchmarks simulieren denselben
Zwei-Partei-E2EE-Flow (Megolm): Schlüssel-Upload/-Query/-Claim,
Raumschlüssel-Teilen per To-Device, danach 2000× verschlüsseln und 2000×
entschlüsseln. Kein Server nötig.

Seit Stufe 1 gibt es drei Benchmarks, damit der Vergleich fair ist:

| Benchmark | Was er misst |
|---|---|
| `bench-wasm.mjs` | matrix-sdk-crypto-wasm 18.3.1 — die Krypto, die Diddy heute im WebView nutzt (`initRustCrypto`) |
| `matrix-crypto-bench/` | matrix-sdk-crypto 0.16.1 nativ (OlmMachine) — dieselbe Codebasis, wie sie das Rust-Backend (Stufe 1) nutzt |
| `vodo-bench/` | vodozemac 0.9 ohne SDK — untere Schranke (nur Megolm + Base64) |

Der frühere Vergleich (WASM-OlmMachine gegen nacktes Vodozemac) war unfair:
verschiedene Schichten. `matrix-crypto-bench` nutzt jetzt dieselbe
OlmMachine-Maschine und denselben serverlosen Ablauf wie `bench-wasm.mjs` —
nur nativ statt über WASM.

## Ergebnisse (dieselbe Maschine, Release-Builds)

Gemessen auf einem Linux-Rechner (Intel Xeon E5-2699 v3 @ 2.30GHz), jeweils
mehrere Läufe; angegeben sind die Spannen:

| | Verschlüsseln/Event | Entschlüsseln/Event | Krypto-Init |
|---|---|---|---|
| matrix-sdk-crypto-wasm 18.3.1 (heute, im WebView) | 0,178–0,211 ms | 0,750–0,961 ms | 28–40 ms |
| matrix-sdk-crypto 0.16.1 nativ (Rust-Backend) | 0,041–0,059 ms | 0,294–0,379 ms | 4 ms (+16–18 ms serverloses Setup) |
| vodozemac 0.9 nativ (untere Schranke) | 0,035–0,051 ms | 0,058–0,081 ms | — |

**Die native OlmMachine ist ~4× schneller verschlüsseln und ~2,5× schneller
entschlüsseln als die WASM-Builds** — und zwar ausserhalb des
WebView-Main-Threads, den WASM blockt. Gegenüber nacktem Vodozemac kostet
die SDK-Schicht beim Entschlüsseln noch etwas (Event-Deserialisierung,
Vertrauensprüfung); beim Verschlüsseln ist ihr Anteil klein. Alle drei
Benchmarks entschlüsseln 2000/2000 Events.

## Laufen

### WASM (matrix-sdk-crypto-wasm — was Diddy heute nutzt)

```sh
cd perf
npm install        # installiert @matrix-org/matrix-sdk-crypto-wasm (perf/package.json)
node bench-wasm.mjs
```

### Nativ: matrix-sdk-crypto (OlmMachine, wie das Rust-Backend)

```sh
cd perf/matrix-crypto-bench
cargo run --release
```

### Nativ: vodozemac (untere Schranke)

```sh
cd perf/vodo-bench
cargo run --release
```

Ein frischer Checkout braucht einmal Netzwerk für crates.io bzw. npm.

## Hinweise

- `matrix-crypto-bench` baut die nötigen Serverantworten (`/keys/upload`,
  `/keys/query`, `/keys/claim`) aus Bobs eigener Machine und teilt den
  Raumschlüssel als To-Device-Nachricht — derselbe Ablauf wie
  `bench-wasm.mjs`. Die Rotation ist auf «nie innerhalb von 2000 Nachrichten»
  gesetzt, damit beide Benchmarks dieselbe Anzahl Gruppensessions messen.
- `vodo-bench` nutzt einen einzelnen Gruppenschlüssel für alle 2000
  Nachrichten und misst bewusst nur die untere Schranke (Megolm + Base64),
  nicht den Backend-Pfad.
- Die WASM-Zahlen schwanken stärker (JIT-Anlauf); die nativen Läufe sind
  stabil.