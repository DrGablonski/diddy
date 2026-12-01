// Own one bounded native capture per window. Session ids prevent a late stop from ending a new share.
// The PCM goes over a MessagePort straight to the page's AudioWorklet (the page's main thread never
// touches it); the worklet acknowledges every message on the same port. Errors still go over IPC.
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
/** One helper block: 480 stereo float frames, 10 ms at 48 kHz. */
const BLOCK_BYTES = 480 * 2 * 4;
/**
 * Blocks per port message: 20 ms. One message per block meant ~100 messages plus ~100 acks a second
 * through the main process. The page's player buffers 40 ms before it starts, so this is inaudible.
 */
const BLOCKS_PER_MESSAGE = 2;
const MESSAGE_BYTES = BLOCK_BYTES * BLOCKS_PER_MESSAGE;
/**
 * Messages the worklet has not acknowledged yet (200 ms of audio, the player's own latency bound);
 * more is dropped instead of queued. Acks come from the audio thread, not the page's main thread.
 * Before the page has handed the port to the worklet, this is also all that queues up.
 */
const MAX_IN_FLIGHT = 10;
/** After the helper exited, how long its stderr may take to deliver the last line (its reason). */
const EXIT_GRACE_MS = 1000;

/**
 * `createChannel()` returns `{ port1, port2 }` (Electron: `new MessageChannelMain()`); port2 goes to
 * the page through `deliverPort(id, port2)`. Without a channel the PCM is dropped (tests).
 */
/** A capture id the page may choose (it is echoed in IPC messages, so keep it short and plain). */
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id);

function createSystemAudio({ helper, send, createChannel, deliverPort = () => {}, spawnProcess = spawn, rootPid = process.pid, timeoutMs = 10000, exitGraceMs = EXIT_GRACE_MS, log = () => {} }) {
  let current;
  const stop = (id, reason = 'Audio capture canceled') => {
    const session = current;
    if (!session || session.id !== id) return;
    current = undefined;
    clearTimeout(session.timer);
    clearTimeout(session.exitTimer);
    session.reject?.(new Error(reason));
    try { session.port?.close(); } catch { /* already closed */ }
    session.child.kill('SIGTERM');
    const kill = setTimeout(() => session.child.kill('SIGKILL'), 1500);
    kill.unref?.();
    session.child.once('exit', () => clearTimeout(kill));
  };
  /**
   * `requestedId`: the page's own id for this capture, so it can attribute an error that arrives
   * before (or together with) the start answer. Anything else gets a fresh one.
   */
  const start = (requestedId) => {
    if (current) stop(current.id);
    const id = validId(requestedId) ? requestedId : randomUUID();
    // windowsHide: the Windows helper is a console program, no window may flash up.
    const child = spawnProcess(helper, [String(rootPid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const session = { id, child, pending: Buffer.alloc(0), inFlight: 0, ready: false, dropped: 0 };
    current = session;
    const ready = new Promise((resolve, reject) => {
      session.reject = reject;
      session.timer = setTimeout(() => fail('Audio server did not become ready'), timeoutMs);
      session.resolve = () => { clearTimeout(session.timer); session.reject = undefined; session.resolve = undefined; resolve(id); };
    });
    function fail(message) {
      if (current !== session) return;
      send({ id, error: message });
      stop(id, message);
    }
    if (createChannel) {
      const { port1, port2 } = createChannel();
      session.port = port1;
      port1.on('message', (event) => {
        if (event?.data === 'ack' && session.inFlight > 0) session.inFlight--;
      });
      port1.start();
      // Early, so the page has the port by the time the helper is ready.
      deliverPort(id, port2);
    }
    let status = '';
    const line = (text) => {
      // Every helper line goes to the app log so the next failure explains itself.
      if (text) log(`system audio: helper: ${text}`);
      // The start is answered after the whole chunk: an ERROR right behind READY fails it instead.
      if (text === 'READY' && !session.ready && current === session) session.ready = true;
      else if (text.startsWith('ERROR ')) fail(text.slice(6));
      // INFO and WARN lines (for example one application's monitor failing) never end the capture.
    };
    child.stderr.on('data', (data) => {
      status += data.toString();
      let newline;
      while ((newline = status.indexOf('\n')) >= 0) {
        const text = status.slice(0, newline).replace(/\r$/, '');
        status = status.slice(newline + 1);
        line(text);
      }
      // Only an unterminated partial line is bounded; many complete lines in one chunk are fine.
      if (status.length > 4096) { fail('Invalid audio helper response'); return; }
      if (session.ready && session.resolve && current === session) session.resolve();
    });
    child.stdout.on('data', (data) => {
      if (current !== session || !session.ready) return;
      const bytes = Buffer.concat([session.pending, data]);
      let offset = 0;
      while (offset + MESSAGE_BYTES <= bytes.length) {
        if (session.port && session.inFlight < MAX_IN_FLIGHT) {
          session.inFlight++;
          // A copy: a view into the pipe's pooled buffer would serialize the whole pool.
          session.port.postMessage(Uint8Array.from(bytes.subarray(offset, offset + MESSAGE_BYTES)));
        } else if (session.port && session.dropped++ % 500 === 0) {
          log(`system audio: page is not taking audio, dropped ${session.dropped} messages`);
        }
        offset += MESSAGE_BYTES;
      }
      session.pending = Buffer.from(bytes.subarray(offset));
    });
    child.once('error', () => fail('System audio helper could not start'));
    // 'exit' can come before the last stderr line ("ERROR <reason>") is read; 'close' comes after
    // stdio is drained. Report on 'close', with the helper's own reason when it gave one.
    child.once('exit', (code, signal) => {
      if (current !== session) return;
      log(`system audio: helper exited code=${code} signal=${signal}`);
      // Bounded: a grandchild holding the pipes open must not keep the share waiting.
      session.exitTimer = setTimeout(() => fail('System audio capture stopped'), exitGraceMs);
      session.exitTimer.unref?.();
    });
    child.once('close', () => {
      if (current !== session) return;
      const rest = status.replace(/\r$/, '');
      status = '';
      if (rest) line(rest);
      fail('System audio capture stopped');
    });
    return ready;
  };
  return {
    start, stop,
    close: () => { if (current) stop(current.id); },
  };
}

/** A hash/history route change keeps the renderer and capture alive; document replacement does not. */
function bindSystemAudioLifecycle(contents, audio, onDestroyed) {
  contents.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
    // Electron's current event object, with legacy positional arguments for older shells.
    const mainFrame = details.isMainFrame ?? isMainFrame;
    const sameDocument = details.isSameDocument ?? isInPlace;
    if (mainFrame && !sameDocument) audio.close();
  });
  contents.on('render-process-gone', () => audio.close());
  contents.once('destroyed', () => { audio.close(); onDestroyed(); });
}

/** First Windows build with the process loopback client (Windows 10 version 2004). */
const WINDOWS_MIN_BUILD = 19041;
const helperName = (platform = process.platform) => (platform === 'win32' ? 'diddy-system-audio.exe' : 'diddy-system-audio');

/**
 * Whether this shell offers system audio when sharing the screen.
 * Linux: always (PulseAudio/PipeWire helper). Windows: the process loopback helper records everything
 * except Diddy's process tree; older Windows has only Chromium's loopback, which would record the call
 * itself (the others would hear an echo), so there the option is shown greyed out with `reason`.
 * Elsewhere: { available: false } without a reason, the page shows no option.
 */
function systemAudioSupport({ platform = process.platform, release = '', helperExists = () => true } = {}) {
  if (platform === 'linux') return { available: true };
  if (platform !== 'win32') return { available: false };
  const [major, , build] = String(release).split('.').map((part) => Number.parseInt(part, 10));
  if (!(major >= 10) || !(build >= WINDOWS_MIN_BUILD)) {
    return { available: false, reason: 'Needs Windows 10 version 2004 or later. Older Windows would also record the call, and the others would hear themselves.' };
  }
  if (!helperExists()) return { available: false, reason: 'The system sound helper is missing from this installation. Reinstall Diddy.' };
  return { available: true };
}
module.exports = { createSystemAudio, bindSystemAudioLifecycle, systemAudioSupport, helperName, WINDOWS_MIN_BUILD, BLOCK_BYTES, MESSAGE_BYTES, MAX_IN_FLIGHT, EXIT_GRACE_MS };
