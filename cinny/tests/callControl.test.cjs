const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/call/CallControl.ts');
const source = fs.readFileSync(filename, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2016,
    esModuleInterop: true,
  },
}).outputText;

const guardSource = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/app/plugins/call/deafenGuard.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016 } }
).outputText;
const deafenGuard = {};
vm.runInNewContext(guardSource, { exports: deafenGuard });

function setup({ missing = false, disabled = false, contentWindow = true, call = {}, state = {}, ptt = false } = {}) {
  const calls = [];
  const outputs = [];
  const diagnostics = [];
  let focused = false;
  const button = {
    disabled,
    getAttribute: () => 'secondary',
    click: () => {
      if (!disabled) calls.push('click');
    },
  };
  const document = {
    querySelector: () => (missing ? null : button),
    querySelectorAll: () => [],
    hasFocus: () => focused,
  };
  const iframe = {
    contentDocument: document,
    focus: () => {
      calls.push('iframe.focus');
      focused = true;
    },
    contentWindow: contentWindow
      ? {
          document,
          focus: () => {
            calls.push('window.focus');
            focused = true;
          },
        }
      : null,
  };
  const mocks = {
    './callSounds': { playCallSound() {} },
    'matrix-widget-api': {},
    events: require('node:events'),
    './CallControlState': {
      CallControlState: class {
        constructor(microphone, video, sound, screenshare, spotlight) {
          Object.assign(this, { microphone, video, sound, screenshare, spotlight });
        }
      },
    },
    '../../state/pushToTalk': { isPushToTalkMode: () => ptt },
    '../diagnostics': { diag: (message) => diagnostics.push(message) },
    './audioDevices': {
      subscribeAudioPrefs: () => () => {},
      applyAudioOutput: (el, deafened) => outputs.push([el, deafened]),
    },
    './screenShareAudio': { screenShareAudio: {} },
    './types': { ElementWidgetActions: { DeviceMute: 'io.element.device_mute' } },
    './deafenGuard': deafenGuard,
  };
  const exports = {};
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id) => {
        if (!(id in mocks)) throw new Error(`Unexpected import: ${id}`);
        return mocks[id];
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      window: { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout },
    },
    { filename }
  );
  return {
    control: new exports.CallControl(state, call, iframe),
    calls,
    outputs,
    diagnostics,
  };
}

test('screen sharing focuses the call synchronously before forwarding the click', () => {
  const { control, calls, diagnostics } = setup();
  control.toggleScreenshare();
  assert.deepEqual(calls, ['iframe.focus', 'window.focus', 'click']);
  assert.match(diagnostics[0], /focus=true/);
});

test('a missing screen-share button is logged without focusing or clicking', () => {
  const { control, calls, diagnostics } = setup({ missing: true });
  control.toggleScreenshare();
  assert.deepEqual(calls, []);
  assert.match(diagnostics[0], /button=MISSING/);
});

test('a disabled screen-share button does not steal focus or start capture', () => {
  const { control, calls } = setup({ disabled: true });
  control.toggleScreenshare();
  assert.deepEqual(calls, []);
});

test('the iframe element is focused even without an available contentWindow', () => {
  const { control, calls } = setup({ contentWindow: false });
  control.toggleScreenshare();
  assert.deepEqual(calls, ['iframe.focus', 'click']);
});

// #161: the call page sometimes does not answer a mute request in time (busy while joining, or the
// call just ended). That used to surface as "js unhandled rejection: Request timed out".
const rejectingCall = (sent, message = 'Request timed out') => ({
  transport: {
    send: async (action, data) => {
      sent.push([action, data]);
      throw new Error(message);
    },
  },
});

test('a mute request the call page does not answer resolves false and is logged', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const sent = [];
  const { control, diagnostics } = setup({ call: rejectingCall(sent) });
  control.toggleMicrophone(true); // fire and forget, like the mute key and the agent voice
  assert.equal(await control.toggleVideo(), false);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
  assert.equal(sent.length, 2);
  assert.ok(
    diagnostics.some((d) =>
      /not acknowledged by the call page \(Error: Request timed out\)/.test(d)
    )
  );
});

test('the join state is sent once more when the call page did not answer', async () => {
  const sent = [];
  const { control } = setup({ call: rejectingCall(sent) });
  await control.applyState();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
});

test('an answered mute request resolves true without a second send', async () => {
  const sent = [];
  const call = {
    transport: {
      send: async (action, data) => {
        sent.push([action, data]);
        return {};
      },
    },
  };
  const { control } = setup({ call });
  await control.applyState();
  assert.equal(sent.length, 1);
  assert.equal(await control.toggleMicrophone(true), true);
});

test('fully muted: a microphone the call page switched on by itself is muted again (#225)', async () => {
  const sent = [];
  const call = {
    transport: {
      send: async (action, data) => {
        sent.push(data);
        return {};
      },
    },
  };
  const state = { microphone: false, video: false, sound: false, screenshare: false, spotlight: false };
  const { control, diagnostics } = setup({ call, state });
  // Diddy asked for the microphone off (the full mute) ...
  await control.applyState();
  // ... and the page reports it on by itself when a stream starts
  control.onMediaState({ detail: { data: { audio_enabled: true, video_enabled: false } } });
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  assert.equal(control.sound, false, 'still fully muted');
  assert.equal(control.microphone, false, 'microphone still off');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[sent.length - 1])), { audio_enabled: false });
  assert.ok(diagnostics.some((d) => /turned the microphone on while fully muted/.test(d)));
});

const recordingCall = (sent) => ({
  transport: {
    send: async (action, data) => {
      sent.push(JSON.parse(JSON.stringify(data)));
      return {};
    },
  },
});

test('push-to-talk asks for an absolute microphone state, also twice in a row', async () => {
  const sent = [];
  const state = { microphone: false, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state, ptt: true });
  control.setMicrophone(true);
  control.setMicrophone(false);
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  assert.deepEqual(sent, [
    { audio_enabled: true },
    { audio_enabled: false },
  ]);
});

test('push-to-talk: full mute while an opening is on its way stays a full mute (#225)', async () => {
  const sent = [];
  const state = { microphone: false, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state, ptt: true });
  control.setMicrophone(true); // key pressed, the page has not answered yet
  control.toggleSound(true); // full mute
  control.setMicrophone(false); // PushToTalkSync closes on the full mute
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  // the late answer to the opening
  control.onMediaState({ detail: { data: { audio_enabled: true, video_enabled: false } } });
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  assert.equal(control.sound, false, 'still fully muted');
  assert.deepEqual(sent[sent.length - 1], { audio_enabled: false });
});

test('push-to-talk: lifting the full mute does not bring back the microphone from before', async () => {
  const run = async (ptt) => {
    const sent = [];
    const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
    const { control } = setup({ call: recordingCall(sent), state, ptt });
    control.toggleSound(true); // full mute: microphone off
    control.onMediaState({ detail: { data: { audio_enabled: false, video_enabled: false } } });
    control.toggleSound(true); // lift it
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    return sent.map((s) => s.audio_enabled);
  };
  assert.deepEqual(await run(false), [false, true], 'voice activation restores the microphone');
  assert.deepEqual(await run(true), [false], 'push-to-talk leaves it to the key');
});

const fakeAudio = (tagName = 'AUDIO') => {
  const listeners = {};
  return {
    nodeType: 1,
    tagName,
    muted: false,
    srcObject: null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    fire: (type) => (listeners[type] ?? []).forEach((fn) => fn()),
  };
};

test('fully muted: audio added by the call is muted and guarded at once, not after the debounce', () => {
  const state = { microphone: false, video: false, sound: false, screenshare: false, spotlight: false };
  const { control } = setup({ state });
  const audio = fakeAudio();
  const video = fakeAudio('VIDEO');
  const tile = { nodeType: 1, tagName: 'DIV', querySelectorAll: () => [audio, video] };
  control.onMediaMutation([{ addedNodes: [tile, { nodeType: 3 }] }]);
  // synchronously, before the debounced output work ran
  assert.equal(audio.muted, true);
  assert.equal(video.muted, true);
  // the call unmutes it when the stream starts: the guard mutes it again
  audio.muted = false;
  audio.fire('volumechange');
  assert.equal(audio.muted, true);
});

test('not muted: added audio is left alone (per-user mutes and levels stay with the call)', () => {
  const { control } = setup({
    state: { microphone: true, video: false, sound: true, screenshare: false, spotlight: false },
  });
  const audio = fakeAudio();
  control.onMediaMutation([{ addedNodes: [audio] }]);
  assert.equal(audio.muted, false);
});

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test('a microphone restart switches the microphone off and on again', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  await control.restartMicrophone();
  assert.deepEqual(
    sent.map((s) => s.audio_enabled),
    [false, true]
  );
});

test('a microphone restart does not lift a full mute made in between', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control, diagnostics } = setup({ call: recordingCall(sent), state });
  const restart = control.restartMicrophone();
  // the page echoes the off-request, then you deafen while the restart waits
  control.onMediaState({ detail: { data: { audio_enabled: false, video_enabled: false } } });
  control.toggleSound(true);
  await restart;
  await wait(10);
  assert.equal(control.sound, false, 'still fully muted');
  assert.ok(!sent.some((s) => s.audio_enabled), 'no request to switch the microphone on');
  assert.ok(diagnostics.some((d) => /microphone restart not finished/.test(d)));
});

test('a microphone restart does not override a newer microphone wish', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state, ptt: true });
  const restart = control.restartMicrophone();
  control.setMicrophone(false); // push-to-talk key released meanwhile
  await restart;
  assert.deepEqual(
    sent.map((s) => s.audio_enabled),
    [false, false]
  );
});

test('a microphone restart of an ended call does nothing', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const restart = control.restartMicrophone();
  control.dispose();
  await restart;
  assert.deepEqual(
    sent.map((s) => s.audio_enabled),
    [false]
  );
  await control.restartMicrophone();
  assert.equal(sent.length, 1);
});

test('a volume the call sets on an element gets the output volume at once (#142)', () => {
  const { control, outputs } = setup({
    state: { microphone: true, video: false, sound: true, screenshare: false, spotlight: false },
  });
  const audio = fakeAudio();
  control.onMediaMutation([{ addedNodes: [audio] }]);
  outputs.length = 0;
  audio.volume = 0.8; // Element Call: the person's slider
  audio.fire('volumechange');
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0][0], audio);
  assert.equal(outputs[0][1], false);
  control.dispose();
  audio.fire('volumechange');
  assert.equal(outputs.length, 1, 'nothing after the call ended');
});

test('the wanted microphone follows the request at once, before the echo', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  assert.equal(control.wantedMicrophone, true, 'nothing asked yet: the reported state');
  control.setMicrophone(false);
  assert.equal(control.microphone, true, 'no echo yet');
  assert.equal(control.wantedMicrophone, false);
  control.setMicrophone(true);
  assert.equal(control.wantedMicrophone, true);
  await wait(10);
});

const until = async (predicate) => {
  for (let i = 0; i < 200 && !predicate(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await wait(1);
  }
  assert.ok(predicate(), 'condition not reached');
};

test('deafen while a microphone restart re-enable is on its way stays a full mute (S1)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (on) =>
    control.onMediaState({ detail: { data: { audio_enabled: on, video_enabled: false } } });
  const restart = control.restartMicrophone();
  await until(() => sent.length === 1);
  echo(false); // the page confirms the restart's off
  await until(() => sent.length === 2); // the restart asked for "on" again
  assert.equal(sent[1].audio_enabled, true);
  control.toggleSound(true); // deafen before the "on" echo arrives
  echo(true); // the late echo of the restart's "on"
  await restart;
  await wait(10);
  assert.equal(control.sound, false, 'still fully muted');
  assert.equal(sent[sent.length - 1].audio_enabled, false, 'the microphone is switched off again');
  // lifting the deafen brings the microphone back (the restart wanted it on)
  echo(false);
  const before = sent.length;
  control.toggleSound(true);
  await wait(10);
  assert.equal(sent.length, before + 1);
  assert.equal(sent[sent.length - 1].audio_enabled, true);
});

test('deafen always asks for the microphone off, also when it is reported off already', async () => {
  const sent = [];
  const state = { microphone: false, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  control.toggleSound(true);
  await wait(5);
  assert.deepEqual(sent, [{ audio_enabled: false }]);
});

const sessionModule = (() => {
  const out = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '../src/app/plugins/agentVoice/session.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016 } }
  ).outputText;
  const mod = {};
  vm.runInNewContext(out, { exports: mod });
  return mod;
})();

/** The agent voice microphone of AgentVoiceSync.tsx, over a real CallControl. */
const agentMic = (control) => ({
  isLive: () => control.wantedMicrophone,
  isOpen: () => control.microphone,
  setLive: (live) => {
    control.setMicrophone(live);
  },
  isDeafened: () => !control.sound,
  setDeafened: (deafened) => {
    if (control.sound === deafened) control.toggleSound(true);
  },
  hold: (held) => control.holdMicrophone(held),
});

const agentSession = (control) => {
  const timers = [];
  const mic = agentMic(control); // one stable object per call, as in AgentVoiceSync.tsx
  const session = new sessionModule.AgentVoiceSession({
    timers: { set: (run) => timers.push(run), clear: () => {} },
    getMic: () => mic,
    muteMode: () => 'mute',
    onActiveChange: () => {},
  });
  return session;
};

test('agent voice after the restart off-echo: the restart does not open the mic mid-dictation (R1)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control, diagnostics } = setup({ call: recordingCall(sent), state });
  const echo = (on) =>
    control.onMediaState({ detail: { data: { audio_enabled: on, video_enabled: false } } });
  const restart = control.restartMicrophone();
  await until(() => sent.length === 1);
  echo(false); // the page confirms the restart's temporary off
  assert.equal(control.wantedMicrophone, true, "the restart's off is not your wish");
  const session = agentSession(control);
  session.set('hotkey', true); // dictation starts
  await restart;
  await wait(10);
  assert.ok(
    sent.slice(1).every((s) => s.audio_enabled === false),
    `no request to open the microphone during the dictation: ${JSON.stringify(sent)}`
  );
  assert.ok(diagnostics.some((d) => /microphone restart not finished/.test(d)));
  // the dictation ends: your microphone comes back
  session.reset();
  await wait(10);
  assert.equal(sent[sent.length - 1].audio_enabled, true);
});

test('agent voice holds the microphone: a waiting restart does not re-enable it (R1)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const restart = control.restartMicrophone();
  await until(() => sent.length === 1);
  control.holdMicrophone(true); // e.g. mode "off" never sends a request, the hold alone blocks
  await restart;
  await wait(10);
  assert.deepEqual(
    sent.map((s) => s.audio_enabled),
    [false]
  );
  control.holdMicrophone(false);
});

test('deafen after the restart off-echo: undeafen brings the microphone back (R1)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (on) =>
    control.onMediaState({ detail: { data: { audio_enabled: on, video_enabled: false } } });
  const restart = control.restartMicrophone();
  await until(() => sent.length === 1);
  echo(false); // the page confirms the restart's temporary off
  control.toggleSound(true); // deafen
  await restart;
  await wait(10);
  assert.equal(control.sound, false, 'still fully muted');
  assert.ok(!sent.some((s) => s.audio_enabled), 'the restart did not switch the microphone on');
  control.toggleSound(true); // undeafen
  await wait(10);
  assert.equal(control.sound, true);
  assert.equal(sent[sent.length - 1].audio_enabled, true, 'the microphone you had on is back');
});

test('turning the camera on during a microphone restart neither mutes you nor stops the restart (Q2)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (audio, video) =>
    control.onMediaState({ detail: { data: { audio_enabled: audio, video_enabled: video } } });
  const restart = control.restartMicrophone();
  await until(() => sent.length === 1);
  echo(false, false); // the page confirms the restart's temporary off
  control.toggleVideo(); // camera on while the restart waits
  assert.deepEqual(sent[1], { video_enabled: true }, 'the camera request names only the camera');
  assert.equal(control.wantedMicrophone, true, 'the camera does not change your microphone wish');
  await restart;
  await wait(10);
  // the restart switches the microphone on again, without touching the camera
  assert.deepEqual(sent[sent.length - 1], { audio_enabled: true });
});

test('a mute made in the call page itself is not undone by the next camera click (Q2)', async () => {
  const sent = [];
  const state = { microphone: false, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (audio, video) =>
    control.onMediaState({ detail: { data: { audio_enabled: audio, video_enabled: video } } });
  control.setMicrophone(true);
  await wait(5);
  echo(true, false); // confirmed: the microphone is on
  await wait(5);
  echo(false, false); // you press "m" in the focused call page: muted there
  assert.equal(control.microphone, false);
  assert.equal(control.wantedMicrophone, false, 'your mute in the page is your wish now');
  control.toggleVideo();
  await wait(5);
  assert.deepEqual(sent[sent.length - 1], { video_enabled: true }, 'no microphone state is sent');
  assert.ok(!sent.slice(1).some((s) => s.audio_enabled === true), 'the microphone is not reopened');
});

test('Element Call applies partial device mute requests (Q2)', () => {
  const dir = path.join(__dirname, '../node_modules/@element-hq/element-call-embedded/dist/assets');
  if (!fs.existsSync(dir)) return;
  const bundle = fs
    .readdirSync(dir)
    .filter((f) => /^index-.*\.js$/.test(f))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
  // each field is applied only when the request names it
  assert.match(bundle, /e\.detail\.data\.audio_enabled!=null&&typeof e\.detail\.data\.audio_enabled==`boolean`/);
  assert.match(bundle, /e\.detail\.data\.video_enabled!=null&&typeof e\.detail\.data\.video_enabled==`boolean`/);
});

test('a camera start without its microphone shows the microphone as muted, your wish stays (Q3)', async () => {
  const sent = [];
  const state = { microphone: true, video: true, sound: true, screenshare: false, spotlight: false };
  const { control, diagnostics } = setup({ call: recordingCall(sent), state });
  control.micUnavailable();
  await wait(5);
  assert.deepEqual(sent, [{ audio_enabled: false }]);
  assert.equal(control.wantedMicrophone, true, 'not your mute: unmuting opens a new microphone');
  assert.ok(diagnostics.some((d) => /without its microphone/.test(d)));
  const embed = fs.readFileSync(path.join(__dirname, '../src/app/plugins/call/CallEmbed.ts'), 'utf8');
  assert.match(embed, /installSoundboard\(iframe\.contentWindow, \(\) => this\.control\.micUnavailable\(\)\)/);
});

test('a mute in the call page while a camera request waits is your wish: undeafen keeps it (Q2)', async () => {
  const sent = [];
  const state = { microphone: true, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (audio, video) =>
    control.onMediaState({ detail: { data: { audio_enabled: audio, video_enabled: video } } });
  control.setMicrophone(true); // the microphone you wanted, already on: no echo to wait for
  control.toggleVideo(); // the camera starts, Diddy waits for its echo ...
  for (let i = 0; i < 5; i += 1) await Promise.resolve(); // the request reached the page
  echo(false, false); // ... while you press "m" in the call page
  assert.equal(control.wantedMicrophone, false, 'your mute in the page is your wish');
  echo(false, true); // the camera echo
  control.toggleSound(true); // deafen
  control.toggleSound(true); // undeafen
  await wait(10);
  assert.ok(
    !sent.slice(1).some((s) => s.audio_enabled === true),
    `the microphone stays muted: ${JSON.stringify(sent)}`
  );
});

test('the echo of a pending microphone request is not taken as a new wish (Q2)', async () => {
  const sent = [];
  const state = { microphone: false, video: false, sound: true, screenshare: false, spotlight: false };
  const { control } = setup({ call: recordingCall(sent), state });
  const echo = (audio) =>
    control.onMediaState({ detail: { data: { audio_enabled: audio, video_enabled: false } } });
  control.setMicrophone(true);
  control.setMicrophone(false); // push-to-talk released at once
  echo(true); // the late echo of the first request
  assert.equal(control.wantedMicrophone, false, 'still the newest request');
  await wait(10);
});
