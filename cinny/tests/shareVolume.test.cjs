// Volume and "mute for me" of somebody else's screen share, from Element Call's own state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const load = (file, requireFn) => {
  const filename = path.join(__dirname, '../src/app/plugins/call', file);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2016 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(output, { exports, require: requireFn }, { filename });
  return exports;
};
const memory = load('volumeMemory.ts', () => ({}));
const mod = load('shareVolume.ts', (id) => {
  if (id === './volumeMemory') return memory;
  throw new Error(id);
});

const SHARE_ID = '@gho:x.org:DEVICE:screen-share';

const behavior = (value) => {
  const listeners = new Set();
  return {
    get value() {
      return value;
    },
    next(v) {
      value = v;
      listeners.forEach((fn) => fn(v));
    },
    subscribe(fn) {
      listeners.add(fn);
      fn(value);
      return { unsubscribe: () => listeners.delete(fn) };
    },
    listeners,
  };
};

/** Element Call's view model of a remote screen share (the parts Diddy uses), with its logic. */
const shareVm = ({ id = SHARE_ID, audio = true, local = false, type = 'screen share' } = {}) => {
  const state = { volume: 1, committed: 1 };
  const volume$ = behavior(1);
  return {
    id,
    type,
    local,
    playbackVolume$: volume$,
    audioEnabled$: behavior(audio),
    adjustPlaybackVolume: (v) => {
      state.volume = v;
      volume$.next(v);
    },
    commitPlaybackVolume: () => {
      if (state.volume !== 0) state.committed = state.volume;
    },
    togglePlaybackMuted: () => {
      state.volume = state.volume === 0 ? state.committed : 0;
      volume$.next(state.volume);
    },
  };
};

/** A tile element as React leaves it: the fiber chain up to the owners that got `vm`. */
const tileWith = (model, { dataId = SHARE_ID, depth = 4, key = '__reactFiber$abc123' } = {}) => {
  let fiber = { memoizedProps: { vm: model } };
  for (let i = 0; i < depth; i += 1) fiber = { memoizedProps: { className: 'x' }, return: fiber };
  return {
    [key]: fiber,
    getAttribute: (name) => (name === 'data-id' ? dataId : null),
  };
};

test('finds the view model of a share through the React props of its tile', () => {
  const model = shareVm();
  assert.equal(mod.shareVmOfTile(tileWith(model)), model);
});

test('never returns the model of another tile, your own share or a camera', () => {
  // a model higher up that belongs to something else (the id does not match the tile)
  assert.equal(mod.shareVmOfTile(tileWith(shareVm({ id: 'other:screen-share' }))), undefined);
  assert.equal(mod.shareVmOfTile(tileWith(shareVm({ local: true }))), undefined);
  assert.equal(mod.shareVmOfTile(tileWith(shareVm({ type: 'user' }))), undefined);
  // too far up: not this tile's owner any more
  assert.equal(mod.shareVmOfTile(tileWith(shareVm(), { depth: 40 })), undefined);
  // no React fiber (an Element Call that is not React any more), no tile
  assert.equal(mod.shareVmOfTile(tileWith(shareVm(), { key: 'somethingElse' })), undefined);
  assert.equal(mod.shareVmOfTile(null), undefined);
});

test('a model without the volume functions is not used', () => {
  const model = shareVm();
  delete model.commitPlaybackVolume;
  assert.equal(mod.shareVmOfTile(tileWith(model)), undefined);
  assert.equal(mod.isShareVolumeVm({ ...shareVm(), playbackVolume$: 1 }), false);
});

test('picks the tile of exactly the share asked for, with several shares running', () => {
  const a = shareVm({ id: '@a:x.org:D1:screen-share' });
  const b = shareVm({ id: '@b:x.org:D2:screen-share' });
  const tiles = [tileWith(a, { dataId: a.id }), tileWith(b, { dataId: b.id })];
  const doc = {
    querySelectorAll: (selector) => {
      assert.equal(selector, '[data-testid="videoTile"][data-id]');
      return tiles;
    },
  };
  assert.equal(mod.findShareVolumeVm(doc, b.id), b);
  assert.equal(mod.findShareVolumeVm(doc, a.id), a);
  assert.equal(mod.findShareVolumeVm(doc, 'gone:screen-share'), undefined);
  assert.equal(mod.findShareVolumeVm(doc, undefined), undefined);
  assert.equal(mod.findShareVolumeVm(null, a.id), undefined);
});

test('reads, changes, mutes and restores the volume through Element Call', () => {
  const model = shareVm();
  let changes = 0;
  const stop = mod.watchShareVolume(model, () => {
    changes += 1;
  });
  const before = changes;
  assert.deepEqual({ ...mod.readShareVolume(model) }, { hasAudio: true, volume: 1 });

  model.adjustPlaybackVolume(0.4);
  model.commitPlaybackVolume();
  assert.equal(mod.readShareVolume(model).volume, 0.4);
  model.togglePlaybackMuted();
  assert.equal(mod.readShareVolume(model).volume, 0);
  model.togglePlaybackMuted();
  assert.equal(mod.readShareVolume(model).volume, 0.4);
  assert.ok(changes > before);

  stop();
  assert.equal(model.playbackVolume$.listeners.size, 0);
  assert.equal(model.audioEnabled$.listeners.size, 0);
});

test('a share without sound, and odd values, are reported safely', () => {
  const model = shareVm({ audio: false });
  assert.equal(mod.readShareVolume(model).hasAudio, false);
  model.playbackVolume$.next(1.7);
  assert.equal(mod.readShareVolume(model).volume, 1);
  model.playbackVolume$.next(Number.NaN);
  assert.equal(mod.readShareVolume(model).volume, 0);
});

// The hooks above, in the Element Call build Diddy ships: if an update renames them, this fails
// instead of the menu silently losing its slider.
test('the shipped Element Call still has the share volume hooks', () => {
  const dist = path.join(
    __dirname,
    '../node_modules/@element-hq/element-call-embedded/dist/assets'
  );
  const js = fs
    .readdirSync(dist)
    .filter((f) => /^index-.*\.js$/.test(f))
    .map((f) => fs.readFileSync(path.join(dist, f), 'utf8'))
    .join('\n');
  // the spotlight item passes its model on and puts the model's id on the media tile
  assert.ok(/\{ref:\w+,"data-id":\w+\.id,className:/.test(js), 'SpotlightItem data-id');
  assert.ok(/\(\w+,\{vm:\w+,\.\.\.\w+\}\)\};\w+\.displayName=`SpotlightItem`/.test(js), 'vm prop');
  // remote screen share model: its type, not local, volume sink on the screen-share audio
  assert.ok(js.includes('type:`screen share`'), 'screen share type');
  assert.ok(/setVolume\(\w+,\w+\.Source\.ScreenShareAudio\)/.test(js), 'screen share sink');
  // the playback volume API (also what Element Call's own slider uses)
  for (const name of [
    'playbackVolume$:',
    'togglePlaybackMuted:',
    'adjustPlaybackVolume:',
    'commitPlaybackVolume:',
  ]) {
    assert.ok(js.includes(name), `${name} missing`);
  }
  // behaviours are read through `.value`
  assert.ok(
    /useSyncExternalStore\)\(.{0,120}useCallback\)\(\(\)=>\w+\.value,/.test(js),
    'behaviour value'
  );
  assert.ok(js.includes('__reactFiber$'), 'React fiber key changed');
});

// Remembered per person (#stream volume): the next share of that person starts at that volume.
const memoryStorage = (initial) => {
  const data = new Map(initial ? [['diddyStreamVolumes', JSON.stringify(initial)]] : []);
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, v),
    saved: () => JSON.parse(data.get('diddyStreamVolumes') ?? '{}'),
  };
};

test('a new share of a person gets the volume remembered for them, once', () => {
  const storage = memoryStorage({ '@gho:x.org': { volume: 0.3, muted: false } });
  const model = shareVm();
  mod.restoreStreamVolume(model, '@gho:x.org', storage);
  assert.equal(mod.readShareVolume(model).volume, 0.3);
  // what you change while the share runs is never overridden
  model.adjustPlaybackVolume(0.8);
  mod.restoreStreamVolume(model, '@gho:x.org', storage);
  assert.equal(mod.readShareVolume(model).volume, 0.8);
  // nothing remembered: Element Call's 100 % stays
  const other = shareVm({ id: 'b:screen-share' });
  mod.restoreStreamVolume(other, '@b:x.org', storage);
  assert.equal(mod.readShareVolume(other).volume, 1);
});

test('a muted person comes back muted, and unmute returns to their level', () => {
  const storage = memoryStorage({ '@gho:x.org': { volume: 0.4, muted: true } });
  const model = shareVm();
  mod.restoreStreamVolume(model, '@gho:x.org', storage);
  assert.equal(mod.readShareVolume(model).volume, 0);
  model.togglePlaybackMuted();
  assert.equal(mod.readShareVolume(model).volume, 0.4);
});

test('slider and mute button are remembered per person', () => {
  const storage = memoryStorage();
  const model = shareVm();
  model.adjustPlaybackVolume(0.55);
  mod.commitAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.55, muted: false } });

  mod.toggleAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.55, muted: true } });
  mod.toggleAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.55, muted: false } });

  // dragged down to nothing: muted at the level before
  model.adjustPlaybackVolume(0);
  mod.commitAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.55, muted: true } });

  // back to 100 %: the default, nothing stored any more
  model.adjustPlaybackVolume(1);
  mod.commitAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), {});
});

test('broken or foreign stored data never breaks a call', () => {
  const broken = { getItem: () => '{not json', setItem: () => undefined };
  assert.deepEqual({ ...mod.readStreamVolumes(broken) }, {});
  const throwing = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('full');
    },
  };
  assert.deepEqual({ ...mod.readStreamVolumes(throwing) }, {});
  mod.rememberStreamVolume(throwing, '@gho:x.org', { volume: 0.5, muted: false });
  const model = shareVm();
  mod.restoreStreamVolume(model, '@gho:x.org', throwing);
  assert.equal(mod.readShareVolume(model).volume, 1);
  const odd = memoryStorage({
    '@a:x.org': { volume: 'loud' },
    '@b:x.org': { volume: 7, muted: 'yes' },
    'not-a-user': { volume: 0.5 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(mod.readStreamVolumes(odd))), {
    '@b:x.org': { volume: 1, muted: false },
  });
  assert.deepEqual({ ...mod.readStreamVolumes(undefined) }, {});
});

test('every remote share in the call gets its owner\'s remembered volume, also off the stage', () => {
  const storage = memoryStorage({ '@gho:x.org': { volume: 0.25, muted: true } });
  const remote = shareVm();
  const own = shareVm({ id: '@me:x.org:MAC:screen-share', local: true });
  const unknownOwner = shareVm({ id: '@who:x.org:PC:screen-share' });
  const tiles = [
    tileWith(remote),
    tileWith(own, { dataId: '@me:x.org:MAC:screen-share' }),
    tileWith(unknownOwner, { dataId: '@who:x.org:PC:screen-share' }),
  ];
  const owners = new Map([[tiles[0], '@gho:x.org'], [tiles[1], '@me:x.org']]);
  const selectors = [];
  const doc = {
    querySelectorAll: (selector) => {
      selectors.push(selector);
      return tiles;
    },
  };
  mod.restoreShareVolumes(doc, (tile) => owners.get(tile), storage);
  assert.match(selectors[0], /data-id\$=":screen-share"/);
  // muted for me comes back muted; your own share and a share without a known owner stay as they are
  assert.equal(mod.readShareVolume(remote).volume, 0);
  assert.equal(mod.readShareVolume(own).volume, 1);
  assert.equal(mod.readShareVolume(unknownOwner).volume, 1);
  // a later pass never overrides what you changed meanwhile
  remote.togglePlaybackMuted();
  mod.restoreShareVolumes(doc, (tile) => owners.get(tile), storage);
  assert.equal(mod.readShareVolume(remote).volume, 0.25);
  // the owner becomes known later: restored then
  owners.set(tiles[2], '@gho:x.org');
  mod.restoreShareVolumes(doc, (tile) => owners.get(tile), storage);
  assert.equal(mod.readShareVolume(unknownOwner).volume, 0);
  mod.restoreShareVolumes(undefined, () => undefined, storage);
});

/** Like shareVm, but Element Call's behaviour updates only later (queued), not inside the call. */
const asyncShareVm = () => {
  const model = shareVm();
  const queue = [];
  const sync = model.togglePlaybackMuted;
  const syncAdjust = model.adjustPlaybackVolume;
  const volume$ = model.playbackVolume$;
  // the internal state changes at once, the behaviour emits only when the queue runs
  let shown = volume$.value;
  const delayed = {
    get value() {
      return shown;
    },
    subscribe(fn) {
      return volume$.subscribe(() => fn(shown));
    },
  };
  const flush = () => {
    queue.splice(0).forEach((run) => run());
  };
  const deferEmit = (fn) => (...args) => {
    fn(...args);
    const next = volume$.value;
    queue.push(() => {
      shown = next;
      volume$.next(next);
    });
  };
  return Object.assign(model, {
    playbackVolume$: delayed,
    togglePlaybackMuted: deferEmit(sync),
    adjustPlaybackVolume: deferEmit(syncAdjust),
    flush,
  });
};

test('the mute button remembers the right state when Element Call updates later', () => {
  const storage = memoryStorage();
  const model = asyncShareVm();
  model.adjustPlaybackVolume(0.6);
  model.flush();
  model.commitPlaybackVolume();
  mod.commitAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.6, muted: false } });

  // mute: the behaviour still says 0.6 right after the toggle
  mod.toggleAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.6, muted: true } });
  model.flush();
  assert.equal(mod.readShareVolume(model).volume, 0);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.6, muted: true } });

  // unmute: the behaviour still says 0 right after the toggle
  mod.toggleAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.6, muted: false } });
  model.flush();
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.6, muted: false } });
});

test('unmute takes the level Element Call returns to once it reports it', () => {
  // nothing remembered (another device changed it): the level comes from Element Call
  const storage = memoryStorage({ '@gho:x.org': { volume: 0.3, muted: true } });
  const model = asyncShareVm();
  model.adjustPlaybackVolume(0.7);
  model.commitPlaybackVolume();
  model.adjustPlaybackVolume(0);
  model.flush();
  mod.toggleAndRemember(model, '@gho:x.org', storage);
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.3, muted: false } }, 'a guess first');
  model.flush();
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.7, muted: false } });
  // a later slider move is not taken for the unmute any more
  model.adjustPlaybackVolume(0.2);
  model.flush();
  assert.deepEqual(storage.saved(), { '@gho:x.org': { volume: 0.7, muted: false } });
});

test('a share model Element Call re-creates for the same share is followed', () => {
  let tiles = [];
  const doc = { documentElement: {}, querySelectorAll: () => tiles };
  const observers = [];
  class Observer {
    constructor(callback) {
      this.callback = callback;
      this.connected = false;
      observers.push(this);
    }

    observe(target, options) {
      this.connected = true;
      this.options = options;
    }

    disconnect() {
      this.connected = false;
    }
  }
  const first = shareVm();
  tiles = [tileWith(first)];
  const seen = [];
  let timerStopped = false;
  const every = () => () => {
    timerStopped = true;
  };
  const stop = mod.followShareVolumeVm(doc, SHARE_ID, first, (m) => seen.push(m), Observer, every);
  assert.equal(observers.length, 1);
  assert.equal(observers[0].options.subtree, true);
  assert.deepEqual(seen, [], 'unchanged: no update');
  // reconnect: a new model behind the same share id
  const second = shareVm();
  tiles = [tileWith(second)];
  observers[0].callback();
  assert.equal(seen.length, 1);
  assert.equal(seen[0], second);
  observers[0].callback();
  assert.equal(seen.length, 1, 'the same model is not reported twice');
  // the tile goes away
  tiles = [];
  observers[0].callback();
  assert.equal(seen[1], undefined);
  assert.equal(seen.length, 2);
  stop();
  assert.equal(observers[0].connected, false);
  assert.equal(timerStopped, true);
  // no document or no observer: nothing to follow, nothing breaks
  mod.followShareVolumeVm(null, SHARE_ID, undefined, () => assert.fail(), Observer)();
  mod.followShareVolumeVm(doc, SHARE_ID, undefined, () => {}, undefined)();
});

test('the share volume hook looks the model up again before each use', () => {
  const hook = fs.readFileSync(path.join(__dirname, '../src/app/features/call/useShareVolume.ts'), 'utf8');
  assert.match(hook, /followShareVolumeVm\(doc, shareId, first, setVm, Observer\)/);
  assert.match(hook, /const model = live\(\);/);
  assert.doesNotMatch(hook, /useMemo\(\(\) => findShareVolumeVm/);
});

/**
 * React's two versions of a subtree after a re-render that reused the tile's DOM node: the node
 * still points at the old host fiber, whose owner carries the old model (S12).
 */
const twoVersions = (oldVm, newVm, { sharedChild = false } = {}) => {
  const fiberRoot = {};
  const root = { tag: 3, stateNode: fiberRoot, return: null };
  const rootOld = { tag: 3, stateNode: fiberRoot, return: null, alternate: root };
  root.alternate = rootOld;
  fiberRoot.current = root;
  const owner = { memoizedProps: { vm: newVm }, return: root };
  const ownerOld = { memoizedProps: { vm: oldVm }, return: rootOld, alternate: owner };
  owner.alternate = ownerOld;
  root.child = owner;
  rootOld.child = ownerOld;
  const host = { memoizedProps: { className: 'tile' } };
  const hostOld = { memoizedProps: { className: 'tile' }, alternate: host };
  host.alternate = hostOld;
  if (sharedChild) {
    // the subtree bailed out: both owner versions list the same child, whose return is stale
    owner.child = host;
    ownerOld.child = host;
    host.return = ownerOld;
    hostOld.return = ownerOld;
  } else {
    owner.child = host;
    ownerOld.child = hostOld;
    host.return = owner;
    hostOld.return = ownerOld;
  }
  return {
    '__reactFiber$abc': hostOld,
    getAttribute: (name) => (name === 'data-id' ? SHARE_ID : null),
  };
};

test('the model comes from the committed fiber, not the old one the tile still points at (S12)', () => {
  const oldVm = shareVm();
  const newVm = shareVm();
  assert.equal(mod.shareVmOfTile(twoVersions(oldVm, newVm)), newVm);
  assert.equal(mod.shareVmOfTile(twoVersions(oldVm, newVm, { sharedChild: true })), newVm);
  // a restored volume goes to the live model
  const storage = memoryStorage({ '@gho:x.org': { volume: 0.25, muted: false } });
  const doc = { querySelectorAll: () => [twoVersions(oldVm, newVm)] };
  mod.restoreShareVolumes(doc, () => '@gho:x.org', storage);
  assert.equal(mod.readShareVolume(newVm).volume, 0.25);
  assert.equal(mod.readShareVolume(oldVm).volume, 1);
});

test('a new model without any DOM change is found by the periodic look (S12)', () => {
  let tile;
  const doc = { documentElement: {}, querySelectorAll: () => [tile] };
  class Observer {
    observe() {}

    disconnect() {}
  }
  let tick;
  const every = (run) => {
    tick = run;
    return () => {};
  };
  const first = shareVm();
  tile = tileWith(first);
  const seen = [];
  mod.followShareVolumeVm(doc, SHARE_ID, first, (m) => seen.push(m), Observer, every);
  // React re-rendered: same DOM node, the committed fiber now carries a new model
  const second = shareVm();
  const replaced = twoVersions(first, second);
  tile[Object.keys(tile)[0]] = replaced['__reactFiber$abc'];
  tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0], second);
});
