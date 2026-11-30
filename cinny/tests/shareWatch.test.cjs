// Screen shares only on request (#206): who shows, what Element Call and LiveKit receive.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/call/shareWatch.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = {};
vm.runInNewContext(compiled, { exports: mod, console, Date }, { filename });

const ALEX = '@alex:example.org:PHONE:screen-share';
const SAM = '@sam:example.org:LAPTOP:screen-share';
const ME = '@me:example.org:MAC:screen-share';

const tile = (id) => {
  const attrs = new Map([['data-id', id]]);
  return {
    attrs,
    getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
    hasAttribute: (n) => attrs.has(n),
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: (n) => attrs.delete(n),
  };
};
const fakeDoc = (tiles) => ({
  selectors: [],
  querySelectorAll(selector) {
    this.selectors.push(selector);
    return tiles;
  },
});
const participant = (identity, audio) => ({
  identity,
  getTrackPublication: (source) => (source === 'screen_share_audio' ? audio : undefined),
});
const audioPub = (enabled = true) => {
  const pub = {
    isEnabled: enabled,
    calls: [],
    setEnabled(v) {
      pub.calls.push(v);
      pub.isEnabled = v;
    },
  };
  return pub;
};
const room = (participants, localIdentity = '@me:example.org:MAC') => ({
  localParticipant: { identity: localIdentity },
  remoteParticipants: new Map(participants.map((p) => [p.identity, p])),
});

test('the share id names the LiveKit participant', () => {
  assert.equal(mod.shareIdentity(ALEX), '@alex:example.org:PHONE');
  assert.equal(mod.shareIdentity('@alex:example.org:PHONE'), undefined);
  assert.equal(mod.shareIdentity(':screen-share'), undefined);
});

test('your own share always shows, somebody else on your account does not', () => {
  const local = mod.localIdentities([room([])]);
  assert.equal(mod.isOwnShare(ME, local, '@me:example.org'), true);
  assert.equal(
    mod.isOwnShare('@me:example.org:PHONE:screen-share', local, '@me:example.org'),
    false
  );
  assert.equal(mod.isOwnShare(ALEX, local, '@me:example.org'), false);
  // no LiveKit room reachable: your user id decides
  assert.equal(mod.isOwnShare(ME, new Set(), '@me:example.org'), true);
  assert.equal(mod.isOwnShare(ALEX, new Set(), undefined), false);
});

test('a share is a card until Watch, Stop watching makes it one again', () => {
  const w = new mod.ShareWatch();
  let changes = 0;
  w.subscribe(() => (changes += 1));
  assert.equal(w.isWatched(ALEX), false);
  w.watch(ALEX, 0);
  assert.equal(w.isWatched(ALEX), true);
  assert.equal(w.getSnapshot().has(ALEX), true);
  w.watch(ALEX, 0);
  assert.equal(changes, 1);
  w.stop(ALEX);
  assert.equal(w.isWatched(ALEX), false);
  assert.equal(changes, 2);
});

test('the choice lasts while the share runs, a new share starts as a card again', () => {
  const w = new mod.ShareWatch();
  w.watch(ALEX, 0);
  // Element Call re-draws the tile: gone for a moment, still watched
  w.update([], 3000);
  w.update([ALEX], 4000);
  assert.equal(w.isWatched(ALEX), true);
  // the share ended
  w.update([], 4000 + mod.SHARE_GONE_MS + 1);
  assert.equal(w.isWatched(ALEX), false);
  w.update([ALEX], 20000);
  assert.equal(w.isWatched(ALEX), false);
  w.watch(SAM, 0);
  w.clear();
  assert.equal(w.getSnapshot().size, 0);
});

test('unwatched shares are paused in Element Call and their sound is switched off', () => {
  const alex = tile(ALEX);
  const sam = tile(SAM);
  const doc = fakeDoc([alex, sam]);
  const alexAudio = audioPub(true);
  const samAudio = audioPub(true);
  const rooms = [
    room([
      participant('@alex:example.org:PHONE', alexAudio),
      participant('@sam:example.org:LAPTOP', samAudio),
    ]),
  ];
  mod.applyShareWatch(doc, rooms, (id) => id === SAM);
  assert.equal(alex.hasAttribute(mod.SHARE_OFF_ATTR), true);
  assert.equal(sam.hasAttribute(mod.SHARE_OFF_ATTR), false);
  assert.deepEqual([...alexAudio.calls], [false]);
  assert.deepEqual([...samAudio.calls], []);
  assert.match(doc.selectors[0], /data-id\$=":screen-share"/);

  // nothing changed: nothing is sent again
  mod.applyShareWatch(doc, rooms, (id) => id === SAM);
  assert.deepEqual([...alexAudio.calls], [false]);

  // Watch on Alex: picture and sound come back
  mod.applyShareWatch(doc, rooms, () => true);
  assert.equal(alex.hasAttribute(mod.SHARE_OFF_ATTR), false);
  assert.deepEqual([...alexAudio.calls], [false, true]);
});

test('Element Call 0.20.1 includes a tile index that is not part of the LiveKit identity', () => {
  const indexed = '@alex:example.org:PHONE:0:screen-share';
  const tile0 = tile(indexed);
  const audio = audioPub();
  const rooms = [room([participant('@alex:example.org:PHONE', audio)])];
  const doc = fakeDoc([tile0]);
  mod.applyShareWatch(doc, rooms, () => false);
  mod.applyShareWatch(doc, rooms, (id) => id === indexed);
  assert.equal(tile0.hasAttribute(mod.SHARE_OFF_ATTR), false);
  assert.deepEqual(audio.calls, [false, true]);
  assert.equal(
    mod.isOwnShare('@me:example.org:MAC:0:screen-share', mod.localIdentities(rooms), '@me:example.org'),
    true
  );
});

test('the share video publication maps indexed tiles to a hashed LiveKit identity', () => {
  const indexed = '@alex:example.org:PHONE:0:screen-share';
  const tile0 = tile(indexed);
  const identity = 'hashed-alex-phone';
  tile0.__reactFiber$fixture = {
    return: {
      memoizedProps: {
        vm: { id: indexed, type: 'screen share', video$: { value: { participant: { identity } } } },
      },
    },
  };
  const audio = audioPub();
  const rooms = [room([participant(identity, audio)])];
  const doc = fakeDoc([tile0]);
  mod.applyShareWatch(doc, rooms, () => false);
  mod.applyShareWatch(doc, rooms, (id) => id === indexed);
  assert.deepEqual(audio.calls, [false, true]);
});

test('the stage going away shows every share again', () => {
  const alex = tile(ALEX);
  const audio = audioPub(false);
  alex.setAttribute(mod.SHARE_OFF_ATTR, 'true');
  mod.releaseShareWatch(fakeDoc([alex]), [room([participant('@alex:example.org:PHONE', audio)])]);
  assert.equal(alex.hasAttribute(mod.SHARE_OFF_ATTR), false);
  assert.deepEqual([...audio.calls], [true]);
});

test('broken rooms, participants without a share and a missing document are ignored', () => {
  assert.doesNotThrow(() => mod.applyShareWatch(undefined, [], () => false));
  const throwing = {
    identity: '@x:example.org:D',
    getTrackPublication: () => ({
      isEnabled: true,
      setEnabled: () => {
        throw new Error('unpublished');
      },
    }),
  };
  assert.doesNotThrow(() =>
    mod.applyShareWatch(
      fakeDoc([]),
      [{}, { state: 'disconnected' }, room([participant('@y:e:D', undefined), throwing])],
      () => false
    )
  );
});

test('the call document hides only the picture of tiles that are switched off', () => {
  assert.match(mod.SHARE_WATCH_CSS, /\[data-diddy-share-off\] video/);
  assert.match(mod.SHARE_WATCH_CSS, /display: none !important/);
});

// #206: the choices hold for the whole call, not only while the stage (the call's room) is shown.
const eventRoom = (participants) => {
  const listeners = new Map();
  return {
    ...room(participants),
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    off(event, fn) {
      listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== fn));
    },
    fire(event) {
      (listeners.get(event) ?? []).forEach((fn) => fn());
    },
    listening: () => [...listeners.values()].reduce((n, l) => n + l.length, 0),
  };
};
const syncHarness = ({ tiles = [], participants = [], doc: docOverride } = {}) => {
  const watch = new mod.ShareWatch();
  const lkRoom = eventRoom(participants);
  const doc = docOverride === undefined ? fakeDoc(tiles) : docOverride;
  const deferred = [];
  const timers = [];
  const passes = [];
  const stop = mod.startShareWatchSync({
    getDoc: () => doc,
    getRooms: () => [lkRoom],
    myUserId: '@me:example.org',
    watch,
    onPass: (d) => passes.push(d),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length - 1;
    },
    clearTimer: (handle) => {
      timers[handle].cleared = true;
    },
    defer: (fn) => deferred.push(fn),
  });
  const runDeferred = () => deferred.splice(0).forEach((fn) => fn());
  return { watch, lkRoom, doc, timers, passes, stop, runDeferred };
};

test('the screen shares in the call document are listed once each', () => {
  const doc = fakeDoc([tile(ALEX), tile(ALEX), tile(SAM), tile(':screen-share')]);
  assert.deepEqual([...mod.liveShareIds(doc)], [ALEX, SAM]);
  assert.deepEqual([...mod.liveShareIds(undefined)], []);
});

test('the call keeps unopened shares silent, also while the stage is not shown', () => {
  const alexAudio = audioPub(true);
  const h = syncHarness({
    tiles: [tile(ALEX)],
    participants: [participant('@alex:example.org:PHONE', alexAudio)],
  });
  // the first pass runs at once and then every second
  assert.deepEqual(alexAudio.calls, [false]);
  assert.equal(h.timers[0].ms, mod.SHARE_WATCH_INTERVAL_MS);
  assert.equal(h.passes.length, 1);
  // Watch: the choice applies right away (deferred to the same turn), sound comes back
  h.watch.watch(ALEX);
  h.runDeferred();
  assert.deepEqual(alexAudio.calls, [false, true]);
  // the interval pass sends nothing that is already right
  h.timers[0].fn();
  assert.deepEqual(alexAudio.calls, [false, true]);
  h.stop();
});

test('a share sound that LiveKit announces is switched off before the next interval', () => {
  const pubs = new Map();
  const participants = [];
  const h = syncHarness({ tiles: [], participants });
  assert.equal(h.lkRoom.listening(), mod.SHARE_ROOM_EVENTS.length);
  // Sam starts sharing: the audio publication arrives before Element Call draws the tile
  const samAudio = audioPub(true);
  pubs.set('sam', samAudio);
  h.lkRoom.remoteParticipants.set(
    '@sam:example.org:LAPTOP',
    participant('@sam:example.org:LAPTOP', samAudio)
  );
  h.lkRoom.fire('trackPublished');
  h.lkRoom.fire('trackSubscribed');
  h.runDeferred();
  assert.deepEqual(samAudio.calls, [false]);
  h.stop();
});

test('leaving the call shows every share again, forgets the choices and stops listening', () => {
  const alexAudio = audioPub(true);
  const alex = tile(ALEX);
  const h = syncHarness({
    tiles: [alex],
    participants: [participant('@alex:example.org:PHONE', alexAudio)],
  });
  h.watch.watch(SAM);
  h.runDeferred();
  assert.equal(alex.hasAttribute(mod.SHARE_OFF_ATTR), true);
  h.stop();
  assert.equal(alex.hasAttribute(mod.SHARE_OFF_ATTR), false);
  assert.deepEqual(alexAudio.calls, [false, true]);
  assert.equal(h.watch.getSnapshot().size, 0);
  assert.equal(h.timers[0].cleared, true);
  assert.equal(h.lkRoom.listening(), 0);
  // late events and a second stop do nothing
  h.lkRoom.fire('trackPublished');
  h.runDeferred();
  h.stop();
  assert.deepEqual(alexAudio.calls, [false, true]);
});

test('a call page that is not there yet is waited for, not an error', () => {
  const h = syncHarness({ doc: null });
  assert.equal(h.passes.length, 0);
  h.timers[0].fn();
  h.stop();
});
