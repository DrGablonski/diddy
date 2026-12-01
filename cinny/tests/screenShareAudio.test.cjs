// Run on the Mac: node --test --test-concurrency=1 tests/*.test.cjs
// All media APIs are mocked; these tests never request microphone/screen access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/call/screenShareAudio.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016 },
}).outputText;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 100; i += 1) await Promise.resolve(); };

// MessagePort with the queuing of the real one: messages wait until a handler is set.
class Port {
  constructor() { this.queue = []; this.closed = false; this.handler = null; this.sent = []; }
  set onmessage(handler) { this.handler = handler; this.drain(); }
  get onmessage() { return this.handler; }
  postMessage(data) {
    this.sent.push(data);
    const other = this.other;
    if (this.closed || other.closed) return;
    queueMicrotask(() => { if (!other.closed) { other.queue.push(data); other.drain(); } });
  }
  drain() { while (this.handler && this.queue.length && !this.closed) this.handler({ data: this.queue.shift() }); }
  close() { this.closed = true; }
}
class MessageChannel {
  constructor() { this.port1 = new Port(); this.port2 = new Port(); this.port1.other = this.port2; this.port2.other = this.port1; }
}
const pcm = (frames, value = 0.25) => new Float32Array(frames * 2).fill(value).buffer;
class Track extends EventTarget {
  constructor(kind) { super(); this.kind = kind; this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; } // Native stop() does NOT dispatch "ended".
  getSettings() { return { width: 1920, height: 1080, frameRate: 30 }; }
  applyConstraints(constraints) { this.appliedConstraints = constraints; return Promise.resolve(); }
}
class Stream {
  constructor() { this.video = new Track('video'); this.audio = []; }
  getVideoTracks() { return [this.video]; }
  getAudioTracks() { return this.audio; }
  getTracks() { return [this.video, ...this.audio]; }
  addTrack(track) { this.audio.push(track); }
}

function setup({ bridge = true, worklet, native, unavailable, enabled = true } = {}) {
  const calls = [], contexts = [], sockets = [], diagnostics = [], timers = new Map();
  const acquisitions = [], processors = [], workers = [], blobs = new Map(), listeners = [];
  let timerId = 0, statsStopped = 0, nodes = 0, modules = 0, blobId = 0;
  // The page's clock (deadlines); timers above never fire by themselves.
  const clock = { now: 1_000_000 };
  const window = {
    ...(native ? { __DIDDY_SYS_AUDIO__: native } : {}),
    ...(!native && bridge ? { __CINNY_SYS_AUDIO__: { port: 1, token: 'mock-fixture' } } : {}),
    ...(unavailable !== undefined ? { __DIDDY_SYS_AUDIO_UNAVAILABLE__: unavailable } : {}),
    location: { origin: 'http://localhost:1' },
    addEventListener: (type, listener) => { if (type === 'message') listeners.push(listener); },
    setTimeout: (callback) => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout: (id) => timers.delete(id),
  };
  /** Fires the newest timer (a backoff), leaving the setup timeout alone. */
  const runTimers = () => { const [id, callback] = [...timers.entries()].at(-1); timers.delete(id); callback(); };
  const navigator = {
    userActivation: { isActive: true },
    mediaDevices: {
      getDisplayMedia: (constraints) => {
        calls.push('native');
        const capture = deferred();
        capture.constraints = constraints;
        acquisitions.push(capture);
        return capture.promise;
      },
    },
  };
  class Blob { constructor(parts) { this.text = parts.join(''); } }
  const URL = {
    createObjectURL: (blob) => { const url = `blob:mock-${++blobId}`; blobs.set(url, blob.text); return url; },
    revokeObjectURL() {},
  };
  // The real worklet source, run against a minimal AudioWorkletGlobalScope.
  let Processor;
  class AudioWorkletProcessor { constructor() { this.port = pendingProcessorPort; } }
  let pendingProcessorPort;
  class AudioContext {
    constructor() {
      calls.push('audio'); contexts.push(this); this.state = 'running'; this.destinations = []; this.gains = [];
      this.audioWorklet = {
        addModule: async (url) => {
          modules += 1;
          await (worklet?.promise ?? Promise.resolve());
          vm.runInNewContext(blobs.get(url), {
            AudioWorkletProcessor, Float32Array, ArrayBuffer,
            registerProcessor: (_name, cls) => { Processor = cls; },
          });
        },
      };
    }
    resume() { if (this.state !== 'closed') this.state = 'running'; return Promise.resolve(); }
    suspend() { if (this.state !== 'closed') this.state = 'suspended'; return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    get closed() { return this.state === 'closed'; }
    createGain() { const gain = { gain: { value: 1 }, connect() {}, disconnect() {} }; this.gains.push(gain); return gain; }
    createMediaStreamDestination() {
      const track = new Track('audio');
      this.destinations.push(track);
      return { stream: { getAudioTracks: () => [track] } };
    }
  }
  class AudioWorkletNode {
    constructor() {
      nodes += 1;
      const channel = new MessageChannel();
      this.port = channel.port1;
      pendingProcessorPort = channel.port2;
      this.processor = new Processor();
      processors.push(this.processor);
    }
    connect() {}
    disconnect() {}
  }
  // The real socket worker source, with a mock WebSocket.
  class WebSocket {
    constructor(url) { this.url = url; sockets.push(this); this.closed = false; }
    close() { this.closed = true; }
    format() { this.onmessage?.({ data: JSON.stringify({ type: 'format' }) }); }
    busy() { this.onmessage?.({ data: JSON.stringify({ type: 'error', message: 'busy' }) }); }
    text(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    frame(buffer) { this.onmessage?.({ data: buffer }); }
  }
  class Worker {
    constructor(url) {
      workers.push(this);
      this.terminated = false;
      const self = { postMessage: (data) => queueMicrotask(() => { if (!this.terminated) this.onmessage?.({ data }); }), close: () => { this.terminated = true; } };
      this.self = self;
      vm.runInNewContext(blobs.get(url), { self, WebSocket, JSON });
    }
    postMessage(data) { queueMicrotask(() => { if (!this.terminated) this.self.onmessage?.({ data }); }); }
    terminate() { this.terminated = true; }
  }
  const exports = {};
  const mocks = {
    react: {},
    '../diagnostics': { diag: (line) => diagnostics.push(line) },
    './codecPreference': { capShareConstraints: (o) => o },
    './streamStats': {
      trackPeerConnections() {},
      startStatsLogging: () => () => { statsStopped += 1; },
    },
  };
  let stored = enabled ? null : 'false';
  vm.runInNewContext(compiled, {
    exports, window, AudioContext, AudioWorkletNode, WebSocket, Worker, MessageChannel, DOMException, Error, Blob, Event, URL,
    Date: { now: () => clock.now }, Math,
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value; } },
    require: (id) => { if (!(id in mocks)) throw new Error(id); return mocks[id]; },
  }, { filename });
  const win = { navigator, document: { hasFocus: () => true } };
  exports.installScreenShareAudio(win);
  /** The Electron preload forwarding the main process's port to the page. */
  const postPort = (id, port, overrides = {}) => listeners.forEach((listener) => listener({
    source: window, origin: window.location.origin, data: { type: 'diddy:system-audio-port', id }, ports: [port], ...overrides,
  }));
  /** The main-process end of a native capture's port; its other end goes to the page. */
  const deliverPort = (id) => { const channel = new MessageChannel(); postPort(id, channel.port2); return channel.port1; };
  return {
    ...exports, calls, contexts, sockets, diagnostics, timers, acquisitions, processors, workers, runTimers, postPort, deliverPort, clock,
    capture: (options = { video: true, audio: true }) => navigator.mediaDevices.getDisplayMedia(options),
    statsStopped: () => statsStopped,
    nodes: () => nodes,
    modules: () => modules,
    async complete(promise, stream = new Stream()) {
      acquisitions.at(-1).resolve(stream);
      await flush();
      sockets.at(-1)?.format();
      await flush();
      return promise;
    },
  };
}

test('native capture is invoked synchronously before optional audio; overlapping starts are rejected', async () => {
  const env = setup();
  const first = env.capture();
  assert.deepEqual(env.calls, ['native', 'audio']);
  await assert.rejects(env.capture(), { name: 'InvalidStateError' });
  assert.equal(env.acquisitions.length, 1);
  const stream = await env.complete(first);
  stream.video.stop();
  assert.equal(env.timers.size, 0);
});

test('picker rejection releases audio resources and permits retry', async () => {
  const env = setup();
  const first = env.capture();
  const rejected = assert.rejects(first, { name: 'NotAllowedError' });
  env.acquisitions[0].reject(new DOMException('Canceled by user', 'NotAllowedError'));
  await rejected;
  // kept for the next share, but idle
  assert.equal(env.contexts[0].state, 'suspended');
  assert.equal(env.timers.size, 0);
  const stream = await env.complete(env.capture());
  stream.video.stop();
});

test('programmatic video stop cleans up audio and stats once; later natural ended is harmless', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  assert.equal(stream.audio.length, 1);
  stream.video.stop();
  stream.video.dispatchEvent(new Event('ended'));
  stream.video.stop();
  await flush();
  assert.equal(env.statsStopped(), 1);
  assert.equal(env.contexts[0].state, 'suspended');
  assert.equal(env.sockets[0].closed, true);
  assert.equal(env.workers[0].terminated, true);
  assert.equal(stream.audio[0].readyState, 'ended');
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
});

test('natural video ending also cleans up the share', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  stream.video.readyState = 'ended';
  stream.video.dispatchEvent(new Event('ended'));
  assert.equal(env.statsStopped(), 1);
  assert.equal(env.contexts[0].state, 'suspended');
});

test('ending video during worklet loading settles promptly and never attaches late audio', async () => {
  const worklet = deferred(), env = setup({ worklet });
  const capture = env.capture(), rejected = assert.rejects(capture, { name: 'AbortError' });
  const stream = new Stream();
  env.acquisitions[0].resolve(stream);
  await flush();
  stream.video.stop();
  await rejected;
  assert.equal(env.timers.size, 0);
  worklet.resolve();
  await flush();
  assert.equal(env.nodes(), 0);
  assert.equal(env.sockets.length, 0);
  assert.equal(stream.audio.length, 0);
});

test('canceling a pending handshake immediately settles it and ends its unpublished track', async () => {
  const env = setup();
  const pending = env.screenShareAudio.begin();
  const finished = pending.finish(), rejected = assert.rejects(finished, { name: 'AbortError' });
  await flush();
  assert.equal(env.sockets.length, 1);
  pending.cancel();
  await rejected;
  assert.equal(env.timers.size, 0);
  assert.equal(env.contexts[0].destinations[0].readyState, 'ended');
  assert.equal(env.screenShareAudio.getSnapshot().error, undefined);
});

test('the audio setup timeout covers worklet loading as well as the socket', async () => {
  const env = setup({ worklet: deferred() });
  const finished = env.screenShareAudio.begin().finish();
  const rejected = assert.rejects(finished, /timed out preparing system audio/);
  for (const callback of [...env.timers.values()]) callback();
  await rejected;
  assert.equal(env.contexts[0].closed, true);
  assert.equal(env.timers.size, 0);
});

test('late stopping of an old video cannot end a newer audio session', async () => {
  const env = setup();
  const first = await env.complete(env.capture());
  const second = await env.complete(env.capture());
  first.video.stop();
  assert.equal(env.screenShareAudio.isCurrent(second.audio[0]), true);
  assert.equal(env.contexts.length, 1);
  assert.equal(env.contexts[0].state, 'running');
  assert.equal(env.sockets[1].closed, false);
  second.video.stop();
});

test('a busy audio bridge is retried with a short backoff, then audio connects', async () => {
  const env = setup();
  const capture = env.capture(), stream = new Stream();
  env.acquisitions[0].resolve(stream);
  await flush();
  env.sockets[0].busy();
  await flush();
  assert.equal(env.sockets[0].closed, true);
  assert.equal(env.sockets.length, 1);
  env.runTimers(); // the backoff, not the setup timeout
  await flush();
  assert.equal(env.sockets.length, 2);
  env.sockets[1].format();
  assert.equal(await capture, stream);
  assert.equal(stream.audio.length, 1);
  assert.equal(env.screenShareAudio.getSnapshot().error, undefined);
  stream.video.stop();
});

test('a bridge that stays busy is retried until the setup deadline, then falls back to live video', async () => {
  const env = setup();
  const capture = env.capture(), stream = new Stream();
  env.acquisitions[0].resolve(stream);
  await flush();
  const started = env.clock.now;
  const budgets = [];
  let retries = 0;
  for (;;) {
    budgets.push(Number(new URL(env.sockets.at(-1).url).searchParams.get('budget')));
    env.sockets.at(-1).busy();
    await flush();
    if (env.timers.size < 2) break; // no backoff timer: given up
    const [id, backoff] = [...env.timers.entries()].at(-1);
    env.timers.delete(id);
    env.clock.now += 500; // the backoff plus the bridge's own 750 ms claim wait, roughly
    backoff();
    await flush();
    retries += 1;
    assert.ok(retries < 100, 'retries are bounded');
  }
  // far more than the old fixed 6 retries (about 7 s): the page waits as long as its deadline allows
  assert.ok(retries > 20, `retries=${retries}`);
  assert.ok(env.clock.now - started > 12000);
  assert.ok(env.clock.now - started <= 15000);
  // every attempt tells the bridge how long the page still waits, shrinking with the deadline
  assert.equal(budgets[0], 15000 - 500);
  assert.ok(budgets.every((budget, i) => i === 0 || budget < budgets[i - 1]));
  assert.ok(budgets.at(-1) >= 1000);
  assert.equal(await capture, stream);
  assert.equal(stream.video.readyState, 'live');
  assert.equal(stream.audio.length, 0);
  assert.equal(env.contexts[0].state, 'suspended');
  assert.equal(env.workers[0].terminated, true);
  assert.equal(env.screenShareAudio.getSnapshot().error, 'busy');
  assert.equal(env.timers.size, 0);
  stream.video.stop();
});

test('maximum capture dimensions also become ideal dimensions, without mutating the caller', async () => {
  const env = setup();
  const options = Object.freeze({ video: Object.freeze({
    width: Object.freeze({ max: 1920 }), height: Object.freeze({ max: 1080 }), frameRate: 30,
  }), audio: true });
  const capture = env.capture(options);
  const requested = env.acquisitions[0].constraints.video;
  assert.equal(requested.width.ideal, 1920);
  assert.equal(requested.height.ideal, 1080);
  assert.equal(requested.width.max, 1920);
  assert.equal(options.video.width.ideal, undefined);
  const stream = new Stream();
  let settings = { width: 640, height: 360, frameRate: 30 };
  stream.video.getSettings = () => settings;
  stream.video.applyConstraints = async (c) => {
    settings = { width: c.width.ideal, height: c.height.ideal, frameRate: c.frameRate };
  };
  await env.complete(capture, stream);
  assert.equal(stream.video.getSettings().width, 1920);
  assert.equal(stream.video.getSettings().height, 1080);
  stream.video.stop();
  assert.equal(env.timers.size, 0);
});

test('an explicit caller ideal resolution is preserved, not replaced with its maximum', async () => {
  const env = setup();
  const capture = env.capture({ video: { width: { ideal: 1280, max: 1920 }, height: { ideal: 720, max: 1080 } } });
  assert.equal(env.acquisitions[0].constraints.video.width.ideal, 1280);
  assert.equal(env.acquisitions[0].constraints.video.height.ideal, 720);
  const stream = await env.complete(capture);
  assert.equal(stream.video.appliedConstraints.width.ideal, 1280);
  stream.video.stop();
});

test('failed live-source resolution adjustment does not prevent sharing', async () => {
  const env = setup();
  const capture = env.capture({ video: { width: { max: 1920 }, height: { max: 1080 } } });
  const stream = new Stream();
  stream.video.applyConstraints = () => Promise.reject(new DOMException('Unsupported', 'OverconstrainedError'));
  assert.equal(await env.complete(capture, stream), stream);
  assert.equal(stream.video.readyState, 'live');
  assert.equal(env.diagnostics.some((line) => line.includes('quality adjustment failed')), true);
  stream.video.stop();
});

test('without the desktop bridge, screen capture remains video-only and uses no AudioContext', async () => {
  const env = setup({ bridge: false });
  const stream = await env.complete(env.capture());
  assert.equal(env.contexts.length, 0);
  assert.equal(stream.audio.length, 0);
  stream.video.stop();
});

function nativeBridge() {
  const listeners = new Set(), stopped = [], starts = [];
  return {
    starts, stopped, listeners,
    start(id) { const d = deferred(); d.id = id; starts.push(d); return d.promise; },
    stop(id) { stopped.push(id); return Promise.resolve(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(message) { listeners.forEach((listener) => listener(message)); },
  };
}
test('Linux transport attaches a separate audio track and tears down only its own capture', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); await flush();
  const main = env.deliverPort('linux-1');
  const stream = await capture;
  assert.equal(stream.audio.length, 1); assert.equal(env.sockets.length, 0);
  assert.equal(env.screenShareAudio.getSnapshot().active, true);
  stream.video.stop();
  assert.deepEqual(native.stopped, ['linux-1']); assert.equal(native.listeners.size, 0);
  await flush();
  assert.equal(main.other.closed, true, 'the worklet closed its end of the port');
});
test('Linux PCM goes from the port straight to the worklet, which acknowledges every chunk', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  // the port may arrive before the start answer (it is parked until asked for)
  const main = env.deliverPort('linux-1');
  native.starts[0].resolve('linux-1');
  const stream = await capture;
  const acks = [];
  main.onmessage = ({ data }) => acks.push(data);
  main.postMessage(new Uint8Array(pcm(960)));
  main.postMessage(new Uint8Array(pcm(960)));
  await flush();
  assert.deepEqual(acks, ['ack', 'ack']);
  const processor = env.processors[0];
  assert.equal(processor.size, 1920);
  const left = new Float32Array(128), right = new Float32Array(128);
  processor.process([], [[left, right]]);
  assert.equal(left[0], 0.25); assert.equal(right[127], 0.25);
  stream.video.stop();
});
test('Linux audio error is visible while screen video remains live', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); env.deliverPort('linux-1'); const stream = await capture;
  native.emit({ id: 'linux-1', error: 'Audio server disconnected' });
  assert.equal(env.screenShareAudio.getSnapshot().error, 'Audio server disconnected');
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  assert.equal(stream.video.readyState, 'live'); stream.video.stop();
});
test('Linux late native start is stopped after video cancellation', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(), stream = new Stream();
  env.acquisitions[0].resolve(stream); await flush();
  stream.video.stop(); native.starts[0].resolve('late');
  await assert.rejects(capture, { name: 'AbortError' });
  await flush();
  assert.ok(native.stopped.includes('late')); assert.equal(native.listeners.size, 0);
});
test('ports from other windows, origins or with the wrong shape are ignored', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); await flush();
  const foreign = new MessageChannel();
  env.postPort('linux-1', foreign.port2, { source: {} });
  env.postPort('linux-1', foreign.port2, { origin: 'null' });
  env.postPort('linux-1', foreign.port2, { ports: [] });
  await flush();
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  env.deliverPort('linux-1');
  await capture;
  assert.equal(env.screenShareAudio.getSnapshot().active, true);
  env.screenShareAudio.stop();
});
test('a helper error before the port arrives fails the handshake: video only, error shown', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(), stream = new Stream(); env.acquisitions[0].resolve(stream); await flush();
  native.starts[0].resolve('linux-1'); await flush();
  native.emit({ id: 'linux-1', error: 'Audio server unavailable' });
  assert.equal(await capture, stream);
  assert.equal(stream.audio.length, 0);
  assert.equal(env.screenShareAudio.getSnapshot().error, 'Audio server unavailable');
  assert.deepEqual(native.stopped, ['linux-1']);
  stream.video.stop();
});

test('older Windows: no capture, the share menu shows the option greyed out with the reason', async () => {
  const reason = 'Needs Windows 10 version 2004 or later.';
  const env = setup({ bridge: false, unavailable: reason });
  const snapshot = env.screenShareAudio.getSnapshot();
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.unavailableReason, reason);
  assert.equal(env.shareAudioOption({ ...snapshot, toggle() {} }).unavailable, reason);
  // sharing stays video-only and never starts an audio context
  const stream = await env.complete(env.capture());
  assert.equal(stream.audio.length, 0);
  assert.equal(env.contexts.length, 0);
  stream.video.stop();
});

test('share menu option: toggle with a bridge, nothing without bridge or reason', () => {
  const toggle = () => {};
  const native = { start: async () => 'id', stop: async () => {}, subscribe: () => () => {} };
  const withBridge = setup({ native, unavailable: 'ignored when a bridge exists' });
  const snapshot = withBridge.screenShareAudio.getSnapshot();
  assert.equal(snapshot.unavailableReason, undefined);
  const option = withBridge.shareAudioOption({ ...snapshot, toggle });
  assert.equal(option.enabled, true);
  assert.equal(option.onToggle, toggle);
  const browser = setup({ bridge: false });
  assert.equal(browser.shareAudioOption({ ...browser.screenShareAudio.getSnapshot(), toggle }), null);
  const blank = setup({ bridge: false, unavailable: '' });
  assert.equal(blank.shareAudioOption({ ...blank.screenShareAudio.getSnapshot(), toggle }), null);
});

// LiveKit unpublishes a screen-share audio track only on its "ended" event, which stop() never fires.
const endedEvents = (track) => {
  const seen = [];
  track.addEventListener('ended', () => seen.push('ended'));
  return seen;
};
test('a capture that ends by itself ends the published track for LiveKit', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); env.deliverPort('linux-1'); const stream = await capture;
  const ended = endedEvents(stream.audio[0]);
  native.emit({ id: 'linux-1', error: 'Audio server disconnected' });
  assert.deepEqual(ended, ['ended']);
  assert.equal(stream.audio[0].readyState, 'ended');
  stream.video.stop();
  assert.deepEqual(ended, ['ended']);
});
test('the picture ending also ends the share sound for LiveKit', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const ended = endedEvents(stream.audio[0]);
  stream.video.stop();
  assert.deepEqual(ended, ['ended']);
});
test('LiveKit stopping the track itself gets no extra ended event', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const ended = endedEvents(stream.audio[0]);
  stream.audio[0].stop();
  assert.deepEqual(ended, []);
  await flush();
  assert.equal(env.sockets[0].closed, true);
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  stream.video.stop();
  assert.deepEqual(ended, []);
});
test('leaving the call while sharing ends the share sound for LiveKit', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const ended = endedEvents(stream.audio[0]);
  env.screenShareAudio.stop();
  assert.deepEqual(ended, ['ended']);
  // the call ended: its context is released
  assert.equal(env.contexts[0].state, 'closed');
  stream.video.stop();
});
test('an unpublished track of a canceled handshake gets no ended event', async () => {
  const env = setup();
  const pending = env.screenShareAudio.begin();
  const finished = pending.finish(), rejected = assert.rejects(finished, { name: 'AbortError' });
  await flush();
  const ended = endedEvents(env.contexts[0].destinations[0]);
  pending.cancel();
  await rejected;
  assert.deepEqual(ended, []);
});

// "Share system sound" off must mean no native capture at all, not a muted one.
test('sharing with system sound off starts no capture and publishes no audio track', async () => {
  const native = nativeBridge(), env = setup({ native, enabled: false });
  const stream = await env.complete(env.capture());
  assert.equal(stream.audio.length, 0);
  assert.equal(native.starts.length, 0);
  assert.equal(env.contexts.length, 0);
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  // the share menu still offers the toggle
  const option = env.shareAudioOption({ ...env.screenShareAudio.getSnapshot(), toggle() {} });
  assert.equal(option.enabled, false);
  stream.video.stop();
  const mac = setup({ enabled: false });
  const macStream = await mac.complete(mac.capture());
  assert.equal(macStream.audio.length, 0);
  assert.equal(mac.workers.length, 0);
  assert.equal(mac.sockets.length, 0);
});
test('turning system sound off during the handshake publishes no track and shows no error', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(), stream = new Stream(); env.acquisitions[0].resolve(stream); await flush();
  env.screenShareAudio.setEnabled(false);
  const { id } = native.starts[0];
  // the main process gets the stop for the id it is starting right away
  assert.deepEqual(native.stopped, [id]);
  native.starts[0].resolve(id); await flush();
  assert.equal(await capture, stream);
  assert.equal(stream.audio.length, 0);
  assert.deepEqual(native.stopped, [id]);
  assert.equal(env.screenShareAudio.getSnapshot().error, undefined);
  stream.video.stop();
});
test('Linux: turning system sound off stops the helper behind the track, on starts a new one', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); env.deliverPort('linux-1');
  const stream = await capture;
  const track = stream.audio[0], ended = endedEvents(track);
  env.screenShareAudio.setEnabled(false);
  assert.deepEqual(native.stopped, ['linux-1']);
  assert.equal(track.readyState, 'live'); assert.deepEqual(ended, []);
  assert.equal(env.contexts[0].gains[0].gain.value, 0);
  assert.equal(env.screenShareAudio.getSnapshot().active, true);
  env.screenShareAudio.setEnabled(true);
  assert.equal(native.starts.length, 2);
  native.starts[1].resolve('linux-2'); await flush();
  const main = env.deliverPort('linux-2');
  await flush();
  assert.equal(env.contexts[0].gains[0].gain.value, 1);
  main.postMessage(new Uint8Array(pcm(480)));
  await flush();
  assert.equal(env.processors[0].size, 480);
  assert.equal(env.screenShareAudio.isCurrent(track), true);
  stream.video.stop();
  assert.deepEqual(native.stopped, ['linux-1', 'linux-2']);
});
test('macOS: turning system sound off closes the socket, on reconnects (also through busy)', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  env.screenShareAudio.setEnabled(false);
  await flush();
  assert.equal(env.sockets[0].closed, true);
  assert.equal(env.workers[0].terminated, true);
  assert.equal(stream.audio[0].readyState, 'live');
  env.screenShareAudio.setEnabled(true);
  await flush();
  env.sockets[1].busy(); await flush();
  env.runTimers(); await flush();
  env.sockets[2].format(); await flush();
  env.sockets[2].frame(pcm(480));
  await flush();
  assert.equal(env.processors[0].size, 480);
  assert.equal(env.screenShareAudio.getSnapshot().active, true);
  stream.video.stop();
});
test('a failed restart after turning sound back on ends the audio track, the picture stays', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  native.starts[0].resolve('linux-1'); env.deliverPort('linux-1');
  const stream = await capture;
  const ended = endedEvents(stream.audio[0]);
  env.screenShareAudio.setEnabled(false);
  env.screenShareAudio.setEnabled(true);
  native.starts[1].reject(new Error('Audio server unavailable'));
  await flush();
  assert.deepEqual(ended, ['ended']);
  assert.equal(env.screenShareAudio.getSnapshot().error, 'Audio server unavailable');
  assert.equal(stream.video.readyState, 'live');
  stream.video.stop();
});

test('one AudioContext and one worklet module serve every share of a call', async () => {
  const env = setup();
  for (let i = 0; i < 3; i += 1) {
    const stream = await env.complete(env.capture());
    assert.equal(stream.audio.length, 1);
    assert.equal(env.contexts[0].state, 'running');
    stream.video.stop();
    assert.equal(env.contexts[0].state, 'suspended');
  }
  assert.equal(env.contexts.length, 1);
  assert.equal(env.modules(), 1);
  assert.equal(env.nodes(), 3);
  env.screenShareAudio.stop();
  assert.equal(env.contexts[0].state, 'closed');
  // the next call gets a fresh context
  const stream = await env.complete(env.capture());
  assert.equal(env.contexts.length, 2);
  stream.video.stop();
});

test('socket worker: frames go straight to the worklet port, bounded by unacknowledged chunks', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const socket = env.sockets[0];
  assert.match(socket.url, /^ws:\/\/127\.0\.0\.1:1\/\?token=mock-fixture&budget=\d+$/);
  socket.frame(pcm(480));
  await flush();
  assert.equal(env.processors[0].size, 480);
  // the worklet stalls: its port stops answering; the worker sends at most 20 unacknowledged frames
  const workletEnd = env.processors[0].source;
  workletEnd.onmessage = null;
  for (let i = 0; i < 50; i += 1) socket.frame(pcm(480));
  await flush();
  assert.equal(workletEnd.queue.length, 20);
  stream.video.stop();
});
test('worklet: detach drops held audio; byte views at any offset are read correctly', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const processor = env.processors[0];
  const bytes = new Uint8Array(4 + 8 * 4);
  new Float32Array(bytes.buffer, 4, 8).fill(0.5);
  processor.push(new Uint8Array(bytes.buffer, 4, 32));
  assert.equal(processor.size, 4);
  const odd = new Uint8Array(33);
  odd.set(new Uint8Array(new Float32Array(8).fill(-0.5).buffer), 1);
  processor.push(odd.subarray(1));
  assert.equal(processor.size, 8);
  assert.equal(processor.left[4], -0.5);
  processor.attach(null);
  assert.equal(processor.size, 0);
  stream.video.stop();
});
test('a socket that closes after the handshake ends the share sound for LiveKit', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const ended = endedEvents(stream.audio[0]);
  env.sockets[0].onclose();
  await flush();
  assert.deepEqual(ended, ['ended']);
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  assert.equal(stream.video.readyState, 'live');
  stream.video.stop();
});

// S5: READY and an ERROR in the same moment. The error reaches the page before the start answer.
test('a helper error that arrives before the start answer still fails the handshake', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(), stream = new Stream();
  env.acquisitions[0].resolve(stream); await flush();
  const { id } = native.starts[0];
  assert.equal(typeof id, 'string');
  assert.ok(id.length >= 8);
  const main = env.deliverPort(id); // the port comes first, before READY
  native.emit({ id, error: 'driver disconnected' });
  native.starts[0].resolve(id);
  assert.equal(await capture, stream);
  assert.equal(stream.audio.length, 0);
  const snapshot = env.screenShareAudio.getSnapshot();
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.error, 'driver disconnected');
  assert.deepEqual(native.stopped, [id]);
  await flush();
  assert.equal(main.other.closed, true, 'the dead port is not kept');
  stream.video.stop();
});
test('the page picks a new capture id for every start', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(); env.acquisitions[0].resolve(new Stream()); await flush();
  const first = native.starts[0].id;
  native.starts[0].resolve(first); env.deliverPort(first);
  const stream = await capture;
  env.screenShareAudio.setEnabled(false);
  env.screenShareAudio.setEnabled(true);
  assert.notEqual(native.starts[1].id, first);
  stream.video.stop();
});

// S16: a failed start must not leave the port the main process already sent.
test('a rejected start closes the port that came before it, and one that comes later', async () => {
  const native = nativeBridge(), env = setup({ native });
  const capture = env.capture(), stream = new Stream();
  env.acquisitions[0].resolve(stream); await flush();
  const { id } = native.starts[0];
  const early = env.deliverPort(id);
  native.starts[0].reject(new Error('Audio server unavailable'));
  assert.equal(await capture, stream);
  await flush();
  assert.equal(early.other.closed, true);
  const late = env.deliverPort(id);
  assert.equal(late.other.closed, true);
  assert.equal(env.screenShareAudio.getSnapshot().error, 'Audio server unavailable');
  stream.video.stop();
});

// S15: the bridge says why it ends a running capture, then closes the socket.
test('macOS: the bridge\'s reason for ending a running capture reaches the status', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  const ended = endedEvents(stream.audio[0]);
  env.sockets[0].text({ type: 'error', message: 'the output device went away' });
  env.sockets[0].onclose();
  await flush();
  assert.deepEqual(ended, ['ended']);
  assert.equal(env.screenShareAudio.getSnapshot().error, 'the output device went away');
  assert.equal(stream.video.readyState, 'live');
  stream.video.stop();
});
test('macOS: a socket that just closes after the handshake ends quietly, without an error', async () => {
  const env = setup();
  const stream = await env.complete(env.capture());
  env.sockets[0].text({ type: 'stats', value: 1 });
  env.sockets[0].onclose();
  await flush();
  assert.equal(env.screenShareAudio.getSnapshot().error, undefined);
  assert.equal(env.screenShareAudio.getSnapshot().active, false);
  stream.video.stop();
});
