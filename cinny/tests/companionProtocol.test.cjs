// "Use iPhone as Camera & Mic": the computer's side of the messages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/app/plugins/call/companionProtocol.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod });
const plain = (v) => JSON.parse(JSON.stringify(v));

const waiting = {
  phase: 'waiting',
  requestId: 'r1',
  roomId: '!a:hs',
  wanted: { camera: true, microphone: true, screen: false },
};

test('the request carries room, computer and what to send', () => {
  assert.deepEqual(
    plain(mod.makeCompanionRequest('r1', '!a:hs', 'Gaming', 'DESK', { camera: true, microphone: false, screen: true })),
    { v: 1, request_id: 'r1', room_id: '!a:hs', room_name: 'Gaming', device_id: 'DESK', camera: true, microphone: false, screen: true, confirms_join: true }
  );
  assert.equal(
    plain(mod.makeCompanionRequest('r1', '!a:hs', 'Gaming', 'DESK', { camera: true, microphone: false, screen: false }, 1700000000000.4)).sent_at,
    1700000000000,
    'the phone can tell how old the request is'
  );
  assert.equal(mod.COMPANION_ANSWER_MS, 120000, 'iOS CompanionProtocol.answerSeconds matches');
  assert.deepEqual(plain(mod.makeCompanionControl('r1', { microphone: false })), { v: 1, request_id: 'r1', microphone: false });
});

test('the phone answer is read strictly', () => {
  assert.deepEqual(
    plain(mod.parseCompanionState({ v: 1, request_id: 'r1', device_id: 'PHONE', joined: true, camera: true, microphone: 'yes' })),
    { requestId: 'r1', deviceId: 'PHONE', joined: true, background: false, beats: false, awaitingConfirm: false, media: { camera: true, microphone: false, screen: false } }
  );
  assert.equal(mod.parseCompanionState({ v: 2, request_id: 'r1', device_id: 'P' }), undefined);
  assert.equal(mod.parseCompanionState({ v: 1, device_id: 'P' }), undefined);
  assert.equal(mod.parseCompanionState(null), undefined);
});

test('joining connects, leaving ends, declining says so', () => {
  const joined = mod.applyCompanionState(waiting, {
    requestId: 'r1', deviceId: 'PHONE', joined: true, media: { camera: true, microphone: true, screen: false },
  });
  assert.equal(joined.phase, 'connected');
  assert.equal(joined.phoneDeviceId, 'PHONE');
  const updated = mod.applyCompanionState(joined, {
    requestId: 'r1', deviceId: 'PHONE', joined: true, media: { camera: false, microphone: true, screen: false },
  });
  assert.equal(updated.phone.camera, false);
  // the iPhone left by itself: the computer says so instead of switching back silently
  const left = mod.applyCompanionState(joined, { requestId: 'r1', deviceId: 'PHONE', joined: false, media: {} });
  assert.equal(left.phase, 'ended');
  assert.equal(left.endReason, 'left');
  // nothing more comes in after that
  assert.equal(mod.applyCompanionState(left, { requestId: 'r1', deviceId: 'PHONE', joined: true, media: {} }), left);
  assert.equal(mod.applyCompanionState(waiting, { requestId: 'r1', deviceId: 'PHONE', joined: false, media: {} }).phase, 'declined');
});

test('answers to other requests or from a second phone change nothing', () => {
  assert.equal(mod.applyCompanionState(waiting, { requestId: 'old', deviceId: 'P', joined: true, media: {} }), waiting);
  const joined = mod.applyCompanionState(waiting, { requestId: 'r1', deviceId: 'PHONE', joined: true, media: {} });
  assert.equal(mod.applyCompanionState(joined, { requestId: 'r1', deviceId: 'IPAD', joined: false, media: {} }), joined);
  assert.equal(mod.applyCompanionState(mod.IDLE, { requestId: 'r1', deviceId: 'P', joined: true, media: {} }), mod.IDLE);
});

test('the phone in the background and a phone that went silent', () => {
  const waiting = { phase: 'waiting', requestId: 'r1', roomId: '!a:b', wanted: { camera: true, microphone: true, screen: false } };
  const media = { camera: true, microphone: true, screen: false };
  const bg = mod.applyCompanionState(waiting, { requestId: 'r1', deviceId: 'PHONE', joined: true, background: true, beats: true, media });
  assert.equal(bg.phoneBackground, true);
  const back = mod.applyCompanionState(bg, { requestId: 'r1', deviceId: 'PHONE', joined: true, background: false, beats: true, media });
  assert.equal(back.phoneBackground, false);
  // "still here" with nothing new keeps the same snapshot (no redraw every 20 s)
  assert.equal(mod.applyCompanionState(back, { requestId: 'r1', deviceId: 'PHONE', joined: true, background: false, media: { ...media } }), back);
  assert.equal(mod.parseCompanionState({ v: 1, request_id: 'r', device_id: 'P', joined: true, background: true }).background, true);

  const t = 1_000_000;
  assert.equal(mod.companionLost(back, t, t + mod.COMPANION_LOST_MS - 1), false);
  assert.equal(mod.companionLost(back, t, t + mod.COMPANION_LOST_MS + 1), true);
  // an older phone never says it is there: it is never called lost
  const old = mod.applyCompanionState(waiting, mod.parseCompanionState({ v: 1, request_id: 'r1', device_id: 'PHONE', joined: true, camera: true }));
  assert.equal(old.phase, 'connected');
  assert.equal(mod.companionLost(old, t, t + mod.COMPANION_LOST_MS * 10), false);
  // only a connected phone can get lost
  assert.equal(mod.companionLost(waiting, t, t + mod.COMPANION_LOST_MS * 2), false);
  // the phone says it is there clearly more often than it takes to call it lost
  assert.ok(mod.COMPANION_HEARTBEAT_MS * 3 <= mod.COMPANION_LOST_MS);
});

test('the phones to pick from: own other devices with keys, newest first', () => {
  const devices = [
    { device_id: 'DESK', display_name: 'Diddy macOS', last_seen_ts: 300 },
    { device_id: 'PIXEL', display_name: ' Diddy on Pixel 9 ', last_seen_ts: 200 },
    { device_id: 'IPHONE', display_name: 'Diddy iOS', last_seen_ts: 500 },
    { device_id: 'OLD', display_name: 'Element', last_seen_ts: 900 },
    { device_id: 'NONAME' },
  ];
  const found = plain(mod.companionCandidates(devices, 'DESK', ['DESK', 'PIXEL', 'IPHONE', 'NONAME']));
  assert.deepEqual(found.map((d) => d.deviceId), ['IPHONE', 'PIXEL', 'NONAME']);
  assert.equal(found[1].name, 'Diddy on Pixel 9');
  assert.equal(found[2].name, 'NONAME');
  assert.deepEqual(plain(mod.companionRecipients(found, 'PIXEL')), ['PIXEL']);
  assert.deepEqual(plain(mod.companionRecipients(found, '')), ['IPHONE', 'PIXEL', 'NONAME']);
  // a phone that is gone: ask all again
  assert.deepEqual(plain(mod.companionRecipients(found, 'GONE')), ['IPHONE', 'PIXEL', 'NONAME']);
});

test('a phone that joins too late, for an unknown request or as a second phone is told to leave', () => {
  const joinedState = (requestId, deviceId) => ({
    requestId, deviceId, joined: true, background: false, beats: true, media: { camera: true, microphone: true, screen: false },
  });
  // in time: connected, nothing to end
  const answer = joinedState('r1', 'PHONE');
  const connected = mod.applyCompanionState(waiting, answer);
  assert.equal(mod.companionAnswerNeedsEnd(connected, answer), false);
  // its heartbeat later: still fine
  assert.equal(mod.companionAnswerNeedsEnd(mod.applyCompanionState(connected, answer), answer), false);
  // the computer stopped waiting (timeout): the late "joined" gets an end
  const timedOut = { ...waiting, phase: 'timeout' };
  assert.equal(mod.applyCompanionState(timedOut, answer), timedOut, 'the late answer changes nothing');
  assert.equal(mod.companionAnswerNeedsEnd(mod.applyCompanionState(timedOut, answer), answer), true);
  // a request this computer does not know (another one runs, or none after a restart)
  assert.equal(mod.companionAnswerNeedsEnd(connected, joinedState('old', 'PHONE')), true);
  assert.equal(mod.companionAnswerNeedsEnd(mod.IDLE, answer), true);
  // a second phone that joined after the first one took it
  assert.equal(mod.companionAnswerNeedsEnd(connected, joinedState('r1', 'PHONE2')), true);
  // the computer ended it, the phone still says it is there
  assert.equal(mod.companionAnswerNeedsEnd({ ...connected, phase: 'ended', endReason: 'lost' }, answer), true);
  // "not joined" never needs an answer
  assert.equal(mod.companionAnswerNeedsEnd(timedOut, { ...answer, joined: false }), false);
});

// R4: the phone starts media only after this computer confirmed that it still waits.
test('a phone that joined and waits for the go-ahead is confirmed, only for the live request', () => {
  const state = (over = {}) =>
    mod.parseCompanionState({
      v: 1,
      request_id: 'r1',
      device_id: 'PHONE',
      joined: true,
      background: false,
      awaiting_confirm: true,
      ...over,
    });
  assert.equal(state().awaitingConfirm, true);
  assert.equal(
    state({ awaiting_confirm: undefined }).awaitingConfirm,
    false,
    'older phones do not ask'
  );
  const joined = state();
  const after = mod.applyCompanionState(waiting, joined);
  assert.equal(after.phase, 'connected');
  assert.equal(mod.companionJoinNeedsConfirm(after, joined), true, 'still waiting here: confirmed');
  assert.equal(mod.companionAnswerNeedsEnd(after, joined), false);
  // cancelled or timed out here first: no confirmation, the phone is told to leave instead
  for (const gone of [mod.IDLE, { ...waiting, phase: 'timeout' }]) {
    const next = mod.applyCompanionState(gone, joined);
    assert.equal(mod.companionJoinNeedsConfirm(next, joined), false);
    assert.equal(mod.companionAnswerNeedsEnd(next, joined), true);
  }
  // a second phone for the same request: not confirmed
  const second = state({ device_id: 'PAD' });
  const withSecond = mod.applyCompanionState(after, second);
  assert.equal(mod.companionJoinNeedsConfirm(withSecond, second), false);
  // a heartbeat without the question is not answered
  const beat = state({ awaiting_confirm: false });
  assert.equal(mod.companionJoinNeedsConfirm(mod.applyCompanionState(after, beat), beat), false);
  assert.deepEqual(plain(mod.makeCompanionControl('r1', { confirmed: true })), {
    v: 1,
    request_id: 'r1',
    confirmed: true,
  });
});

test('a request called off or timed out while waiting tells every asked device to end', () => {
  assert.equal(mod.companionRequestNeedsEnd('waiting', 'idle'), true, 'cancelled');
  assert.equal(mod.companionRequestNeedsEnd('waiting', 'timeout'), true, 'timed out');
  assert.equal(
    mod.companionRequestNeedsEnd('connected', 'idle'),
    false,
    'connected: the phone itself is told'
  );
  assert.equal(mod.companionRequestNeedsEnd('declined', 'idle'), false);
  assert.deepEqual(plain(mod.makeCompanionControl('r1', { end: true })), {
    v: 1,
    request_id: 'r1',
    end: true,
  });
});
