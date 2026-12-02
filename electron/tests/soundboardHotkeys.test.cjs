const test = require('node:test');
const assert = require('node:assert/strict');
const { createSoundboardHotkeys } = require('../lib/soundboardHotkeys.cjs');

const key = (code, mods = {}) => ({ code, ctrl: false, alt: false, shift: false, meta: false, ...mods });

test('only binds during call and releases registrations; each press has one index', async () => {
  const callbacks = new Map();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut: {
    register: (accelerator, callback) => { callbacks.set(accelerator, callback); return true; },
    unregister: (accelerator) => { callbacks.delete(accelerator); },
  } });
  const info = shell.bind([key('KeyA', { ctrl: true }), key('KeyB', { alt: true })]);
  assert.equal(info.path, 'x11');
  assert.equal(info.bound.length, 2);
  assert.equal(callbacks.size, 2);
  callbacks.values().next().value();
  const press = await shell.wait({ after: info.seq, timeoutMs: 1 });
  assert.deepEqual(press.presses, [0]);
  shell.bind([]);
  assert.equal(callbacks.size, 0);
  shell.close();
});

test('Wayland does not grab shortcuts; bad keys never bind', () => {
  let calls = 0;
  const register = () => { calls += 1; return true; };
  const wayland = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'wayland' }, globalShortcut: { register, unregister() {} } });
  assert.equal(wayland.bind([key('KeyA', { ctrl: true })]).path, 'window');
  assert.equal(calls, 0);
  const x11 = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut: { register, unregister() {} } });
  assert.equal(x11.bind([key('Unidentified')]).bound[0], false);
  assert.equal(calls, 0);
});

const fakeShortcuts = () => {
  const callbacks = new Map();
  return {
    callbacks,
    globalShortcut: {
      register: (accelerator, callback) => {
        if (callbacks.has(accelerator)) return false;
        callbacks.set(accelerator, callback);
        return true;
      },
      unregister: (accelerator) => {
        callbacks.delete(accelerator);
      },
    },
  };
};

test('two windows in calls keep their own shortcuts; one cleanup leaves the other bound', async () => {
  const { callbacks, globalShortcut } = fakeShortcuts();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut });
  const a = shell.bind([key('KeyA', { ctrl: true })], 'wc1');
  const b = shell.bind([key('KeyB', { ctrl: true })], 'wc2');
  assert.equal(callbacks.size, 2, 'the second window does not replace the first');
  assert.deepEqual(a.bound, [true]);
  assert.deepEqual(b.bound, [true]);
  callbacks.get('Control+A')();
  assert.deepEqual((await shell.wait({ after: a.seq, timeoutMs: 1 }, 'wc1')).presses, [0]);
  assert.deepEqual((await shell.wait({ after: b.seq, timeoutMs: 1 }, 'wc2')).presses, []);
  // the first window's call ends: only its key goes
  shell.bind([], 'wc1');
  assert.deepEqual([...callbacks.keys()], ['Control+B']);
  const stale = await shell.wait({ after: a.seq, timeoutMs: 1 }, 'wc1');
  assert.notEqual(stale.generation, a.generation, 'the old poll of the first window stops');
  callbacks.get('Control+B')();
  assert.deepEqual((await shell.wait({ after: b.seq, timeoutMs: 1 }, 'wc2')).presses, [0]);
  shell.close();
  assert.equal(callbacks.size, 0);
});

test('a key bound by two windows goes to the one that bound it last, then back', async () => {
  const { callbacks, globalShortcut } = fakeShortcuts();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut });
  const first = shell.bind([key('KeyA', { ctrl: true })], 'wc1');
  const second = shell.bind([key('KeyC', { alt: true }), key('KeyA', { ctrl: true })], 'wc2');
  assert.equal(callbacks.size, 2);
  assert.deepEqual(second.bound, [true, true]);
  assert.equal(shell.info('wc1').bound[0], false, 'the first window lost the shared key');
  assert.equal(shell.info('wc1').path, 'x11', 'but keeps polling for when it comes back');
  callbacks.get('Control+A')();
  assert.deepEqual((await shell.wait({ after: second.seq, timeoutMs: 1 }, 'wc2')).presses, [1]);
  assert.deepEqual((await shell.wait({ after: first.seq, timeoutMs: 1 }, 'wc1')).presses, []);
  // re-binding the first window (another clip key) does not steal the key back
  const again = shell.bind([key('KeyA', { ctrl: true }), key('KeyD', { ctrl: true })], 'wc1');
  assert.deepEqual(again.bound, [false, true]);
  // the second window's call ends: the first window gets the key back
  shell.release('wc2');
  assert.ok(callbacks.has('Control+A'));
  assert.ok(!callbacks.has('Alt+C'));
  callbacks.get('Control+A')();
  assert.deepEqual((await shell.wait({ after: again.seq, timeoutMs: 1 }, 'wc1')).presses, [0]);
  shell.close();
});

test('a closed or reloaded window drops its bindings', () => {
  const { EventEmitter } = require('node:events');
  const { callbacks, globalShortcut } = fakeShortcuts();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut });
  const one = Object.assign(new EventEmitter(), { id: 1 });
  const two = Object.assign(new EventEmitter(), { id: 2 });
  shell.bind([key('KeyA', { ctrl: true })], shell.ownerFor(one));
  shell.bind([key('KeyB', { ctrl: true })], shell.ownerFor(two));
  assert.equal(shell.ownerFor(one), shell.ownerFor(one));
  one.emit('destroyed');
  assert.deepEqual([...callbacks.keys()], ['Control+B']);
  two.emit('did-navigate');
  assert.equal(callbacks.size, 0);
  assert.equal(one.listenerCount('did-navigate'), 1);
});

test('a window whose renderer died drops its bindings, also when it is not reloaded (S18)', () => {
  const { EventEmitter } = require('node:events');
  const { callbacks, globalShortcut } = fakeShortcuts();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut });
  const crashed = Object.assign(new EventEmitter(), { id: 7 });
  const other = Object.assign(new EventEmitter(), { id: 8 });
  shell.bind([key('KeyA', { ctrl: true })], shell.ownerFor(crashed));
  const info = shell.bind([key('KeyA', { ctrl: true })], shell.ownerFor(other));
  shell.bind([key('KeyA', { ctrl: true })], shell.ownerFor(crashed)); // re-bind keeps its rank
  assert.deepEqual(info.bound, [true]);
  other.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(shell.info(shell.ownerFor(crashed)).bound[0], true, 'the key goes to the live window');
  crashed.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(callbacks.size, 0, 'no key stays grabbed');
});

test('a key lost to another window is still reported as handled by the shell (S10)', () => {
  const { globalShortcut } = fakeShortcuts();
  const shell = createSoundboardHotkeys({ env: { XDG_SESSION_TYPE: 'x11' }, globalShortcut });
  shell.bind([key('KeyA', { ctrl: true })], 'wc1');
  shell.bind([key('KeyA', { ctrl: true })], 'wc2');
  const first = shell.info('wc1');
  assert.deepEqual(first.bound, [false]);
  assert.deepEqual(first.native, [true]);
});
