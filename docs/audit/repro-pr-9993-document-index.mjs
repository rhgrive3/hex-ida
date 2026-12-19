// In-memory note/viewer lifecycle only. Run from repo root, or pass a local fixture root.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = file => import(pathToFileURL(resolve(process.argv[2] ?? '.', 'js', file)));
const { V6Workbench } = await load('ui/v6-workbench-bridge.js');
const { NoteStore, EMPTY_NOTES } = await load('names.js');
const { BookmarkStore } = await load('cache/delta-session.js');
const { SESSION_SHARD, sessionStorageKey, encodeSessionSnapshot } =
  await load('cache/hexdb/session-persistence.js');
const app = {
  notes: EMPTY_NOTES,
  bookmarks: new BookmarkStore(), symbols:{ rename() {}, renames:new Map() }, viewer:{ setSymbols() {} },
};
const pending = new Map();
const keys = ['apple|0|', 'orange|0|', 'apple|0|'];
for (const key of keys) {
  const snapshot = {
    version:1, binaryKey:key, updatedAt:1234,
    notes:{ names:{ 16:key }, comments:{ 16:'note ' + key }, types:{}, vars:{} },
    bookmarks:[], bookmarksCleared:false, tombstones:{names:[],comments:[],types:[],vars:[],bookmarks:[]},
    v2Delta:{ displayHints:{}, pinnedMasks:{'0x10':key.startsWith('apple') ? 1 : 2},
      manualSegments:[], funcChunks:[], customAbis:[], stackSlotOverrides:[], shiftedPtrs:[] },
    meta:{title:key},
  };
  const encoded = encodeSessionSnapshot(snapshot);
  assert.equal(encoded.ok,true);
  pending.set(sessionStorageKey(key), encoded.bytes);
}
let restoreStarted;
const reads = [], writes = [];
const client = {
  async open() {}, async close() {},
  async get(shard, key) { reads.push([shard,key]); restoreStarted(); return pending.get(key); },
  async put(shard, key) { writes.push([shard,key]); },
};
const bus = new EventTarget();
const wb = new V6Workbench(app, { hexdb:client, sessionEventTarget:bus });
const upper = wb.globalTypeMap;
const graph = wb.dirtyCone;
try {
  for (const key of keys) {
    // App creates a fresh NoteStore for each selected document. Exercise both
    // immediate selection and deferred notes-attached hydration.
    const deferred = key.startsWith('orange');
    const nextNotes = new NoteStore(key, [], { storage:null, enableSync:false });
    app.notes = deferred ? EMPTY_NOTES : nextNotes;
    const started = new Promise(resolve => { restoreStarted = resolve; });
    const timer = setTimeout(() => { throw new Error('expected read was not started'); }, 3000);
    try {
      wb.onBinaryReady({ sha256:key.split('|')[0], sliceIndex:0 });
      await started;
      await wb._hexdbLifecycleChain;
    } finally { clearTimeout(timer); }
    if (deferred) {
      assert.equal(nextNotes.names.size, 0);
      app.notes = nextNotes;
      bus.dispatchEvent(new Event('hex:notes-attached'));
    }
    assert.equal(upper,wb.jevOverlay.globalTypeMap);
    assert.equal(graph,wb.typeTx.dirtyConeIndex);
    assert.equal(upper.queryAddress(17), null);
    assert.deepEqual(graph.computeDirtyCone({kind:'global',va:16}).ordered, []);
    assert.equal(app.notes.names.get('16'), key);
    assert.equal(app.notes.comments.get('16'), 'note ' + key);
    assert.equal(wb.pinnedMasks['0x10'], key.startsWith('apple') ? 1 : 2);
    assert.equal(app.notes._localDirty.size, 0);
    upper.set(16,{byteSize:4,name:key});
    assert.equal(upper.queryAddress(17).entry.name,key);
    graph.addGlobalRef(16,key);
  }
  assert.deepEqual(reads, keys.map(k => [SESSION_SHARD,sessionStorageKey(k)]));
  assert.deepEqual(writes,[]);
  wb.detach();
  await wb._hexdbLifecycleChain;
  assert.equal(graph.globalRefs.size,0);
  assert.equal(upper._prefixMaxEnd.length,0);
  console.log('restored 3/3 synthetic note snapshots and pins; zero stale records, zero writes');
} finally {
  wb.dispose();
}
