/**
 * Call keys reach the call page as to-device messages (`feedToDevice`). When the page does not
 * acknowledge one (still starting, busy, a timed-out request), the key may be lost: that member
 * stays silent or a black tile until they send a new key, and Element Call never asks for one
 * again (matrix-js-sdk `RTCEncryptionManager` sends keys only on membership changes). One retry
 * after 2 s was not always enough, so failed messages wait here and go to the page again:
 * - after a growing delay (2, 5, 10, 20, 40, 60 s), then they are given up;
 * - at once when the page signals it is ready or got its capabilities.
 *
 * Order matters per key slot (`slotOf`: room, call session, sender, device and key index). Element
 * Call stamps each key with the time it reaches the page and keeps the latest one of a slot, so an
 * old key handed over after its successor would replace it. Hence:
 * - a newer message of a slot replaces a waiting older one;
 * - `begin` must be asked right before every `feedToDevice` (with no `await` in between): it
 *   refuses a message once a newer one of its slot was tracked, also for messages already taken
 *   out of the queue for a batch;
 * - a failed message whose slot has a newer one is not retried.
 * Freshness is kept only for slots that still have a message waiting, taken or being handed over,
 * and dropped with the last of them, so a long call does not collect slots.
 *
 * No imports, so the unit tests can load it directly.
 */
export const TO_DEVICE_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 40000, 60000];
export const TO_DEVICE_RETRY_MAX = 100;
export const CALL_KEYS_EVENT_TYPE = 'io.element.call.encryption_keys';

export type ToDeviceRetryEntry<T> = {
  message: T;
  /** The key slot; undefined for messages that never replace each other. */
  slot: string | undefined;
  seq: number;
  /** Failed hand-overs so far. */
  attempts: number;
  dueAt: number;
};

/** What became of a message the page did not acknowledge. */
export type ToDeviceRetryOutcome = 'retry' | 'replaced' | 'exhausted';

export type ToDeviceRetry<T> = {
  /** Registers a message that just arrived (the newest of its slot). */
  track: (message: T) => ToDeviceRetryEntry<T>;
  /**
   * Call right before `feedToDevice`: false when a newer message of the slot exists (the entry
   * is then finished and must not be handed over).
   */
  begin: (entry: ToDeviceRetryEntry<T>) => boolean;
  /** The page acknowledged it. */
  delivered: (entry: ToDeviceRetryEntry<T>) => void;
  /** Not acknowledged: queued for another try, or finished (replaced or out of tries). */
  failed: (entry: ToDeviceRetryEntry<T>, now: number) => ToDeviceRetryOutcome;
  /** Waiting messages that are due, oldest first, taken out of the queue. */
  takeDue: (now: number) => ToDeviceRetryEntry<T>[];
  /** Everything waiting (the page just became ready), taken out of the queue. */
  takeAll: () => ToDeviceRetryEntry<T>[];
  /** When the next waiting message is due, or undefined. */
  nextDueAt: () => number | undefined;
  size: () => number;
  /** Slots with freshness data (waiting, taken or running messages). */
  slots: () => number;
  clear: () => void;
};

/** The newest message of a slot and the messages of it that are not done yet. */
type SlotState = { latest: number; live: Set<number> };

export const createToDeviceRetry = <T>(
  slotOf: (message: T) => string | undefined,
  delays: number[] = TO_DEVICE_RETRY_DELAYS_MS,
  max = TO_DEVICE_RETRY_MAX
): ToDeviceRetry<T> => {
  let seq = 0;
  let waiting: ToDeviceRetryEntry<T>[] = [];
  const slots = new Map<string, SlotState>();

  /** An entry is done (delivered, refused, replaced, given up): its slot may be forgotten. */
  const finish = (entry: ToDeviceRetryEntry<T>) => {
    if (entry.slot === undefined) return;
    const state = slots.get(entry.slot);
    if (!state) return;
    state.live.delete(entry.seq);
    if (state.live.size === 0) slots.delete(entry.slot);
  };

  /** Done already (replaced while waiting), or a newer message of its slot exists. */
  const isStale = (entry: ToDeviceRetryEntry<T>) => {
    if (entry.slot === undefined) return false;
    const state = slots.get(entry.slot);
    return !state || !state.live.has(entry.seq) || state.latest > entry.seq;
  };

  return {
    track: (message) => {
      seq += 1;
      const slot = slotOf(message);
      const entry: ToDeviceRetryEntry<T> = { message, slot, seq, attempts: 0, dueAt: 0 };
      if (slot === undefined) return entry;
      const state = slots.get(slot) ?? { latest: 0, live: new Set<number>() };
      state.latest = seq;
      state.live.add(seq);
      slots.set(slot, state);
      // the older waiting message of this slot is replaced
      const replaced = waiting.filter((w) => w.slot === slot);
      waiting = waiting.filter((w) => w.slot !== slot);
      replaced.forEach(finish);
      return entry;
    },
    begin: (entry) => {
      if (!isStale(entry)) return true;
      finish(entry);
      return false;
    },
    delivered: finish,
    failed: (entry, now) => {
      if (isStale(entry)) {
        finish(entry);
        return 'replaced';
      }
      const attempts = entry.attempts + 1;
      if (attempts > delays.length) {
        finish(entry);
        return 'exhausted';
      }
      waiting.push({ ...entry, attempts, dueAt: now + delays[attempts - 1] });
      waiting.sort((a, b) => a.dueAt - b.dueAt || a.seq - b.seq);
      // a page that never answers must not collect messages forever
      if (waiting.length > max) {
        const dropped = waiting.slice(0, waiting.length - max);
        waiting = waiting.slice(waiting.length - max);
        dropped.forEach(finish);
      }
      return 'retry';
    },
    takeDue: (now) => {
      const due = waiting.filter((w) => w.dueAt <= now);
      waiting = waiting.filter((w) => w.dueAt > now);
      return due.sort((a, b) => a.seq - b.seq);
    },
    takeAll: () => {
      const all = waiting.sort((a, b) => a.seq - b.seq);
      waiting = [];
      return all;
    },
    nextDueAt: () => (waiting.length === 0 ? undefined : Math.min(...waiting.map((w) => w.dueAt))),
    size: () => waiting.length,
    slots: () => slots.size,
    clear: () => {
      waiting = [];
      slots.clear();
    },
  };
};

type RawToDevice = { type?: string; sender?: string; content?: unknown };

type CallKeysContent = {
  room_id?: unknown;
  member?: { claimed_device_id?: unknown };
  keys?: { index?: unknown };
  session?: { application?: unknown; call_id?: unknown; scope?: unknown };
};

/**
 * The slot of an `io.element.call.encryption_keys` message: room, call session, sender, claimed
 * device and key index; other messages have none. `member.id` is left out on purpose: Element
 * Call sets a key for the LiveKit identity of the sender's membership, which a new `member.id`
 * of the same device (a rejoin) does not change, so the newest key per device and index must win.
 */
export const callKeySlot = (raw: RawToDevice): string | undefined => {
  if (raw.type !== CALL_KEYS_EVENT_TYPE) return undefined;
  const content = (raw.content ?? {}) as CallKeysContent;
  const device = content.member?.claimed_device_id;
  const index = content.keys?.index;
  if (typeof device !== 'string' || typeof index !== 'number') return undefined;
  const session = content.session ?? {};
  return JSON.stringify([
    content.room_id,
    session.application,
    session.call_id,
    session.scope,
    raw.sender ?? '',
    device,
    index,
  ]);
};

/**
 * A call key meant for another room (a late key of the previous call): Element Call drops it, so
 * it must not be queued either, where it would take the place of a valid key.
 */
export const isCallKeyForOtherRoom = (raw: RawToDevice, roomId: string): boolean =>
  raw.type === CALL_KEYS_EVENT_TYPE &&
  ((raw.content ?? {}) as CallKeysContent).room_id !== roomId;
