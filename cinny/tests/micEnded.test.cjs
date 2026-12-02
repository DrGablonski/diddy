// The microphone under a call mix ends (USB headset unplugged, native capture ended): the mix must
// get a working microphone again, also while muted or fully muted, and never send voice while muted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const transpile = (file) =>
  ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/app/plugins/call', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;

const micSwitch = {};
vm.runInNewContext(transpile('micSwitch.ts'), { exports: micSwitch, Date });

const flush = async () => {
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

test('reopen budget: a few attempts, then the microphone goes back to the call', () => {
  let now = 0;
  const budget = micSwitch.createReopenBudget(2, 1000, () => now);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), true);
  assert.equal(budget.take(), false);
  now = 1500;
  assert.equal(budget.take(), true);
});

test('recovery: reopened, or the mixed track is ended for real when reopening fails', async () => {
  const log = [];
  let failed = 0;
  const budget = micSwitch.createReopenBudget();
  const ok = await micSwitch.recoverEndedMic(
    { reopen: async () => true, fail: () => { failed += 1; }, settled: () => false, log: (l) => log.push(l) },
    budget
  );
  assert.equal(ok, 'reopened');
  assert.equal(failed, 0);
  const bad = await micSwitch.recoverEndedMic(
    { reopen: async () => { throw new Error('NotFoundError'); }, fail: () => { failed += 1; }, settled: () => false, log: (l) => log.push(l) },
    budget
  );
  assert.equal(bad, 'failed');
  assert.equal(failed, 1);
  assert.ok(log.some((l) => /NotFoundError/.test(l)));
  // replaced meanwhile: neither a rejected reopen nor an exhausted budget ends the mix
  const late = await micSwitch.recoverEndedMic(
    { reopen: async () => { throw new Error('late'); }, fail: () => { failed += 1; }, settled: () => true, log: (l) => log.push(l) },
    budget
  );
  assert.equal(late, 'settled');
  const spent = micSwitch.createReopenBudget(0);
  assert.equal(
    await micSwitch.recoverEndedMic({ reopen: async () => true, fail: () => { failed += 1; }, settled: () => true, log() {} }, spent),
    'settled'
  );
  assert.equal(failed, 1);
});

// ---- the real soundboard mixer, with fake Web Audio and media tracks ------------------------

class FakeTrack extends EventTarget {
  constructor(label, kind = 'audio') {
    super();
    this.kind = kind;
    this.label = label;
    this.readyState = 'live';
    this.enabled = true;
    this.stops = 0;
  }

  stop() {
    this.stops += 1;
    this.readyState = 'ended';
  }

  /** what the system does when the device goes away */
  unplug() {
    this.readyState = 'ended';
    this.dispatchEvent(new Event('ended'));
  }

  clone() {
    return new FakeTrack(this.label);
  }

  getSettings() {
    return { deviceId: this.label };
  }

  getConstraints() {
    return {};
  }

  applyConstraints() {
    return Promise.resolve();
  }
}

class FakeStream {
  constructor(tracks = []) {
    this.tracks = [...tracks];
  }

  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  getTracks() {
    return [...this.tracks];
  }

  addTrack(t) {
    this.tracks.push(t);
  }
}

const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });

function setup({ devices = ['usb', 'builtin'], native = false, suppressor, micLost } = {}) {
  const diag = [];
  /** the source the mixer reads from right now */
  const sources = [];
  const ctx = {
    state: 'running',
    sampleRate: 48000,
    createMediaStreamSource: (stream) => {
      const source = { ...node(), track: stream.getAudioTracks()[0] };
      sources.push(source);
      return source;
    },
    createMediaStreamDestination: () => ({ ...node(), stream: new FakeStream([new FakeTrack('mixed')]) }),
    createGain: node,
  };
  const plugged = new Set(devices);
  const opened = [];
  /** test hooks: a getUserMedia answer to use instead of the plain one (in order) */
  const gumHooks = [];
  const getUserMedia = async (constraints) => {
    const hook = gumHooks.shift();
    if (hook) return hook(constraints);
    const exact = constraints.audio?.deviceId?.exact;
    const id = exact ?? [...plugged].pop() ?? 'none';
    if (exact && !plugged.has(exact)) throw new Error('OverconstrainedError');
    if (plugged.size === 0) throw new Error('NotFoundError');
    const track = new FakeTrack(id);
    opened.push(track);
    return new FakeStream([track]);
  };
  const mediaDevices = {
    getUserMedia,
    enumerateDevices: async () => [...plugged].map((deviceId) => ({ kind: 'audioinput', deviceId })),
  };
  const win = { navigator: { mediaDevices } };
  const nativeOpened = [];
  const mocks = {
    react: { useSyncExternalStore() {} },
    '../../utils/blobStore': {},
    '../diagnostics': { diag: (line) => diag.push(line) },
    '../../state/callPrefs': {
      getCallPrefs: () => ({ echoCancellation: !native, noiseSuppression: !!suppressor }),
      micAutoGain: () => false,
    },
    './audioDevices': {
      getAudioPrefs: () => ({ input: 'usb', inputLabel: 'USB', inputVolume: 1 }),
      registerInputGain: () => () => {},
    },
    './audioConstraints': { applyAudioProcessingPolicy: (c) => ({ ...c, echoCancellation: false }) },
    './sharedAudio': { getSharedAudioContext: () => ctx },
    './micAudio': {
      ClockWatch: class {
        reset() {}
      },
      discardMicAudioContext() {},
      getMicAudioContext: () => ctx,
      STALL_MS: 1000,
    },
    './micProblem': {
      clearMicProblem() {},
      reportMicFailure: async () => {},
      reportMicOpened: async () => {},
      reportProcessingStopped() {},
    },
    './noiseSuppression': {
      createNoiseSuppressor: async () => (suppressor ? suppressor() : undefined),
      releaseNoiseSuppressor() {},
    },
    './nativeMic': {
      isNativeMic: (t) => !!t?.native,
      nativeMicAvailable: () => native,
      openNativeMic: async ({ label } = {}) => {
        if (plugged.size === 0) throw new Error('native microphone failed');
        const track = new FakeTrack(label ?? 'default');
        track.native = true;
        nativeOpened.push(track);
        return track;
      },
      preferredNativeMic: async (_devices, id) => ({ deviceId: id, label: id }),
    },
    './soundPreview': { SoundPreview: class {}, PreviewContext: class {} },
    './micSwitch': micSwitch,
    './soundboardHotkeys': {
      hotkeyToString: () => '',
      normalizeHotkeyMap: () => ({}),
    },
  };
  const exports = {};
  vm.runInNewContext(
    transpile('soundboard.ts'),
    {
      exports,
      require: (id) => {
        if (!(id in mocks)) throw new Error(`Unexpected import: ${id}`);
        return mocks[id];
      },
      localStorage: { getItem: () => null, setItem() {} },
      MediaStream: FakeStream,
      Event,
      setInterval: () => 1,
      clearInterval() {},
      setTimeout,
      clearTimeout,
      console,
    },
    { filename: 'soundboard.ts' }
  );
  exports.installSoundboard(win, micLost);
  return { sb: exports, win, plugged, opened, nativeOpened, sources, diag, gumHooks, FakeTrack, FakeStream };
}

/** What Element Call / LiveKit does: open the microphone, mute it by disabling the track. */
const joinCall = async (env) => {
  const stream = await env.win.navigator.mediaDevices.getUserMedia({ audio: true });
  const [published] = stream.getAudioTracks();
  const ended = [];
  published.addEventListener('ended', () => ended.push(published.readyState));
  return { published, ended };
};

test('muted: an unplugged microphone is reopened under the mix, and stays muted', async () => {
  const env = setup();
  const call = await joinCall(env);
  call.published.enabled = false; // muted in the call (LiveKit)
  const [usb] = env.opened;
  env.plugged.delete('usb');
  usb.unplug();
  await flush();
  const replacement = env.opened[1];
  assert.equal(replacement.label, 'builtin', 'the default microphone, the preferred one is gone');
  assert.equal(env.sources[env.sources.length - 1].track, replacement, 'the mix reads the new microphone');
  assert.equal(call.published.readyState, 'live', 'the published track keeps running');
  assert.equal(call.published.enabled, false, 'still muted: nothing is sent');
  assert.deepEqual(call.ended, [], 'the call does not need to re-acquire anything');
  // unmuting later sends voice from the new microphone again
  call.published.enabled = true;
  assert.equal(env.sources[env.sources.length - 1].track.readyState, 'live');
});

test('no microphone left: the mixed track ends for real, so LiveKit re-acquires it at unmute', async () => {
  const env = setup({ devices: ['usb'] });
  const call = await joinCall(env);
  call.published.enabled = false; // muted, or fully muted (deafen mutes the microphone too)
  env.plugged.delete('usb');
  env.opened[0].unplug();
  await flush();
  // LiveKit restarts an ended track at unmute (readyState "ended"), and at once when unmuted
  assert.equal(call.published.readyState, 'ended');
  assert.deepEqual(call.ended, ['ended']);
  assert.ok(env.diag.some((l) => /handing it back to the call/.test(l)));
});

test('a microphone switch running when the device ends does not leave the mix silent', async () => {
  const env = setup();
  const call = await joinCall(env);
  // a switch starts (device picker) and waits for the device list ...
  const switching = env.sb.switchLiveMicrophone();
  // ... while the microphone under the mix ends
  env.plugged.delete('usb');
  env.opened[0].unplug();
  await switching;
  await flush();
  const live = env.sources[env.sources.length - 1].track;
  assert.equal(live.readyState, 'live', 'the mix reads a working microphone');
  assert.equal(call.published.readyState, 'live');
  // every other microphone opened on the way was stopped again
  env.opened.filter((t) => t !== live).forEach((t) => assert.equal(t.readyState, 'ended'));
});

test('a switch to a device that is gone while the microphone ended hands it back to the call', async () => {
  const env = setup({ devices: ['usb'] });
  const call = await joinCall(env);
  env.plugged.delete('usb');
  // the device ends without the event reaching us yet; the picker asks for a switch
  env.opened[0].readyState = 'ended';
  assert.equal(await env.sb.switchLiveMicrophone().catch(() => false), false);
  assert.equal(call.published.readyState, 'ended');
});

test('macOS native microphone: an ended native capture is reopened natively', async () => {
  const env = setup({ native: true });
  const call = await joinCall(env);
  call.published.enabled = false;
  assert.equal(env.nativeOpened.length, 1);
  env.plugged.delete('usb');
  env.nativeOpened[0].unplug();
  await flush();
  assert.equal(env.nativeOpened.length, 2, 'opened natively again, not via WebKit');
  assert.equal(env.sources[env.sources.length - 1].track, env.nativeOpened[1]);
  assert.equal(call.published.readyState, 'live');
  assert.equal(call.published.enabled, false);
});

test('a device that keeps ending is handed back to the call instead of reopening forever', async () => {
  const env = setup();
  const call = await joinCall(env);
  for (let i = 0; i < 4; i += 1) {
    env.sources[env.sources.length - 1].track.unplug();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }
  assert.equal(call.published.readyState, 'ended');
  assert.ok(env.diag.some((l) => /keeps ending/.test(l)));
});

test('an old recovery that fails late does not end a microphone a switch put in meanwhile (S6)', async () => {
  const env = setup();
  const call = await joinCall(env);
  let rejectReopen;
  // the reopen after the unplug waits for the system, which refuses late
  env.gumHooks.push(
    () =>
      new Promise((_resolve, reject) => {
        rejectReopen = reject;
      })
  );
  env.opened[0].unplug();
  await flush();
  assert.ok(rejectReopen, 'the reopen is pending');
  // meanwhile a switch from the device menu puts a working microphone in
  assert.equal(await env.sb.switchLiveMicrophone(), true);
  const working = env.sources[env.sources.length - 1].track;
  assert.equal(working.readyState, 'live');
  // now the old reopen fails, and its fallback to the default microphone too
  env.gumHooks.push(() => Promise.reject(new Error('NotReadableError')));
  rejectReopen(new Error('NotReadableError'));
  await flush();
  assert.equal(working.readyState, 'live', 'the replacement keeps running');
  assert.equal(call.published.readyState, 'live', 'the published track keeps running');
  assert.deepEqual(call.ended, []);
});

test('an input that ends while the mix is built is recovered, not published live and dead (S7)', async () => {
  let env;
  env = setup({
    native: true,
    // RNNoise loads; meanwhile the native capture ends (default input changed)
    suppressor: async () => {
      env.nativeOpened[0].unplug();
      return { connect() {}, disconnect() {} };
    },
  });
  const call = await joinCall(env);
  await flush();
  const live = env.sources[env.sources.length - 1].track;
  assert.equal(env.nativeOpened.length, 2, 'the ended native microphone was opened again');
  assert.equal(live, env.nativeOpened[1]);
  assert.equal(live.readyState, 'live');
  assert.equal(call.published.readyState, 'live');
});

test('an input that ends while the mix is built and cannot be reopened fails the start (S7, Q5)', async () => {
  let env;
  env = setup({
    native: true,
    suppressor: async () => {
      env.plugged.clear();
      env.nativeOpened[0].unplug();
      return { connect() {}, disconnect() {} };
    },
  });
  const started = Date.now();
  // not an audio track that ended before LiveKit listened: the start fails, LiveKit reopens
  await assert.rejects(
    env.win.navigator.mediaDevices.getUserMedia({ audio: true }),
    (e) => e.name === 'NotReadableError'
  );
  assert.ok(Date.now() - started < 2000, 'without waiting for the full setup wait');
  assert.equal(env.sb.soundboard.hasMix(), false);
  assert.ok(env.diag.some((l) => /could not be opened again/.test(l)));
});

test('an old recovery that fails first does not end the mix a newer switch is still opening (R4)', async () => {
  const env = setup();
  const call = await joinCall(env);
  let rejectRecovery;
  let resolveSwitch;
  // the recovery after the unplug waits for the system ...
  env.gumHooks.push(
    () =>
      new Promise((_resolve, reject) => {
        rejectRecovery = reject;
      })
  );
  // ... and so does the switch you start from the device menu meanwhile
  env.gumHooks.push(
    () =>
      new Promise((resolve) => {
        resolveSwitch = resolve;
      })
  );
  env.plugged.delete('usb'); // the preferred microphone is gone: no fallback inside the recovery
  env.opened[0].unplug();
  await flush();
  assert.ok(rejectRecovery, 'the recovery waits for getUserMedia');
  const switching = env.sb.switchLiveMicrophone();
  await flush();
  assert.ok(resolveSwitch, 'the newer switch waits for getUserMedia');
  // the old recovery fails first
  rejectRecovery(new Error('NotReadableError'));
  await flush();
  assert.equal(call.published.readyState, 'live', 'the newer switch still decides about the mix');
  assert.deepEqual(call.ended, []);
  // the newer switch gets its microphone and puts it under the mix
  const fresh = new env.FakeTrack('builtin');
  resolveSwitch(new env.FakeStream([fresh]));
  assert.equal(await switching, true);
  assert.equal(fresh.readyState, 'live', 'the new microphone is not dropped');
  assert.equal(env.sources[env.sources.length - 1].track, fresh, 'the mix reads it');
  assert.equal(call.published.readyState, 'live');
});

test('a newer switch that fails after taking over ends the mix itself (R4)', async () => {
  const env = setup({ devices: ['usb'] });
  const call = await joinCall(env);
  let rejectRecovery;
  let rejectSwitch;
  env.gumHooks.push(
    () =>
      new Promise((_resolve, reject) => {
        rejectRecovery = reject;
      })
  );
  env.gumHooks.push(
    () =>
      new Promise((_resolve, reject) => {
        rejectSwitch = reject;
      })
  );
  env.plugged.delete('usb');
  env.opened[0].unplug();
  await flush();
  const switching = env.sb.switchLiveMicrophone().catch(() => false);
  await flush();
  rejectRecovery(new Error('NotReadableError'));
  await flush();
  assert.equal(call.published.readyState, 'live');
  rejectSwitch(new Error('NotFoundError'));
  assert.equal(await switching, false);
  await flush();
  assert.equal(call.published.readyState, 'ended', 'no silent live mix is left behind');
});

test('an input that ends during setup and whose reopen hangs fails the start (R5)', async () => {
  let env;
  env = setup({
    native: true,
    suppressor: async () => {
      // the native capture ends while RNNoise loads, and the reopen hangs
      env.nativeOpened[0].unplug();
      return { connect() {}, disconnect() {} };
    },
  });
  env.sb.soundboard.setupRecoveryWaitMs = 30;
  // the reopen goes native again: make it hang
  const opened = env.nativeOpened;
  let hang = false;
  const originalPush = opened.push.bind(opened);
  opened.push = (track) => {
    const n = originalPush(track);
    if (n === 1) hang = true;
    return n;
  };
  env.win.navigator.mediaDevices.enumerateDevices = async () => {
    if (hang) return new Promise(() => {});
    return [...env.plugged].map((deviceId) => ({ kind: 'audioinput', deviceId }));
  };
  const started = Date.now();
  await assert.rejects(
    env.win.navigator.mediaDevices.getUserMedia({ audio: true }),
    (e) => e.name === 'NotReadableError'
  );
  assert.ok(Date.now() - started < 2000, 'bounded');
  assert.equal(env.sb.soundboard.hasMix(), false, 'no mix is left running');
  assert.ok(env.diag.some((l) => /did not come back in time/.test(l)));
});

test('an input that ends during setup and comes back in time is handed out live (R5)', async () => {
  let env;
  env = setup({
    native: true,
    suppressor: async () => {
      env.nativeOpened[0].unplug();
      return { connect() {}, disconnect() {} };
    },
  });
  const stream = await env.win.navigator.mediaDevices.getUserMedia({ audio: true });
  const [published] = stream.getAudioTracks();
  // already reopened when getUserMedia resolves, not only later in the background
  assert.equal(env.nativeOpened.length, 2);
  assert.equal(env.sources[env.sources.length - 1].track, env.nativeOpened[1]);
  assert.equal(published.readyState, 'live');
});

test('camera and microphone together: a failed microphone setup hands over the camera alone (Q3)', async () => {
  let env;
  let mic;
  let lost = 0;
  const camera = new FakeTrack('camera', 'video');
  env = setup({
    suppressor: async () => {
      mic.unplug(); // the microphone goes away while RNNoise loads
      return { connect() {}, disconnect() {} };
    },
    micLost: () => {
      lost += 1;
    },
  });
  env.sb.soundboard.setupRecoveryWaitMs = 30;
  env.plugged.delete('usb');
  // the call asks for both at once; the reopen of the microphone then hangs
  env.gumHooks.push(() => {
    mic = new FakeTrack('builtin');
    return new FakeStream([mic, camera]);
  });
  env.gumHooks.push(() => new Promise(() => {}));
  const stream = await env.win.navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  assert.deepEqual(stream.getTracks().map((t) => t.kind), ['video'], 'the camera goes on alone');
  assert.equal(stream.getVideoTracks()[0], camera);
  assert.equal(camera.readyState, 'live');
  assert.equal(mic.readyState, 'ended');
  assert.equal(env.sb.soundboard.hasMix(), false, 'no silent mix is left running');
  // the call is told, after the hand-over, so it shows the microphone as muted (Q3)
  assert.equal(lost, 0, 'not before the camera was handed over');
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  assert.equal(lost, 1);
});

test('a failed microphone setup without a live camera stops every track and fails (Q3)', async () => {
  let env;
  let mic;
  const camera = new FakeTrack('camera', 'video');
  env = setup({
    suppressor: async () => {
      mic.unplug();
      camera.stop(); // the camera went away as well
      return { connect() {}, disconnect() {} };
    },
  });
  env.sb.soundboard.setupRecoveryWaitMs = 30;
  env.plugged.delete('usb');
  env.gumHooks.push(() => {
    mic = new FakeTrack('builtin');
    return new FakeStream([mic, camera]);
  });
  env.gumHooks.push(() => new Promise(() => {}));
  await assert.rejects(
    env.win.navigator.mediaDevices.getUserMedia({ audio: true, video: true }),
    (e) => e.name === 'NotReadableError'
  );
  assert.equal(mic.readyState, 'ended');
  assert.equal(camera.readyState, 'ended');
});

test('an older manual switch that fails does not end the mix a newer switch is opening (Q4)', async () => {
  const env = setup();
  const call = await joinCall(env);
  let rejectFirst;
  let resolveSecond;
  // the recovery after the unplug hangs; the two switches you pick wait for the system too
  env.gumHooks.push(() => new Promise(() => {}));
  env.gumHooks.push(
    () =>
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      })
  );
  env.gumHooks.push(
    () =>
      new Promise((resolve) => {
        resolveSecond = resolve;
      })
  );
  env.plugged.delete('usb');
  env.opened[0].unplug();
  await flush();
  const first = env.sb.switchLiveMicrophone().catch(() => false);
  await flush();
  const second = env.sb.switchLiveMicrophone();
  await flush();
  assert.ok(rejectFirst && resolveSecond, 'both switches wait for getUserMedia');
  rejectFirst(new Error('NotReadableError')); // the older switch fails first
  // handled: the newer switch decides, so the device picker restarts nothing (Q4)
  assert.equal(await first, true);
  await flush();
  assert.equal(call.published.readyState, 'live', 'the newer switch still decides');
  const fresh = new env.FakeTrack('builtin');
  resolveSecond(new env.FakeStream([fresh]));
  assert.equal(await second, true);
  assert.equal(fresh.readyState, 'live', 'the new microphone is not dropped');
  assert.equal(env.sources[env.sources.length - 1].track, fresh);
  assert.equal(call.published.readyState, 'live');
});
