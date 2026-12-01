/**
 * Screen-share audio for the desktop app.
 *
 * The shells capture system audio natively: macOS over a loopback WebSocket, Linux and Windows
 * from the application-audio helper of the Electron shell (Windows: process loopback, which leaves
 * out Diddy's own process tree). This module turns that stream into a MediaStreamTrack and adds it
 * to the stream Element Call receives from getDisplayMedia(), so LiveKit publishes it as the
 * screen-share audio track.
 *
 * The PCM never passes through the page's main thread: a stalled main thread (sync, timeline,
 * decryption) used to cause dropouts. macOS: a dedicated Worker owns the WebSocket and forwards
 * frames over a MessagePort straight to the AudioWorklet. Electron: the main process hands the page
 * a MessagePort whose other end it writes the helper's PCM to; the page passes it to the worklet.
 * Both producers stop sending when the worklet has not acknowledged a bounded number of chunks.
 *
 * "Share system sound" off means no native capture at all (no helper, no macOS tap or privacy
 * indicator). A share started with it off publishes no audio track; turning it off during a share
 * stops the native capture behind the existing (then silent) track, turning it on starts it again.
 *
 * In a plain browser (no bridge injected) everything here is a no-op.
 */
import { useSyncExternalStore } from 'react';
import { diag } from '../diagnostics';
import { capShareConstraints } from './codecPreference';
import { startStatsLogging, trackPeerConnections } from './streamStats';

/** Electron reports only errors this way; the PCM comes over a MessagePort (see waitForPort). */
type NativeMessage = { id: string; error?: string };
type NativeBridge = {
  /**
   * The page picks the capture id: errors the helper reports right away (even in the same moment
   * as READY) carry an id the page already knows. Answers the id in use.
   */
  start: (id?: string) => Promise<string>;
  stop: (id: string) => Promise<void>;
  subscribe: (listener: (message: NativeMessage) => void) => () => void;
};
type SocketBridge = { port: number; token: string };
type Bridge = SocketBridge | NativeBridge;

const STORAGE_KEY = 'callScreenShareAudio';
const CONNECT_TIMEOUT_MS = 15000;
const WORKLET_NAME = 'cinny-system-audio';
/**
 * The macOS bridge answers "busy" while the previous share's capture still holds its slot (the
 * bridge itself waits up to 750 ms for it). Retry with these waits (the last one repeats) for as
 * long as the setup deadline leaves room for a helper start.
 */
const BUSY_RETRY_MS = [100, 200, 300, 400, 500];
/** A retry needs at least this much of the deadline left: claiming plus starting the helper. */
const MIN_ATTEMPT_MS = 1500;
/**
 * Each attempt tells the bridge how long the page still waits (`budget=`), minus this margin for
 * the answer to arrive. Claiming the slot and starting the helper share that one deadline.
 */
const BUDGET_MARGIN_MS = 500;
/** Longest error text the socket worker keeps for the end of a running capture. */
const MAX_ERROR_LENGTH = 300;
/** Unacknowledged 10 ms frames the socket worker sends to the worklet before it drops (200 ms). */
const SOCKET_MAX_IN_FLIGHT = 20;
/** Window message the Electron preload uses to hand over a capture's MessagePort. */
const PORT_MESSAGE = 'diddy:system-audio-port';
/** Ports that arrived before the page asked for them; more are closed (oldest first). */
const MAX_PARKED_PORTS = 4;
/** Ids of ended captures whose late ports are closed on arrival. */
const MAX_DEAD_IDS = 16;

// Ring buffer player. Waits for ~40ms before starting, and keeps latency under ~200ms by
// dropping the oldest samples when the producer runs ahead. The PCM arrives on a MessagePort of
// its own ("source"); every chunk is acknowledged on it so the producer can bound what it sends.
const WORKLET_SOURCE = `
class SystemAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000;
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.size = 0;
    this.playing = false;
    this.startThreshold = 1920;
    this.maxLatency = 9600;
    this.source = null;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'source') this.attach(m.port || null);
      else if (m.type === 'detach') this.attach(null);
    };
  }
  attach(port) {
    if (this.source) {
      this.source.onmessage = null;
      try { this.source.close(); } catch (e) { /* already closed */ }
    }
    this.source = port;
    // Never play the rest of an earlier capture.
    this.size = 0;
    this.playing = false;
    if (port) {
      port.onmessage = (e) => {
        if (this.source !== port) return;
        this.push(e.data);
        port.postMessage('ack');
      };
    }
  }
  push(data) {
    let samples;
    if (data instanceof ArrayBuffer) samples = new Float32Array(data, 0, data.byteLength >> 2);
    else if (ArrayBuffer.isView(data)) {
      const length = data.byteLength >> 2;
      samples = data.byteOffset % 4 === 0
        ? new Float32Array(data.buffer, data.byteOffset, length)
        : new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + length * 4));
    } else return;
    const frames = samples.length >> 1;
    for (let i = 0; i < frames; i++) {
      this.left[this.writePos] = samples[2 * i];
      this.right[this.writePos] = samples[2 * i + 1];
      this.writePos = (this.writePos + 1) % this.capacity;
      if (this.size < this.capacity) this.size++;
      else this.readPos = (this.readPos + 1) % this.capacity;
    }
    if (this.size > this.maxLatency) {
      const drop = this.size - this.maxLatency;
      this.readPos = (this.readPos + drop) % this.capacity;
      this.size -= drop;
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    const l = out[0];
    const r = out[1] || out[0];
    if (!this.playing && this.size >= this.startThreshold) this.playing = true;
    for (let i = 0; i < l.length; i++) {
      if (this.playing && this.size > 0) {
        l[i] = this.left[this.readPos];
        r[i] = this.right[this.readPos];
        this.readPos = (this.readPos + 1) % this.capacity;
        this.size--;
      } else {
        l[i] = 0;
        r[i] = 0;
        if (this.playing) this.playing = false;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', SystemAudioProcessor);
`;

// macOS: owns the bridge's WebSocket off the main thread. The page sends it the worklet's port
// ("port") and connection attempts ("connect"); it reports the handshake and the end of the socket,
// tagged with the attempt, and forwards binary frames directly to the worklet.
const SOCKET_WORKER_SOURCE = `
let socket = null;
let port = null;
let inFlight = 0;
const quiet = (s) => {
  s.onmessage = null; s.onerror = null; s.onclose = null;
  try { s.close(); } catch (e) { /* closing */ }
};
const drop = () => { if (socket) { const s = socket; socket = null; quiet(s); } };
self.onmessage = (event) => {
  const m = event.data || {};
  if (m.type === 'port' && m.port) {
    if (port) port.close();
    port = m.port;
    inFlight = 0;
    port.onmessage = () => { if (inFlight > 0) inFlight -= 1; };
  } else if (m.type === 'connect' && typeof m.url === 'string') {
    drop();
    const attempt = m.attempt;
    const s = new WebSocket(m.url);
    s.binaryType = 'arraybuffer';
    socket = s;
    let ready = false;
    // The bridge's reason for ending a running capture, passed on with "closed"/"failed".
    let reason;
    s.onmessage = (e) => {
      if (socket !== s) return;
      if (typeof e.data !== 'string') {
        if (!ready || !port || inFlight >= ${SOCKET_MAX_IN_FLIGHT}) return;
        inFlight += 1;
        port.postMessage(e.data, [e.data]);
        return;
      }
      let msg = null;
      try { msg = JSON.parse(e.data); } catch (err) { msg = null; }
      if (ready) {
        if (msg && msg.type === 'error' && typeof msg.message === 'string') {
          reason = msg.message.slice(0, ${MAX_ERROR_LENGTH});
        }
        return;
      }
      if (msg && msg.type === 'format') {
        ready = true;
        self.postMessage({ type: 'format', attempt });
        return;
      }
      drop();
      self.postMessage({
        type: 'refused',
        attempt,
        message: !msg ? 'invalid system audio bridge response'
          : typeof msg.message === 'string' ? msg.message : 'system audio failed',
      });
    };
    s.onerror = () => {
      if (socket !== s) return;
      drop();
      self.postMessage({ type: 'failed', attempt, message: reason });
    };
    s.onclose = () => {
      if (socket !== s) return;
      socket = null;
      self.postMessage({ type: 'closed', attempt, message: reason });
    };
  } else if (m.type === 'close') {
    drop();
    if (port) { port.close(); port = null; }
    self.close();
  }
};
`;

/** For tests: the sources that run in the AudioWorklet and in the socket Worker. */
export const screenShareAudioSources = { worklet: WORKLET_SOURCE, socketWorker: SOCKET_WORKER_SOURCE };

const getBridge = (): Bridge | undefined =>
  (window as unknown as { __CINNY_SYS_AUDIO__?: Bridge }).__CINNY_SYS_AUDIO__ ??
  (window as unknown as { __DIDDY_SYS_AUDIO__?: NativeBridge }).__DIDDY_SYS_AUDIO__;

/**
 * Set by the desktop shell instead of a bridge where sharing system sound is impossible without an
 * echo (Windows before 10 version 2004). The page shows the option greyed out with this text.
 */
const getUnavailableReason = (): string | undefined => {
  if (getBridge()) return undefined;
  const reason = (window as unknown as { __DIDDY_SYS_AUDIO_UNAVAILABLE__?: unknown })
    .__DIDDY_SYS_AUDIO_UNAVAILABLE__;
  return typeof reason === 'string' && reason ? reason : undefined;
};

/** For promises whose outcome is handled elsewhere, and for not-yet-set callbacks. */
const ignore = (): void => undefined;

const abortError = (message = 'Screen-share audio canceled') =>
  new DOMException(message, 'AbortError');

/** One running (or starting) native capture feeding the worklet. */
type Capture = {
  /** Resolves once audio flows to the worklet; on failure the capture has already stopped. */
  ready: Promise<void>;
  /** Idempotent; also cancels a capture that is still starting. */
  stop: () => void;
};

/** Tells the worklet to drop its source port and the audio it still holds. */
const detachSource = (node: AudioWorkletNode) => {
  try {
    node.port.postMessage({ type: 'detach' });
  } catch {
    // a node of a closed context
  }
};

// Electron: ports the preload forwarded with window.postMessage (contextBridge cannot pass them).
const parkedPorts = new Map<string, MessagePort>();
const portWaiters = new Map<string, (port: MessagePort) => void>();
const deadIds: string[] = [];
let listeningForPorts = false;
const listenForPorts = () => {
  if (listeningForPorts) return;
  listeningForPorts = true;
  window.addEventListener('message', (event: MessageEvent) => {
    // Only the preload of this (trusted top) frame posts on this very window; frames post from theirs.
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as { type?: unknown; id?: unknown } | null;
    if (!data || data.type !== PORT_MESSAGE || typeof data.id !== 'string') return;
    const [port] = event.ports;
    if (!port || event.ports.length !== 1) return;
    if (deadIds.includes(data.id)) {
      port.close();
      return;
    }
    const waiter = portWaiters.get(data.id);
    if (waiter) {
      portWaiters.delete(data.id);
      waiter(port);
      return;
    }
    parkedPorts.get(data.id)?.close();
    parkedPorts.set(data.id, port);
    while (parkedPorts.size > MAX_PARKED_PORTS) {
      const [oldest, old] = parkedPorts.entries().next().value as [string, MessagePort];
      parkedPorts.delete(oldest);
      old.close();
    }
  });
};
/** The capture `id` is over: close its port now, or when it still arrives. */
const discardPort = (id: string) => {
  parkedPorts.get(id)?.close();
  parkedPorts.delete(id);
  if (!deadIds.includes(id)) deadIds.push(id);
  if (deadIds.length > MAX_DEAD_IDS) deadIds.shift();
};
const newCaptureId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
};
const waitForPort = (id: string): { promise: Promise<MessagePort>; cancel: () => void } => {
  const parked = parkedPorts.get(id);
  if (parked) {
    parkedPorts.delete(id);
    return { promise: Promise.resolve(parked), cancel: () => parked.close() };
  }
  let cancel = ignore;
  const promise = new Promise<MessagePort>((resolve, reject) => {
    portWaiters.set(id, resolve);
    cancel = () => {
      if (portWaiters.get(id) === resolve) portWaiters.delete(id);
      reject(abortError());
    };
  });
  promise.catch(ignore);
  return { promise, cancel };
};

/** Linux/Windows: the Electron helper's PCM arrives on a port the main process created. */
const openNativeCapture = (
  bridge: NativeBridge,
  node: AudioWorkletNode,
  onEnd: (error?: string) => void
): Capture => {
  listenForPorts();
  // Known before the start: an error the main process sends while (or right after) the helper
  // gets ready is attributed and fails the handshake, instead of being dropped as "not ours yet".
  let id = newCaptureId();
  let stopped = false;
  let ready = false;
  let cancelPort: (() => void) | undefined;
  // Rejects the handshake: stop(), or a helper error before the audio flows.
  let interrupt: (error: Error) => void = ignore;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = reject;
  });
  interrupted.catch(ignore);
  let unsubscribe = ignore;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    cancelPort?.();
    discardPort(id);
    bridge.stop(id).catch(ignore);
    detachSource(node);
    interrupt(abortError());
  };
  unsubscribe = bridge.subscribe((message) => {
    if (stopped || message.id !== id || !message.error) return;
    if (!ready) {
      interrupt(new Error(message.error));
      return;
    }
    stop();
    onEnd(message.error);
  });
  const run = async () => {
    // Always dispose a late native start, even if the share ended during the handshake.
    const requested = id;
    const starting = bridge.start(requested).then((value) => {
      // A shell that picks its own id (older main process): adopt it.
      if (typeof value === 'string' && value && value !== requested) {
        id = value;
        // stop() only knew the requested id; the main process got that stop right after the start.
        if (stopped) {
          discardPort(id);
          bridge.stop(id).catch(ignore);
        }
      }
      return id;
    });
    const startedId = await Promise.race([starting, interrupted]);
    const wait = waitForPort(startedId);
    cancelPort = wait.cancel;
    const port = await Promise.race([wait.promise, interrupted]);
    cancelPort = undefined;
    if (stopped) {
      port.close();
      throw abortError();
    }
    node.port.postMessage({ type: 'source', port }, [port]);
    ready = true;
  };
  const readyPromise = run();
  readyPromise.catch(stop);
  return { ready: readyPromise, stop };
};

let socketWorkerUrl: string | undefined;

/** macOS: a Worker owns the WebSocket and writes frames straight to the worklet. */
const openSocketCapture = (
  bridge: SocketBridge,
  node: AudioWorkletNode,
  onEnd: (error?: string) => void,
  /** Date.now() by which the capture must run: the caller's setup deadline. */
  deadline: number
): Capture => {
  socketWorkerUrl ??= URL.createObjectURL(
    new Blob([SOCKET_WORKER_SOURCE], { type: 'application/javascript' })
  );
  const worker = new Worker(socketWorkerUrl);
  const base = `ws://127.0.0.1:${bridge.port}/?token=${bridge.token}`;
  let stopped = false;
  let ready = false;
  let attempt = 0;
  let busyRetries = 0;
  let retry: number | undefined;
  let rejectReady: (error: Error) => void = ignore;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (!ready) rejectReady(abortError());
    window.clearTimeout(retry);
    worker.onmessage = null;
    worker.onerror = null;
    try {
      // Not terminate(): that would drop this message. The worker closes the socket (which ends
      // the native capture) and then itself.
      worker.postMessage({ type: 'close' });
    } catch {
      worker.terminate();
    }
    detachSource(node);
  };
  const readyPromise = new Promise<void>((resolve, reject) => {
    rejectReady = reject;
    const connect = () => {
      attempt += 1;
      const budget = Math.max(0, Math.round(deadline - Date.now() - BUDGET_MARGIN_MS));
      worker.postMessage({ type: 'connect', url: `${base}&budget=${budget}`, attempt });
    };
    worker.onmessage = (event: MessageEvent) => {
      const m = event.data as { type?: string; attempt?: number; message?: string } | null;
      if (stopped || !m || m.attempt !== attempt) return;
      if (ready) {
        if (m.type === 'closed' || m.type === 'failed') {
          stop();
          onEnd(typeof m.message === 'string' && m.message ? m.message : undefined);
        }
        return;
      }
      const wait = BUSY_RETRY_MS[Math.min(busyRetries, BUSY_RETRY_MS.length - 1)];
      if (m.type === 'format') {
        ready = true;
        resolve();
      } else if (
        m.type === 'refused' &&
        m.message === 'busy' &&
        deadline - Date.now() >= wait + MIN_ATTEMPT_MS
      ) {
        // The previous share's capture still holds the slot on the native side.
        retry = window.setTimeout(connect, wait);
        busyRetries += 1;
      } else if (m.type === 'refused') {
        reject(new Error(m.message ?? 'system audio failed'));
      } else if (m.type === 'failed') {
        reject(new Error('could not connect to system audio bridge'));
      } else {
        reject(new Error('system audio bridge closed'));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.();
      if (stopped) return;
      if (!ready) {
        reject(new Error('system audio worker failed'));
        return;
      }
      stop();
      onEnd('system audio worker failed');
    };
    const channel = new MessageChannel();
    node.port.postMessage({ type: 'source', port: channel.port1 }, [channel.port1]);
    worker.postMessage({ type: 'port', port: channel.port2 }, [channel.port2]);
    connect();
  });
  readyPromise.catch(stop);
  return { ready: readyPromise, stop };
};

type Session = {
  ctx: AudioContext;
  node?: AudioWorkletNode;
  gain?: GainNode;
  track?: MediaStreamTrack;
  stopTrack?: () => void;
  cancelConnect?: () => void;
  /** The native capture behind the track; none while "Share system sound" is off. */
  capture?: Capture;
  /** Bumped whenever `capture` is replaced or dropped, so a late start cannot come back. */
  captureGeneration: number;
  /** LiveKit itself stopped the published track (it unpublishes it then, no event needed). */
  stoppedByCall?: boolean;
};

/** Turned off during a share: the track stays and plays silence, nothing is captured. */
const pauseCapture = (session: Session) => {
  session.captureGeneration += 1;
  const { capture } = session;
  session.capture = undefined;
  if (capture) {
    capture.stop();
    diag('screen-share audio: system sound off, native capture stopped');
  }
};

export type ScreenShareAudioSnapshot = {
  available: boolean;
  /** Not available, but the desktop shell explains why (show the option disabled). */
  unavailableReason?: string;
  enabled: boolean;
  active: boolean;
  error?: string;
};

class ScreenShareAudio {
  private listeners = new Set<() => void>();

  private enabledSetting: boolean;

  private session?: Session;

  private lastError?: string;

  private snapshot: ScreenShareAudioSnapshot;

  /**
   * One 48 kHz context for every share of a call, suspended in between. Creating and closing one
   * per share made CoreAudio reconfigure the output on macOS and briefly interrupt other apps'
   * sound, the very sound being shared (see sharedAudio.ts). Closed when the call ends (stop()).
   */
  private ctx?: AudioContext;

  private worklet?: { ctx: AudioContext; loading: Promise<void>; loaded: boolean };

  constructor() {
    this.enabledSetting = localStorage.getItem(STORAGE_KEY) !== 'false';
    this.snapshot = this.buildSnapshot();
  }

  private buildSnapshot(): ScreenShareAudioSnapshot {
    return {
      available: getBridge() !== undefined,
      unavailableReason: getUnavailableReason(),
      enabled: this.enabledSetting,
      active: this.session?.track !== undefined,
      error: this.lastError,
    };
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    this.listeners.forEach((l) => l());
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): ScreenShareAudioSnapshot => this.snapshot;

  /**
   * Off: no native capture runs. During a share the published track stays (LiveKit cannot add it
   * back later) but goes silent, and the capture behind it stops; on starts the capture again.
   * A share that started with it off has no audio track: turning it on applies to the next share.
   */
  public setEnabled(enabled: boolean) {
    this.enabledSetting = enabled;
    localStorage.setItem(STORAGE_KEY, String(enabled));
    const { session } = this;
    if (session && !session.track) {
      // Still preparing: never publish a track for a share that is meant to be silent.
      if (!enabled) this.endSession(session);
    } else if (session) {
      if (session.gain) session.gain.gain.value = enabled ? 1 : 0;
      if (enabled) this.resumeCapture(session);
      else pauseCapture(session);
    }
    this.emit();
  }

  public toggle() {
    this.setEnabled(!this.enabledSetting);
  }

  /** The share context, created or resumed during the user's click (autoplay policy). */
  private acquireContext(): AudioContext {
    let { ctx } = this;
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' });
      this.ctx = ctx;
      this.worklet = undefined;
    }
    ctx.resume().catch(ignore);
    return ctx;
  }

  /** The worklet module stays loaded in the context for later shares. */
  private loadWorklet(ctx: AudioContext): Promise<void> {
    if (this.worklet?.ctx === ctx) return this.worklet.loading;
    const blobUrl = URL.createObjectURL(
      new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
    );
    const state: { ctx: AudioContext; loading: Promise<void>; loaded: boolean } = {
      ctx,
      loaded: false,
      loading: Promise.resolve(),
    };
    state.loading = ctx.audioWorklet
      .addModule(blobUrl)
      .then(() => {
        state.loaded = true;
      })
      .finally(() => URL.revokeObjectURL(blobUrl));
    state.loading.catch(() => {
      if (this.worklet === state) this.worklet = undefined;
    });
    this.worklet = state;
    return state.loading;
  }

  /** Between shares: keep the context (and its worklet), but let the output device idle. */
  private idleContext() {
    const { ctx } = this;
    if (ctx && ctx.state !== 'closed') ctx.suspend().catch(ignore);
  }

  private releaseContext() {
    const { ctx } = this;
    this.ctx = undefined;
    this.worklet = undefined;
    // WebKit limits the number of live AudioContexts: always release ours.
    ctx?.close().catch(ignore);
  }

  /**
   * Step 1, call synchronously at the start of the user's click: creates or resumes the
   * AudioContext while the user gesture is still valid (autoplay policy). Returns undefined where
   * there is no bridge, or when "Share system sound" is off (the share then has no audio track).
   */
  public begin(): PendingScreenShareAudio | undefined {
    if (!getBridge()) return undefined;
    this.endSession();
    this.lastError = undefined;
    if (!this.enabledSetting) {
      this.emit();
      return undefined;
    }

    const session: Session = { ctx: this.acquireContext(), captureGeneration: 0 };
    this.session = session;

    let connection: Promise<MediaStreamTrack> | undefined;
    return {
      finish: () => (connection ??= this.connect(session)),
      cancel: () => this.endSession(session),
    };
  }

  /** Starts the native capture into `node`; it reports its own end through endSession(). */
  private openCapture(
    session: Session,
    bridge: Bridge,
    node: AudioWorkletNode,
    deadline: number
  ): Capture {
    let capture: Capture | undefined;
    const onEnd = (error?: string) => {
      if (this.session !== session || !capture || session.capture !== capture) return;
      session.capture = undefined;
      if (error) this.lastError = error;
      diag(`screen-share audio capture ended${error ? `: ${error}` : ''}`);
      this.endSession(session);
    };
    capture =
      'port' in bridge
        ? openSocketCapture(bridge, node, onEnd, deadline)
        : openNativeCapture(bridge, node, onEnd);
    return capture;
  }

  /** Turned back on during a share: capture again behind the same published track. */
  private resumeCapture(session: Session) {
    const bridge = getBridge();
    const { node } = session;
    if (session.capture || !bridge || !node) return;
    session.captureGeneration += 1;
    const generation = session.captureGeneration;
    let capture: Capture;
    try {
      capture = this.openCapture(session, bridge, node, Date.now() + CONNECT_TIMEOUT_MS);
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.endSession(session);
      return;
    }
    session.capture = capture;
    const timer = window.setTimeout(() => capture.stop(), CONNECT_TIMEOUT_MS);
    capture.ready.then(
      () => {
        window.clearTimeout(timer);
        if (session.captureGeneration === generation) {
          diag('screen-share audio: system sound on, native capture running');
        }
      },
      (e) => {
        window.clearTimeout(timer);
        if (this.session !== session || session.captureGeneration !== generation) return;
        session.capture = undefined;
        // Like a capture that ends by itself: the track goes, the picture stays.
        this.lastError =
          e instanceof DOMException && e.name === 'AbortError'
            ? 'timed out preparing system audio'
            : (e instanceof Error && e.message) || String(e);
        this.endSession(session);
      }
    );
  }

  private async connect(session: Session): Promise<MediaStreamTrack> {
    const { ctx } = session;
    const ensureCurrent = () => {
      if (this.session !== session) throw abortError();
    };
    ensureCurrent();
    let interrupt!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = reject;
    });
    // Also observe cancellation if a synchronous setup error occurs before the first race.
    interrupted.catch(ignore);
    const waitFor = <T>(operation: Promise<T>): Promise<T> =>
      Promise.race([operation, interrupted]);
    session.cancelConnect = () => interrupt(abortError());
    // Bound the entire audio setup, including worklet loading, not just the handshake. The macOS
    // bridge gets the same deadline for claiming its slot and starting its helper.
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    const timer = window.setTimeout(
      () => interrupt(new Error('timed out preparing system audio')),
      CONNECT_TIMEOUT_MS
    );
    try {
      const bridge = getBridge();
      if (!bridge) throw new Error('bridge unavailable');
      await waitFor(this.loadWorklet(ctx));
      ensureCurrent();

      const node = new AudioWorkletNode(ctx, WORKLET_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      const gain = ctx.createGain();
      gain.gain.value = 1;
      const destination = ctx.createMediaStreamDestination();
      const track = destination.stream.getAudioTracks()[0];
      if (!track) throw new Error('system audio destination has no track');
      const nativeStop = track.stop.bind(track);
      // Cancellation during the handshake must also end the unpublished destination track.
      session.stopTrack = nativeStop;
      node.connect(gain);
      gain.connect(destination);
      session.node = node;
      session.gain = gain;

      const capture = this.openCapture(session, bridge, node, deadline);
      session.capture = capture;
      await waitFor(capture.ready);
      ensureCurrent();

      // LiveKit calls track.stop() when the share ends; tear the capture down with it.
      track.stop = () => {
        session.stoppedByCall = true;
        nativeStop();
        this.endSession(session);
      };
      session.track = track;
      this.emit();
      return track;
    } catch (e) {
      // A canceled older session must not overwrite the current share's error state.
      if (this.session === session) {
        if (!(e instanceof DOMException && e.name === 'AbortError')) {
          this.lastError = e instanceof Error ? e.message : String(e);
        }
        // A worklet that never finished loading may never do so: start over with a new context.
        const stuck = this.worklet?.ctx === ctx && !this.worklet.loaded;
        this.endSession(session);
        if (stuck && this.ctx === ctx) this.releaseContext();
      }
      throw e;
    } finally {
      window.clearTimeout(timer);
      session.cancelConnect = undefined;
    }
  }

  /** Ends one share's audio; the context stays for the next share. */
  private endSession(session: Session | undefined = this.session) {
    if (!session || this.session !== session) return;
    this.session = undefined;
    session.cancelConnect?.();

    try {
      session.captureGeneration += 1;
      session.capture?.stop();
      session.capture = undefined;
      session.node?.disconnect();
      session.gain?.disconnect();
      session.stopTrack?.();
      // The capture ended by itself (helper error, the picture's own stop, leaving the call), not
      // through LiveKit. MediaStreamTrack.stop() fires no "ended", and LiveKit unpublishes a
      // screen-share audio track only on that event: without it the others kept a silent track.
      if (session.track && !session.stoppedByCall) {
        try {
          session.track.dispatchEvent(new Event('ended'));
        } catch {
          // a track of a torn-down call page
        }
      }
    } finally {
      this.idleContext();
      this.emit();
    }
  }

  /** The call ends: end the share's audio and release the context. */
  public stop() {
    try {
      this.endSession();
    } finally {
      this.releaseContext();
    }
  }

  /** True while `track` is the audio track of the running session. */
  public isCurrent(track: MediaStreamTrack): boolean {
    return this.session?.track === track;
  }
}

export type PendingScreenShareAudio = {
  finish: () => Promise<MediaStreamTrack>;
  cancel: () => void;
};

export const screenShareAudio = new ScreenShareAudio();

/** A maximum alone permits WebKit's 640x360 default; also express the caller's desired size. */
const preferRequestedResolution = (
  options?: DisplayMediaStreamOptions
): DisplayMediaStreamOptions | undefined => {
  if (!options?.video || typeof options.video !== 'object') return options;
  const video = { ...options.video };
  for (const dimension of ['width', 'height'] as const) {
    const range = video[dimension];
    if (
      typeof range === 'object' &&
      range !== null &&
      range.ideal === undefined &&
      range.exact === undefined &&
      typeof range.max === 'number' &&
      Number.isFinite(range.max) &&
      range.max > 0
    ) {
      video[dimension] = { ...range, ideal: range.max };
    }
  }
  return { ...options, video };
};

/**
 * Wraps `navigator.mediaDevices.getDisplayMedia` of the call iframe so the stream it returns also
 * carries the system audio. Safe to call repeatedly (e.g. on every iframe load).
 */
export const installScreenShareAudio = (win: Window | null | undefined) => {
  const devices = win?.navigator?.mediaDevices as
    | (MediaDevices & { __cinnyScreenShareAudio?: boolean })
    | undefined;
  if (!devices || typeof devices.getDisplayMedia !== 'function') return;
  if (devices.__cinnyScreenShareAudio) return;

  // Diagnostics: remember the call's peer connections so a share's real quality can be logged.
  trackPeerConnections(win);

  const original = devices.getDisplayMedia.bind(devices);
  let acquiring = false;
  let nextRequest = 0;
  devices.getDisplayMedia = async (constraints?: DisplayMediaStreamOptions) => {
    if (acquiring) {
      diag('getDisplayMedia ignored: another capture request is still pending');
      throw new DOMException('A screen-share request is already pending', 'InvalidStateError');
    }
    acquiring = true;
    const request = ++nextRequest;
    const startedAt = Date.now();
    let stage = 'native capture';
    const watchdog = window.setTimeout(() => {
      // getDisplayMedia has no general abort API: never unlock/retry a still-live request here.
      diag(`getDisplayMedia #${request} still pending at ${stage}`);
    }, 10000);
    let pending: PendingScreenShareAudio | undefined;
    let stream: MediaStream | undefined;
    let cleanup: (() => void) | undefined;
    const requested = preferRequestedResolution(capShareConstraints(constraints));
    try {
      const activation = (win?.navigator as unknown as { userActivation?: { isActive: boolean } })
        ?.userActivation;
      diag(
        `getDisplayMedia #${request} native entering active=${activation?.isActive ?? '?'} focus=${
          win?.document?.hasFocus?.() ?? '?'
        } constraints=${JSON.stringify(requested ?? {})}`
      );
      // Enter the native picker first, with the original gesture and before audio reconfiguration.
      const capture = original(requested);
      diag(`getDisplayMedia #${request} native returned promise`);
      try {
        pending = screenShareAudio.begin();
        diag(`getDisplayMedia #${request} audio prepared=${!!pending}`);
      } catch {
        diag(`getDisplayMedia #${request} audio preparation failed; continuing video-only`);
      }
      stream = await capture;
      stage = 'audio connection';
      diag(`getDisplayMedia #${request} native resolved after ${Date.now() - startedAt}ms`);
      const [video] = stream.getVideoTracks();
      if (!video) {
        pending?.cancel();
        return stream;
      }
      let ended = false;
      const stopStats = startStatsLogging(win, video);
      cleanup = () => {
        if (ended) return;
        ended = true;
        stopStats();
        // cancel() is session-specific: a late old video cannot stop a newer share.
        pending?.cancel();
        diag(`getDisplayMedia #${request} video stopped; capture audio released`);
      };
      const nativeStop = video.stop.bind(video);
      video.stop = () => {
        try {
          nativeStop();
        } finally {
          cleanup?.();
        }
      };
      video.addEventListener('ended', cleanup, { once: true });
      const videoOptions = requested?.video;
      if (typeof videoOptions === 'object' && (videoOptions.width || videoOptions.height)) {
        stage = 'video constraints';
        const initial = video.getSettings();
        diag(`getDisplayMedia #${request} initial capture ${initial.width}x${initial.height}`);
        let timer: number | undefined;
        try {
          // Apply the selected size to the live source too; some WebKit captures start at 360p.
          // Keep the original bounds, and never make an optional quality adjustment strand sharing.
          await Promise.race([
            video.applyConstraints({
              ...(videoOptions.width !== undefined ? { width: videoOptions.width } : {}),
              ...(videoOptions.height !== undefined ? { height: videoOptions.height } : {}),
              ...(videoOptions.frameRate !== undefined
                ? { frameRate: videoOptions.frameRate }
                : {}),
            }),
            new Promise<never>((_, reject) => {
              timer = window.setTimeout(
                () => reject(new Error('capture quality adjustment timed out')),
                2000
              );
            }),
          ]);
        } catch (e) {
          diag(
            `getDisplayMedia #${request} quality adjustment failed: ${
              e instanceof Error ? e.name : 'unknown'
            }`
          );
        } finally {
          window.clearTimeout(timer);
        }
      }
      stage = 'audio connection';
      // Screen content: keep it sharp and drop frames instead of resolution when starved.
      try {
        if (!video.contentHint) video.contentHint = 'detail';
      } catch {
        // not supported
      }
      const settings = video.getSettings();
      diag(
        `getDisplayMedia #${request} ok ${settings.width}x${settings.height}@${
          settings.frameRate ?? '?'
        } hint=${video.contentHint ?? '-'} audio=${stream.getAudioTracks().length}`
      );
      if (video.readyState === 'ended') cleanup();
      if (ended) throw new DOMException('Screen share ended during setup', 'AbortError');
      if (!pending || stream.getAudioTracks().length > 0) {
        pending?.cancel();
        return stream;
      }
      try {
        const track = await pending.finish();
        if (ended || video.readyState === 'ended') {
          track.stop();
          throw new DOMException('Screen share ended during audio setup', 'AbortError');
        }
        stream.addTrack(track);
        diag(`getDisplayMedia #${request} audio connected`);
      } catch {
        // A live screen share remains useful even when optional system audio fails.
        diag(`getDisplayMedia #${request} audio unavailable; continuing video-only`);
      }
      if (ended || video.readyState === 'ended') {
        throw new DOMException('Screen share ended during setup', 'AbortError');
      }
      return stream;
    } catch (e) {
      cleanup?.();
      pending?.cancel();
      stream?.getTracks().forEach((track) => track.stop());
      diag(
        `getDisplayMedia #${request} failed at ${stage} after ${Date.now() - startedAt}ms: ${
          e instanceof Error ? `${e.name}: ${e.message}` : String(e)
        }`
      );
      throw e;
    } finally {
      window.clearTimeout(watchdog);
      acquiring = false;
    }
  };
  devices.__cinnyScreenShareAudio = true;
};

export const useScreenShareAudio = (): ScreenShareAudioSnapshot & {
  toggle: () => void;
} => {
  const snapshot = useSyncExternalStore(screenShareAudio.subscribe, screenShareAudio.getSnapshot);
  return { ...snapshot, toggle: () => screenShareAudio.toggle() };
};

/** The "Share system sound" entry of the share menu: a toggle, greyed out with a reason, or none. */
export type ShareAudioOption =
  | { enabled: boolean; onToggle: () => void }
  | { unavailable: string }
  | null;
export const shareAudioOption = (
  audio: ScreenShareAudioSnapshot & { toggle: () => void }
): ShareAudioOption => {
  if (audio.available) return { enabled: audio.enabled, onToggle: audio.toggle };
  if (audio.unavailableReason) return { unavailable: audio.unavailableReason };
  return null;
};
