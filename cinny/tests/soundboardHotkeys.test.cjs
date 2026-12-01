const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/app/plugins/call/soundboardHotkeys.ts'), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const hotkeys = {};
vm.runInNewContext(js, { exports: hotkeys });
const {
  parseHotkeyString, hotkeyToString, normalizeHotkeyMap, findHotkeyConflicts,
  pickHotkeyClip, globalBindings, formatHotkey, isEditableTarget, matchesHotkey,
} = hotkeys;

const kinds = (conflicts, id) => Array.from(conflicts[id] || [], (entry) => entry.kind);

test('parses aliases, normalizes stored mappings and rejects invalid or modifier-only keys', () => {
  assert.equal(hotkeyToString(parseHotkeyString('cmd + Shift + a')), 'Shift+Meta+KeyA');
  assert.equal(hotkeyToString(parseHotkeyString('⌥ + 1')), 'Alt+Digit1');
  assert.equal(parseHotkeyString('Ctrl++'), undefined);
  assert.equal(parseHotkeyString('Meta+ShiftLeft'), undefined);
  assert.equal(parseHotkeyString('KeyA+KeyB'), undefined);
  assert.equal(parseHotkeyString('F25'), undefined);
  assert.deepEqual({ ...normalizeHotkeyMap({ first: 'cmd+a', gone: 'Ctrl+1', bad: 'Tab' }, ['first']) }, { first: 'Meta+KeyA' });
  assert.equal(formatHotkey('Ctrl+Alt+Digit1', true), 'Control + Option + 1');
});

test('detects duplicates, agent voice modifier conflicts, typing and non-global keys', () => {
  const map = { a: 'KeyA', b: 'KeyA', c: 'Ctrl+Alt+KeyB', d: 'Shift+F13' };
  const agent = { code: 'AltRight', ctrl: false, alt: false, shift: false, meta: false };
  const found = findHotkeyConflicts(map, { mac: true, global: true, agentHotkey: agent, order: ['a', 'b', 'c', 'd'] });
  assert.deepEqual(kinds(found, 'a'), ['duplicate', 'typing', 'not-global']);
  assert.deepEqual(kinds(found, 'b'), ['duplicate', 'typing', 'not-global']);
  assert.deepEqual(kinds(found, 'c'), ['agent-voice']);
  assert.deepEqual(kinds(found, 'd'), []);
  assert.deepEqual(Array.from(globalBindings(map, ['a', 'b', 'c', 'd'], agent), (v) => v.id), ['d']);
});

test('keydown respects text inputs, AltGr, exact modifiers and repeat', () => {
  const event = { code: 'KeyA', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  assert.equal(pickHotkeyClip({ clip: 'KeyA' }, event, { editable: true, mac: false }), undefined);
  assert.equal(pickHotkeyClip({ clip: 'KeyA' }, event, { editable: false, mac: false }), 'clip');
  assert.equal(pickHotkeyClip({ clip: 'KeyA' }, { ...event, repeat: true }, { editable: false, mac: false }), undefined);
  assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(matchesHotkey(parseHotkeyString('Ctrl+Alt+A'), { ...event, ctrlKey: true, altKey: true, altGraph: true }), false);
});

test('keys the shell handles are left to the shell, also in the focused window (S10)', () => {
  const bindings = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  // window A lost the shared key "a" to window B, but the shell still watches it
  const info = hotkeys.parseBindInfo({
    generation: 3,
    seq: 0,
    path: 'poll',
    consumes: false,
    bound: [false, true, false],
    native: [true, true, false],
  });
  assert.deepEqual([...hotkeys.nativeHandledClips(bindings, info)], ['a', 'b']);
  // the shell's presses (only for keys this window owns) always play, focused or not
  assert.equal(hotkeys.acceptNativePress(info), true);
  // nothing global: the window keeps every key
  const none = hotkeys.parseBindInfo({ generation: 1, seq: 0, path: 'window', bound: [], native: [] });
  assert.equal(hotkeys.nativeHandledClips(bindings, none).size, 0);
  assert.equal(hotkeys.acceptNativePress(none), false);
  // an older shell without `native`: the keys bound for this window
  const old = hotkeys.parseBindInfo({ generation: 1, seq: 0, path: 'x11', consumes: true, bound: [true, false, true] });
  assert.deepEqual([...hotkeys.nativeHandledClips(bindings, old)], ['a', 'c']);
  const sync = fs.readFileSync(path.join(__dirname, '../src/app/components/SoundboardHotkeysSync.tsx'), 'utf8');
  assert.match(sync, /if \(shellClips\.current\.has\(id\)\) \{/);
  assert.match(sync, /acceptNativePress\(info\)\)/);
});

test('macOS shell: a typing key plays nothing while a text field has the focus (R6)', () => {
  const { typingFlags, playableNativePresses } = hotkeys;
  const bindings = [
    { id: 'a', hotkey: parseHotkeyString('Alt+Digit1') }, // Option + 1 types "¡" on macOS
    { id: 'b', hotkey: parseHotkeyString('Ctrl+Digit2') },
    { id: 'c', hotkey: parseHotkeyString('F13') },
  ];
  assert.deepEqual([...typingFlags(bindings, true)], [true, false, false]);
  assert.deepEqual([...typingFlags(bindings, false)], [false, false, false], 'Alt types only on macOS');
  const typing = typingFlags(bindings, true);
  assert.deepEqual([...playableNativePresses([0, 1, 2], typing, true)], [1, 2]);
  assert.deepEqual([...playableNativePresses([0, 1, 2], typing, false)], [0, 1, 2]);

  // the page sends the flags with the bindings and reports its focused text field to the shell
  const sync = fs.readFileSync(
    path.join(__dirname, '../src/app/components/SoundboardHotkeysSync.tsx'),
    'utf8'
  );
  assert.match(sync, /invoke\('soundboard_hotkeys_bind', \{\s*hotkeys: bindings\.map\(\(b\) => b\.hotkey\),\s*typing,/);
  assert.match(sync, /invoke\('soundboard_hotkeys_editing', \{ editing \}\)/);
  assert.match(sync, /playableNativePresses\(answer\.presses, typing, editingHere\)/);
  // the shell drops them in the same place that gives a press to one window
  const rs = path.join(__dirname, '../../src-tauri/src/soundboard_hotkeys.rs');
  if (fs.existsSync(rs)) {
    const shell = fs.readFileSync(rs, 'utf8');
    assert.match(shell, /let typed = typing_now && binding\.typing\[index\];/);
    assert.match(shell, /pub fn soundboard_hotkeys_editing\(window: tauri::Window, editing: bool\)/);
  }
});
