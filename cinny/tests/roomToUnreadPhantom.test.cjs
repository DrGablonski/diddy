// The unread store must not keep entries with count 0: UnreadBadge renders them as a
// dot without a message, and encrypted rooms arrive with count 0 (the count is fixed
// only after decryption). A zero-count PUT behaves like DELETE, a real PUT aggregates
// into the parent space again.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { atom, createStore } = require('jotai');
const immer = require('immer');
// src/index.tsx enables Map/Set drafts for the app; the store drafts Maps here too.
immer.enableMapSet();

const filename = path.join(__dirname, '../src/app/state/room/roomToUnread.ts');
const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2016,
    esModuleInterop: true,
  },
}).outputText;

const roomToParentsAtom = atom(
  new Map([
    ['!chan:example.org', new Set(['!space:example.org'])],
    ['!space:example.org', new Set()],
  ])
);

const imports = {
  react: React,
  immer,
  jotai: { atom, useSetAtom: () => undefined },
  'matrix-js-sdk': {
    MatrixEventEvent: { Decrypted: 'm.encrypted.decrypted' },
    RoomEvent: { Timeline: 'Room.timeline', Receipt: 'Room.receipt', MyMembership: 'MyMembership' },
    SyncState: { Prepared: 'Prepared', Syncing: 'Syncing' },
  },
  '../../../types/matrix/room': {
    Membership: { Join: 'join' },
    NotificationType: { Mute: 'mute' },
    StateEvent: { SpaceChild: 'm.space.child' },
  },
  '../../utils/room': {
    getAllParents: (map, id) => map.get(id) ?? new Set(),
    getNotificationType: () => 'all',
    getUnreadInfo: () => ({ roomId: '', total: 0, highlight: 0 }),
    getUnreadInfos: () => [],
    isNotificationEvent: () => true,
  },
  './roomToParents': { roomToParentsAtom },
  '../../hooks/useStateEventCallback': { useStateEventCallback: () => undefined },
  '../../hooks/useSyncState': { useSyncState: () => undefined },
  '../../plugins/readElsewhere': { hasReceiptOf: () => false },
  '../../hooks/useRoomsNotificationPreferences': {
    useRoomsNotificationPreferencesContext: () => [],
  },
};

function load() {
  const exported = {};
  // Map/Set come from this realm on purpose: immer drafts them with instanceof
  // checks against its own realm, and a vm-realm Map would fail that check.
  vm.runInNewContext(
    output,
    {
      exports: exported,
      Map,
      Set,
      require: (name) => {
        if (!(name in imports)) throw new Error(`Unexpected dependency: ${name}`);
        return imports[name];
      },
    },
    { filename }
  );
  return exported;
}

test('a zero-count unread put stores nothing instead of a phantom dot', () => {
  const { roomToUnreadAtom } = load();
  const store = createStore();
  store.set(roomToUnreadAtom, {
    type: 'PUT',
    unreadInfo: { roomId: '!chan:example.org', total: 0, highlight: 0 },
  });
  assert.equal(store.get(roomToUnreadAtom).size, 0);
});

test('a real unread put reaches the room and its space parent', () => {
  const { roomToUnreadAtom } = load();
  const store = createStore();
  store.set(roomToUnreadAtom, {
    type: 'PUT',
    unreadInfo: { roomId: '!chan:example.org', total: 2, highlight: 1 },
  });
  const map = store.get(roomToUnreadAtom);
  assert.equal(map.get('!chan:example.org').total, 2);
  assert.equal(map.get('!space:example.org').total, 2);
  assert.ok(map.get('!space:example.org').from.has('!chan:example.org'));
});

test('a later zero-count put clears room and parent again', () => {
  const { roomToUnreadAtom } = load();
  const store = createStore();
  store.set(roomToUnreadAtom, {
    type: 'PUT',
    unreadInfo: { roomId: '!chan:example.org', total: 2, highlight: 0 },
  });
  assert.equal(store.get(roomToUnreadAtom).size, 2);
  store.set(roomToUnreadAtom, {
    type: 'PUT',
    unreadInfo: { roomId: '!chan:example.org', total: 0, highlight: 0 },
  });
  const map = store.get(roomToUnreadAtom);
  assert.equal(map.size, 0);
});

test('delete still removes room and parent', () => {
  const { roomToUnreadAtom } = load();
  const store = createStore();
  store.set(roomToUnreadAtom, {
    type: 'PUT',
    unreadInfo: { roomId: '!chan:example.org', total: 1, highlight: 0 },
  });
  store.set(roomToUnreadAtom, { type: 'DELETE', roomId: '!chan:example.org' });
  assert.equal(store.get(roomToUnreadAtom).size, 0);
});
