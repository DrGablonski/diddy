// The Rust backend sync wait loop (src-tauri/src/backend.rs `backend_wait_sync`
// contract, bridged by src/client/rustBackend.ts): real deltas reach the
// handler, `idle` answers (the backend's 60 s ceiling) are ignored and the
// loop waits again, `stopped` ends the loop, a rejected wait ends it, and
// deactivating the loop ends it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/client/backendSyncLoop.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod }, { filename });
const { runBackendSyncLoop } = mod;

// A wait that answers from a scripted list; the last answer repeats.
const scripted = (answers) => {
  const state = { calls: 0 };
  const wait = async () => {
    const answer = answers[Math.min(state.calls, answers.length - 1)];
    state.calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { wait, state };
};

test('deltas reach the handler, idle answers are ignored and the loop keeps waiting', async () => {
  const deltas = [];
  const { wait, state } = scripted([
    { idle: true },
    { nextBatch: 'b1', invites: 0, rooms: [] },
    { idle: true },
    { stopped: true },
  ]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.equal(deltas.length, 1, 'only the real delta reaches the handler');
  assert.equal(deltas[0].nextBatch, 'b1');
  assert.equal(state.calls, 4, 'idle answers do not end the loop');
});

test('a failed-sync error delta is handed to the handler (the loop recovers)', async () => {
  const deltas = [];
  const { wait, state } = scripted([{ error: 'connection reset' }, { stopped: true }]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].error, 'connection reset');
  assert.equal(state.calls, 2);
});

test('stopped ends the loop without calling the handler', async () => {
  const deltas = [];
  const { wait, state } = scripted([{ stopped: true, error: 'M_UNKNOWN_TOKEN' }]);
  await runBackendSyncLoop({
    wait,
    onDelta: (delta) => deltas.push(delta),
    isActive: () => true,
  });
  assert.deepEqual(deltas, [], 'the terminal stopped delta is not a UI delta');
  assert.equal(state.calls, 1, 'the loop ends at the first stopped answer');
});

test('a rejected wait ends the loop', async () => {
  const { wait, state } = scripted([new Error('backend not started')]);
  await runBackendSyncLoop({
    wait,
    onDelta: () => assert.fail('no delta should arrive'),
    isActive: () => true,
  });
  assert.equal(state.calls, 1);
});

test('deactivating the loop ends it after the current delta', async () => {
  const { wait, state } = scripted([
    { nextBatch: 'b1', rooms: [] },
    { nextBatch: 'b2', rooms: [] },
  ]);
  let active = true;
  await runBackendSyncLoop({
    wait,
    onDelta: () => {
      active = false; // the unsubscribe function ran inside the handler
    },
    isActive: () => active,
  });
  assert.equal(state.calls, 1, 'no further wait after deactivation');
});