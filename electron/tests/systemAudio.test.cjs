const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSystemAudio, systemAudioSupport, helperName, WINDOWS_MIN_BUILD, BLOCK_BYTES, MESSAGE_BYTES, MAX_IN_FLIGHT } = require('../lib/systemAudio.cjs');
/** Stands in for MessageChannelMain: port1 stays in the main process, port2 goes to the page. */
function fakeChannel(channels) {
  const port1 = new EventEmitter(), port2 = { closed: false, close() { this.closed = true; } };
  port1.sent = []; port1.started = false; port1.closed = false;
  port1.postMessage = (data) => port1.sent.push(data);
  port1.start = () => { port1.started = true; };
  port1.close = () => { port1.closed = true; };
  port1.ack = () => port1.emit('message', { data: 'ack', ports: [] });
  const channel = { port1, port2 };
  channels.push(channel);
  return channel;
}
function setup(options = {}) {
  const children = [], sent = [], channels = [], delivered = [];
  const capture = createSystemAudio({
    helper: '/fixed/helper', send: (data) => sent.push(data),
    createChannel: () => fakeChannel(channels), deliverPort: (id, port) => delivered.push({ id, port }),
    ...options,
    spawnProcess: (file, args) => {
      assert.equal(file, '/fixed/helper');
      assert.deepEqual(args, [String(process.pid)]);
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.killed = [];
      child.kill = (signal) => { child.killed.push(signal); queueMicrotask(() => child.emit('exit', 0)); };
      children.push(child); return child;
    },
  });
  const start = async () => {
    const pending = capture.start(), child = children.at(-1);
    child.stderr.emit('data', Buffer.from('REA'));
    child.stderr.emit('data', Buffer.from('DY\n'));
    return { id: await pending, child, port: channels.at(-1).port1 };
  };
  return { capture, children, sent, channels, delivered, start };
}
test('each capture hands the page its own port before the helper is ready', async () => {
  const env = setup();
  const pending = env.capture.start();
  assert.equal(env.delivered.length, 1);
  assert.equal(env.delivered[0].port, env.channels[0].port2);
  assert.equal(env.channels[0].port1.started, true);
  env.children[0].stderr.emit('data', Buffer.from('READY\n'));
  const id = await pending;
  assert.equal(env.delivered[0].id, id);
  env.capture.close();
  assert.equal(env.channels[0].port1.closed, true);
});
test('PCM is reframed across arbitrary pipe boundaries, bounded by the worklet\'s acks', async () => {
  const env = setup(); const { child, port } = await env.start();
  child.stdout.emit('data', Buffer.alloc(7, 1));
  assert.equal(port.sent.length, 0);
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES - 7, 2));
  assert.equal(port.sent[0].length, MESSAGE_BYTES);
  assert.equal(port.sent[0][6], 1); assert.equal(port.sent[0][7], 2);
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES * 100));
  assert.equal(port.sent.length, MAX_IN_FLIGHT);
  port.emit('message', { data: 'something else' });
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES)); assert.equal(port.sent.length, MAX_IN_FLIGHT);
  port.ack();
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES)); assert.equal(port.sent.length, MAX_IN_FLIGHT + 1);
  // no PCM over IPC any more
  assert.equal(env.sent.length, 0);
  env.capture.close();
});
test('two 10 ms helper blocks go out as one 20 ms message', async () => {
  const env = setup(); const { child, port } = await env.start();
  assert.equal(MESSAGE_BYTES, 2 * BLOCK_BYTES);
  child.stdout.emit('data', Buffer.alloc(BLOCK_BYTES, 1));
  assert.equal(port.sent.length, 0);
  child.stdout.emit('data', Buffer.alloc(BLOCK_BYTES, 2));
  assert.equal(port.sent.length, 1);
  assert.equal(port.sent[0][BLOCK_BYTES - 1], 1); assert.equal(port.sent[0][BLOCK_BYTES], 2);
  // the copy owns exactly its bytes, not the pipe's pooled buffer
  assert.equal(port.sent[0].buffer.byteLength, MESSAGE_BYTES);
  env.capture.close();
});
test('PCM before READY is not sent', async () => {
  const env = setup();
  const pending = env.capture.start();
  env.children[0].stdout.emit('data', Buffer.alloc(MESSAGE_BYTES));
  assert.equal(env.channels[0].port1.sent.length, 0);
  env.capture.close();
  await assert.rejects(pending);
});
test('old stops, exits and PCM cannot interfere with a newer share', async () => {
  const env = setup(); const first = await env.start(); const second = await env.start();
  assert.equal(first.port.closed, true);
  env.capture.stop(first.id);
  first.child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES));
  first.child.emit('exit', 0);
  first.child.emit('close', 0);
  assert.equal(second.child.killed.length, 0);
  second.child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES));
  assert.equal(first.port.sent.length, 0);
  assert.equal(second.port.sent.length, 1);
  assert.equal(env.sent.length, 0);
  env.capture.close();
});
test('missing helper and audio-server errors reject start and release the child', async () => {
  for (const error of ['spawn', 'server']) {
    const env = setup(); const pending = env.capture.start();
    const rejected = assert.rejects(pending);
    const child = env.children[0];
    if (error === 'spawn') child.emit('error', new Error('ENOENT'));
    else child.stderr.emit('data', Buffer.from('ERROR Audio server unavailable\n'));
    await rejected;
    assert.equal(child.killed[0], 'SIGTERM'); assert.ok(env.sent[0].error);
  }
});
test('closing during setup rejects the handshake; a hung helper is timed out', async () => {
  const env = setup({ timeoutMs: 10 });
  await assert.rejects(env.capture.start(), /ready/);
  assert.ok(env.sent[0].error.includes('ready'));
  const second = env.capture.start(); const rejected = assert.rejects(second, /canceled/);
  env.capture.close(); await rejected;
});
test('INFO and WARN helper lines are logged but keep the capture and its audio running', async () => {
  const lines = [];
  const env = setup({ log: (line) => lines.push(line) }); const { id, child, port } = await env.start();
  child.stderr.emit('data', Buffer.from('WARN Application audio monitor failed: Entity killed; sink input 7 (app "Firefox", binary "firefox", sink "easyeffects_sink"), not capturing this stream\nINFO Monitoring sink input 8\n'));
  child.stderr.emit('data', Buffer.from('WARN split '));
  child.stderr.emit('data', Buffer.from('line\n'));
  assert.equal(env.sent.length, 0); assert.equal(child.killed.length, 0);
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES));
  assert.equal(port.sent.length, 1); assert.equal(env.sent.length, 0); assert.ok(id);
  assert.ok(lines.some((line) => line.includes('Entity killed') && line.includes('easyeffects_sink') && line.includes('WARN')));
  assert.ok(lines.some((line) => line.includes('INFO Monitoring sink input 8')));
  assert.ok(lines.some((line) => line.endsWith('WARN split line')));
  assert.ok(lines.some((line) => line.endsWith('READY')));
  env.capture.close();
});
test('a burst of many complete helper lines is not mistaken for an invalid response', async () => {
  const env = setup(); const { child } = await env.start();
  child.stderr.emit('data', Buffer.from('WARN something happened to one stream\n'.repeat(300)));
  assert.equal(child.killed.length, 0); assert.equal(env.sent.length, 0);
  child.stderr.emit('data', Buffer.from('x'.repeat(5000)));
  assert.equal(child.killed[0], 'SIGTERM'); assert.match(env.sent[0].error, /Invalid/);
});
test('an ERROR helper line is logged and still ends the capture with its reason', async () => {
  const lines = [];
  const env = setup({ log: (line) => lines.push(line) }); const { id, child, port } = await env.start();
  child.stderr.emit('data', Buffer.from('ERROR Audio server disconnected or unavailable: Connection terminated\n'));
  assert.deepEqual(env.sent.at(-1), { id, error: 'Audio server disconnected or unavailable: Connection terminated' });
  assert.equal(child.killed[0], 'SIGTERM');
  assert.equal(port.closed, true);
  assert.ok(lines.some((line) => line.includes('Connection terminated')));
  child.stdout.emit('data', Buffer.alloc(MESSAGE_BYTES));
  assert.equal(port.sent.length, 0);
});
test('an unexpected helper exit is logged and reported once its pipes are drained', async () => {
  const lines = [];
  const env = setup({ log: (line) => lines.push(line) }); const { id, child } = await env.start();
  child.emit('exit', 1, null);
  assert.equal(env.sent.length, 0, 'waits for the rest of stderr');
  child.emit('close', 1, null);
  assert.deepEqual(env.sent, [{ id, error: 'System audio capture stopped' }]);
  assert.ok(lines.some((line) => line.includes('exited code=1')));
});
test('the helper\'s last ERROR line wins even when it is read after the exit', async () => {
  for (const terminated of [true, false]) {
    const env = setup(); const { id, child } = await env.start();
    child.emit('exit', 1, null);
    child.stderr.emit('data', Buffer.from(`ERROR No sound server: Connection refused${terminated ? '\n' : ''}`));
    child.emit('close', 1, null);
    assert.deepEqual(env.sent, [{ id, error: 'No sound server: Connection refused' }]);
  }
});
test('an exit without the pipes ever closing still fails, after a bounded wait', async () => {
  const env = setup({ exitGraceMs: 5 }); const { id, child } = await env.start();
  child.emit('exit', null, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(env.sent, [{ id, error: 'System audio capture stopped' }]);
  child.emit('close', null, 'SIGKILL');
  assert.equal(env.sent.length, 1);
});
test('system audio support: Linux always, Windows from build 19041 with the helper, never elsewhere', () => {
  assert.deepEqual(systemAudioSupport({ platform: 'linux' }), { available: true });
  assert.deepEqual(systemAudioSupport({ platform: 'darwin' }), { available: false });
  for (const release of ['10.0.19041', '10.0.19045', '10.0.22631', '10.0.26100']) {
    assert.deepEqual(systemAudioSupport({ platform: 'win32', release }), { available: true });
  }
  // older Windows: greyed out with a reason, never Chromium's loopback (it would echo the call)
  for (const release of ['10.0.18363', '6.3.9600', '', 'garbage']) {
    const support = systemAudioSupport({ platform: 'win32', release });
    assert.equal(support.available, false);
    assert.match(support.reason, /Windows 10 version 2004/);
  }
  const missing = systemAudioSupport({ platform: 'win32', release: '10.0.22631', helperExists: () => false });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /missing/);
  assert.equal(WINDOWS_MIN_BUILD, 19041);
  assert.equal(helperName('win32'), 'diddy-system-audio.exe');
  assert.equal(helperName('linux'), 'diddy-system-audio');
});
test('the helper starts without a console window', () => {
  let options;
  const capture = createSystemAudio({ helper: 'h', send: () => {}, spawnProcess: (_file, _args, opts) => {
    options = opts;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
  } });
  capture.start().catch(() => {});
  assert.equal(options.windowsHide, true);
  capture.close();
});
// S5: READY and the helper's first ERROR in one stderr chunk.
test('READY followed by an ERROR in the same chunk fails the start instead of resolving it', async () => {
  const env = setup();
  const pending = env.capture.start('page-chosen-id-1');
  const rejected = assert.rejects(pending, /driver disconnected/);
  env.children[0].stderr.emit('data', Buffer.from('READY\nERROR driver disconnected\n'));
  await rejected;
  assert.deepEqual(env.sent, [{ id: 'page-chosen-id-1', error: 'driver disconnected' }]);
  assert.equal(env.channels[0].port1.closed, true);
  assert.equal(env.children[0].killed[0], 'SIGTERM');
});
test('the page\'s capture id is used for the port and every error; bad ids get a fresh one', async () => {
  const env = setup();
  const pending = env.capture.start('page-chosen-id-2');
  assert.equal(env.delivered[0].id, 'page-chosen-id-2');
  env.children[0].stderr.emit('data', Buffer.from('READY\n'));
  assert.equal(await pending, 'page-chosen-id-2');
  env.children[0].stderr.emit('data', Buffer.from('ERROR gone\n'));
  assert.deepEqual(env.sent.at(-1), { id: 'page-chosen-id-2', error: 'gone' });
  for (const bad of ['short', 'x'.repeat(65), 'with space in it', '../../etc', 42, null]) {
    const again = setup();
    const start = again.capture.start(bad);
    assert.notEqual(again.delivered[0].id, bad);
    assert.match(again.delivered[0].id, /^[0-9a-f-]{36}$/);
    again.children[0].stderr.emit('data', Buffer.from('READY\n'));
    assert.equal(await start, again.delivered[0].id);
    again.capture.close();
  }
});
