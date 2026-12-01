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
 * A call key of a membership that has been replaced (a fast rejoin of the same device) is never
 * handed over, also not from the queue (`isOutdated`, see `createMembershipHistory`): the page
 * would set it for the device's current LiveKit identity and push out the right key (R3).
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

/**
 * What became of a message the page did not acknowledge: queued again, replaced by a newer one of
 * its slot, out of tries, or outdated (its membership was replaced meanwhile).
 */
export type ToDeviceRetryOutcome = 'retry' | 'replaced' | 'exhausted' | 'outdated';

export type ToDeviceRetry<T> = {
  /** Registers a message that just arrived (the newest of its slot). */
  track: (message: T) => ToDeviceRetryEntry<T>;
  /**
   * Call right before `feedToDevice`: false when a newer message of the slot exists or the
   * message is outdated (the entry is then finished and must not be handed over).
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
  max = TO_DEVICE_RETRY_MAX,
  /** A message that must not reach the page any more (a key of a replaced membership). */
  isOutdated: (message: T) => boolean = () => false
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
      if (!isStale(entry) && !isOutdated(entry.message)) return true;
      finish(entry);
      return false;
    },
    delivered: finish,
    failed: (entry, now) => {
      if (isStale(entry)) {
        finish(entry);
        return 'replaced';
      }
      if (isOutdated(entry.message)) {
        finish(entry);
        return 'outdated';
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
  member?: { claimed_device_id?: unknown; id?: unknown };
  keys?: { index?: unknown };
  session?: { application?: unknown; call_id?: unknown; scope?: unknown };
};

/**
 * The slot of an `io.element.call.encryption_keys` message: room, call session, sender, claimed
 * device, `member.id` and key index; other messages have none.
 *
 * `member.id` is part of it (R3). The bundled Element Call (matrix-js-sdk RTCEncryptionManager)
 * orders keys per `user:device(memberId)`, with `memberId = member.id ?? "user:device"`, and keeps
 * the latest arrival of each. Without the member in the slot, a late key of the old membership
 * (fast rejoin, same index 0) counted as the newest and pushed the waiting key of the new
 * membership out of the queue. Keys without `member.id` (legacy senders) get their own slot, in
 * their own order, just like on the page. That an old membership's key never reaches the page
 * after a rejoin is `createMembershipHistory`'s job.
 */
export const callKeySlot = (raw: RawToDevice): string | undefined => {
  if (raw.type !== CALL_KEYS_EVENT_TYPE) return undefined;
  const content = (raw.content ?? {}) as CallKeysContent;
  const device = content.member?.claimed_device_id;
  const index = content.keys?.index;
  if (typeof device !== 'string' || typeof index !== 'number') return undefined;
  const session = content.session ?? {};
  const member = typeof content.member?.id === 'string' ? content.member.id : null;
  return JSON.stringify([
    content.room_id,
    session.application,
    session.call_id,
    session.scope,
    raw.sender ?? '',
    device,
    member,
    index,
  ]);
};

/** One call membership as the client sees it (matrix-js-sdk `CallMembership`). */
export type RtcMemberRef = { userId: string; deviceId: string; memberId: string };

/**
 * Where a call key stands against the memberships of its device:
 * - `current`: its membership runs; also keys without `member.id`, other messages, and keys of a
 *   membership not seen yet (the new one may arrive before its membership);
 * - `replaced`: the device runs another membership now (a rejoin with a new `member.id`, R3):
 *   the key is old and must never reach the page;
 * - `ended`: its membership ended and the device has none now. Android and iOS rejoin with the
 *   same `member.id`, so this may be the fresh key of a rejoin whose membership is still on its
 *   way (Q1): it waits for the next membership change or a short time (`createEndedKeyHold`).
 */
export type KeyMembership = 'current' | 'replaced' | 'ended';

export type MembershipHistory = {
  /** The memberships of the call now (on every change). */
  update: (members: RtcMemberRef[]) => void;
  classifyKey: (raw: RawToDevice) => KeyMembership;
  /** Shorthand for `classifyKey(raw) === 'replaced'`: the only keys that are dropped for good. */
  isOutdatedKey: (raw: RawToDevice) => boolean;
  clear: () => void;
};

const deviceKey = (userId: string, deviceId: string) => JSON.stringify([userId, deviceId]);

/**
 * Remembers which membership each device of the call has now and which ones it had before. In
 * Matrix 2.0 mode the bundled Element Call builds the LiveKit identity from `member.id`, and it
 * adds every key to the device's *current* membership. A late key of the old membership would
 * therefore replace the right key of the new one, and the device stays silent or black until
 * its next key change. A key is old only when its membership was seen to end *and* the device
 * runs another one now; a membership that only ended may come back with the same `member.id`
 * (Android and iOS), see `KeyMembership`.
 */
export const createMembershipHistory = (maxRetired = 500): MembershipHistory => {
  let current = new Map<string, string>();
  const retired = new Set<string>();
  const retiredKey = (device: string, memberId: string) => JSON.stringify([device, memberId]);
  const classifyKey = (raw: RawToDevice): KeyMembership => {
    if (raw.type !== CALL_KEYS_EVENT_TYPE) return 'current';
    const { member } = (raw.content ?? {}) as CallKeysContent;
    const device = member?.claimed_device_id;
    if (typeof member?.id !== 'string' || typeof device !== 'string' || !raw.sender) {
      return 'current';
    }
    const key = deviceKey(raw.sender, device);
    const now = current.get(key);
    if (now === member.id || !retired.has(retiredKey(key, member.id))) return 'current';
    return now === undefined ? 'ended' : 'replaced';
  };
  return {
    update: (members) => {
      const next = new Map<string, string>();
      members.forEach((m) => {
        if (m.userId && m.deviceId && m.memberId)
          next.set(deviceKey(m.userId, m.deviceId), m.memberId);
      });
      current.forEach((memberId, device) => {
        if (next.get(device) !== memberId) retired.add(retiredKey(device, memberId));
      });
      next.forEach((memberId, device) => retired.delete(retiredKey(device, memberId)));
      // a long call must not collect ended memberships forever: forget the oldest ones
      const excess = retired.size - maxRetired;
      if (excess > 0) [...retired].slice(0, excess).forEach((k) => retired.delete(k));
      current = next;
    },
    classifyKey,
    isOutdatedKey: (raw) => classifyKey(raw) === 'replaced',
    clear: () => {
      current = new Map();
      retired.clear();
    },
  };
};

/** How long a key of an ended membership waits for the device's next membership (Q1). */
export const ENDED_KEY_HOLD_MS = 4000;

export type EndedKeyHold<T> = {
  hold: (message: T, now: number) => void;
  /**
   * Looks at the held keys again (a membership change, or the timer): a key whose device now runs
   * another membership is dropped, one whose membership is back or whose wait is over is handed
   * on, in arrival order. The rest keeps waiting.
   */
  release: (now: number, classify: (message: T) => KeyMembership) => { deliver: T[]; drop: T[] };
  nextDueAt: () => number | undefined;
  size: () => number;
  clear: () => void;
};

/**
 * Keys of an ended membership (see `KeyMembership`). Never dropped just because their membership
 * ended: after the wait they go to the page, which keeps keys of devices without a membership
 * until one arrives.
 */
export const createEndedKeyHold = <T>(waitMs = ENDED_KEY_HOLD_MS, max = 100): EndedKeyHold<T> => {
  let held: { message: T; until: number }[] = [];
  return {
    hold: (message, now) => {
      held.push({ message, until: now + waitMs });
      // a page that never gets memberships must not collect keys forever: the oldest go on early
      if (held.length > max) held = held.slice(held.length - max);
    },
    release: (now, classify) => {
      const deliver: T[] = [];
      const drop: T[] = [];
      held = held.filter((entry) => {
        const state = classify(entry.message);
        if (state === 'replaced') drop.push(entry.message);
        else if (state === 'current' || now >= entry.until) deliver.push(entry.message);
        else return true;
        return false;
      });
      return { deliver, drop };
    },
    nextDueAt: () => (held.length === 0 ? undefined : Math.min(...held.map((e) => e.until))),
    size: () => held.length,
    clear: () => {
      held = [];
    },
  };
};

/**
 * A call key meant for another room (a late key of the previous call): Element Call drops it, so
 * it must not be queued either, where it would take the place of a valid key.
 */
export const isCallKeyForOtherRoom = (raw: RawToDevice, roomId: string): boolean =>
  raw.type === CALL_KEYS_EVENT_TYPE && ((raw.content ?? {}) as CallKeysContent).room_id !== roomId;
