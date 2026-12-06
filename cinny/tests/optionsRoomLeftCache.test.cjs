/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// optionsRoom.ts caches the "left on purpose" room list in memory (wasLeftOnPurpose runs for
// every joined room on every sync, join and space-child pass). The cache must be read once, not
// per room, and must be dropped when the list changes here (setLeftRoomIds via
// rememberLeftOptionsRoom) or in another window (storage event).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/app/plugins/diddy/optionsRoom.ts');
const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;

const deps = {
  react: {},
  'matrix-js-sdk': {
    ClientEvent: { AccountData: 'Account.data', Sync: 'Sync', Room: 'Room', DeleteRoom: 'DeleteRoom' },
    EventType: {
      RoomName: 'm.room.name',
      RoomPowerLevels: 'm.room.power_levels',
      RoomTopic: 'm.room.topic',
      RoomCreate: 'm.room.create',
      RoomJoinRules: 'm.room.join_rules',
      SpaceParent: 'm.space.parent',
      SpaceChild: 'm.space.child',
    },
    RoomEvent: { MyMembership: 'MyMembership' },
    RoomStateEvent: { Events: 'RoomState.events' },
    Visibility: { Private: 'private' },
    Preset: { PrivateChat: 'private_chat' },
  },
  './types': {
    BADGE_AWARD_EVENT: 'app.diddy.badge_award',
    BADGE_DEF_EVENT: 'app.diddy.badge',
    OPTIONS_MARKER_EVENT: 'app.diddy.options',
    OPTIONS_ROOM_NAME: 'Diddy Options',
    PROFILE_EVENT: 'app.diddy.profile',
  },
  '../diagnostics': { diag: () => undefined },
  './badgePower': { BADGE_STATE_LEVEL: 100 },
  './hierarchyCache': { getHierarchyPage: async () => ({ rooms: [] }) },
  './roomListSync': {
    parseRoomLists: () => undefined,
    reconcileRoomLists: () => ({ next: { light: [], left: [] }, write: false }),
    roomListsContent: () => ({}),
    ROOM_LISTS_EVENT: 'app.diddy.roomLists',
    sameRoomLists: () => true,
  },
  './autoCreate': {
    AUTO_CREATED_EVENT: 'app.diddy.autoCreated',
    autoCreatedContent: () => ({}),
    parseAutoCreated: () => ({}),
    shouldAutoCreate: () => false,
  },
};

const LEFT_KEY = 'diddyLeftOptionsRooms';

/** Load a fresh copy of the module with an instrumented localStorage and window. */
function loadModule(seed = {}) {
  const store = new Map(Object.entries(seed));
  const counts = { getItem: 0, setItem: 0, parse: 0 };
  const listeners = {};
  const win = {
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const json = {
    parse: (text) => {
      counts.parse += 1;
      return JSON.parse(text);
    },
    stringify: (...args) => JSON.stringify(...args),
  };
  const mod = {};
  vm.runInNewContext(
    code,
    {
      exports: mod,
      window: win,
      localStorage: {
        getItem: (key) => {
          counts.getItem += 1;
          return store.has(key) ? store.get(key) : null;
        },
        setItem: (key, value) => {
          counts.setItem += 1;
          store.set(key, String(value));
        },
        removeItem: (key) => store.delete(key),
      },
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type;
          Object.assign(this, init);
        }
      },
      JSON: json,
      console,
      require: (id) => {
        if (id in deps) return deps[id];
        throw new Error(`Unexpected dependency: ${id}`);
      },
    },
    { filename }
  );
  return {
    mod,
    counts,
    store,
    fireStorage: (key) => {
      (listeners.storage ?? []).forEach((fn) => fn({ key }));
    },
  };
}

test('repeated wasLeftOnPurpose calls read and parse localStorage only once', () => {
  const { mod, counts } = loadModule({ [LEFT_KEY]: '["!left:example.org"]' });
  assert.equal(mod.wasLeftOnPurpose('!left:example.org'), true);
  for (let i = 0; i < 100; i += 1) {
    assert.equal(mod.wasLeftOnPurpose(`!room${i}:example.org`), false);
  }
  assert.equal(counts.getItem, 1, 'localStorage is read once, not per room');
  assert.equal(counts.parse, 1, 'the stored JSON is parsed once, not per room');
});

test('rememberLeftOptionsRoom invalidates the cache and is seen right away', () => {
  const { mod, counts, store } = loadModule();
  assert.equal(mod.wasLeftOnPurpose('!gone:example.org'), false);
  assert.equal(counts.getItem, 1);
  mod.rememberLeftOptionsRoom('!gone:example.org');
  assert.ok(store.get(LEFT_KEY).includes('!gone:example.org'), 'the list is persisted');
  assert.equal(mod.wasLeftOnPurpose('!gone:example.org'), true, 'the write invalidates the cache');
  const afterWrite = counts.getItem;
  for (let i = 0; i < 10; i += 1) mod.wasLeftOnPurpose('!gone:example.org');
  assert.equal(counts.getItem, afterWrite, 'the cache is used again after the re-read');
});

test('a storage event for the left-rooms key (or no key) invalidates the cache', () => {
  const { mod, counts, store, fireStorage } = loadModule({ [LEFT_KEY]: '["!a:example.org"]' });
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), false);
  assert.equal(counts.getItem, 1);

  // an unrelated key must not throw the cache away
  fireStorage('diddyLightRooms');
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), false);
  assert.equal(counts.getItem, 1, 'unrelated storage key keeps the cache');

  // another window added !b: after the event the next check must see it
  store.set(LEFT_KEY, '["!a:example.org","!b:example.org"]');
  fireStorage(LEFT_KEY);
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), true, 'storage event invalidates the cache');
  assert.equal(counts.getItem, 2);

  // key null (storage cleared) invalidates as well
  store.set(LEFT_KEY, '[]');
  fireStorage(null);
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), false);
  assert.equal(counts.getItem, 3);
});
