// Gives the page the same small desktop API the Tauri build injects (see cinny/src/app/plugins/tauri.ts):
// `window.__TAURI_INTERNALS__.invoke(cmd, args)`, plus `window.__DIDDY_CONNECTION__` in windows of a
// separate login. Runs sandboxed in the top frame only; the commands themselves live in main.cjs.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  invoke: async (cmd, args) => {
    const result = await ipcRenderer.invoke('diddy:invoke', String(cmd), args ?? {});
    // Tauri rejects with the plain error text; the page shows it to the user.
    if (!result.ok) throw result.error;
    return result.value;
  },
});

const connection = ipcRenderer.sendSync('diddy:connection');
if (connection) {
  contextBridge.exposeInMainWorld('__DIDDY_CONNECTION__', Object.freeze(connection));
}

// Only the trusted top frame gets the audio transport; the call iframe uses its parent's wrapper.
// Linux: PulseAudio/PipeWire helper. Windows 10 2004+: process loopback helper that records everything
// except Diddy's process tree. Chromium's own loopback would include the call itself (the others would
// hear themselves), so older Windows gets no transport, only the reason (the page greys the option out).
const audioSupport = ipcRenderer.sendSync('diddy:audio-support') ?? { available: false };
if (!audioSupport.available && typeof audioSupport.reason === 'string') {
  contextBridge.exposeInMainWorld('__DIDDY_SYS_AUDIO_UNAVAILABLE__', audioSupport.reason);
}
if (audioSupport.available) {
  contextBridge.exposeInMainWorld('__DIDDY_SYS_AUDIO__', {
    // The page passes its own capture id (errors may arrive before this answer).
    start: (id) => ipcRenderer.invoke('diddy:audio-start', typeof id === 'string' ? id : undefined),
    stop: (id) => ipcRenderer.invoke('diddy:audio-stop', id),
    // Errors of the capture; the PCM itself never passes through here (see below).
    subscribe: (listener) => {
      const receive = (_event, message) => listener(message);
      ipcRenderer.on('diddy:audio-data', receive);
      return () => ipcRenderer.removeListener('diddy:audio-data', receive);
    },
  });
  // The PCM port of a capture. contextBridge cannot pass MessagePorts, so it goes to the page with
  // window.postMessage on this very window (the page checks source and origin), and from there to the
  // AudioWorklet: the page's main thread is not involved per chunk.
  ipcRenderer.on('diddy:audio-port', (event, message) => {
    const [port] = event.ports ?? [];
    if (!port) return;
    if (typeof message?.id !== 'string') { port.close(); return; }
    window.postMessage({ type: 'diddy:system-audio-port', id: message.id }, window.location.origin, [port]);
  });
}

// Mouse side buttons (back = 3, forward = 4): Electron on Linux does not map them to history.
// main.cjs checks that there is a page to go to (lib/shellInput.cjs).
window.addEventListener('mouseup', (event) => {
  if (event.button !== 3 && event.button !== 4) return;
  event.preventDefault();
  ipcRenderer.send('diddy:nav', event.button === 3 ? 'back' : 'forward');
});
