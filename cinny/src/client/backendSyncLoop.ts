/**
 * The `backend_wait_sync` wait loop of the Rust backend bridge
 * (src-tauri/src/backend.rs), split out of rustBackend.ts so it can be
 * unit-tested without the Tauri shell (cinny/tests/rustBackendSync.test.cjs).
 *
 * One wait call is kept in flight at all times. The backend answers it with
 * one of:
 * - a sync delta (rooms/invites/nextBatch, or `error` for a failed sync the
 *   loop recovers from) — handed to the handler;
 * - `{ idle: true }` — nothing arrived within the backend's 60 s ceiling;
 *   ignored, the loop simply waits again;
 * - `{ stopped: true }` — the backend logged out, the session was replaced or
 *   the token died server-side; the loop ends (start it again after a new
 *   login).
 * A rejected call (the backend is gone) ends the loop as well.
 */

/**
 * One answer from the Rust backend's `backend_wait_sync`: which rooms changed
 * and how many new events they got. `error` carries a failed sync the loop
 * recovers from, `idle` the backend's "nothing to deliver" answer to a
 * waiting call, `stopped` the backend stopped (logout, replaced session or
 * dead token).
 */
export type BackendSyncDelta = {
  nextBatch?: string;
  invites?: number;
  rooms?: Array<{ roomId: string; newEvents: number; limited: boolean }>;
  error?: string;
  idle?: boolean;
  stopped?: boolean;
};

export type BackendSyncLoop = {
  /** One `backend_wait_sync` call; rejects when the backend is gone. */
  wait: () => Promise<BackendSyncDelta>;
  /** Every delta worth handing to the UI. */
  onDelta: (delta: BackendSyncDelta) => void;
  /** False once the loop should end (the unsubscribe function). */
  isActive: () => boolean;
};

/**
 * Runs the wait loop until an answer is `stopped`, the wait rejects or
 * `isActive` turns false. `idle` answers are ignored. Resolves when the loop
 * ends.
 */
export const runBackendSyncLoop = async (loop: BackendSyncLoop): Promise<void> => {
  while (loop.isActive()) {
    let delta: BackendSyncDelta;
    try {
      delta = await loop.wait();
    } catch {
      // The backend rejected the call (not started / gone): stop waiting.
      break;
    }
    if (!loop.isActive()) break;
    if (delta.stopped) break;
    // The backend had nothing to deliver within its ceiling: wait again.
    if (delta.idle) continue;
    loop.onDelta(delta);
  }
};