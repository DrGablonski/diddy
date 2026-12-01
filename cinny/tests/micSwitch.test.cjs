// A live microphone switch must not hit another call's microphone, nor win over a newer switch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/call/micSwitch.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod }, { filename });
const { MicSwitchGate } = mod;

test('a switch changes the mixes of its own call', () => {
  const gate = new MicSwitchGate();
  const running = new Set(['callA']);
  const ticket = gate.begin(running);
  assert.deepEqual([...gate.targets(ticket, running)], ['callA']);
});

test('a switch from call A does nothing once call B runs instead', () => {
  const gate = new MicSwitchGate();
  const running = new Set(['callA']);
  const ticket = gate.begin(running);
  // while the switch waits for getUserMedia, call A ends and call B starts
  running.delete('callA');
  running.add('callB');
  assert.deepEqual([...gate.targets(ticket, running)], []);
});

test('a mix added during the switch is not touched, the old one still is', () => {
  const gate = new MicSwitchGate();
  const running = new Set(['callA']);
  const ticket = gate.begin(running);
  running.add('callB');
  assert.deepEqual([...gate.targets(ticket, running)], ['callA']);
});

test('a newer switch supersedes an older one', () => {
  const gate = new MicSwitchGate();
  const running = new Set(['callA']);
  const older = gate.begin(running);
  const newer = gate.begin(running);
  assert.deepEqual([...gate.targets(older, running)], []);
  assert.deepEqual([...gate.targets(newer, running)], ['callA']);
});

test('the soundboard drops and stops a superseded microphone', () => {
  const file = path.join(__dirname, '../src/app/plugins/call/soundboard.ts');
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /const ticket = soundboard\.beginMicSwitch\(endedMix\);/);
  assert.match(source, /if \(superseded\(track\)\) return true;/);
  assert.match(source, /soundboard\.replaceMic\(track, ticket\)/);
});

test('a newer switch for the same mix takes over an older recovery (R4)', () => {
  const gate = new MicSwitchGate();
  const recovery = gate.begin(['mixA']);
  assert.equal(gate.takenOver(recovery, 'mixA'), false, 'nothing newer yet');
  assert.equal(gate.takenOver(undefined, 'mixA'), false, 'no recovery ran');
  // the recovery of another mix does not take over mix A
  gate.begin(['mixB']);
  assert.equal(gate.takenOver(recovery, 'mixA'), false);
  // a switch from the device menu covers all running mixes
  gate.begin(['mixA', 'mixB']);
  assert.equal(gate.takenOver(recovery, 'mixA'), true);
});
