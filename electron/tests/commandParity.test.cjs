// Contract test: every Tauri command (macOS) the page can call must exist in the Electron shell
// (Linux), otherwise the page gets "unknown command" and the feature silently does nothing.
// Reads the sources as text, no Electron needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const libRsPath = path.join(root, 'src-tauri', 'src', 'lib.rs');
// The Nix build only copies electron/ (nix/package.nix shellSrc), so the Rust side is not there.
const libRs = fs.existsSync(libRsPath) ? fs.readFileSync(libRsPath, 'utf8') : undefined;
const skip = libRs === undefined && 'src-tauri/src/lib.rs not in this source tree';
const mainCjs = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');

// Only the macOS updater window (cinny/public/updater.html) calls these; Linux has no native updater.
// backend_* is the Rust backend (matrix-rust-sdk, docs/rust-backend.md): built into the Tauri shell
// (macOS) only for now. On Electron it would need a sidecar/NAPI embed first, so the shell does not
// offer them yet; the frontend bridge (rustBackend.ts) is not wired into the UI either.
const MACOS_ONLY = new Set([
  'updater_state',
  'updater_action',
  'updater_open_release_page',
  'backend_login',
  'backend_restore',
  'backend_whoami',
  'backend_rooms',
  'backend_room_messages',
  'backend_send_message',
  'backend_join',
  'backend_leave',
  'backend_logout',
  'backend_wait_sync',
]);
// The global agent voice hotkey (#135) is read by the shell only on Linux; on macOS the page never
// calls these (AgentVoiceSync checks isMacOS), the Tauri side reads Fn/F13-F20 by itself.
// set_in_call switches background throttling of the Electron window by call state; Tauri keeps its
// own fixed setting and the page only calls it outside macOS (CallEmbedProvider).
// hotkey_bind is the same for the page's other hotkeys (push-to-talk); hotkey_wait exists on both.
// microphone_access and open_microphone_settings read and open the Windows privacy settings (micProblem.ts
// only calls them on Windows).
const LINUX_ONLY = new Set([
  'agent_voice_bind',
  'agent_voice_hotkey_info',
  'hotkey_bind',
  'set_in_call',
  'set_ui_language',
  'microphone_access',
  'open_microphone_settings',
]);

const tauriCommands = () => {
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(libRs);
  assert.ok(block, 'generate_handler![...] not found in src-tauri/src/lib.rs');
  return block[1]
    .split(',')
    .map((entry) => entry.replace(/\/\/.*$/gm, '').trim())
    .filter(Boolean)
    .map((entry) => entry.split('::').pop());
};

const electronCommands = () => {
  const block = /const commands = \{\n([\s\S]*?)\n\};/.exec(mainCjs);
  assert.ok(block, '`const commands = {...}` not found in electron/main.cjs');
  return [...block[1].matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]);
};

test('the parsers find the command lists', { skip }, () => {
  assert.ok(tauriCommands().length >= 10);
  assert.ok(electronCommands().includes('diag_log'));
});

test('every Tauri command exists in the Electron shell, except the macOS-only updater ones', { skip }, () => {
  const linux = new Set(electronCommands());
  const missing = tauriCommands().filter((name) => !linux.has(name) && !MACOS_ONLY.has(name));
  assert.deepEqual(missing, [], `missing in electron/main.cjs commands: ${missing.join(', ')}`);
});

test('the macOS-only allow-list only names real Tauri commands, and Linux does not fake them', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const linux = new Set(electronCommands());
  for (const name of MACOS_ONLY) {
    assert.ok(tauri.has(name), `${name} is not a Tauri command any more, drop it from the allow-list`);
    assert.ok(!linux.has(name), `${name} exists on Linux, drop it from the allow-list`);
  }
});

test('Electron does not offer commands that Tauri lacks, except the Linux-only hotkey ones', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const extra = electronCommands().filter((name) => !tauri.has(name) && !LINUX_ONLY.has(name));
  assert.deepEqual(extra, []);
});

test('the Linux-only allow-list only names real Electron commands that Tauri does not have', { skip }, () => {
  const tauri = new Set(tauriCommands());
  const linux = new Set(electronCommands());
  for (const name of LINUX_ONLY) {
    assert.ok(linux.has(name), `${name} is not an Electron command any more, drop it from the allow-list`);
    assert.ok(!tauri.has(name), `${name} exists in Tauri now, drop it from the allow-list`);
  }
});
