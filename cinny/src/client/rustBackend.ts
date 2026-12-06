/**
 * Typed bridge to the Rust backend (matrix-rust-sdk, `src-tauri/src/backend.rs`).
 *
 * Stage 1 of the backend migration (docs/rust-backend.md): the commands and
 * the sync-delta wait exist and form the integration test bed. The UI facade
 * that replaces matrix-js-sdk sits on top of this once stage 2 starts.
 *
 * Everything goes through `invoke` — the same bridge the Electron shell
 * emulates (electron/preload.cjs) — so the contract is identical on both
 * shells and no Tauri event plugin is involved. The Rust backend itself only
 * ships with the Tauri app (macOS) for now; on Electron the backend_*
 * commands are not implemented yet and reject (docs/rust-backend.md).
 */
import { canInvoke, invoke } from '../app/plugins/tauri';

export type BackendSession = {
  userId: string;
  deviceId: string;
  homeserver: string;
};

export type BackendRoom = {
  roomId: string;
  name: string | null;
  topic: string | null;
  encrypted: boolean;
};

export type BackendMessage = {
  eventId: string;
  sender: string;
  eventType: string;
  msgtype: string | null;
  body: string | null;
  timestampMs: number | null;
  utd: boolean;
};

/**
 * One sync delta from the Rust backend: which rooms changed and how many new
 * events they got. `error` carries a failed sync (the loop keeps running),
 * `stopped` the backend was logged out (the wait loop ends).
 */
export type BackendSyncDelta = {
  nextBatch?: string;
  invites?: number;
  rooms?: Array<{ roomId: string; newEvents: number; limited: boolean }>;
  error?: string;
  stopped?: boolean;
};

export const backendLogin = (
  homeserver: string,
  user: string,
  password: string,
  deviceName: string,
): Promise<BackendSession> =>
  invoke('backend_login', { homeserver, user, password, deviceName });

/** Restores the session saved by an earlier `backendLogin` (app start). */
export const backendRestore = (homeserver: string): Promise<BackendSession> =>
  invoke('backend_restore', { homeserver });

export const backendWhoami = (): Promise<BackendSession> => invoke('backend_whoami');

export const backendRooms = (): Promise<BackendRoom[]> => invoke('backend_rooms');

/** Latest messages of a room, decrypted by the SDK (newest last). */
export const backendRoomMessages = (roomId: string, limit?: number): Promise<BackendMessage[]> =>
  invoke('backend_room_messages', { roomId, limit });

/** Sends a plain-text message; resolves to the event id. */
export const backendSendMessage = (roomId: string, body: string): Promise<string> =>
  invoke('backend_send_message', { roomId, body });

/** Joins by room id or alias; resolves to the canonical room id. */
export const backendJoin = (room: string): Promise<string> => invoke('backend_join', { room });

export const backendLeave = (roomId: string): Promise<void> =>
  invoke('backend_leave', { roomId });

export const backendLogout = (): Promise<void> => invoke('backend_logout');

/**
 * Keeps one `backend_wait_sync` call in flight and hands every delta to the
 * handler. Returns an unsubscribe function. The loop ends on `stopped` (the
 * backend logged out) or when the backend rejects (not started); start it
 * again after a new login. A no-op outside the desktop shell.
 */
export const onBackendSync = (handler: (delta: BackendSyncDelta) => void): (() => void) => {
  if (!canInvoke()) return () => undefined;
  let active = true;
  const loop = async () => {
    while (active) {
      let delta: BackendSyncDelta;
      try {
        delta = await invoke<BackendSyncDelta>('backend_wait_sync');
      } catch {
        break;
      }
      if (!active) break;
      if (delta.stopped) break;
      handler(delta);
    }
  };
  void loop();
  return () => {
    active = false;
  };
};

/**
 * True when the desktop shell with the Rust backend is present. Note: on
 * Electron (Linux/Windows) the shell answers `invoke`, but the backend_*
 * commands are not implemented there yet — see docs/rust-backend.md.
 */
export const hasBackend = (): boolean => canInvoke();