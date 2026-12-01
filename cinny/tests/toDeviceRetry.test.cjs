const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/call/toDeviceRetry.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod });
const {
  createToDeviceRetry,
  createMembershipHistory,
  createEndedKeyHold,
  callKeySlot,
  isCallKeyForOtherRoom,
  TO_DEVICE_RETRY_DELAYS_MS,
} = mod;

const ROOM = '!call:x';
const session = { application: 'm.call', call_id: '', scope: 'm.room' };
const key = (sender, device, index, k = 'k', room = ROOM, memberId = 'uuid') => ({
  type: 'io.element.call.encryption_keys',
  sender,
  content: {
    room_id: room,
    session,
    member:
      memberId === undefined
        ? { claimed_device_id: device }
        : { claimed_device_id: device, id: memberId },
    keys: { index, key: k },
  },
});

/**
 * CallEmbed.handToPage in small: `begin` right before the hand-over, the page keeps the last key
 * it got per slot (Element Call stamps keys with their arrival time), answers come later.
 */
const harness = (retry) => {
  const page = new Map();
  const pending = [];
  const handToPage = (entry) => {
    if (!retry.begin(entry)) return Promise.resolve('refused');
    const { message } = entry;
    page.set(callKeySlot(message), message.content.keys.key);
    return new Promise((resolve) => {
      pending.push({ entry, resolve });
    });
  };
  const answer = (ok) => {
    const { entry, resolve } = pending.shift();
    if (ok) retry.delivered(entry);
    else retry.failed(entry, 0);
    resolve(ok ? 'delivered' : 'failed');
  };
  return { page, pending, handToPage, answer };
};

test('a call key is identified by room, session, sender, device and key index', () => {
  assert.equal(callKeySlot(key('@a:x', 'D', 3)), callKeySlot(key('@a:x', 'D', 3, 'other')));
  assert.notEqual(callKeySlot(key('@a:x', 'D', 3)), callKeySlot(key('@a:x', 'D', 4)));
  assert.notEqual(callKeySlot(key('@a:x', 'D', 3)), callKeySlot(key('@b:x', 'D', 3)));
  assert.notEqual(callKeySlot(key('@a:x', 'D', 3)), callKeySlot(key('@a:x', 'D', 3, 'k', '!old:x')));
  const otherSession = key('@a:x', 'D', 3);
  otherSession.content = { ...otherSession.content, session: { ...session, call_id: 'other' } };
  assert.notEqual(callKeySlot(key('@a:x', 'D', 3)), callKeySlot(otherSession));
  assert.equal(callKeySlot({ type: 'm.other', sender: '@a:x', content: {} }), undefined);
  assert.equal(
    callKeySlot({ type: 'io.element.call.encryption_keys', sender: '@a:x', content: {} }),
    undefined
  );
});

test('an unacknowledged key is tried again with growing delays, then given up', () => {
  const retry = createToDeviceRetry(callKeySlot, [2000, 5000, 10000]);
  let entry = retry.track(key('@a:x', 'D', 0));
  assert.equal(retry.begin(entry), true);
  assert.equal(retry.failed(entry, 0), 'retry');
  assert.equal(retry.nextDueAt(), 2000);
  assert.deepEqual([...retry.takeDue(1999)], [], 'not before it is due');
  [entry] = retry.takeDue(2000);
  assert.equal(entry.attempts, 1);
  assert.equal(retry.size(), 0, 'taken out while it is being handed over');
  assert.equal(retry.failed(entry, 2000), 'retry');
  assert.equal(retry.nextDueAt(), 7000);
  [entry] = retry.takeDue(7000);
  assert.equal(retry.failed(entry, 7000), 'retry');
  assert.equal(retry.nextDueAt(), 17000);
  [entry] = retry.takeDue(17000);
  assert.equal(retry.failed(entry, 17000), 'exhausted', 'bounded: given up after the last delay');
  assert.equal(retry.size(), 0);
  assert.equal(retry.nextDueAt(), undefined);
});

test('the page becoming ready hands everything over at once, in order', () => {
  const retry = createToDeviceRetry(callKeySlot);
  const a = retry.track(key('@a:x', 'A', 0));
  const b = retry.track(key('@b:x', 'B', 0));
  retry.failed(b, 0);
  retry.failed(a, 1000);
  const all = retry.takeAll();
  assert.deepEqual([...all.map((e) => e.message.sender)], ['@a:x', '@b:x'], 'oldest first');
  assert.equal(retry.size(), 0);
});

test('an older key never overtakes a newer one in the same slot', () => {
  const retry = createToDeviceRetry(callKeySlot);
  const old = retry.track(key('@a:x', 'A', 0, 'old'));
  retry.failed(old, 0);
  const newer = retry.track(key('@a:x', 'A', 0, 'new'));
  assert.equal(retry.size(), 0, 'the newer key replaces the waiting one');
  retry.delivered(newer);
  assert.equal(retry.failed(old, 10), 'replaced', 'a late failure of the old key is not retried');
  assert.equal(retry.size(), 0);
  const other = retry.track(key('@a:x', 'A', 1));
  retry.failed(other, 0);
  retry.track(key('@a:x', 'A', 2));
  assert.equal(retry.size(), 1, 'another slot of the same device stays');
});

// S3: a batch is taken out of the queue and handed over one by one, awaiting each answer. A new
// key for a slot of that batch arrives meanwhile and goes straight to the page; the old one of
// the batch must not follow it.
test('a retry batch taken earlier never hands over a key a newer one replaced', async () => {
  const retry = createToDeviceRetry(callKeySlot);
  const h = harness(retry);
  const a = retry.track(key('@a:x', 'A', 0, 'a'));
  const bOld = retry.track(key('@b:x', 'B', 0, 'b-old'));
  retry.failed(a, 0);
  retry.failed(bOld, 0);
  const batch = retry.takeAll();
  assert.equal(batch.length, 2);
  // the batch, as CallEmbed.retryToDevice runs it: one after the other
  const done = batch.reduce(
    (previous, entry) => previous.then(() => h.handToPage(entry)),
    Promise.resolve()
  );
  await Promise.resolve();
  assert.equal(h.pending.length, 1, 'a is with the page, b-old waits behind it');
  // the new key of b's slot arrives directly
  const bNew = retry.track(key('@b:x', 'B', 0, 'b-new'));
  h.handToPage(bNew);
  assert.equal(h.page.get(callKeySlot(bNew.message)), 'b-new');
  h.answer(true); // a
  h.answer(true); // b-new
  const last = await done;
  assert.equal(last, 'refused', 'b-old is refused right before the hand-over');
  assert.equal(h.page.get(callKeySlot(bNew.message)), 'b-new', 'the page keeps the new key');
  assert.equal(h.pending.length, 0);
  assert.equal(retry.slots(), 0, 'nothing left to remember');
});

test('a key failing while its successor is with the page is not retried', () => {
  const retry = createToDeviceRetry(callKeySlot);
  const old = retry.track(key('@a:x', 'A', 0, 'old'));
  assert.equal(retry.begin(old), true);
  const newer = retry.track(key('@a:x', 'A', 0, 'new'));
  assert.equal(retry.begin(newer), true);
  assert.equal(retry.failed(old, 0), 'replaced');
  assert.equal(retry.size(), 0);
  retry.delivered(newer);
  assert.equal(retry.slots(), 0);
});

// S4: a late key of the previous call (same device and index) must not take the place of a
// valid key waiting for another try.
test('a key of another room is not queued and never replaces a key of this room', () => {
  assert.equal(isCallKeyForOtherRoom(key('@a:x', 'A', 0, 'k', '!old:x'), ROOM), true);
  assert.equal(isCallKeyForOtherRoom(key('@a:x', 'A', 0), ROOM), false);
  const noRoom = key('@a:x', 'A', 0);
  noRoom.content = { ...noRoom.content, room_id: undefined };
  assert.equal(isCallKeyForOtherRoom(noRoom, ROOM), true, 'without a room it is not ours either');
  assert.equal(isCallKeyForOtherRoom({ type: 'm.other', content: {} }, ROOM), false);

  const retry = createToDeviceRetry(callKeySlot);
  const valid = retry.track(key('@a:x', 'A', 0, 'valid'));
  retry.failed(valid, 0);
  retry.track(key('@a:x', 'A', 0, 'foreign', '!old:x'));
  assert.equal(retry.size(), 1, 'the valid key still waits');
  const [again] = retry.takeAll();
  assert.equal(again.message.content.keys.key, 'valid');
  assert.equal(retry.begin(again), true);
});

// S19: freshness is kept only while a message of the slot waits or is handed over.
test('slots are forgotten once their messages are done, and plain messages leave nothing', () => {
  const retry = createToDeviceRetry(callKeySlot, [1000]);
  for (let i = 0; i < 50; i += 1) {
    const entry = retry.track(key('@a:x', 'A', i));
    assert.equal(retry.begin(entry), true);
    retry.delivered(entry);
  }
  assert.equal(retry.slots(), 0, 'delivered keys leave no slot behind');

  const lost = retry.track(key('@a:x', 'A', 0));
  assert.equal(retry.failed(lost, 0), 'retry');
  assert.equal(retry.slots(), 1, 'kept while it waits');
  const [again] = retry.takeAll();
  assert.equal(retry.slots(), 1, 'and while it is taken');
  assert.equal(retry.failed(again, 0), 'exhausted');
  assert.equal(retry.slots(), 0, 'forgotten once given up');

  const replaced = retry.track(key('@a:x', 'A', 1));
  retry.failed(replaced, 0);
  const newest = retry.track(key('@a:x', 'A', 1));
  assert.equal(retry.slots(), 1);
  retry.delivered(newest);
  assert.equal(retry.slots(), 0, 'a replaced waiting key is forgotten too');

  const plain = createToDeviceRetry(() => undefined);
  for (let i = 0; i < 20; i += 1) plain.delivered(plain.track({ n: i }));
  assert.equal(plain.slots(), 0, 'messages without a slot are not remembered');
});

test('messages without a slot never replace each other, and the queue is bounded', () => {
  const retry = createToDeviceRetry(() => undefined, [1000], 3);
  for (let i = 0; i < 5; i += 1) retry.failed(retry.track({ n: i }), i);
  assert.equal(retry.size(), 3);
  assert.deepEqual([...retry.takeAll().map((e) => e.message.n)], [2, 3, 4]);

  const keys = createToDeviceRetry(callKeySlot, [1000], 2);
  for (let i = 0; i < 4; i += 1) keys.failed(keys.track(key('@a:x', 'A', i)), i);
  assert.equal(keys.size(), 2);
  assert.equal(keys.slots(), 2, 'keys pushed out of a full queue are forgotten');
  assert.equal(TO_DEVICE_RETRY_DELAYS_MS[0], 2000, 'first retry as before (2 s)');
});

test('keys of different memberships and legacy keys of one device keep their own slots (R3)', () => {
  const oldKey = key('@a:x', 'D', 0, 'old', ROOM, 'member-1');
  const newKey = key('@a:x', 'D', 0, 'new', ROOM, 'member-2');
  const legacy = key('@a:x', 'D', 0, 'legacy', ROOM, undefined);
  assert.notEqual(callKeySlot(oldKey), callKeySlot(newKey));
  assert.notEqual(callKeySlot(legacy), callKeySlot(oldKey));
  assert.equal(callKeySlot(legacy), callKeySlot(key('@a:x', 'D', 0, 'other', ROOM, undefined)));

  // the new membership's key waits for another try; a late key of the old one does not push it out
  const retry = createToDeviceRetry(callKeySlot);
  const waiting = retry.track(newKey);
  assert.equal(retry.begin(waiting), true);
  assert.equal(retry.failed(waiting, 0), 'retry');
  const late = retry.track(oldKey);
  assert.equal(retry.begin(late), true);
  retry.delivered(late);
  assert.equal(retry.size(), 1, 'the new membership key still waits');
  const [again] = retry.takeAll();
  assert.equal(again.message.content.keys.key, 'new');
  assert.equal(retry.begin(again), true);
});

test('a late key of a replaced membership never reaches the page, also not from the queue (R3)', () => {
  const history = createMembershipHistory();
  const oldKey = key('@a:x', 'D', 0, 'old', ROOM, 'member-1');
  const newKey = key('@a:x', 'D', 0, 'new', ROOM, 'member-2');
  history.update([{ userId: '@a:x', deviceId: 'D', memberId: 'member-1' }]);
  assert.equal(history.isOutdatedKey(oldKey), false, 'the current membership');
  assert.equal(history.isOutdatedKey(newKey), false, 'a membership not seen yet may be the new one');

  const retry = createToDeviceRetry(callKeySlot, undefined, undefined, (m) =>
    history.isOutdatedKey(m)
  );
  const queued = retry.track(oldKey);
  assert.equal(retry.begin(queued), true);
  assert.equal(retry.failed(queued, 0), 'retry');

  // fast rejoin: the device now has a new membership
  history.update([{ userId: '@a:x', deviceId: 'D', memberId: 'member-2' }]);
  assert.equal(history.isOutdatedKey(oldKey), true);
  assert.equal(history.isOutdatedKey(newKey), false);
  const [stale] = retry.takeAll();
  assert.equal(retry.begin(stale), false, 'the queued old key is refused');
  assert.equal(retry.slots(), 0);

  // an old key whose hand-over fails after the rejoin is not queued again
  const history2 = createMembershipHistory();
  history2.update([{ userId: '@a:x', deviceId: 'D', memberId: 'member-1' }]);
  const retry2 = createToDeviceRetry(callKeySlot, undefined, undefined, (m) =>
    history2.isOutdatedKey(m)
  );
  const running = retry2.track(oldKey);
  assert.equal(retry2.begin(running), true);
  history2.update([{ userId: '@a:x', deviceId: 'D', memberId: 'member-2' }]);
  assert.equal(retry2.failed(running, 0), 'outdated');
  assert.equal(retry2.size(), 0);

  // a membership that ended (left, not yet back) is not old: it may come back (Q1); legacy keys
  // are never judged
  history.update([]);
  assert.equal(history.isOutdatedKey(newKey), false);
  assert.equal(history.classifyKey(newKey), 'ended');
  assert.equal(history.isOutdatedKey(key('@a:x', 'D', 0, 'legacy', ROOM, undefined)), false);
  // the same membership coming back is current again
  history.update([{ userId: '@a:x', deviceId: 'D', memberId: 'member-2' }]);
  assert.equal(history.isOutdatedKey(newKey), false);
  assert.equal(history.isOutdatedKey({ type: 'm.other', sender: '@a:x', content: {} }), false);
  history.clear();
  assert.equal(history.isOutdatedKey(oldKey), false);
});

test('the membership history stays bounded in a long call', () => {
  const history = createMembershipHistory(3);
  for (let i = 0; i < 10; i += 1) {
    history.update([{ userId: '@a:x', deviceId: 'D', memberId: `m${i}` }]);
  }
  assert.equal(history.isOutdatedKey(key('@a:x', 'D', 0, 'k', ROOM, 'm8')), true);
  assert.equal(history.classifyKey(key('@a:x', 'D', 0, 'k', ROOM, 'm8')), 'replaced');
  assert.equal(history.isOutdatedKey(key('@a:x', 'D', 0, 'k', ROOM, 'm0')), false, 'forgotten');
});

test('a rejoin with the same member.id: the fresh key waits for its membership, never dropped (Q1)', () => {
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const history = createMembershipHistory();
  const hold = createEndedKeyHold(4000);
  const classify = (m) => history.classifyKey(m);
  const mobile = { userId: '@a:x', deviceId: 'PHONE', memberId: 'same-id' };
  history.update([mobile]);
  // the phone leaves; the desktop sees the leave first ...
  history.update([]);
  // ... then the key of the rejoin arrives, before the new room state
  const fresh = key('@a:x', 'PHONE', 0, 'fresh', ROOM, 'same-id');
  assert.equal(history.classifyKey(fresh), 'ended');
  assert.equal(history.isOutdatedKey(fresh), false, 'not dropped, not refused from the queue');
  hold.hold(fresh, 0);
  assert.deepEqual(plain(hold.release(100, classify)), { deliver: [], drop: [] });
  assert.equal(hold.size(), 1);
  // the new membership with the same member.id arrives: the key goes to the page
  history.update([mobile]);
  const { deliver, drop } = hold.release(200, classify);
  assert.deepEqual(plain(deliver), plain([fresh]));
  assert.deepEqual(plain(drop), []);
  assert.equal(hold.size(), 0);

  // no membership comes within the wait: the key goes to the page anyway
  history.update([]);
  const lonely = key('@a:x', 'PHONE', 0, 'lonely', ROOM, 'same-id');
  hold.hold(lonely, 1000);
  assert.equal(hold.nextDueAt(), 5000);
  assert.deepEqual(plain(hold.release(4999, classify).deliver), []);
  assert.deepEqual(plain(hold.release(5000, classify).deliver), plain([lonely]));

  // the device came back with another member.id meanwhile: the waiting key is old (R3)
  const late = key('@a:x', 'PHONE', 0, 'late', ROOM, 'same-id');
  hold.hold(late, 6000);
  history.update([{ ...mobile, memberId: 'new-id' }]);
  assert.deepEqual(plain(hold.release(6100, classify)), plain({ deliver: [], drop: [late] }));

  // several waiting keys go on in arrival order; the hold is bounded
  const small = createEndedKeyHold(10, 2);
  small.hold('a', 0);
  small.hold('b', 0);
  small.hold('c', 0);
  assert.deepEqual(plain(small.release(10, () => 'ended').deliver), ['b', 'c']);
  small.hold('d', 0);
  small.clear();
  assert.equal(small.size(), 0);
});

test('CallEmbed holds keys of an ended membership instead of dropping them (Q1)', () => {
  const embed = fs.readFileSync(path.join(__dirname, '../src/app/plugins/call/CallEmbed.ts'), 'utf8');
  assert.match(embed, /if \(membership === 'replaced'\) \{/);
  assert.match(embed, /if \(membership === 'ended'\) \{[\s\S]*?this\.endedKeys\.hold\(message, Date\.now\(\)\);/);
  // a membership change looks at the waiting keys at once
  assert.match(embed, /this\.refreshMemberships\(\);\s*\/\/[^\n]*\n\s*this\.releaseEndedKeys\(\);/);
  // the retry queue refuses only keys of a replaced membership
  assert.match(embed, /return this\.classifyCallKey\(raw\) === 'replaced';/);
});
