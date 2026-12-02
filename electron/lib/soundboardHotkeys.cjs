// Soundboard shortcuts while Diddy is in the background, Linux / Windows shell. The page binds the
// shortcuts only while you are in a call (and "also in the background" is on), and unbinds them
// when the call ends, so the keys are free for other apps outside calls.
//   x11     Electron globalShortcut (X11 and Windows): every press plays / stops a clip. The key is
//           reserved for Diddy while bound (the focused window does not see it either).
//   window  nothing global is possible (Wayland: Chromium cannot grab keys there, and one portal
//           session per shortcut would ask the user for every clip): the in-window shortcuts remain.
// Separate from the agent voice hotkey (lib/agentVoiceHotkey.cjs); only the pure helpers of
// lib/globalHotkey.cjs are shared. Same contract as src-tauri/src/soundboard_hotkeys.rs:
//   soundboard_hotkeys_bind({ hotkeys })  -> { generation, seq, path, consumes, bound, reason? }
//   soundboard_hotkeys_wait({ after, timeoutMs }) -> { generation, seq, presses }
//
// Every window (connection) has its own bindings, keyed by its webContents: a call in a second
// window must not replace the first window's shortcuts, and one window's cleanup must not clear
// the other's. When two windows bind the same key, the window that bound it last (joined its call
// last) gets the press; when that window lets go, the other one gets the key back.
//
// Typing guard (R6): the macOS shell only reads the key state, so it drops presses of keys that
// type text while a text field has the focus (`typing` flags, `soundboard_hotkeys_editing`). Here
// globalShortcut takes the key from every window, so a text field never types it and a press goes
// to exactly one place anyway: the `typing` flags the page sends with the bindings are ignored.
const { sanitizeHotkey, describeGlobal, sessionKind } = require('./globalHotkey.cjs');

const MAX_HOTKEYS = 64;
const MAX_LOG = 64;
const WAIT_MAX_MS = 25000;
const DEFAULT_OWNER = 'default';

const createSoundboardHotkeys = ({ env = process.env, globalShortcut, log = () => {} }) => {
  const session = sessionKind(env);
  /** generations are unique over all windows, so a stale answer never matches a new binding */
  let generations = 0;
  /** precedence on a shared key: higher rank = bound later = wins */
  let ranks = 0;
  /** owner -> { rank, generation, seq, presses: [{ seq, index }], accelerators: (string|undefined)[], list } */
  const owners = new Map();
  /** owner -> Set of pending wait callbacks (kept apart so a re-bind still wakes the old poll) */
  const waiters = new Map();
  /** accelerators registered with globalShortcut right now */
  const registered = new Set();

  const wake = (owner) => {
    const set = waiters.get(owner);
    if (!set) return;
    waiters.delete(owner);
    set.forEach((done) => done());
  };

  /** The window that gets presses of `accelerator`: the one that bound it last. */
  const ownerOf = (accelerator) => {
    let best;
    owners.forEach((entry, owner) => {
      if (!entry.accelerators.includes(accelerator)) return;
      if (!best || entry.rank > owners.get(best).rank) best = owner;
    });
    return best;
  };

  const onPress = (accelerator) => {
    const owner = ownerOf(accelerator);
    const entry = owner === undefined ? undefined : owners.get(owner);
    if (!entry) return;
    entry.seq += 1;
    entry.presses.push({ seq: entry.seq, index: entry.accelerators.indexOf(accelerator) });
    if (entry.presses.length > MAX_LOG) entry.presses = entry.presses.slice(-MAX_LOG);
    wake(owner);
  };

  /** Registers exactly the accelerators some window wants, and releases all others. */
  const reconcile = () => {
    const wanted = new Set();
    owners.forEach((entry) => entry.accelerators.forEach((a) => a && wanted.add(a)));
    Array.from(registered).forEach((accelerator) => {
      if (wanted.has(accelerator)) return;
      try {
        globalShortcut.unregister(accelerator);
      } catch {
        // already gone
      }
      registered.delete(accelerator);
    });
    wanted.forEach((accelerator) => {
      if (registered.has(accelerator)) return;
      let ok = false;
      try {
        ok = globalShortcut.register(accelerator, () => onPress(accelerator));
      } catch (error) {
        log(`soundboard: globalShortcut.register failed: ${error.message}`);
      }
      if (ok) registered.add(accelerator);
    });
  };

  const infoOf = (owner) => {
    const entry = owners.get(owner);
    if (!entry) return { generation: 0, seq: 0, path: 'window', consumes: false, bound: [], native: [], reason: 'none' };
    const { generation, seq, list, accelerators } = entry;
    if (!globalShortcut || session === 'wayland') {
      return { generation, seq, path: 'window', consumes: false, bound: list.map(() => false), native: list.map(() => false), reason: globalShortcut ? 'wayland' : 'unavailable' };
    }
    const bound = accelerators.map((a) => !!a && registered.has(a) && ownerOf(a) === owner);
    // grabbed for some window: the page leaves these keys to the shell (S10)
    const native = accelerators.map((a) => !!a && registered.has(a));
    // grabbed for some window: this one gets the key once the window that bound it later lets go
    const any = accelerators.some((a) => !!a && registered.has(a));
    return { generation, seq, path: any ? 'x11' : 'window', consumes: any, bound, native, reason: any ? undefined : 'register-failed' };
  };

  const release = (owner = DEFAULT_OWNER) => {
    if (!owners.delete(owner)) return;
    if (globalShortcut) reconcile();
    wake(owner);
  };

  const bind = (value, owner = DEFAULT_OWNER) => {
    const list = (Array.isArray(value) ? value : []).slice(0, MAX_HOTKEYS).map(sanitizeHotkey);
    if (list.length === 0) {
      release(owner);
      generations += 1;
      return { generation: generations, seq: 0, path: 'window', consumes: false, bound: [], native: [], reason: 'none' };
    }
    const grab = !!globalShortcut && session !== 'wayland';
    const accelerators = list.map((hotkey) => {
      if (!grab) return undefined;
      const global = hotkey ? describeGlobal(hotkey) : { reason: 'unknown-key' };
      return global.accelerator || undefined;
    });
    const previous = owners.get(owner);
    generations += 1;
    ranks += 1;
    owners.set(owner, {
      // a window keeps its precedence while it stays bound (changing a clip's key does not steal)
      rank: previous ? previous.rank : ranks,
      generation: generations,
      seq: previous ? previous.seq : 0,
      presses: [],
      list,
      accelerators,
    });
    if (grab) reconcile();
    const info = infoOf(owner);
    log(`soundboard: ${info.bound.filter(Boolean).length} of ${list.length} shortcuts global (${info.path}${info.reason ? `, ${info.reason}` : ''}) [${session}] window=${owner}`);
    wake(owner);
    return info;
  };

  /** Presses after `after` (a seq from bind or an earlier wait); waits up to `timeoutMs` for one. */
  const wait = ({ after = 0, timeoutMs = WAIT_MAX_MS } = {}, owner = DEFAULT_OWNER) => {
    const pick = () => {
      const entry = owners.get(owner);
      if (!entry) return { generation: 0, seq: 0, presses: [] };
      return {
        generation: entry.generation,
        seq: entry.seq,
        presses: entry.presses.filter((p) => p.seq > after).map((p) => p.index),
      };
    };
    const now = pick();
    if (now.presses.length || after > now.seq || now.generation === 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.get(owner)?.delete(done);
        resolve(pick());
      };
      const timer = setTimeout(done, Math.max(0, Math.min(Number(timeoutMs) || 0, WAIT_MAX_MS)));
      if (!waiters.has(owner)) waiters.set(owner, new Set());
      waiters.get(owner).add(done);
    });
  };

  /**
   * The owner key of a page (its webContents id). Its bindings go when the window closes, loads
   * a new page (reload) or its renderer dies (also when it is not reloaded after repeated
   * crashes), so no key stays grabbed for a page that no longer listens.
   */
  const watched = new Set();
  const ownerFor = (sender) => {
    if (!sender || sender.id === undefined) return DEFAULT_OWNER;
    const owner = `wc${sender.id}`;
    if (!watched.has(owner) && typeof sender.on === 'function') {
      watched.add(owner);
      sender.on('did-navigate', () => release(owner));
      sender.on('render-process-gone', () => release(owner));
      sender.once('destroyed', () => {
        watched.delete(owner);
        release(owner);
      });
    }
    return owner;
  };

  return {
    bind,
    wait,
    release,
    ownerFor,
    info: (owner = DEFAULT_OWNER) => infoOf(owner),
    close() {
      const all = Array.from(owners.keys());
      owners.clear();
      if (globalShortcut) reconcile();
      all.forEach(wake);
      Array.from(waiters.keys()).forEach(wake);
    },
  };
};

module.exports = { createSoundboardHotkeys };
