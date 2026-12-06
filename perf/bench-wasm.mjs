// Misst die Krypto-Leistung von matrix-sdk-crypto-wasm (Vodozemac via WASM),
// wie Diddy sie heute über matrix-js-sdk initRustCrypto() nutzt.
//
// Zwei Machines (Alice/Bob) ohne Server: die nötigen Serverantworten
// (/keys/upload, /keys/query, /keys/claim) werden aus Bobs eigener
// Machine gebaut, damit Alice Bobs Geräte und One-Time-Keys "kennt".
// Danach: Raumschlüssel per To-Device teilen, N Nachrichten verschlüsseln
// und wieder entschlüsseln.
import {
  OlmMachine,
  EncryptionSettings,
  DecryptionSettings,
  TrustRequirement,
  DeviceLists,
  UserId,
  DeviceId,
  RoomId,
  RequestType,
} from '@matrix-org/matrix-sdk-crypto-wasm';

const N = 2000;
const roomId = new RoomId('!bench:example.com');
const aliceId = new UserId('@alice:example.com');
const bobId = new UserId('@bob:example.com');
const aliceDevice = new DeviceId('ALICEDEV');
const bobDevice = new DeviceId('BOBDEV');

const t0 = performance.now();
const alice = await OlmMachine.initialize(aliceId.clone(), aliceDevice);
const bob = await OlmMachine.initialize(bobId.clone(), bobDevice);
const initMs = performance.now() - t0;

// --- Server simulieren: Bobs Geräte-/One-Time-Keys aus seiner Machine holen.
// Ein leerer Sync mit One-Time-Key-Zählung lässt Bob neue Keys erzeugen.
await bob.receiveSyncChanges('[]', new DeviceLists(), new Map([['BOBDEV', 1]]));
const bobRequests = await bob.outgoingRequests();
const upload = bobRequests.find((r) => r.constructor.name === 'KeysUploadRequest');
if (!upload) {
  console.error('KeysUploadRequest fehlt. Anfragen:', bobRequests.map((r) => r.constructor.name));
  process.exit(1);
}
const uploadBody = JSON.parse(upload.body);

// --- Alice kennt Bobs Geräte jetzt über eine erfundene /keys/query-Antwort.
// (Upload-Body ist flach; /keys/query erwartet {user_id: {device_id: {...}}}.)
await alice.receiveSyncChanges('[]', new DeviceLists(), new Map([['ALICEDEV', 1]]));
const aliceUpload = (await alice.outgoingRequests()).find(
  (r) => r.constructor.name === 'KeysUploadRequest',
);
const aliceBody = JSON.parse(aliceUpload.body);

const queryRequest = alice.queryKeysForUsers([bobId.clone()]);
await alice.markRequestAsSent(
  queryRequest.id,
  RequestType.KeysQuery,
  JSON.stringify({
    device_keys: {
      '@bob:example.com': { BOBDEV: uploadBody.device_keys },
    },
  }),
);

// --- Umgekehrt: Bob kennt Alices Geräte (damit er deren Signatur prüfen kann).
const reverseQuery = bob.queryKeysForUsers([aliceId.clone()]);
await bob.markRequestAsSent(
  reverseQuery.id,
  RequestType.KeysQuery,
  JSON.stringify({
    device_keys: {
      '@alice:example.com': { ALICEDEV: aliceBody.device_keys },
    },
  }),
);

// --- Alice claimt Bobs One-Time-Key über eine erfundene /keys/claim-Antwort.
const claimRequest = await alice.getMissingSessions([bobId.clone()]);
if (claimRequest) {
  await alice.markRequestAsSent(
    claimRequest.id,
    RequestType.KeysClaim,
    JSON.stringify({
      one_time_keys: {
        '@bob:example.com': { BOBDEV: uploadBody.one_time_keys },
      },
    }),
  );
}

// --- Raumschlüssel von Alice an Bob teilen (wie ein echtes To-Device-Paket).
// ToDeviceRequest.body ist der /sendToDevice-Payload; receiveSyncChanges
// erwartet ein Array von Sync-Format-Events ({type, sender, content}).
const encSettings = new EncryptionSettings();
encSettings.rotationPeriod = 86_400_000_000n; // 1 Tag in Mikrosekunden
encSettings.rotationPeriodMessages = 100_000n;
const requests = await alice.shareRoomKey(roomId, [bobId.clone()], encSettings);
if (requests.length === 0) {
  console.error('shareRoomKey ergab 0 Anfragen — Schlüsselverteilung fehlgeschlagen.');
  process.exit(1);
}
const toDeviceEvents = [];
for (const request of requests) {
  const payload = JSON.parse(request.body);
  for (const perUser of Object.values(payload.messages ?? {})) {
    for (const [deviceId, content] of Object.entries(perUser)) {
      // Sync-Format: {type, sender, content} — receiveSyncChanges erwartet das.
      toDeviceEvents.push({
        type: request.event_type,
        sender: aliceId.toString(),
        content,
      });
    }
  }
}
const processed = await bob.receiveSyncChanges(
  JSON.stringify(toDeviceEvents),
  new DeviceLists(),
  new Map(),
);
const keyArrived = processed.some((p) => (p.rawEvent ?? '').includes('m.room_key'));
if (!keyArrived) {
  console.error('Bob hat keinen Raumschlüssel erhalten:', processed.map((p) => p.type));
  process.exit(1);
}

// --- Messen.
const decSettings = new DecryptionSettings(TrustRequirement.Untrusted);

const contents = [];
for (let i = 0; i < N; i++) {
  contents.push(
    JSON.stringify({
      msgtype: 'm.text',
      body: `Hallo Welt Nummer ${i} — etwas Text für eine realistische Nachrichtengröße`,
    }),
  );
}

const encrypted = [];
let encTotal = 0;
for (let i = 0; i < N; i++) {
  const t = performance.now();
  const ev = await alice.encryptRoomEvent(roomId, 'm.room.message', contents[i]);
  encTotal += performance.now() - t;
  // decryptRoomEvent erwartet das vollständige Event wie im Sync (mit sender/
  // event_id/origin_server_ts), nicht nur den m.room.encrypted-Content.
  encrypted.push(
    JSON.stringify({
      type: 'm.room.encrypted',
      sender: '@alice:example.com',
      event_id: `$bench${i}:example.com`,
      origin_server_ts: 1700000000000 + i,
      content: JSON.parse(ev),
    }),
  );
}

let decTotal = 0;
let ok = 0;
let firstError = null;
for (const ev of encrypted) {
  const t = performance.now();
  try {
    const res = await bob.decryptRoomEvent(ev, roomId, decSettings);
    decTotal += performance.now() - t;
    if (res.event) ok++;
  } catch (e) {
    if (!firstError) {
      firstError = { code: e.code, description: e.description ?? String(e) };
    }
  }
}
if (firstError) console.error('Erster Entschlüsselungsfehler:', JSON.stringify(firstError));

console.log(
  JSON.stringify(
    {
      n: N,
      initMs: +initMs.toFixed(1),
      encTotalMs: +encTotal.toFixed(1),
      encMsPerEvent: +(encTotal / N).toFixed(3),
      decTotalMs: +decTotal.toFixed(1),
      decMsPerEvent: +(decTotal / N).toFixed(3),
      decryptedOk: ok,
    },
    null,
    2,
  ),
);