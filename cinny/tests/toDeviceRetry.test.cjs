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
const { createToDeviceRetry, callKeySlot, TO_DEVICE_RETRY_DELAYS_MS } = mod;

const key = (sender, device, index, k = 'k') => ({
  type: 'io.element.call.encryption_keys',
  sender,
  content: { member: { claimed_device_id: device, id: 'uuid' }, keys: { index, key: k } },
});

test('a call key is identified by sender, device and key index', () => {
  assert.equal(callKeySlot(key('@a:x', 'D', 3)), '@a:x|D|3');
  assert.equal(callKeySlot({ type: 'm.other', sender: '@a:x', content: {} }), undefined);
  assert.equal(callKeySlot({ type: 'io.element.call.encryption_keys', sender: '@a:x', content: {} }), undefined);
});

test('an unacknowledged key is tried again with growing delays, then given up', () => {
  const retry = createToDeviceRetry(callKeySlot, [2000, 5000, 10000]);
  let entry = retry.track(key('@a:x', 'D', 0));
  assert.equal(retry.failed(entry, 0), true);
  assert.equal(retry.nextDueAt(), 2000);
  assert.deepEqual([...retry.takeDue(1999)], [], 'not before it is due');
  [entry] = retry.takeDue(2000);
  assert.equal(entry.attempts, 1);
  assert.equal(retry.size(), 0, 'taken out while it is being handed over');
  assert.equal(retry.failed(entry, 2000), true);
  assert.equal(retry.nextDueAt(), 7000);
  [entry] = retry.takeDue(7000);
  assert.equal(retry.failed(entry, 7000), true);
  assert.equal(retry.nextDueAt(), 17000);
  [entry] = retry.takeDue(17000);
  assert.equal(retry.failed(entry, 17000), false, 'bounded: given up after the last delay');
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
  assert.deepEqual(
    [...all.map((e) => e.message.sender)],
    ['@a:x', '@b:x'],
    'oldest message first'
  );
  assert.equal(retry.size(), 0);
});

test('a delivered message clears nothing else, and a delivered retry ends it', () => {
  const retry = createToDeviceRetry(callKeySlot);
  const a = retry.track(key('@a:x', 'A', 0));
  retry.failed(a, 0);
  retry.delivered(retry.track(key('@b:x', 'B', 0)));
  assert.equal(retry.size(), 1, 'another sender does not touch it');
  const [again] = retry.takeAll();
  retry.delivered(again);
  assert.equal(retry.size(), 0);
});

test('an older key never overtakes a newer one in the same slot', () => {
  const retry = createToDeviceRetry(callKeySlot);
  const old = retry.track(key('@a:x', 'A', 0, 'old'));
  retry.failed(old, 0);
  const newer = retry.track(key('@a:x', 'A', 0, 'new'));
  assert.equal(retry.size(), 0, 'the newer key replaces the waiting one');
  retry.delivered(newer);
  assert.equal(retry.failed(old, 10), false, 'a late failure of the old key is not retried');
  assert.equal(retry.size(), 0);
  // another slot of the same device stays
  const other = retry.track(key('@a:x', 'A', 1));
  retry.failed(other, 0);
  retry.track(key('@a:x', 'A', 2));
  assert.equal(retry.size(), 1);
});

test('messages without a key never replace each other, and the queue is bounded', () => {
  const retry = createToDeviceRetry(() => undefined, [1000], 3);
  for (let i = 0; i < 5; i += 1) retry.failed(retry.track({ n: i }), i);
  assert.equal(retry.size(), 3);
  assert.deepEqual(
    [...retry.takeAll().map((e) => e.message.n)],
    [2, 3, 4]
  );
  assert.equal(TO_DEVICE_RETRY_DELAYS_MS[0], 2000, 'first retry as before (2 s)');
});
