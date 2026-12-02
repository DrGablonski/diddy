// Hardware-free tests for "talking to an agent" (#57): hotkey matching, hold / toggle,
// microphone handling of the session, messages from other call members.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const dir = path.join(__dirname, '../src/app/plugins/agentVoice');
const cache = {};
const load = (name) => {
  if (cache[name]) return cache[name];
  const filename = path.join(dir, `${name}.ts`);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016 },
  }).outputText;
  const exports = {};
  cache[name] = exports;
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => {
        if (!id.startsWith('./')) throw new Error(`Unexpected import: ${id}`);
        return load(id.slice(2));
      },
    },
    { filename }
  );
  return exports;
};

const hotkey = load('hotkey');
const session = load('session');
const remote = load('remote');

const key = (code, mods = {}) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

test('records the Windows modifier chord in either order and ignores lone modifiers', () => {
  const ctrlThenWin = hotkey.windowsAgentVoiceChord(key('MetaLeft', { ctrlKey: true }), false);
  assert.equal(hotkey.isWindowsAgentVoiceChord(ctrlThenWin), true);
  assert.deepEqual(
    hotkey.windowsAgentVoiceChord(key('ControlLeft', { ctrlKey: true, metaKey: true }), true),
    ctrlThenWin
  );
  assert.equal(hotkey.windowsAgentVoiceChord(key('ControlLeft', { ctrlKey: true }), false), undefined);
  assert.equal(hotkey.windowsAgentVoiceChord(key('MetaLeft'), false), undefined);
  assert.equal(hotkey.windowsAgentVoiceChord(key('MetaLeft', { ctrlKey: true, repeat: true }), true), undefined);
});

test('records single keys, combinations and lone modifiers', () => {
  assert.deepEqual(
    { ...hotkey.hotkeyFromEvent(key('F13')) },
    {
      code: 'F13',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    }
  );
  // a modifier alone ignores its own flag (AltRight keyup/keydown carries altKey)
  assert.deepEqual(
    { ...hotkey.hotkeyFromEvent(key('AltRight', { altKey: true })) },
    {
      code: 'AltRight',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    }
  );
  assert.equal(hotkey.hotkeyFromEvent(key('Space', { ctrlKey: true, shiftKey: true })).ctrl, true);
  // keys that would break typing are refused
  for (const code of ['Escape', 'Tab', 'Enter', 'Backspace', 'Space', 'CapsLock', '']) {
    assert.equal(hotkey.hotkeyFromEvent(key(code)), undefined, code);
  }
});

test('press needs the exact modifiers, repeats are ignored, release needs the main key', () => {
  const combo = hotkey.hotkeyFromEvent(key('Space', { ctrlKey: true }));
  assert.equal(hotkey.matchesPress(combo, key('Space', { ctrlKey: true })), true);
  assert.equal(hotkey.matchesPress(combo, key('Space')), false);
  assert.equal(hotkey.matchesPress(combo, key('Space', { ctrlKey: true, shiftKey: true })), false);
  assert.equal(hotkey.matchesPress(combo, key('Space', { ctrlKey: true, repeat: true })), false);
  assert.equal(hotkey.matchesRelease(combo, key('Space')), true);
  assert.equal(hotkey.matchesRelease(combo, key('ControlLeft')), false);

  const lone = hotkey.hotkeyFromEvent(key('AltRight'));
  assert.equal(hotkey.matchesPress(lone, key('AltRight', { altKey: true, shiftKey: true })), true);
  assert.equal(hotkey.matchesPress(lone, key('AltLeft', { altKey: true })), false);
  assert.equal(hotkey.matchesPress(undefined, key('AltRight')), false);
});

test('labels, native support and stored values', () => {
  const combo = { code: 'Space', ctrl: true, alt: false, shift: true, meta: false };
  assert.equal(hotkey.formatHotkey(combo, false), 'Ctrl + Shift + Space');
  assert.equal(
    hotkey.formatHotkey(
      { code: 'AltRight', ctrl: false, alt: false, shift: false, meta: false },
      true
    ),
    'Right Option'
  );
  assert.equal(
    hotkey.formatHotkey({ code: 'Fn', ctrl: false, alt: false, shift: false, meta: false }, true),
    'Fn / Globe'
  );
  assert.equal(
    hotkey.formatHotkey({ code: 'KeyD', ctrl: false, alt: true, shift: false, meta: false }, true),
    'Option + D'
  );
  assert.equal(hotkey.formatHotkey(undefined, true), 'Not set');

  assert.equal(
    hotkey.canReadNatively({ code: 'Fn', ctrl: false, alt: false, shift: false, meta: false }),
    true
  );
  assert.equal(hotkey.canReadNatively(combo), false);
  const single = (code) => ({ code, ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(hotkey.canReadNatively(single('AltRight')), true);
  assert.equal(hotkey.canReadNatively(single('F18')), true);
  // ordinary keys would need Input Monitoring: page only
  assert.equal(hotkey.canReadNatively(single('KeyA')), false);
  assert.equal(hotkey.canReadNatively(undefined), false);

  assert.deepEqual(
    { ...hotkey.parseHotkey({ code: 'F14', ctrl: 1 }) },
    {
      code: 'F14',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    }
  );
  assert.equal(hotkey.parseHotkey({ code: '<script>' }), undefined);
  assert.equal(hotkey.parseHotkey('F14'), undefined);
  assert.equal(hotkey.parseHotkey(null), undefined);
});

test('hold mode follows page and system readings together', () => {
  const gate = new hotkey.HotkeyGate('hold');
  assert.equal(gate.setPageKey(true), true);
  // the system sees the same key: still one press
  assert.equal(gate.setNativeKey(true), true);
  assert.equal(gate.setPageKey(false), true);
  assert.equal(gate.setNativeKey(false), false);
  // focus lost: only the page reading is dropped
  gate.setNativeKey(true);
  gate.setPageKey(true);
  assert.equal(gate.releasePageKey(), true);
  assert.equal(gate.setNativeKey(false), false);
});

test('toggle mode flips once per physical press', () => {
  const gate = new hotkey.HotkeyGate('toggle');
  assert.equal(gate.setPageKey(true), true);
  assert.equal(gate.setNativeKey(true), true); // same press seen twice
  assert.equal(gate.setPageKey(false), true);
  assert.equal(gate.setNativeKey(false), true); // release does nothing
  assert.equal(gate.setNativeKey(true), false); // second press ends it
  gate.setNativeKey(false);
  gate.setPageKey(true);
  gate.setMode('hold'); // changing the mode starts from scratch
  assert.equal(gate.active, false);
});

function sessionSetup({ muteMode = 'mute', live = true, deafened = false } = {}) {
  const timers = new Map();
  let now = 0;
  let nextId = 1;
  const changes = [];
  const mic = {
    live,
    deafened,
    sets: [],
    deafens: [],
    open: undefined,
    isLive() {
      return this.live;
    },
    isOpen() {
      return this.open ?? this.live;
    },
    setLive(value) {
      this.sets.push(value);
      this.live = value;
    },
    isDeafened() {
      return this.deafened;
    },
    setDeafened(value) {
      this.deafens.push(value);
      this.deafened = value;
    },
  };
  const ctx = { mic, mode: muteMode };
  const s = new session.AgentVoiceSession({
    timers: {
      set: (run, ms) => {
        const id = nextId++;
        timers.set(id, { at: now + ms, run });
        return id;
      },
      clear: (id) => timers.delete(id),
    },
    getMic: () => ctx.mic,
    muteMode: () => ctx.mode,
    onActiveChange: (active) => changes.push(active),
  });
  const advance = (ms) => {
    now += ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      if (!due.length) return;
      const [id, timer] = due[0];
      timers.delete(id);
      timer.run();
    }
  };
  return { s, mic, ctx, changes, advance };
}

test('mutes while talking to the agent and unmutes after the release delay', () => {
  const { s, mic, changes, advance } = sessionSetup();
  s.set('hotkey', true);
  assert.equal(s.isActive, true);
  assert.deepEqual(mic.sets, [false]);
  s.set('hotkey', false);
  advance(session.RELEASE_DELAY_MS - 1);
  assert.equal(s.isActive, true);
  // pressed again within the delay: one continuous session
  s.set('hotkey', true);
  advance(session.RELEASE_DELAY_MS * 2);
  s.set('hotkey', false);
  advance(session.RELEASE_DELAY_MS);
  assert.equal(s.isActive, false);
  assert.deepEqual(mic.sets, [false, true]);
  assert.deepEqual(changes, [true, false]);
});

test('never unmutes a microphone it did not mute, nor a different call', () => {
  // already muted by the user: stays muted afterwards
  let t = sessionSetup({ live: false });
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.mic.sets, []);

  // the setting is off: the microphone is not touched, the status still changes
  t = sessionSetup({ muteMode: 'off' });
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.mic.sets, []);
  assert.deepEqual(t.mic.deafens, []);
  assert.deepEqual(t.changes, [true, false]);

  // unmuted by hand in the meantime: nothing to restore
  t = sessionSetup();
  t.s.set('hotkey', true);
  t.mic.live = true;
  t.s.reset();
  assert.deepEqual(t.mic.sets, [false]);

  // left the call and joined another one: the new call's microphone is not touched
  t = sessionSetup();
  t.s.set('trigger', true);
  const other = {
    live: false,
    sets: [],
    isLive: () => false,
    setLive: (v) => other.sets.push(v),
    isDeafened: () => false,
    setDeafened: () => assert.fail('another call must not be deafened'),
  };
  t.ctx.mic = other;
  t.s.set('trigger', false);
  t.advance(session.RELEASE_DELAY_MS);
  assert.deepEqual(other.sets, []);

  // no call at all
  t = sessionSetup();
  t.ctx.mic = undefined;
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.changes, [true, false]);
});

test('full mute deafens while talking to the agent and undeafens after the release delay', () => {
  const { s, mic, changes, advance } = sessionSetup({ muteMode: 'full' });
  s.set('hotkey', true);
  assert.deepEqual(mic.deafens, [true]);
  assert.deepEqual(mic.sets, []); // the call control mutes and restores the microphone itself
  s.set('hotkey', false);
  advance(session.RELEASE_DELAY_MS - 1);
  assert.deepEqual(mic.deafens, [true]);
  advance(1);
  assert.deepEqual(mic.deafens, [true, false]);
  assert.deepEqual(changes, [true, false]);
});

test('full mute never undeafens what it did not deafen, nor a different call', () => {
  // already deafened by the user: stays deafened afterwards
  let t = sessionSetup({ muteMode: 'full', deafened: true, live: false });
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.mic.deafens, []);

  // already muted by the user: still deafens, and the microphone is left to the call control
  t = sessionSetup({ muteMode: 'full', live: false });
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.mic.deafens, [true, false]);
  assert.deepEqual(t.mic.sets, []);

  // undeafened by hand in the meantime: nothing to restore
  t = sessionSetup({ muteMode: 'full' });
  t.s.set('hotkey', true);
  t.mic.deafened = false;
  t.s.reset();
  assert.deepEqual(t.mic.deafens, [true]);

  // left the call and joined another one: the new call stays as it is
  t = sessionSetup({ muteMode: 'full' });
  t.s.set('trigger', true);
  const other = {
    deafens: [],
    isLive: () => true,
    setLive: () => assert.fail('another call must not be touched'),
    isDeafened: () => true,
    setDeafened: (v) => other.deafens.push(v),
  };
  t.ctx.mic = other;
  t.s.reset();
  assert.deepEqual(other.deafens, []);

  // no call at all
  t = sessionSetup({ muteMode: 'full' });
  t.ctx.mic = undefined;
  t.s.set('hotkey', true);
  t.s.reset();
  assert.deepEqual(t.changes, [true, false]);
});

test('the mode is taken when the session starts; a change only counts for the next one', () => {
  const t = sessionSetup({ muteMode: 'mute' });
  t.s.set('hotkey', true);
  t.ctx.mode = 'full';
  t.s.reset();
  assert.deepEqual(t.mic.sets, [false, true]);
  assert.deepEqual(t.mic.deafens, []);
});

test('stored mute choice: valid values, and the older on/off setting carries over', () => {
  assert.equal(session.parseMuteMode('full', undefined), 'full');
  assert.equal(session.parseMuteMode('off', true), 'off');
  assert.equal(session.parseMuteMode(undefined, false), 'off');
  assert.equal(session.parseMuteMode(undefined, true), 'mute');
  assert.equal(session.parseMuteMode(undefined, undefined), 'mute');
  assert.equal(session.parseMuteMode('nonsense', false), 'off');
});

test('hotkey and trigger combine; a forgotten start ends after the safety timeout', () => {
  const { s, changes, advance } = sessionSetup();
  s.set('trigger', true);
  s.set('hotkey', true);
  s.set('trigger', false);
  advance(session.RELEASE_DELAY_MS * 3);
  assert.equal(s.isActive, true); // hotkey still held
  advance(session.MAX_ACTIVE_MS);
  assert.equal(s.isActive, false);
  assert.deepEqual(changes, [true, false]);
});

test('remote state: only the call room, newest message wins, expiry and members', () => {
  let now = 1000;
  const r = new remote.RemoteAgentVoices(() => now);
  const room = '!call:example.org';
  const msg = (active, ts, roomId = room) =>
    remote.parseAgentPayload({ room_id: roomId, active, ts });

  assert.equal(r.receive('@a:x', msg(true, 10, '!other:x'), room), false);
  assert.equal(r.receive('@a:x', msg(true, 10), room), true);
  assert.deepEqual([...r.users()], ['@a:x']);
  // older message arriving late is ignored
  assert.equal(r.receive('@a:x', msg(false, 9), room), false);
  assert.deepEqual([...r.users()], ['@a:x']);
  assert.equal(r.receive('@a:x', msg(false, 11), room), true);
  assert.deepEqual([...r.users()], []);

  r.receive('@b:x', msg(true, 1), room);
  r.receive('@c:x', msg(true, 1), room);
  assert.equal(r.prune(new Set(['@b:x', '@c:x'])), false);
  assert.equal(r.prune(new Set(['@b:x'])), true); // @c left the call
  assert.deepEqual([...r.users()], ['@b:x']);
  now += session.MAX_ACTIVE_MS;
  assert.equal(r.prune(), true); // a lost "stopped" message does not stick
  assert.deepEqual([...r.users()], []);
});

test('payload and native state validation', () => {
  assert.equal(remote.parseAgentPayload({ room_id: 'room', active: true, ts: 1 }), undefined);
  assert.equal(remote.parseAgentPayload({ room_id: '!r:x', active: 'yes', ts: 1 }), undefined);
  assert.equal(
    remote.parseAgentPayload({ room_id: '!r:x', active: true, ts: Infinity }),
    undefined
  );
  assert.equal(remote.parseAgentPayload(null), undefined);
  assert.equal(remote.parseAgentPayload({ room_id: '!r:x', active: true, ts: 5 }).active, true);

  assert.deepEqual(
    { ...remote.parseNativeState({ key: true, trigger: false }) },
    { key: true, trigger: false }
  );
  assert.deepEqual(
    { ...remote.parseNativeState({ key: null, trigger: true }) },
    { key: null, trigger: true }
  );
  assert.equal(remote.parseNativeState({ key: true }), undefined);
  assert.equal(remote.parseNativeState(undefined), undefined);
});

test('global hotkey info from the Linux shell (#135) is validated and explained', () => {
  assert.equal(hotkey.parseGlobalHotkeyInfo(null), undefined);
  assert.equal(hotkey.parseGlobalHotkeyInfo({ path: 'dbus' }), undefined);
  assert.deepEqual(
    { ...hotkey.parseGlobalHotkeyInfo({ path: 'portal', trigger: 'Ctrl+F13', reason: 5 }) },
    { path: 'portal', trigger: 'Ctrl+F13', reason: undefined }
  );
  assert.match(hotkey.globalHotkeyReach(undefined), /only while the Diddy window is focused/i);
  assert.match(
    hotkey.globalHotkeyReach({ path: 'portal', trigger: 'Ctrl+F13' }),
    /background.*Ctrl\+F13.*Holding works/
  );
  assert.match(hotkey.globalHotkeyReach({ path: 'x11' }), /Every press starts or stops/);
  assert.match(
    hotkey.globalHotkeyReach({ path: 'window', reason: 'modifier-only' }),
    /focused.*lone modifier/i
  );
  assert.match(hotkey.globalHotkeyReach({ path: 'window', reason: 'no-portal' }), /no global shortcut portal/);
  // unknown reasons add nothing
  assert.equal(
    hotkey.globalHotkeyReach({ path: 'window', reason: 'whatever' }),
    'Only while the Diddy window is focused'
  );
});

test('mute mode: a session that ends before the mute echo still switches the microphone on', () => {
  // isLive() is what Diddy asked for (CallControl.wantedMicrophone), so it is off at once
  const t = sessionSetup();
  t.s.set('hotkey', true);
  assert.equal(t.mic.isLive(), false);
  t.s.reset();
  assert.deepEqual(t.mic.sets, [false, true]);
  const sync = fs.readFileSync(path.join(__dirname, '../src/app/components/AgentVoiceSync.tsx'), 'utf8');
  assert.match(sync, /isLive: \(\) => embed\.control\.wantedMicrophone/);
  assert.match(sync, /embed\.control\.setMicrophone\(live\)/);
});

test('mute mode: deafened in between, the end of the session does not lift the full mute', () => {
  const t = sessionSetup();
  t.s.set('hotkey', true);
  t.mic.deafened = true;
  t.s.reset();
  assert.deepEqual(t.mic.sets, [false]);
});

test('mute mode: a microphone the call still reports open is muted even if the wish says off (S2)', () => {
  // an earlier mute request failed: the wish is off, the call still sends
  const t = sessionSetup({ live: false });
  t.mic.open = true;
  t.s.set('hotkey', true);
  assert.deepEqual(t.mic.sets, [false], 'muted absolutely for the agent');
  t.s.reset();
  assert.deepEqual(t.mic.sets, [false], 'and left off afterwards: you wanted it off');
  const sync = fs.readFileSync(path.join(__dirname, '../src/app/components/AgentVoiceSync.tsx'), 'utf8');
  assert.match(sync, /isOpen: \(\) => embed\.control\.microphone/);
});

test('a session holds the microphone while it runs and releases it at the end (R1)', () => {
  for (const muteMode of ['mute', 'full']) {
    const t = sessionSetup({ muteMode });
    const holds = [];
    t.mic.hold = (held) => holds.push(held);
    t.s.set('hotkey', true);
    assert.deepEqual(holds, [true], muteMode);
    t.s.set('hotkey', false);
    t.advance(session.RELEASE_DELAY_MS);
    assert.deepEqual(holds, [true, false], muteMode);
  }
  // mode "off" leaves the microphone alone, holds included
  const off = sessionSetup({ muteMode: 'off' });
  const holds = [];
  off.mic.hold = (held) => holds.push(held);
  off.s.set('hotkey', true);
  off.s.reset();
  assert.deepEqual(holds, []);
  // the hold is released on the microphone it was set on, also after a call change
  const t = sessionSetup();
  const released = [];
  t.mic.hold = (held) => released.push(held);
  t.s.set('hotkey', true);
  t.ctx.mic = { isLive: () => false, isOpen: () => false, setLive() {}, isDeafened: () => false, setDeafened() {} };
  t.s.reset();
  assert.deepEqual(released, [true, false]);
  const sync = fs.readFileSync(path.join(__dirname, '../src/app/components/AgentVoiceSync.tsx'), 'utf8');
  assert.match(sync, /hold: \(held\) => embed\.control\.holdMicrophone\(held\)/);
});
