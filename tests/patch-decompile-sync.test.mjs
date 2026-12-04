import { App } from '../js/app.js';
import { TypeTransactionManager } from '../js/analysis/types/core/type-transaction.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisQueryAPI } from '../js/analysis/query/api.js';
import { createAppAnalysisQueryAdapter, imageDecompilerOptionsForApp } from '../js/analysis/query/app-adapter.js';
import { PatchSet, assemble, validatePatchRange, validateMultiInstructionPatchRange, patchedBackendFor } from '../js/patch.js';

function makeArm64ChunkBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i++) view.setUint32(i * 4, words[i], true);
  return bytes;
}

function makeMockApp() {
  // Original function at 0x100000440 (fileOffset 0x440):
  //   add w0, w0, w1   (0x0b010000)
  //   ret              (0xd65f03c0)
  const origWords = [0x0b010000, 0xd65f03c0];
  const origBytes = makeArm64ChunkBytes(origWords);
  const fileBytes = new Uint8Array(0x1000);
  fileBytes.set(origBytes, 0x440);

  const region = {
    id: 0,
    name: '__TEXT.__text',
    vmAddr: 0x100000000n,
    size: 0x1000n,
    fileOffset: 0n,
    fileSize: 0x1000n,
    exec: true,
    read: true,
    write: false,
  };

  const patches = new PatchSet();
  const state = new Map([
    ['architecture', 'arm64'],
    ['canDisassemble', true],
    ['instructionAlignment', 4],
    ['regions', [region]],
    ['currentRegion', region],
    ['file', new Blob([fileBytes])],
  ]);

  const backend = {
    gen: 1,
    binaryId: 'bin_sha256_' + 'a'.repeat(64),
    formatId: 'macho',
    file: new Blob([fileBytes]),
    async fetchChunk(regionId, chunkIdx) {
      assert.equal(regionId, 0);
      assert.equal(chunkIdx, 0);
      const mn = new Array(1024).fill('');
      const ops = new Array(1024).fill('');
      const bytes = new Uint8Array(1024 * 4);
      const row0 = 0x440 / 4;
      mn[row0] = 'add';
      ops[row0] = 'w0, w0, w1';
      mn[row0 + 1] = 'ret';
      ops[row0 + 1] = '';
      bytes.set(origBytes, 0x440);
      return { mn, ops, bytes };
    },
    async readAt(addr, len) {
      const a = BigInt(addr);
      const off = Number(a - region.vmAddr);
      if (off < 0 || off >= fileBytes.length) return { found: false };
      return { found: true, bytes: fileBytes.slice(off, off + len) };
    },
    async readBytes(addr, len) {
      const a = BigInt(addr);
      const off = Number(a - region.vmAddr);
      if (off < 0 || off >= fileBytes.length) return null;
      return fileBytes.slice(off, off + len);
    },
    async readByte(addr) {
      const a = BigInt(addr);
      const off = Number(a - region.vmAddr);
      if (off < 0 || off >= fileBytes.length) return null;
      return fileBytes[off];
    },
  };

  const symbols = {
    gen: 1,
    funcs: [0x100000440n],
    functionCount: 1,
    functionStartsComplete: true,
    functionAt(addr) {
      if (BigInt(addr) === 0x100000440n) return { start: 0x100000440n, end: 0x100000448n };
      return null;
    },
    nameAt(addr) {
      return BigInt(addr) === 0x100000440n ? '_add_nums' : null;
    },
    label(addr) {
      return BigInt(addr) === 0x100000440n ? '_add_nums' : null;
    },
    functionEvidence() { return { source: 'symbol-table', confidence: 'exact' }; },
  };

  return {
    backend,
    symbols,
    patches,
    store: {
      get(k) { return state.get(k); },
      set(patch) { for (const [k, v] of Object.entries(patch || {})) state.set(k, v); },
    },
    executableRegionFor(addr) {
      const a = BigInt(addr);
      return a >= region.vmAddr && a < region.vmAddr + region.size ? region : null;
    },
    validatedFunctionRange(addr) {
      if (BigInt(addr) !== 0x100000440n) return { ok: false, reason: 'not-found' };
      return { ok: true, start: 0x100000440n, end: 0x100000448n, region, complete: true };
    },
  };
}

test('decompile(), cfg(), instructions(), and fileBytes reflect patches add / disable / enable / remove', async () => {
  const app = makeMockApp();
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));

  // 1. Original unpatched decompile
  const snap0 = await api.snapshot();
  const dec0 = await api.decompile(snap0, 0x100000440n);
  assert.match(dec0.value.pseudocode, /return a1 \+ a2/);

  // 2. Patch 0x100000440 with `mov w0, #9999; ret`
  const built = assemble('mov w0, #9999; ret', 0x100000440n);
  assert.ok(built.bytes && !built.error);
  app.patches.add(0x440n, new Uint8Array([0x00, 0x00, 0x01, 0x0b, 0xc0, 0x03, 0x5f, 0xd6]), built.bytes, {
    addr: 0x100000440n,
    text: built.lines.join('; '),
    lines: built.lines,
  });

  // Old snapshot must fail closed as stale
  await assert.rejects(api.decompile(snap0, 0x100000440n), { name: 'AnalysisSnapshotStaleError' });

  // New snapshot sees patched Pseudo-C (9999 = 0x270f)
  const snap1 = await api.snapshot();
  const dec1 = await api.decompile(snap1, 0x100000440n);
  assert.match(dec1.value.pseudocode, /0x270[fF]|9999/);
  assert.doesNotMatch(dec1.value.pseudocode, /a1 \+ a2/);

  // instructions() and imageDecompilerOptionsForApp() also see patched bytes
  const insns1 = await api.instructions(snap1, { functionId: 0x100000440n });
  assert.equal(insns1.value[0].mnemonic, 'mov');
  const imgOpts1 = await imageDecompilerOptionsForApp(app, null);
  assert.deepEqual(imgOpts1.fileBytes.slice(0x440, 0x448), built.bytes);
  assert.deepEqual(await imgOpts1.readBytes(0x100000440n, 8), built.bytes);
  assert.equal(await imgOpts1.readByte(0x100000440n), built.bytes[0]);

  // 3. Disable patch -> immediate revert to original Pseudo-C
  app.patches.setEnabled(0x440n, false);
  const snap2 = await api.snapshot();
  const dec2 = await api.decompile(snap2, 0x100000440n);
  assert.match(dec2.value.pseudocode, /return a1 \+ a2/);

  // 4. Re-enable patch -> returns 9999 again
  app.patches.setEnabled(0x440n, true);
  const snap3 = await api.snapshot();
  const dec3 = await api.decompile(snap3, 0x100000440n);
  assert.match(dec3.value.pseudocode, /0x270[fF]|9999/);

  // 5. Clear patch -> returns original
  app.patches.clear();
  const snap4 = await api.snapshot();
  const dec4 = await api.decompile(snap4, 0x100000440n);
  assert.match(dec4.value.pseudocode, /return a1 \+ a2/);
});

test('patchedBackendFor returns original backend when empty and overlays readAt/fetchChunk when active', async () => {
  const app = makeMockApp();
  assert.equal(patchedBackendFor(app.backend, app.patches, []), app.backend);

  const built = assemble('nop', 0x100000440n);
  app.patches.add(0x440n, [0x00, 0x00, 0x01, 0x0b], built.bytes, { addr: 0x100000440n, text: 'nop' });
  const wrapped = patchedBackendFor(app.backend, app.patches, app.store.get('regions'));
  assert.notEqual(wrapped, app.backend);
  const r = await wrapped.readAt(0x100000440n, 4);
  assert.deepEqual(r.bytes, built.bytes);
  const chunk = await wrapped.fetchChunk(0, 0, true);
  assert.equal(chunk.mn[0x440 / 4], 'nop');
});

test('patch.js provides errorEn for assembly and range validation errors', () => {
  const e1 = assemble('', 0x1000n);
  assert.ok(e1.error && e1.errorEn);
  const e2 = assemble('nop x0', 0x1000n);
  assert.ok(e2.error && e2.errorEn);
  const e3 = assemble('ret w0', 0x1000n);
  assert.ok(e3.error && e3.errorEn);
  const e4 = assemble('mov w0, x1', 0x1000n);
  assert.ok(e4.error && e4.errorEn);
  const e5 = validatePatchRange(null, 0x1000n, 4, 0x2000n, true);
  assert.ok(e5.error && e5.errorEn);
  const e6 = validateMultiInstructionPatchRange({ vmAddr: 0x1000n, size: 0x100n, fileOffset: 0n }, 0x1000n, 3, 0x2000n);
  assert.ok(e6.error && e6.errorEn);
});



function withMinimalDom(fn) {
  const prevDoc = globalThis.document;
  const noopEl = () => ({ className: '', textContent: '', style: {}, setAttribute() {}, addEventListener() {}, append() {}, remove() {}, querySelectorAll: () => [], children: [] });
  globalThis.document = {
    createElement: noopEl,
    createTextNode: () => ({}),
    getElementById: () => noopEl(),
    dispatchEvent: () => true,
  };
  return Promise.resolve().then(fn).finally(() => { globalThis.document = prevDoc; });
}

function makeRealUndoApp(mockApp) {
  mockApp._undoStack = [];
  mockApp._redoStack = [];
  mockApp._undoLimit = 50;
  mockApp._applyingUndo = false;
  mockApp._editHistorySeq = 0;
  mockApp.__hexDecompileCache = new Map();
  mockApp.viewer = { invalidateCount: 0, invalidate() { this.invalidateCount++; } };
  mockApp.scheduleDeltaSave = () => {};
  mockApp.nextEditSeq = App.prototype.nextEditSeq.bind(mockApp);
  mockApp._notifyUndoStateChanged = App.prototype._notifyUndoStateChanged.bind(mockApp);
  mockApp.recordUndo = App.prototype.recordUndo.bind(mockApp);
  mockApp._applyUndoEntry = App.prototype._applyUndoEntry.bind(mockApp);
  mockApp._shouldUseTypeUndo = App.prototype._shouldUseTypeUndo.bind(mockApp);
  mockApp._shouldUseTypeRedo = App.prototype._shouldUseTypeRedo.bind(mockApp);
  mockApp.undoEdit = App.prototype.undoEdit.bind(mockApp);
  mockApp.redoEdit = App.prototype.redoEdit.bind(mockApp);
  mockApp.patches = App.prototype._createPatchSet.call(mockApp, mockApp.patches);
  return mockApp;
}

test('patch apply -> disable -> Undo (re-enabled + Pseudo-C synced) -> Redo (disabled + Pseudo-C synced)', () => withMinimalDom(async () => {
  const app = makeRealUndoApp(makeMockApp());
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
  const built = assemble('mov w0, #9999; ret', 0x100000440n);
  const orig = new Uint8Array([0x00, 0x00, 0x01, 0x0b, 0xc0, 0x03, 0x5f, 0xd6]);

  app.patches.add(0x440n, orig, built.bytes, { addr: 0x100000440n, text: built.lines.join('; '), lines: built.lines });
  app.recordUndo({ type: 'patch', action: 'add', offset: 0x440n, before: orig, after: built.bytes, meta: { addr: 0x100000440n, text: built.lines.join('; ') } });

  // Disable patch and record toggle
  app.patches.setEnabled(0x440n, false);
  app.recordUndo({ type: 'patch-toggle', changes: [{ offset: 0x440n, beforeEnabled: true, afterEnabled: false }] });
  let snap = await api.snapshot();
  let dec = await api.decompile(snap, 0x100000440n);
  assert.match(dec.value.pseudocode, /return a1 \+ a2/);

  // Undo toggle -> patch is re-enabled and Pseudo-C returns 0x270F
  assert.equal(app.undoEdit(), true);
  assert.equal(app.patches.size, 1);
  assert.equal(app.patches.isEnabled(0x440n), true);
  snap = await api.snapshot();
  dec = await api.decompile(snap, 0x100000440n);
  assert.match(dec.value.pseudocode, /0x270[fF]|9999/);

  // Redo toggle -> patch is disabled again and Pseudo-C returns a1 + a2
  assert.equal(app.redoEdit(), true);
  assert.equal(app.patches.size, 0);
  assert.equal(app.patches.isEnabled(0x440n), false);
  snap = await api.snapshot();
  dec = await api.decompile(snap, 0x100000440n);
  assert.match(dec.value.pseudocode, /return a1 \+ a2/);
}));

test('App.undoEdit/redoEdit orders patch edits and v6.typeTx edits chronologically and clears redo on new edit', () => withMinimalDom(() => {
  const app = makeRealUndoApp(makeMockApp());
  const typeTx = new TypeTransactionManager({ initialState: { types: {} } });
  const events = [];
  app.v6 = {
    typeTx,
    undoTypeEdit() {
      const res = typeTx.undo();
      if (res.ok) events.push('undo:type');
      return res;
    },
    redoTypeEdit() {
      const res = typeTx.redo();
      if (res.ok) events.push('redo:type');
      return res;
    },
  };

  // 1. Patch A
  const built = assemble('nop', 0x100000440n);
  const orig = new Uint8Array([0x00, 0x00, 0x01, 0x0b]);
  app.patches.add(0x440n, orig, built.bytes, { addr: 0x100000440n, text: 'nop' });
  app.recordUndo({ type: 'patch', action: 'add', offset: 0x440n, before: orig, after: built.bytes, meta: { addr: 0x100000440n, text: 'nop' } });

  // 2. Type edit B (same millisecond possible)
  typeTx.begin({ label: 'type-edit' });
  typeTx.recordDelta('notesDelta', { key: '0x100000440', after: 'int add(int, int)' });
  typeTx.commit();
  typeTx.undoStack.at(-1)._seq = app.nextEditSeq();

  // First undoEdit() MUST undo Type edit B, not Patch A
  assert.equal(app.undoEdit(), true);
  assert.deepEqual(events, ['undo:type']);
  assert.equal(app.patches.size, 1, 'Patch A remains active after undoing Type edit B');

  // Redo edit restores Type edit B
  assert.equal(app.redoEdit(), true);
  assert.deepEqual(events, ['undo:type', 'redo:type']);

  // Undo Type edit B again, then perform a new patch toggle -> typeTx.redoStack must be cleared
  assert.equal(app.undoEdit(), true);
  assert.equal(typeTx.redoStack.length, 1);
  app.patches.setEnabled(0x440n, false);
  app.recordUndo({ type: 'patch-toggle', changes: [{ offset: 0x440n, beforeEnabled: true, afterEnabled: false }] });
  assert.equal(typeTx.redoStack.length, 0, 'new patch toggle clears typeTx.redoStack');
  assert.equal(app._redoStack.length, 0, 'new patch toggle clears _redoStack');

  // Undo toggle -> Undo Patch A
  assert.equal(app.undoEdit(), true);
  assert.equal(app.patches.isEnabled(0x440n), true);
  assert.equal(app.undoEdit(), true);
  assert.equal(app.patches.size, 0);
}));


test('parked patch removal and replacement restore disabled state and metadata', () => withMinimalDom(() => {
  const app = makeRealUndoApp(makeMockApp());
  const before = new Uint8Array([0, 0, 1, 11]);
  const after = new Uint8Array([31, 32, 3, 213]);
  app.patches.addDisabled(0x440n, before, after, { text: 'nop', lines: ['nop'] });
  const prev = app.patches.listAll()[0];
  app.patches.remove(0x440n);
  app.recordUndo({ type: 'patch', action: 'remove', offset: 0x440n, before: prev, after: null });
  assert.equal(app.undoEdit(), true);
  assert.equal(app.patches.size, 0);
  assert.equal(app.patches.totalSize, 1);
  assert.deepEqual(app.patches.listDisabled()[0].lines, ['nop']);
  assert.equal(app.redoEdit(), true);
  assert.equal(app.patches.totalSize, 0);
  assert.equal(app.undoEdit(), true);
  app.patches.add(0x440n, before, after);
  app.recordUndo({ type: 'patch', action: 'add', offset: 0x440n, before, after, prevPatch: prev });
  assert.equal(app.undoEdit(), true);
  assert.equal(app.patches.size, 0);
  assert.equal(app.patches.totalSize, 1);
  assert.equal(app.redoEdit(), true);
  assert.equal(app.patches.size, 1);
}));

test('conflicting bulk toggle Undo is atomic and retains the transaction', () => withMinimalDom(() => {
  const app = makeRealUndoApp(makeMockApp());
  const b = new Uint8Array(4);
  const a = new Uint8Array([31, 32, 3, 213]);
  app.patches.addDisabled(0x440n, b, a);
  app.patches.addDisabled(0x448n, b, a);
  app.recordUndo({ type: 'patch-toggle', changes: [
    { offset: 0x440n, beforeEnabled: true, afterEnabled: false },
    { offset: 0x448n, beforeEnabled: true, afterEnabled: false },
  ] });
  app.patches.add(0x442n, b, a);
  const version = app.patches.version;
  assert.equal(app.undoEdit(), false);
  assert.equal(app.patches.version, version);
  assert.equal(app.patches.size, 1);
  assert.equal(app.patches.isEnabled(0x448n), false);
  assert.equal(app._undoStack.length, 1);
  assert.equal(app._redoStack.length, 0);
}));


test('direct function analysis does not publish a result after patches changed during a chunk read', async () => {
  const app = makeMockApp();
  const fetchChunk = app.backend.fetchChunk.bind(app.backend);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const reading = new Promise((resolve) => { started = resolve; });
  app.backend.fetchChunk = async (...args) => {
    started();
    await gate;
    return fetchChunk(...args);
  };
  app.store.set({ sliceIndex: 0 });
  app._presentationMatchesFunction = () => true;
  let overlays = 0;
  app.viewer = { setBlockOverlay() { overlays++; } };
  const pending = App.prototype.analyzeFunctionAt.call(app, 0x100000440n);
  await reading;
  app.patches.add(0x440n, new Uint8Array([0, 0, 1, 11]), new Uint8Array([31, 32, 3, 213]));
  release();
  assert.equal(await pending, null);
  assert.equal(overlays, 0);
});
