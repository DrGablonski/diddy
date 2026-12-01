/**
 * Call keys reach the call page as to-device messages (`feedToDevice`). When the page does not
 * acknowledge one (still starting, busy, a timed-out request), the key may be lost: that member
 * stays silent or a black tile until they send a new key, and Element Call never asks for one
 * again (matrix-js-sdk `RTCEncryptionManager` sends keys only on membership changes). One retry
 * after 2 s was not always enough, so failed messages wait here and go to the page again:
 * - after a growing delay (2, 5, 10, 20, 40, 60 s), then they are given up;
 * - at once when the page signals it is ready or got its capabilities.
 *
 * A newer message with the same `keyOf` (same sender, device and key index) replaces a waiting
 * one, and a waiting one is dropped once a newer one was delivered: handing an old key over later
 * would replace the newer key in that slot (Element Call keeps the latest one it received).
 *
 * No imports, so the unit tests can load it directly.
 */
export const TO_DEVICE_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 40000, 60000];
export const TO_DEVICE_RETRY_MAX = 100;

export type ToDeviceRetryEntry<T> = {
  message: T;
  key: string;
  seq: number;
  /** Failed hand-overs so far. */
  attempts: number;
  dueAt: number;
};

export type ToDeviceRetry<T> = {
  /** Registers a message about to be handed over; pass the entry to delivered/failed. */
  track: (message: T) => ToDeviceRetryEntry<T>;
  /** The page acknowledged it: older waiting messages with the same key are dropped. */
  delivered: (entry: ToDeviceRetryEntry<T>) => void;
  /** Not acknowledged: waits for another try. False when given up or a newer one exists. */
  failed: (entry: ToDeviceRetryEntry<T>, now: number) => boolean;
  /** Waiting messages that are due, oldest first, taken out of the queue. */
  takeDue: (now: number) => ToDeviceRetryEntry<T>[];
  /** Everything waiting (the page just became ready), taken out of the queue. */
  takeAll: () => ToDeviceRetryEntry<T>[];
  /** When the next waiting message is due, or undefined. */
  nextDueAt: () => number | undefined;
  size: () => number;
  clear: () => void;
};

export const createToDeviceRetry = <T>(
  keyOf: (message: T) => string | undefined,
  delays: number[] = TO_DEVICE_RETRY_DELAYS_MS,
  max = TO_DEVICE_RETRY_MAX
): ToDeviceRetry<T> => {
  let seq = 0;
  let waiting: ToDeviceRetryEntry<T>[] = [];
  // newest message per key, so an older one is never handed over after it
  const latest = new Map<string, number>();

  const supersede = (key: string, upTo: number) => {
    waiting = waiting.filter((w) => w.key !== key || w.seq > upTo);
  };

  return {
    track: (message) => {
      seq += 1;
      // messages without a key (other kinds) never replace each other
      const key = keyOf(message) ?? `#${seq}`;
      latest.set(key, seq);
      supersede(key, seq - 1);
      return { message, key, seq, attempts: 0, dueAt: 0 };
    },
    delivered: (entry) => supersede(entry.key, entry.seq),
    failed: (entry, now) => {
      if ((latest.get(entry.key) ?? entry.seq) > entry.seq) return false;
      const attempts = entry.attempts + 1;
      if (attempts > delays.length) return false;
      supersede(entry.key, entry.seq);
      waiting.push({ ...entry, attempts, dueAt: now + delays[attempts - 1] });
      waiting.sort((a, b) => a.dueAt - b.dueAt || a.seq - b.seq);
      // a page that never answers must not collect messages forever
      if (waiting.length > max) waiting = waiting.slice(waiting.length - max);
      return true;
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
    clear: () => {
      waiting = [];
      latest.clear();
    },
  };
};

/**
 * The key of an `io.element.call.encryption_keys` message: sender, claimed device and key index.
 * Other messages have none.
 */
export const callKeySlot = (raw: {
  type?: string;
  sender?: string;
  content?: unknown;
}): string | undefined => {
  if (raw.type !== 'io.element.call.encryption_keys') return undefined;
  const content = (raw.content ?? {}) as {
    member?: { claimed_device_id?: unknown };
    keys?: { index?: unknown };
  };
  const device = content.member?.claimed_device_id;
  const index = content.keys?.index;
  if (typeof device !== 'string' || typeof index !== 'number') return undefined;
  return `${raw.sender ?? ''}|${device}|${index}`;
};
