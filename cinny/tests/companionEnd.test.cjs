// "Use iPhone as Camera & Mic": the computer ends a request before it sends `end` (Q2). A phone's
// "joined, waiting" that arrives while the `end` is still being encrypted must never be confirmed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const dir = path.join(__dirname, '../src/app/plugins/call');
const transpile = (file) =>
  ts.transpileModule(fs.readFileSync(path.join(dir, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;

const load = () => {
  const protocol = {};
  vm.runInNewContext(transpile('companionProtocol.ts'), { exports: protocol });
  const companion = {};
  const modules = {
    react: { useSyncExternalStore: () => undefined },
    '../diagnostics': { diag: () => undefined },
    './companionProtocol': protocol,
  };
  vm.runInNewContext(transpile('companion.ts'), {
    exports: companion,
    require: (name) => {
      if (!(name in modules)) throw new Error(`unexpected import ${name}`);
      return modules[name];
    },
    window: { setTimeout, clearTimeout, setInterval, clearInterval },
    crypto: { randomUUID: () => 'req-1' },
    Date,
  });
  return companion;
};

/** A client whose encryption is slow: every send waits until `release()`. */
const slowClient = () => {
  const sent = [];
  const waiting = [];
  const mx = {
    getSafeUserId: () => '@me:hs',
    getDeviceId: () => 'DESK',
    getCrypto: () => ({
      getUserDeviceInfo: async () => new Map([['@me:hs', new Map([['DESK', {}], ['PHONE', {}]])]]),
      encryptToDeviceMessages: (type, recipients, payload) =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ type, recipients, payload }));
        }),
    }),
    queueToDevice: async (batch) => {
      sent.push({ type: batch.type, to: batch.recipients.map((r) => r.deviceId), ...batch.payload });
    },
  };
  const release = async () => {
    while (waiting.length) waiting.shift()();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { mx, sent, release };
};

const phoneSays = (over = {}) => ({
  message: {
    type: 'app.diddy.call.companion.state',
    sender: '@me:hs',
    content: { v: 1, request_id: 'req-1', device_id: 'PHONE', joined: true, background: false, awaiting_confirm: true, ...over },
  },
  encryptionInfo: { sender: '@me:hs' },
});

test('a heartbeat while "Disconnect" is still sending its end is answered with end, never confirmed', async () => {
  const companion = load();
  const { mx, sent, release } = slowClient();
  const asking = companion.requestCompanion(mx, '!r:hs', 'Room', { camera: true, microphone: true, screen: false });
  await new Promise((r) => setTimeout(r, 0));
  await release();
  await asking;
  // the phone joined and waits; the first confirmation is (as far as the phone knows) lost
  companion.receiveCompanionMessage(mx, phoneSays());
  assert.equal(companion.getCompanion().phase, 'connected');
  await release();
  assert.equal(sent.filter((m) => m.confirmed).length, 1);
  // Disconnect: the end is still being encrypted when the next heartbeat arrives
  const ending = companion.endCompanion(mx);
  assert.equal(companion.getCompanion().phase, 'idle', 'ended at once, before anything is sent');
  companion.receiveCompanionMessage(mx, phoneSays());
  await release();
  await ending;
  assert.equal(sent.filter((m) => m.confirmed).length, 1, 'no second confirmation after Disconnect');
  assert.ok(sent.filter((m) => m.end && m.to.includes('PHONE')).length >= 1, 'the phone is told to end');
});

test('cancelling while waiting tells every asked device to end, and a late join is not confirmed', async () => {
  const companion = load();
  const { mx, sent, release } = slowClient();
  const asking = companion.requestCompanion(mx, '!r:hs', 'Room', { camera: false, microphone: true, screen: false });
  await new Promise((r) => setTimeout(r, 0));
  await release();
  await asking;
  const ending = companion.endCompanion(mx);
  companion.receiveCompanionMessage(mx, phoneSays());
  await release();
  await ending;
  assert.equal(sent.filter((m) => m.confirmed).length, 0);
  assert.ok(sent.some((m) => m.end && m.to.includes('PHONE')));
});

// Q10: cancelled while the request is still being encrypted: the request must not go out after
// its end (the phones would show a question that was called off).
test('a request cancelled during its encryption is never sent', async () => {
  const companion = load();
  const { mx, sent, release } = slowClient();
  const asking = companion.requestCompanion(mx, '!r:hs', 'Room', { camera: true, microphone: false, screen: false });
  await new Promise((r) => setTimeout(r, 0)); // device list read, request now encrypting
  const ending = companion.endCompanion(mx);
  await release();
  await asking;
  await ending;
  assert.equal(sent.filter((m) => m.type === 'app.diddy.call.companion.request').length, 0, 'the request is not sent');
  assert.ok(sent.some((m) => m.end && m.to.includes('PHONE')), 'the end still goes out');
});
