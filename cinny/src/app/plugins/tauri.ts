/** Access to the Tauri shell's commands. In a plain browser there is no shell and nothing works. */
type TauriInternals = {
  invoke: (
    cmd: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> }
  ) => Promise<unknown>;
};

const getTauri = (): TauriInternals | undefined =>
  (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;

export const canInvoke = (): boolean => getTauri() !== undefined;

/**
 * Whether the shell offers the Tauri dialog and file plugins (macOS). The Linux shell (Electron)
 * has the same `invoke` but not these plugins; there the browser download with its own save
 * window is used instead (#175).
 */
export const canSaveWithDialog = (): boolean =>
  canInvoke() && typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);

export const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const tauri = getTauri();
  if (!tauri) throw new Error('This needs the Diddy desktop app.');
  return (await tauri.invoke(cmd, args)) as T;
};

/**
 * Lets the user choose where to save a file (the system "Save as" window), then writes it there.
 * Returns the chosen path, or `undefined` when the window was cancelled. The chosen file is
 * allowed for writing by the dialog itself, so no broad file access is needed.
 */
export const saveFileAs = async (
  defaultName: string,
  content: Blob | Uint8Array,
  filter?: { name: string; extensions: string[] }
): Promise<string | undefined> => {
  const tauri = getTauri();
  if (!tauri) throw new Error('This needs the Diddy desktop app.');
  const chosen = (await tauri.invoke('plugin:dialog|save', {
    options: { defaultPath: defaultName, ...(filter && { filters: [filter] }) },
  })) as string | null;
  if (!chosen) return undefined;
  const bytes = content instanceof Uint8Array ? content : new Uint8Array(await content.arrayBuffer());
  await tauri.invoke('plugin:fs|write_file', bytes, {
    headers: { path: encodeURIComponent(chosen), options: '{}' },
  });
  return chosen;
};

export const saveTextFileAs = (
  defaultName: string,
  text: string,
  filter: { name: string; extensions: string[] }
): Promise<string | undefined> => saveFileAs(defaultName, new TextEncoder().encode(text), filter);
