/**
 * Volume and "mute for me" of somebody else's screen share.
 *
 * Element Call has this control (a button on its spotlight tile), but it acts only on the share
 * the spotlight currently counts as visible, and with the Diddy stage on that button is not
 * shown at all. Every share has its own media view model in Element Call, though, and that model
 * holds the playback volume of the share's sound (LiveKit `setVolume` on the screen-share audio
 * track). Diddy reaches the model of exactly one share through the React props of its tile
 * (`[data-testid="videoTile"][data-id="…:screen-share"]`), so the volume stays Element Call's
 * own state: one value per share, kept while the share runs, the same as its own slider shows.
 *
 * Stable hooks used (checked against Element Call 0.20.1, see also callStage.ts):
 *   - the tile's React fiber (`__reactFiber$…`), whose owners get `vm` as a prop
 *   - vm.id === the tile's data-id, vm.type === "screen share", vm.local === false
 *   - vm.playbackVolume$ / vm.audioEnabled$: behaviours (`value` + `subscribe`)
 *   - vm.adjustPlaybackVolume(v), vm.commitPlaybackVolume(), vm.togglePlaybackMuted()
 * If any of that is missing after an Element Call update, the control is simply not offered.
 */

import {
  KeyValueStore,
  readVolumes,
  RememberedVolume,
  rememberedVolume,
  rememberVolume,
  STREAM_VOLUMES_KEY,
  touchVolume,
} from './volumeMemory';

type Subscription = { unsubscribe: () => void };
type Behavior<T> = { value: T; subscribe: (next: (value: T) => void) => Subscription };

export type ShareVolumeVm = {
  id: string;
  type: string;
  local: boolean;
  playbackVolume$: Behavior<number>;
  audioEnabled$: Behavior<boolean>;
  adjustPlaybackVolume: (volume: number) => void;
  commitPlaybackVolume: () => void;
  togglePlaybackMuted: () => void;
};

const isBehavior = (value: unknown): value is Behavior<unknown> =>
  !!value &&
  typeof (value as Behavior<unknown>).subscribe === 'function' &&
  'value' in (value as object);

/** True for the view model of a remote screen share that can change its volume. */
export const isShareVolumeVm = (vm: unknown): vm is ShareVolumeVm => {
  const m = vm as Partial<ShareVolumeVm> | null | undefined;
  return (
    !!m &&
    typeof m.id === 'string' &&
    m.type === 'screen share' &&
    m.local === false &&
    isBehavior(m.playbackVolume$) &&
    isBehavior(m.audioEnabled$) &&
    typeof m.adjustPlaybackVolume === 'function' &&
    typeof m.commitPlaybackVolume === 'function' &&
    typeof m.togglePlaybackMuted === 'function'
  );
};

type Fiber = {
  memoizedProps?: { vm?: unknown } | null;
  return?: Fiber | null;
  alternate?: Fiber | null;
  child?: Fiber | null;
  sibling?: Fiber | null;
  stateNode?: { current?: Fiber | null } | null;
};

const isChildOf = (parent: Fiber, fiber: Fiber): boolean => {
  for (let { child } = parent; child; child = child.sibling) if (child === fiber) return true;
  return false;
};

/**
 * The committed (current) version of a fiber. React keeps two versions of every fiber and does
 * not update the DOM node's fiber reference on a re-render, so the tile's fiber and the `return`
 * pointers above it can be the old version with an old `vm` (S12). Same walk as React's
 * findCurrentFiberUsingSlowPath; anything unexpected keeps the fiber as it is.
 */
export const currentFiber = (fiber: Fiber): Fiber => {
  const { alternate } = fiber;
  if (!alternate) return fiber;
  let a: Fiber = fiber;
  let b: Fiber = alternate;
  for (let guard = 0; guard < 10000; guard += 1) {
    const parentA = a.return;
    if (!parentA) break;
    const { alternate: parentB } = parentA;
    if (!parentB) {
      const next = parentA.return;
      if (!next) break;
      a = next;
      b = next;
    } else if (parentA.child === parentB.child) {
      // both versions share the children: the one listed there is the current one
      for (let { child } = parentA; child; child = child.sibling) {
        if (child === a) return fiber;
        if (child === b) return alternate;
      }
      return fiber;
    } else if (a.return !== b.return) {
      a = parentA;
      b = parentB;
    } else if (isChildOf(parentA, a)) {
      a = parentA;
      b = parentB;
    } else if (isChildOf(parentA, b)) {
      b = parentA;
      a = parentB;
    } else if (isChildOf(parentB, a)) {
      a = parentB;
      b = parentA;
    } else if (isChildOf(parentB, b)) {
      b = parentB;
      a = parentA;
    } else {
      return fiber;
    }
  }
  // `a` is the root now: it is the committed one when the root points back at it
  return a.stateNode?.current === a ? fiber : alternate;
};

/** How far up from the tile's element the owner with the `vm` prop may be. */
const MAX_DEPTH = 30;

/** The view model of the share whose tile is `tile` (its data-id must be the model's id). */
export const shareVmOfTile = (tile: object | null | undefined): ShareVolumeVm | undefined => {
  if (!tile) return undefined;
  const key = Object.keys(tile).find((k) => k.startsWith('__reactFiber$'));
  let fiber = key ? ((tile as Record<string, unknown>)[key] as Fiber | undefined) : undefined;
  const id = (tile as { getAttribute?: (name: string) => string | null }).getAttribute?.('data-id');
  for (let depth = 0; fiber && depth < MAX_DEPTH; depth += 1) {
    // the committed version at every level: a re-render may have left old versions on the path
    const current = currentFiber(fiber);
    const vm = current.memoizedProps?.vm;
    if (isShareVolumeVm(vm) && vm.id === id) return vm;
    fiber = current.return ?? undefined;
  }
  return undefined;
};

type TileDoc = {
  querySelectorAll: (selector: string) => ArrayLike<{ getAttribute: (n: string) => string | null }>;
};

/** The view model of the screen share `shareId` (Element Call's data-id) in the call document. */
export const findShareVolumeVm = (
  doc: TileDoc | null | undefined,
  shareId: string | undefined
): ShareVolumeVm | undefined => {
  if (!doc || !shareId) return undefined;
  const tile = Array.from(doc.querySelectorAll('[data-testid="videoTile"][data-id]')).find(
    (t) => t.getAttribute('data-id') === shareId
  );
  return shareVmOfTile(tile);
};

/** How often a followed share model is looked up again without a DOM change. */
const FOLLOW_INTERVAL_MS = 1000;

type ObservedDoc = TileDoc & { body?: unknown; documentElement?: unknown };
type ObserverClass = new (callback: () => void) => {
  observe: (target: never, options: MutationObserverInit) => void;
  disconnect: () => void;
};

/**
 * Follows the view model of the share `shareId`: Element Call can create a new model for the same
 * share (reconnect, a re-render, the same share restarting while its tile stays), and a slider
 * bound to the old one would control a dead model. Calls `onChange` with the current model (or
 * undefined) whenever the tiles change and it is another one. Returns a function that stops.
 */
export const followShareVolumeVm = (
  doc: ObservedDoc | null | undefined,
  shareId: string | undefined,
  current: ShareVolumeVm | undefined,
  onChange: (vm: ShareVolumeVm | undefined) => void,
  Observer: ObserverClass | undefined,
  every: (run: () => void) => () => void = (run) => {
    const timer = setInterval(run, FOLLOW_INTERVAL_MS);
    return () => clearInterval(timer);
  }
): (() => void) => {
  const root = doc?.documentElement ?? doc?.body;
  if (!doc || !shareId || !Observer || !root) return () => undefined;
  let known = current;
  const check = () => {
    const fresh = findShareVolumeVm(doc, shareId);
    if (fresh === known) return;
    known = fresh;
    onChange(fresh);
  };
  const observer = new Observer(check);
  observer.observe(root as never, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-id'],
  });
  // A re-render can hand the tile a new model without touching the DOM: look again now and then.
  const stopTimer = every(check);
  check();
  return () => {
    observer.disconnect();
    stopTimer();
  };
};

export type ShareVolumeState = {
  /** the share sends sound (otherwise there is nothing to turn down) */
  hasAudio: boolean;
  /** 0 … 1; 0 is "muted for me" */
  volume: number;
};

export const readShareVolume = (vm: ShareVolumeVm): ShareVolumeState => ({
  hasAudio: !!vm.audioEnabled$.value,
  volume: Math.min(1, Math.max(0, Number(vm.playbackVolume$.value) || 0)),
});

/** Calls `onChange` whenever the volume or the sound of the share changes. */
export const watchShareVolume = (vm: ShareVolumeVm, onChange: () => void): (() => void) => {
  const subs = [vm.playbackVolume$.subscribe(onChange), vm.audioEnabled$.subscribe(onChange)];
  return () => subs.forEach((sub) => sub.unsubscribe());
};

/*
 * Remembered per person: the volume you gave somebody's screen share comes back the next time
 * they share (Element Call starts every share at 100 %). Kept in localStorage under
 * `diddyStreamVolumes` (see volumeMemory.ts); 100 % and not muted is the default and is not stored.
 */

export type { RememberedVolume } from './volumeMemory';
export { STREAM_VOLUMES_KEY } from './volumeMemory';

/** Everything remembered; broken or foreign entries are left out. */
export const readStreamVolumes = (
  storage: KeyValueStore | undefined
): Record<string, RememberedVolume> => readVolumes(storage, STREAM_VOLUMES_KEY);

/** The remembered volume of `userId`'s screen shares, if any. */
export const rememberedStreamVolume = (
  storage: KeyValueStore | undefined,
  userId: string
): RememberedVolume | undefined => rememberedVolume(storage, STREAM_VOLUMES_KEY, userId);

/** Remember `entry` for `userId` (the default, 100 % and not muted, removes the entry). */
export const rememberStreamVolume = (
  storage: KeyValueStore | undefined,
  userId: string,
  entry: RememberedVolume
): void => rememberVolume(storage, STREAM_VOLUMES_KEY, userId, entry);

/** Share models whose remembered volume was already applied (once per share, never again). */
const restored = new WeakSet<object>();

/**
 * Give a share that just started the volume remembered for its owner. Only once per share, so
 * it never overrides what you change while the share runs.
 */
export const restoreStreamVolume = (
  vm: ShareVolumeVm,
  userId: string,
  storage: KeyValueStore | undefined
): void => {
  if (restored.has(vm)) return;
  restored.add(vm);
  const entry = rememberedStreamVolume(storage, userId);
  if (!entry) return;
  touchVolume(storage, STREAM_VOLUMES_KEY, userId);
  vm.adjustPlaybackVolume(entry.volume);
  vm.commitPlaybackVolume();
  // muted: Element Call keeps the level above, so unmute returns to it
  if (entry.muted) vm.togglePlaybackMuted();
};

type ShareTileDoc = { querySelectorAll: (selector: string) => ArrayLike<object> };

/**
 * Every remote share in the call document gets the volume remembered for its owner (once per
 * share). Runs with the watch choices for the whole call, so a person you turned down is quiet
 * also when their share starts while the stage is not shown (another room open).
 */
export const restoreShareVolumes = (
  doc: ShareTileDoc | null | undefined,
  userOfTile: (tile: object) => string | undefined,
  storage: KeyValueStore | undefined
): void => {
  if (!doc) return;
  Array.from(doc.querySelectorAll('[data-testid="videoTile"][data-id$=":screen-share"]')).forEach(
    (tile) => {
      const vm = shareVmOfTile(tile);
      const userId = vm ? userOfTile(tile) : undefined;
      if (vm && userId) restoreStreamVolume(vm, userId, storage);
    }
  );
};

/** An unmute waiting for the level Element Call returns to (cancelled by the next toggle). */
const pendingUnmute = new WeakMap<object, Subscription>();

const cancelPendingUnmute = (vm: ShareVolumeVm): void => {
  pendingUnmute.get(vm)?.unsubscribe();
  pendingUnmute.delete(vm);
};

/** End of a drag: Element Call takes the level, and it is remembered for `userId`. */
export const commitAndRemember = (
  vm: ShareVolumeVm,
  userId: string,
  storage: KeyValueStore | undefined
): void => {
  cancelPendingUnmute(vm);
  vm.commitPlaybackVolume();
  const { volume } = readShareVolume(vm);
  if (volume > 0) {
    rememberStreamVolume(storage, userId, { volume, muted: false });
    return;
  }
  // dragged down to nothing: muted, at the level known before
  const before = rememberedStreamVolume(storage, userId)?.volume ?? 1;
  rememberStreamVolume(storage, userId, { volume: before, muted: true });
};

/**
 * The mute button: Element Call mutes or returns to the level, and that is remembered.
 *
 * The result is derived from the state before the toggle, not read right after it: Element Call
 * may update its behaviour later. Muting remembers the level from before. Unmuting returns to a
 * level only Element Call knows (its committed volume): the remembered level stands in until the
 * share's volume reports a level above 0.
 */
export const toggleAndRemember = (
  vm: ShareVolumeVm,
  userId: string,
  storage: KeyValueStore | undefined
): void => {
  cancelPendingUnmute(vm);
  const before = readShareVolume(vm).volume;
  vm.togglePlaybackMuted();
  if (before > 0) {
    rememberStreamVolume(storage, userId, { volume: before, muted: true });
    return;
  }
  rememberStreamVolume(storage, userId, {
    volume: rememberedStreamVolume(storage, userId)?.volume ?? 1,
    muted: false,
  });
  let done = false;
  let subscription: Subscription | undefined;
  const take = (value: number) => {
    const volume = Math.min(1, Math.max(0, Number(value) || 0));
    if (done || volume === 0) return;
    done = true;
    rememberStreamVolume(storage, userId, { volume, muted: false });
    subscription?.unsubscribe();
    if (subscription && pendingUnmute.get(vm) === subscription) pendingUnmute.delete(vm);
  };
  // a behaviour answers at once with its value: already the new level when Element Call is quick
  subscription = vm.playbackVolume$.subscribe(take);
  if (done) subscription.unsubscribe();
  else pendingUnmute.set(vm, subscription);
};
