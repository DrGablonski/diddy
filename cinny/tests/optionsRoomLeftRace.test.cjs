/* eslint-disable @typescript-eslint/no-var-requires -- Node's test runner loads this CommonJS file. */
// Functional regressions for the two automatic entry points that re-check the "left on purpose"
// list: connectMarkedRooms (message-mode reconnect) and joinOptionsRoomOfSpace (auto-join). A
// removal in another same-origin tab is written to localStorage right away, but its storage event
// can arrive late or not at all, so a long-lived in-memory cache of the list goes stale: the room
// would be reconnected / auto-joined again and the persisted opt-out erased. Both entry points
// therefore read the list fresh — once per synchronous pass and once per awaited hierarchy page.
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
    ClientEvent: {
      AccountData: 'Account.data',
      Sync: 'Sync',
      Room: 'Room',
      DeleteRoom: 'DeleteRoom',
    },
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
  './roomListSync': {
    parseRoomLists: () => undefined,
    reconcileRoomLists: () => ({ next: { light: [], left: [] }, write: false }),
    roomListsContent: () => ({}),
    ROOM_LISTS_EVENT: 'app.diddy.options_rooms',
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
const LIGHT_KEY = 'diddyLightRooms';

/**
 * Load a fresh copy of the module with an instrumented localStorage and window. The other tab is
 * simulated by writing to `store` directly; `fireStorage` delivers storage events, and leaving a
 * key out models a delayed or lost event. `hierarchyPages` feeds getHierarchyPage in order; the
 * `onPage` callback runs when a page is requested (a removal landing between pages).
 */
function loadModule(
  seed = {},
  { hierarchyPages = [{ rooms: [] }], onPage = () => undefined } = {}
) {
  const store = new Map(Object.entries(seed));
  const counts = { leftReads: 0 };
  const listeners = {};
  let pageCalls = 0;
  const loadDeps = {
    ...deps,
    './hierarchyCache': {
      getHierarchyPage: async () => {
        const page = hierarchyPages[Math.min(pageCalls, hierarchyPages.length - 1)];
        onPage(pageCalls);
        pageCalls += 1;
        return page;
      },
    },
  };
  const win = {
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const mod = {};
  vm.runInNewContext(
    code,
    {
      exports: mod,
      window: win,
      localStorage: {
        getItem: (key) => {
          if (key === LEFT_KEY) counts.leftReads += 1;
          return store.has(key) ? store.get(key) : null;
        },
        setItem: (key, value) => {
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
      console,
      require: (id) => {
        if (id in loadDeps) return loadDeps[id];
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

/** A joined, non-space room that looks like a Diddy room and carries no options marker. */
const markedRoom = (roomId) => ({
  roomId,
  getMyMembership: () => 'join',
  isSpaceRoom: () => false,
  currentState: {
    getStateEvents: (type) => {
      if (type === 'm.room.power_levels') return { getContent: () => ({}) };
      if (type === 'm.room.name') return { getContent: () => ({ name: 'Diddy Options' }) };
      return null;
    },
  },
});

/** A client over the given rooms; records joinRoom calls. */
const clientWith = (rooms) => {
  const joins = [];
  return {
    joins,
    getRooms: () => rooms,
    getRoom: (id) => rooms.find((room) => room.roomId === id) ?? null,
    joinRoom: async (roomId, opts) => {
      joins.push({ roomId, opts });
    },
  };
};

/** The room as a hierarchy candidate (membership is not "join"/"ban"). */
const hierarchyCandidate = (roomId) => ({ room_id: roomId, name: 'Diddy Options', topic: '' });
const leftRoom = (roomId) => ({ roomId, getMyMembership: () => 'leave' });

/**
 * The room is connected as usual at first, then another tab removes it (light=[], left=[room]) and
 * its left-key storage event is undelivered. The next pass must not reconnect it and must not
 * erase the persisted opt-out.
 */
function assertRoomStaysDisconnected(fireLightEvent) {
  const { mod, store, fireStorage } = loadModule({ [LIGHT_KEY]: '[]', [LEFT_KEY]: '[]' });
  const mx = clientWith([markedRoom('!gone:example.org')]);

  assert.equal(mod.connectMarkedRooms(mx), 1, 'the room is connected at first');
  assert.deepEqual(JSON.parse(store.get(LIGHT_KEY)), ['!gone:example.org']);

  store.set(LIGHT_KEY, '[]');
  store.set(LEFT_KEY, '["!gone:example.org"]');
  if (fireLightEvent) fireStorage(LIGHT_KEY);

  assert.equal(mod.connectMarkedRooms(mx), 0, 'the removed room is not reconnected');
  assert.deepEqual(JSON.parse(store.get(LIGHT_KEY)), []);
  assert.deepEqual(JSON.parse(store.get(LEFT_KEY)), ['!gone:example.org'], 'the opt-out survives');
}

test('connectMarkedRooms keeps a room removed in another tab disconnected (left-key event undelivered)', () => {
  assertRoomStaysDisconnected(true);
});

test('connectMarkedRooms keeps a room removed in another tab disconnected (no storage event at all)', () => {
  assertRoomStaysDisconnected(false);
});

test('connectMarkedRooms reads the left list once per pass, not once per room', () => {
  const rooms = Array.from({ length: 50 }, (_, i) => markedRoom(`!r${i}:example.org`));
  const { mod, counts } = loadModule({
    [LIGHT_KEY]: '[]',
    [LEFT_KEY]: JSON.stringify(rooms.map((room) => room.roomId)),
  });
  const mx = clientWith(rooms);

  assert.equal(mod.connectMarkedRooms(mx), 0);
  assert.equal(counts.leftReads, 1, 'one fresh snapshot per pass, not one read per room');
});

test('joinOptionsRoomOfSpace does not auto-join a room removed in another tab (events undelivered)', async () => {
  const { mod, store } = loadModule(
    { [LIGHT_KEY]: '[]', [LEFT_KEY]: '[]' },
    {
      hierarchyPages: [{ rooms: [hierarchyCandidate('!gone:example.org')] }],
    }
  );
  const mx = clientWith([leftRoom('!gone:example.org')]);

  // the room is auto-joined at first (this also warms any cache with the old list)
  await mod.joinOptionsRoomOfSpace(mx, '!space:example.org');
  assert.equal(mx.joins.length, 1, 'the room is joined at first');

  // another tab leaves it: light=[] and left=[room]; neither storage event arrives
  store.set(LIGHT_KEY, '[]');
  store.set(LEFT_KEY, '["!gone:example.org"]');

  // the next pass must not join it again
  await mod.joinOptionsRoomOfSpace(mx, '!space:example.org');
  assert.equal(mx.joins.length, 1, 'the removed room is not auto-joined again');
});

test('joinOptionsRoomOfSpace re-reads the left list after every awaited hierarchy page', async () => {
  const { mod, store } = loadModule(
    { [LIGHT_KEY]: '[]', [LEFT_KEY]: '["!a:example.org"]' },
    {
      hierarchyPages: [
        { rooms: [hierarchyCandidate('!a:example.org')], next_batch: 'token-1' },
        { rooms: [hierarchyCandidate('!b:example.org')] },
      ],
      // the other tab removes !b while the second page is loading; no storage event arrives
      onPage: (page) => {
        if (page === 1) store.set(LEFT_KEY, '["!a:example.org","!b:example.org"]');
      },
    }
  );
  const mx = clientWith([leftRoom('!a:example.org'), leftRoom('!b:example.org')]);

  await mod.joinOptionsRoomOfSpace(mx, '!space:example.org');

  assert.deepEqual(mx.joins, [], 'the room removed between the pages is not auto-joined');
});

test('joinOptionsRoomOfSpace still joins a room that was not left', async () => {
  const { mod } = loadModule(
    { [LIGHT_KEY]: '[]', [LEFT_KEY]: '[]' },
    {
      hierarchyPages: [{ rooms: [hierarchyCandidate('!gone:example.org')] }],
    }
  );
  const mx = clientWith([leftRoom('!gone:example.org')]);

  await mod.joinOptionsRoomOfSpace(mx, '!space:example.org');

  assert.equal(mx.joins.length, 1);
  assert.equal(mx.joins[0].roomId, '!gone:example.org');
});

test('wasLeftOnPurpose sees a write from another tab without a storage event', () => {
  const { mod, store } = loadModule({ [LEFT_KEY]: '[]' });
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), false);

  // another tab adds the room; the storage event has not arrived
  store.set(LEFT_KEY, '["!b:example.org"]');
  assert.equal(mod.wasLeftOnPurpose('!b:example.org'), true);
});
