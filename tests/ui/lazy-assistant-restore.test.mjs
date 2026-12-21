// The AI assistant is installed lazily (product-base imports it after the
// product shell is up). A saved project restored before that import finishes
// must still register its AI investigation sessions: ProductWorkspace.bind()
// waits for app.aiRuntimeReady when app.aiRuntime is not there yet.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductWorkspace } from '../../js/workspace.js';
import { InvestigationSessionStore } from '../../js/ai/session-core/index.js';

class Storage { constructor() { this.m = new Map(); } getItem(k) { return this.m.get(k) || null; } setItem(k, v) { this.m.set(k, String(v)); } removeItem(k) { this.m.delete(k); } }
const region = { id: 'text', name: '__text', exec: true, vmAddr: 0x1000n, size: 0x1000n, fileOffset: 0n };

function makeApp(hash) {
  const info = { name: 'same.bin', size: 4096, format: 'macho', slices: [{ offset: 0n, size: 4096n, info: { uuid: 'A', architecture: 'arm64' }, capability: { architecture: 'arm64' }, regions: [region] }] };
  const values = { fileInfo: info, file: { name: 'same.bin', size: 4096 }, sliceIndex: 0, architecture: 'arm64', currentAddress: 0x1000n, canDisassemble: false };
  return {
    store: { values, get(k) { return this.values[k]; } },
    backend: { gen: 1, contentHash: hash, async ensureContentHash() { return this.contentHash; } },
    notes: { id: 'notes', names: new Map(), comments: new Map(), types: new Map(), vars: new Map(), structs: [], nameEntries() { return []; }, save() { return true; } },
    patches: { x: [], clear() { this.x = []; }, list() { return this.x.slice(); }, add() {} },
    bookmarks: { list: () => [] },
    navigation: { lastQuery: null, history: [], entries: [], limit: 20, cursorIndex: 0, index: 0, snapshot() { return {}; }, onChange: null },
  };
}

test('a saved project restored before the lazy assistant is installed keeps its AI sessions', async () => {
  const storage = new Storage();

  // Session 1: save a project that holds one AI investigation session.
  const first = makeApp('content-a');
  const savedStore = new InvestigationSessionStore({});
  savedStore.register({ id: 'inv-1', binaryId: 'content:content-a:0', goal: 'find the parser' });
  first.aiRuntime = { sessionStore: savedStore };
  const ws1 = new ProductWorkspace(first, { storage });
  await ws1.bind();
  assert.equal(ws1.autosave({ immediate: true }), true);
  await ws1._autosavePromise;
  assert.ok([...storage.m.values()].some((raw) => raw.includes('inv-1')), 'the project with the session was saved');

  // Session 2: the assistant (and so app.aiRuntime) arrives only after the
  // restore has started, as with the lazy import in product-base.js.
  const second = makeApp('content-a');
  const lateStore = new InvestigationSessionStore({});
  let installed = false;
  second.aiRuntimeReady = new Promise((resolve) => {
    setImmediate(() => { second.aiRuntime = { sessionStore: lateStore }; installed = true; resolve(); });
  });
  const ws2 = new ProductWorkspace(second, { storage });
  await ws2.bind();
  assert.equal(installed, true);
  assert.deepEqual(lateStore.list().map((session) => session.id), ['inv-1'],
    'the restored session must be registered in the late-installed session store');
});
