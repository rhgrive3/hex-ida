import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ProductWorkspace,
  applyWorkspaceProject,
  binaryIdentity,
  sameProjectIdentity,
  resolvePrimaryHash,
  resolveLegacyHash,
} from '../js/workspace.js';
import { createHexProject, serializeHexProject } from '../js/project/index.js';
import { PatchSet } from '../js/patch.js';
import { NoteStore } from '../js/names.js';

const SHA256_ID = 'bin_sha256_' + 'a'.repeat(64);
const LEGACY_FNV = 'fnv1a64:0123456789abcdef';

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    failWrites: false,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (this.failWrites) {
        const e = new Error('quota exceeded');
        e.name = 'QuotaExceededError';
        throw e;
      }
      map.set(String(k), String(v));
    },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
  };
}

function createMockIdb() {
  const projects = new Map();
  let saveCalls = 0;
  let failSaves = false;
  return {
    projects,
    get saveCalls() { return saveCalls; },
    set failSaves(v) { failSaves = v; },
    async saveProject(key, payload, meta = {}) {
      saveCalls += 1;
      if (failSaves) {
        const err = new Error('IDB quota exceeded');
        err.code = 'QUOTA_EXCEEDED';
        throw err;
      }
      projects.set(key, { payload, revision: meta.revision ?? 1, updatedAt: Date.now() });
    },
    async loadProject(key) {
      return projects.get(key) || null;
    },
    async flush() {},
  };
}

function createMockApp({
  binaryId = SHA256_ID,
  contentHash = LEGACY_FNV,
  withEnsureBinaryId = true,
  fileSize = 4096,
  useBigIntSize = false,
  withRenameMany = true,
  withReplaceAll = true,
} = {}) {
  const state = new Map([
    ['file', { name: 'app.bin', size: useBigIntSize ? BigInt(fileSize) : fileSize }],
    ['fileInfo', {
      name: 'app.bin',
      size: useBigIntSize ? BigInt(fileSize) : fileSize,
      format: 'Mach-O 64-bit',
      slices: [{ offset: 0n, size: BigInt(fileSize), info: { uuid: 'UUID-1', architecture: 'arm64' } }],
    }],
    ['sliceIndex', 0],
    ['architecture', 'arm64'],
    ['currentAddress', 0x1000n],
  ]);

  const notes = {
    id: 'notes-test-1',
    names: new Map(),
    comments: new Map(),
    types: new Map(),
    vars: new Map(),
    structs: [],
    dirty: false,
    lastSaveError: null,
    saveCalls: [],
    replaceAllCalls: [],
    nameEntries() {
      return [...this.names.entries()].map(([k, name]) => ({ addr: BigInt(k), name }));
    },
    save(opts) {
      this.saveCalls.push(opts);
      this.dirty = false;
      return true;
    },
  };
  if (withReplaceAll) {
    notes.replaceAll = (payload, opts = {}) => {
      notes.replaceAllCalls.push({ payload, opts });
      notes.names.clear();
      notes.comments.clear();
      notes.types.clear();
      if (opts.replaceVars !== false) notes.vars.clear();
      for (const [k, v] of payload.names || []) notes.names.set(String(k), v);
      for (const [k, v] of payload.comments || []) notes.comments.set(String(k), v);
      for (const [k, v] of payload.types || []) notes.types.set(String(k), v);
      if (opts.replaceVars !== false) {
        for (const [k, v] of payload.vars || []) notes.vars.set(String(k), v);
      }
      notes.structs = Array.isArray(payload.structs) ? payload.structs.slice() : [];
      notes.dirty = true;
      if (opts.save) return notes.save({ replace: true });
      return true;
    };
  }

  const symbols = {
    gen: 1,
    renames: new Map(),
    renameCalls: 0,
    renameManyCalls: [],
    rename(addr, name) {
      this.renameCalls += 1;
      const k = BigInt(addr).toString();
      if (name) this.renames.set(k, name);
      else this.renames.delete(k);
    },
  };
  if (withRenameMany) {
    symbols.renameMany = (entries, opts = {}) => {
      const list = [...entries];
      symbols.renameManyCalls.push({ entries: list, opts });
      if (opts.replace) symbols.renames.clear();
      for (const [addr, name] of list) {
        const k = BigInt(addr).toString();
        if (name) symbols.renames.set(k, name);
        else symbols.renames.delete(k);
      }
      return list.length;
    };
  }

  const backend = {
    gen: 1,
    binaryId: withEnsureBinaryId ? binaryId : null,
    contentHash,
    async ensureContentHash() {
      this.contentHash = contentHash;
      return contentHash;
    },
  };
  if (withEnsureBinaryId) {
    backend.ensureBinaryId = async () => {
      backend.binaryId = binaryId;
      return binaryId;
    };
  }

  return {
    store: {
      get: (k) => state.get(k),
      set: (obj) => { for (const [k, v] of Object.entries(obj)) state.set(k, v); },
    },
    backend,
    notes,
    symbols,
    patches: new PatchSet(),
    prefs: { lang: 'ja', explain: true, textSize: 'm' },
    viewer: { setSymbols() {}, goToAddress() {} },
    navigation: { entries: [], index: -1, limit: 100, bookmarks: [], snapshot: () => ({}) },
    bookmarks: { list: () => [], restore() {} },
  };
}

describe('Track 5: ProductWorkspace resilience & SHA-256 identity', () => {
  it('reports a durably saved editor change only after the active project write succeeds', async () => {
    const app = createMockApp(), idb = createMockIdb();
    const ws = new ProductWorkspace(app, { idb, storage: createMemoryStorage() });
    assert.equal(await ws.confirmEditSave(), 'failed');
    await ws.bind();
    app.notes.types.set('0x1000', 'int example(int left, int right)');
    let unblock;
    const save = idb.saveProject.bind(idb);
    idb.saveProject = async (...args) => {
      await new Promise(resolve => { unblock = resolve; });
      return save(...args);
    };
    let completed = false;
    const receipt = ws.confirmEditSave().then(result => { completed = true; return result; });
    await Promise.resolve();
    assert.equal(completed, false);
    assert.equal(idb.projects.size, 0);
    unblock();
    assert.equal(await receipt, 'saved');
    assert.match([...idb.projects.values()][0].payload, /int example/);
    idb.saveProject = save;
    idb.failSaves = true;
    assert.equal(await ws.confirmEditSave(), 'failed');
    app._isEphemeralMode = () => true;
    const calls = idb.saveCalls;
    assert.equal(await ws.confirmEditSave(), 'tab-only');
    assert.equal(idb.saveCalls, calls);
  });

  it('requires the immediate localStorage write to succeed when no IndexedDB writer exists', async () => {
    const app = createMockApp(), storage = createMemoryStorage();
    const ws = new ProductWorkspace(app, { storage });
    await ws.bind();
    app.notes.names.set('4096', 'saved_in_fallback');
    assert.equal(await ws.confirmEditSave(), 'saved');
    assert.match([...storage.map.values()][0], /saved_in_fallback/);
    storage.failWrites = true;
    assert.equal(await ws.confirmEditSave(), 'failed');
    const unavailable = new ProductWorkspace(app, { storage: null });
    await unavailable.bind();
    assert.equal(await unavailable.confirmEditSave(), 'failed');
  });

  it('REG-EXPORT-BIND: a stale export never snapshots or renames the replacement project', async () => {
    const { App } = await import('../js/app.js');
    const app = createMockApp();
    const ws = app.workspace = new ProductWorkspace(app, { storage: createMemoryStorage() });
    const gate = Promise.withResolvers();
    app.backend.ensureBinaryId = () => gate.promise;
    const old = App.prototype.exportProjectFile.call(app);
    const replacement = { ...app.store.get('fileInfo'), name: 'B.bin' };
    app.store.set({ fileInfo: replacement });
    app.backend.gen++;
    app.backend.binaryId = 'bin_sha256_' + 'b'.repeat(64);
    app.backend.ensureBinaryId = async () => app.backend.binaryId;
    app.notes.comments.set('4096', 'only B');
    const newProject = app.activeProject = await ws.bind();
    gate.resolve(SHA256_ID);
    await assert.rejects(old, { code: 'HEX_WORKSPACE_STALE' });
    assert.equal(app.activeProject, newProject);
    const current = JSON.parse(await (await App.prototype.exportProjectFile.call(app)).text());
    assert.equal(current.binary.metadata.name, 'B.bin');
    assert.equal(current.user.comments[0].value, 'only B');
  });

  it('REG-IMPORT-LANGUAGE: a foreign file keeps my UI locale but applies project presentation', async () => {
    const app = createMockApp();
    const ws = app.workspace = new ProductWorkspace(app, { storage: createMemoryStorage() });
    await ws.bind();
    const source = ws.snapshot();
    source.analysis.settings = { language: 'en', textSize: 'xl', explain: false };
    await ws.importProject(serializeHexProject(source));
    assert.equal(app.prefs.lang, 'ja');
    assert.equal(app.prefs.textSize, 'xl');
    assert.equal(app.prefs.explain, false);
    assert.equal(ws.snapshot().analysis.settings.language, 'ja');
  });

  it('uses ensureBinaryId() (bin_sha256_...) as primary hash and keeps fnv1a64 as legacyHash', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const ws = new ProductWorkspace(app, { storage });
    const project = await ws.bind();

    assert.equal(resolvePrimaryHash(app.backend), SHA256_ID);
    assert.equal(resolveLegacyHash(app.backend), LEGACY_FNV);
    assert.equal(ws.identity.hash, SHA256_ID);
    assert.equal(ws.identity.legacyHash, LEGACY_FNV);
    assert.equal(project.binary.hash, SHA256_ID);
    assert.equal('legacyHash' in project.binary, false, 'serialized project.binary should only contain hash & metadata');
  });

  it('accepts legacy fnv1a64 .hexproj via sameProjectIdentity and importProject without HEX_WORKSPACE_STALE', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const ws = new ProductWorkspace(app, { storage });
    await ws.bind();

    const legacyProject = createHexProject({
      binary: {
        hash: LEGACY_FNV,
        metadata: { ...ws.identity.metadata },
      },
      userNames: [{ address: 0x1000n, value: 'legacy_fn' }],
    });
    assert.equal(sameProjectIdentity(legacyProject, ws.identity).ok, true);

    const serialized = serializeHexProject(legacyProject);
    const imported = await ws.importProject(serialized);
    assert.equal(imported.user.names.length, 1);
    assert.equal(app.notes.names.get('4096'), 'legacy_fn');
    assert.equal(app.symbols.renames.get('4096'), 'legacy_fn');

    // Re-snapshot upgrades binary.hash to SHA-256
    const upgraded = ws.snapshot();
    assert.equal(upgraded.binary.hash, SHA256_ID);
  });

  it('imports SHA-256 .hexproj cleanly without false stale error', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const ws = new ProductWorkspace(app, { storage });
    await ws.bind();

    const modernProject = createHexProject({
      binary: { hash: SHA256_ID, metadata: { ...ws.identity.metadata } },
      userNames: [{ address: 0x2000n, value: 'sha_fn' }],
    });
    const imported = await ws.importProject(serializeHexProject(modernProject));
    assert.equal(imported.binary.hash, SHA256_ID);
    assert.equal(app.notes.names.get('8192'), 'sha_fn');
  });

  it('rejects malformed patches (missing offset) with HEX_PROJECT_INVALID_PATCH', () => {
    const app = createMockApp({ fileSize: 4096 });
    const badProject = createHexProject({
      binary: binaryIdentity(app),
    });
    badProject.user.patches = [{ before: [0x00], after: [0x01] }];

    assert.throws(
      () => applyWorkspaceProject(app, badProject),
      (err) => err?.code === 'HEX_PROJECT_INVALID_PATCH',
    );
  });

  it('rejects out-of-range patches (both Number and BigInt fileSize) with HEX_PROJECT_PATCH_OUT_OF_RANGE', () => {
    for (const useBigIntSize of [false, true]) {
      const app = createMockApp({ fileSize: 1024, useBigIntSize });
      const project = createHexProject({
        binary: binaryIdentity(app),
        patches: [{ offset: 1020n, before: [1, 2, 3, 4, 5], after: [9, 9, 9, 9, 9] }],
      });

      assert.throws(
        () => applyWorkspaceProject(app, project),
        (err) => err?.code === 'HEX_PROJECT_PATCH_OUT_OF_RANGE',
      );
      assert.equal(app.patches.list().length, 0, 'failed preflight must leave patches untouched');
    }
  });

  // #10290: a failed project seed followed by an empty delta must never
  // re-enable pagehide autosave while the only copy of a memo is on disk.
  for (const scenario of ['retry', 'persistent failure', 'peer', 'initial read failure', 'no delta']) {
    it('preserves the project mirror across an empty delta: ' + scenario, async (t) => {
      const { App } = await import('../js/app.js');
      const app = Object.assign(Object.create(App.prototype), createMockApp(), {
        _isEphemeralMode: () => false, _currentDeltaKey: () => 'backup',
        deltaSession: { load: async () => scenario === 'no delta' ? null : ({ delta: {}, savedCount: 0 }) },
        _applyDeltaRecord() {}, _reportRestoreError() {},
      });
      const storage = createMemoryStorage(), errors = [];
      const ws = app.workspace = new ProductWorkspace(app, { storage, onRestoreError: error => errors.push(error) });
      const key = ws._localKey(binaryIdentity(app));
      const original = serializeHexProject(createHexProject({
        binary: binaryIdentity(app), comments: [{ address: 0x1000n, value: 'project only' }],
      }));
      storage.setItem(key, original);
      let primary = { found: false }, unavailable = true;
      const idb = {
        async loadStore() {
          if (unavailable && scenario === 'initial read failure') throw new Error('read unavailable');
          return primary;
        },
        async seedIfMissing(_id, snapshot) {
          if (unavailable || scenario === 'persistent failure') throw new Error('write unavailable');
          const comments = new Map(snapshot.comments || []);
          if (!comments.size) return { seeded: false, primaryPresent: false, revision: 0, empty: true };
          primary = { found: true, meta: { revision: 1, structs: [] }, entries: { comments } };
          return { seeded: true, primaryPresent: true, revision: 1 };
        },
      };
      const notes = app.notes = new NoteStore('project-notes', [], { idb, storage: null, enableSync: false });
      t.after(() => notes.dispose());
      await notes.hydrateFromIdb();
      await ws.bind();
      assert.equal(ws.autosave({ immediate: true }), false);
      assert.equal(storage.getItem(key), original);
      unavailable = false;
      if (scenario === 'peer') {
        primary = { found: true, meta: { revision: 2, structs: [] }, entries: { comments: new Map([['4096', 'peer']]) } };
      }
      await app.restoreDeltaSession();
      if (scenario === 'persistent failure') {
        assert.equal(notes.canCaptureNotesMirror, false);
        assert.equal(ws.autosave({ immediate: true }), false);
        assert.equal(storage.getItem(key), original);
        assert.equal(notes.hasPendingProjectMirror, true);
      } else {
        const expected = scenario === 'peer' ? 'peer' : 'project only';
        assert.equal(notes.comment(0x1000n), expected);
        assert.equal(notes.hasPendingProjectMirror, false);
        assert.equal(ws.autosave({ immediate: true }), true);
        assert.ok(storage.getItem(key).includes(expected));
      }
      assert.equal(errors.length, 1, 'binding reports the incomplete project restore');
    });
  }

  // #10285: event-only labels saw an empty symbol table while the primary
  // was still being seeded. A superseded restoration must stay silent.
  it('announces restored symbols once, after the active mirror seed is hydrated', async (t) => {
    const previous = globalThis.document;
    globalThis.document = new EventTarget();
    t.after(() => {
      if (previous === undefined) delete globalThis.document;
      else globalThis.document = previous;
    });
    for (const superseded of [false, true]) {
      const app = createMockApp();
      let primary = { found: false };
      const idb = {
        async loadStore() { return primary; },
        async seedIfMissing(_id, snapshot) {
          primary = { found: true, meta: { revision: 1, structs: [] }, entries: { names: new Map(snapshot.names) } };
          return { seeded: true, primaryPresent: true, revision: 1 };
        },
      };
      app.notes = new NoteStore('workspace-seed', [], { idb, storage: null, enableSync: false });
      t.after(() => app.notes.dispose());
      await app.notes.hydrateFromIdb();
      const project = createHexProject({
        binary: binaryIdentity(app), userNames: [{ address: 0x1000n, value: 'restored' }],
      });
      const events = [];
      const onRename = event => events.push([event.detail.bulk, app.symbols.renames.get('4096')]);
      document.addEventListener('hex:symbol-renamed', onRename);
      let active = true;
      const restoring = applyWorkspaceProject(app, project, { automaticNotes: true, automaticGuard: () => active });
      active = !superseded;
      assert.deepEqual(events, [], 'no notification before the primary receipt');
      await restoring;
      document.removeEventListener('hex:symbol-renamed', onRename);
      assert.deepEqual(events, superseded ? [] : [[true, 'restored']]);
    }

    const direct = createMockApp();
    const events = [];
    document.addEventListener('hex:symbol-renamed', () => events.push(direct.symbols.renames.get('4096')));
    const project = createHexProject({
      binary: binaryIdentity(direct), userNames: [{ address: 0x1000n, value: 'imported' }],
    });
    assert.equal(applyWorkspaceProject(direct, project), true);
    assert.deepEqual(events, ['imported'], 'ordinary imports still notify synchronously');
  });

  it('uses symbols.renameMany({ replace: true }) and notes.replaceAll + save({ replace: true })', () => {
    const app = createMockApp({ withRenameMany: true, withReplaceAll: true });
    const project = createHexProject({
      binary: binaryIdentity(app),
      userNames: [
        { address: 0x1000n, value: 'fn_a' },
        { address: 0x1004n, value: 'fn_b' },
      ],
    });
    applyWorkspaceProject(app, project);

    assert.equal(app.symbols.renameCalls, 0, 'must not call per-item rename() when renameMany is available');
    assert.equal(app.symbols.renameManyCalls.length, 1);
    assert.equal(app.symbols.renameManyCalls[0].opts.replace, true);
    assert.equal(app.symbols.renameManyCalls[0].entries.length, 2);
    assert.equal(app.notes.replaceAllCalls.length, 1);
    assert.deepEqual(app.notes.saveCalls.at(-1), { replace: true });
  });

  it('debounces IDB autosave, supports immediate flush, restores from IDB (primary and legacy keys), and notifies on error/success', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const idb = createMockIdb();
    const errors = [];
    let successes = 0;

    const ws = new ProductWorkspace(app, {
      storage,
      autosaveDebounceMs: 40,
      onAutosaveError: (e) => errors.push(e),
      onAutosaveSuccess: () => { successes += 1; },
    });
    ws.setIdb(idb);
    await ws.bind();

    app.notes.names.set('4096', 'debounced_fn');
    assert.equal(ws.autosave(), true);
    assert.equal(ws.autosave(), true);
    assert.equal(idb.saveCalls, 0, 'debounced calls must not write synchronously');

    await ws.flushAutosave();
    assert.equal(idb.saveCalls, 1, 'flushAutosave writes once immediately');
    assert.equal(successes, 1);
    assert.equal(storage.map.size, 0, 'IDB mode must not write project JSON to localStorage');

    // Verify restore from IDB on fresh ProductWorkspace bind()
    const app2 = createMockApp();
    const ws2 = new ProductWorkspace(app2, { storage, idb });
    await ws2.bind();
    assert.equal(app2.notes.names.get('4096'), 'debounced_fn');

    // Verify error notification on IDB failure
    idb.failSaves = true;
    assert.equal(ws.autosave({ immediate: true }), true);
    await ws.flushAutosave();
    assert.equal(errors.length, 1);
    assert.equal(ws.lastAutosaveError?.code, 'QUOTA_EXCEEDED');

    // Verify recovery clears lastAutosaveError
    idb.failSaves = false;
    assert.equal(ws.autosave({ immediate: true }), true);
    await ws.flushAutosave();
    assert.equal(ws.lastAutosaveError, null);
    assert.equal(successes, 2);
  });

  it('restores legacyHash project from localStorage fallback when IDB has no entry', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const idb = createMockIdb();
    const ws = new ProductWorkspace(app, { storage, idb });

    const legacyIdentity = binaryIdentity(app, LEGACY_FNV);
    const legacyKey = ws._localKey(legacyIdentity);
    const legacyProject = createHexProject({
      binary: { hash: LEGACY_FNV, metadata: { ...legacyIdentity.metadata } },
      userNames: [{ address: 0x3000n, value: 'from_legacy_ls' }],
    });
    storage.setItem(legacyKey, serializeHexProject(legacyProject));

    await ws.bind();
    assert.equal(app.notes.names.get('12288'), 'from_legacy_ls');
  });

  it('notifies onAutosaveError and returns false when localStorage fallback fails', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const errors = [];
    const ws = new ProductWorkspace(app, {
      storage,
      onAutosaveError: (e) => errors.push(e),
    });
    await ws.bind();

    storage.failWrites = true;
    assert.equal(ws.autosave(), false);
    assert.equal(errors.length, 1);
    assert.equal(ws.lastAutosaveError?.name, 'QuotaExceededError');
  });
  it('restores legacyHash project from IDB projects store when primary SHA-256 key is absent', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const idb = createMockIdb();
    const ws = new ProductWorkspace(app, { storage, idb });

    const legacyIdentity = binaryIdentity(app, LEGACY_FNV);
    const legacyKey = ws._localKey(legacyIdentity);
    const legacyProject = createHexProject({
      binary: { hash: LEGACY_FNV, metadata: { ...legacyIdentity.metadata } },
      userNames: [{ address: 0x4000n, value: 'from_legacy_idb' }],
    });
    await idb.saveProject(legacyKey, serializeHexProject(legacyProject, { compact: true }));

    assert.equal(storage.map.size, 0);
    await ws.bind();
    assert.equal(app.notes.names.get('16384'), 'from_legacy_idb');
  });

  it('coalesces rapid debounced autosave() calls into a single natural IDB write', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const idb = createMockIdb();
    const ws = new ProductWorkspace(app, { storage, idb, autosaveDebounceMs: 25 });
    await ws.bind();

    app.notes.names.set('4096', 'v1');
    assert.equal(ws.autosave(), true);
    app.notes.names.set('4096', 'v2');
    assert.equal(ws.autosave(), true);
    app.notes.names.set('4096', 'v3');
    assert.equal(ws.autosave(), true);
    assert.equal(idb.saveCalls, 0);

    await new Promise((resolve) => setTimeout(resolve, 65));
    await ws.flushAutosave();
    assert.equal(idb.saveCalls, 1, 'debounced timer should fire once with latest snapshot');
    const saved = [...idb.projects.values()][0];
    assert.match(saved.payload, /"v3"/);
  });

  it('persists previous file on autosave({ immediate: true }) even when invalidate() follows synchronously, and drops stale revision writes', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    const idb = createMockIdb();
    const ws = new ProductWorkspace(app, { storage, idb, autosaveDebounceMs: 30 });
    await ws.bind();

    const prevKey = ws._localKey(ws.identity);
    app.notes.names.set('4096', 'saved_before_switch');
    assert.equal(ws.autosave({ immediate: true }), true);
    ws.invalidate();
    await ws.flushAutosave();

    assert.equal(idb.saveCalls, 1, 'immediate autosave must not be dropped by synchronous invalidate()');
    assert.ok(idb.projects.has(prevKey));
    assert.match(idb.projects.get(prevKey).payload, /saved_before_switch/);

    // Rebind to a new binary and confirm stale expectedRevision is ignored
    const nextSha = 'bin_sha256_' + 'b'.repeat(64);
    app.backend.binaryId = nextSha;
    app.backend.ensureBinaryId = async () => nextSha;
    app.notes.names.set('4096', 'next_file_name');
    await ws.bind();
    const oldRev = ws.bindingRevision;
    ws.invalidate();
    const staleResult = await ws._performIdbAutosave(oldRev);
    assert.equal(staleResult, false, 'stale bindingRevision must abort deferred IDB autosave');
    assert.equal(idb.saveCalls, 1);
  });

  it('rejects duplicate-offset patches and oversized types/vars entries on direct applyWorkspaceProject()', () => {
    const app = createMockApp({ fileSize: 4096 });
    const dupPatchProject = createHexProject({ binary: binaryIdentity(app) });
    dupPatchProject.user.patches = [
      { offset: 16n, before: [0x01, 0x02], after: [0x03, 0x04] },
      { offset: 16n, before: [0x01, 0x02], after: [0x05, 0x06] },
    ];
    assert.throws(
      () => applyWorkspaceProject(app, dupPatchProject),
      (err) => err?.code === 'HEX_PROJECT_INVALID_PATCH',
    );

    const longTypeProject = createHexProject({ binary: binaryIdentity(app) });
    longTypeProject.user.types = [{ key: '0x1000:ret', value: 'T'.repeat(200) }];
    assert.throws(
      () => applyWorkspaceProject(app, longTypeProject),
      (err) => err?.code === 'HEX_PROJECT_TYPE_TOO_LONG',
    );

    const longVarProject = createHexProject({ binary: binaryIdentity(app) });
    longVarProject.user.vars = [{ key: '0x1000:v0', value: 'V'.repeat(300) }];
    assert.throws(
      () => applyWorkspaceProject(app, longVarProject),
      (err) => err?.code === 'HEX_PROJECT_VAR_TOO_LONG',
    );
  });

  it('constructs safely with storage=null when globalThis.localStorage throws SecurityError', () => {
    const app = createMockApp();
    const originalDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        const err = new Error('Access is denied.');
        err.name = 'SecurityError';
        throw err;
      },
    });
    try {
      const ws = new ProductWorkspace(app);
      assert.equal(ws.storage, null);
    } finally {
      if (originalDesc) Object.defineProperty(globalThis, 'localStorage', originalDesc);
      else delete globalThis.localStorage;
    }
  });

  it('flushes pending debounced autosave on file switch/invalidate and does not misattribute stale errors or successes to the next file', async () => {
    const app = createMockApp();
    const storage = createMemoryStorage();
    let releaseFirstSave;
    const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
    const baseIdb = createMockIdb();
    let failFirstSave = false;
    const savedKeys = [];
    const gatedIdb = {
      ...baseIdb,
      async saveProject(key, payload, meta) {
        savedKeys.push(key);
        if (savedKeys.length === 1) {
          await firstSaveGate;
          if (failFirstSave) {
            const err = new Error('File A quota error');
            err.code = 'QUOTA_EXCEEDED';
            throw err;
          }
        }
        return baseIdb.saveProject(key, payload, meta);
      },
      loadProject: (key) => baseIdb.loadProject(key),
      flush: () => baseIdb.flush(),
    };

    const errors = [];
    let successes = 0;
    const ws = new ProductWorkspace(app, {
      storage,
      idb: gatedIdb,
      autosaveDebounceMs: 200,
      onAutosaveError: (e) => errors.push(e),
      onAutosaveSuccess: () => { successes += 1; },
    });
    await ws.bind();
    const keyA = ws._localKey(ws.identity);

    // Schedule debounced autosave for File A, then immediately switch/invalidate before debounce fires.
    app.notes.names.set('4096', 'unsaved_file_a_edit');
    assert.equal(ws.autosave(), true);
    assert.equal(savedKeys.length, 0, 'debounced save not yet executed');

    // File A's flushed save will fail after File B is bound; it must NOT pollute File B.
    failFirstSave = true;
    ws.invalidate();

    // Bind File B.
    const nextSha = 'bin_sha256_' + 'c'.repeat(64);
    app.backend.binaryId = nextSha;
    app.backend.ensureBinaryId = async () => nextSha;
    app.notes.names.clear();
    await ws.bind();

    // Now let File A's flushed IDB write finish with an error.
    releaseFirstSave();
    await ws.flushAutosave();

    assert.equal(savedKeys[0], keyA, 'pending debounced autosave must be flushed for previous file before reset');
    assert.equal(ws.lastAutosaveError, null, 'previous file autosave error must not be attributed to current file');
    assert.equal(errors.length, 0, 'onAutosaveError must not fire for superseded bindingRevision');
    assert.equal(successes, 0, 'onAutosaveSuccess must not fire for superseded bindingRevision');

    // Also verify a pending debounced autosave succeeds and persists File A data on invalidate().
    const app2 = createMockApp();
    const idb2 = createMockIdb();
    const ws2 = new ProductWorkspace(app2, { storage, idb: idb2, autosaveDebounceMs: 200 });
    await ws2.bind();
    const keyA2 = ws2._localKey(ws2.identity);
    app2.notes.names.set('4096', 'flushed_on_switch');
    assert.equal(ws2.autosave(), true);
    ws2.invalidate();
    await ws2.flushAutosave();
    assert.ok(idb2.projects.has(keyA2), 'debounced autosave must be persisted to IDB when invalidate() runs');
    assert.match(idb2.projects.get(keyA2).payload, /flushed_on_switch/);
  });

  it('rejects empty/mismatched patches with same non-zero length message and malformed session binaryId before mutation', () => {
    const app = createMockApp({ fileSize: 4096 });
    app.notes.names.set('4096', 'keep_me');

    const emptyPatchProject = createHexProject({ binary: binaryIdentity(app) });
    emptyPatchProject.user.patches = [{ offset: 0n, before: [], after: [] }];
    assert.throws(
      () => applyWorkspaceProject(app, emptyPatchProject),
      (err) => err?.code === 'HEX_PROJECT_INVALID_PATCH' && /same non-zero length/.test(err.message),
    );
    assert.equal(app.notes.names.get('4096'), 'keep_me');

    app.aiRuntime = { sessionStore: { sessions: new Map(), register() {} } };
    for (const badId of [{}, [], 123, '   ']) {
      const badSessionProject = createHexProject({ binary: binaryIdentity(app) });
      badSessionProject.findings.investigationSessions = [{ id: 'sess-bad', binaryId: badId, turns: [] }];
      assert.throws(
        () => applyWorkspaceProject(app, badSessionProject),
        (err) => err?.code === 'HEX_PROJECT_INVALID' && /binaryId/.test(err.message) && /must be/.test(err.message),
      );
      assert.equal(app.notes.names.get('4096'), 'keep_me');
    }
  });
});


it('REG-VAR-ROLLBACK: a failed import restores legacy variable aliases verbatim in memory and storage', async () => {
  const { NoteStore } = await import('../js/names.js');
  const app = createMockApp();
  const storage = createMemoryStorage();
  const notes = app.notes = new NoteStore('rollback-vars', [], {storage, enableSync:false});
  notes.vars.set('4096:a1', 'delete');
  assert.equal(notes.save({replace:true}), true);
  const save = notes.save.bind(notes);
  let attempts = 0;
  notes.save = options => ++attempts === 1 ? false : save(options);
  const project = createHexProject({binary:binaryIdentity(app)});
  project.user.vars = [{key:'4096:a1',value:'fixed'}];
  assert.throws(() => applyWorkspaceProject(app,project), /notes-save-failed/);
  assert.equal(attempts,2);
  assert.equal(notes.varName(4096n,'a1'), 'delete');
  assert.equal(new NoteStore('rollback-vars', [], {storage, enableSync:false}).varName(4096n,'a1'), 'delete');
});

// REG-ORDINARY-IMPORT-EPOCH: delayed portable import must not replace a newer ordinary memo.
it('REG-ORDINARY-IMPORT-EPOCH rejects superseded imports and preserves an intervening ordinary memo', async () => {
  const app = createMockApp(), storage = createMemoryStorage();
  app.notes = new NoteStore('ordinary-import-epoch', [], {storage, enableSync:false});
  const ws = new ProductWorkspace(app, {storage});
  await ws.bind();
  app.notes.setComment(7n, 'prior');
  const raw = value => serializeHexProject(createHexProject({binaryHash:SHA256_ID,
    binaryMetadata:ws.identity.metadata,comments:[{address:'7',value}]}));
  const delayed = value => {
    const blob = new Blob([raw(value)]);
    const orig=blob.arrayBuffer.bind(blob);
    let release, entered;
    const started = new Promise(r=>{entered=r;});
    blob.arrayBuffer=()=>new Promise(r=>{release=async()=>r(await orig());entered();});
    return {blob, started, release:()=>release()};
  };
  try {
    const first=delayed('older import'), pending=ws.importProject(first.blob);
    await first.started;
    await ws.importProject(raw('newest import'));
    await first.release();
    await assert.rejects(pending, {code:'HEX_PROJECT_EDIT_CHANGED'});
    assert.equal(app.notes.comment(7n),'newest import');
    const second=delayed('outdated import'), pending2=ws.importProject(second.blob);
    await second.started;
    app.notes.setComment(7n,'intervening ordinary memo');
    await second.release();
    await assert.rejects(pending2, {code:'HEX_PROJECT_EDIT_CHANGED'});
    assert.equal(app.notes.comment(7n),'intervening ordinary memo');
  } finally { app.notes.dispose(); }
});

it('REG-ORDINARY-BACKUP-READ keeps an unread project mirror and rejects incomplete explicit backup until rebind', async () => {
  const app = createMockApp(), idb = createMockIdb();
  const ws = new ProductWorkspace(app,{idb,storage:createMemoryStorage()});
  await ws.bind();
  app.notes.comments.set('7','prior memo');
  assert.equal(ws.autosave({immediate:true}), true);
  assert.equal(await ws.flushAutosave(),true);
  const [key,old] = [...idb.projects.entries()][0];
  const load=idb.loadProject.bind(idb);
  let fail=true;
  idb.loadProject=async k=>{if(fail&&k===key){fail=false;throw new Error('one unread mirror');}return load(k);};
  await ws.bind();
  assert.throws(()=>ws.exportProject(),{code:'HEX_PROJECT_BACKUP_INCOMPLETE'});
  app.notes.comments.set('8','unrelated memo');
  assert.equal(ws.autosave({immediate:true}),false);
  assert.equal(idb.projects.get(key).payload,old.payload);
  await ws.bind();
  assert.doesNotThrow(()=>ws.exportProject());
  assert.equal(ws.autosave({immediate:true}),true);
  assert.equal(await ws.flushAutosave(),true);
});

it('REG-ORDINARY-BACKUP-READ rejects explicit backup while primary can not be captured', async () => {
  const app=createMockApp(), storage=createMemoryStorage();
  app.notes.canCaptureNotesMirror=false;
  const ws=new ProductWorkspace(app,{storage});
  await ws.bind();
  assert.throws(()=>ws.exportProject(),{code:'HEX_PROJECT_BACKUP_INCOMPLETE'});
  app.notes.canCaptureNotesMirror=true;
  assert.doesNotThrow(()=>ws.exportProject());
});

it('REG-IMPORT-SAVE-RECEIPT does not confuse an old autosave with a pending or rejected import', async()=>{
  for(const primaryOK of [false,true]){
    const app=createMockApp(), idb=createMockIdb(),ws=new ProductWorkspace(app,{idb,storage:createMemoryStorage()});
    await ws.bind();
    app.notes.comments.set('7','old memo');
    assert.equal(ws.autosave({immediate:true}),true);
    assert.equal(await ws.flushAutosave(),true);
    const [key,prior]=[...idb.projects.entries()][0];
    let release;
    app.notes.confirmPrimarySave=()=>new Promise(r=>{release=r;});
    const input=serializeHexProject(createHexProject({binaryHash:SHA256_ID,binaryMetadata:ws.identity.metadata,comments:[{address:'7',value:'replacement memo'}]}));
    const project=await ws.importProject(input);
    assert.equal(idb.projects.get(key).payload,prior.payload);
    let settled=false;
    const receipt=ws.flushAutosave().then(ok=>{settled=true;return ok;});
    await Promise.resolve();
    assert.equal(settled,false);
    release(primaryOK);
    assert.equal(await receipt,primaryOK);
    assert.equal(await ws.confirmImportedProjectSave(project),primaryOK);
    assert.match(idb.projects.get(key).payload,primaryOK?/replacement memo/:/old memo/);
  }
});

// REG-IMPORT-RECEIPT-REPEAT: once a rejected import settles, a subsequent
// ordinary flush cannot reuse the previous successful mirror receipt.
it('REG-IMPORT-RECEIPT-REPEAT retains rejection until a separate save/reset/rebind owns the receipt',async()=>{
  for(const operation of ['immediate','debounced','reset','rebind','failed-rebind']){
    const app=createMockApp(),idb=createMockIdb(),ws=new ProductWorkspace(app,{idb,storage:createMemoryStorage()});
    await ws.bind();app.notes.comments.set('7','previous ordinary memo');
    assert.equal(ws.autosave({immediate:true}),true);assert.equal(await ws.flushAutosave(),true);
    const [key,prior]=[...idb.projects.entries()][0];let release;
    app.notes.confirmPrimarySave=()=>new Promise(r=>{release=r;});
    const input=serializeHexProject(createHexProject({binary:binaryIdentity(app),comments:[{address:'7',value:'rejected imported memo'}]}));
    const project=await ws.importProject(input),pending=ws.flushAutosave();release(false);
    assert.equal(await pending,false);assert.equal(await ws.confirmImportedProjectSave(project),false);
    assert.equal(await ws.flushAutosave(),false,'settled rejection must not reuse previous success');
    assert.equal(await ws.flushAutosave(),false);assert.equal(idb.projects.get(key).payload,prior.payload);
    app.notes.confirmPrimarySave=async()=>true;
    if(operation==='immediate'||operation==='debounced'){
      app.notes.comments.set('7','separate ordinary memo');
      assert.equal(ws.autosave({immediate:operation==='immediate'}),true);
      assert.equal(await ws.flushAutosave(),true);
      assert.match(idb.projects.get(key).payload,/separate ordinary memo/);
    }else if(operation==='reset'){
      app.notes.comments.clear();assert.equal(await ws.persistReset(true),true);
      assert.equal(await ws.flushAutosave(),true);assert.doesNotMatch(idb.projects.get(key).payload,/ordinary memo/);
    }else if(operation==='rebind'){
      await ws.bind();assert.equal(app.notes.comments.get('7'),'previous ordinary memo');
      assert.equal(await ws.flushAutosave(),true);
    }else{
      idb.loadProject=async()=>{throw Error('one unread ordinary mirror');};
      await ws.bind();assert.equal(await ws.flushAutosave(),false);
      assert.equal(idb.projects.get(key).payload,prior.payload);
    }
    assert.equal(await ws.confirmImportedProjectSave(project),false,'a separate operation cannot certify rejected import');
  }
});

it('REG-IMPORT-RECEIPT-REPEAT cancels a pre-import debounce, but allows a newer in-flight independent save',async()=>{
  for(const newer of ['none','immediate','debounced']){
    const app=createMockApp(),idb=createMockIdb(),ws=new ProductWorkspace(app,{idb,storage:createMemoryStorage()});
    await ws.bind();app.notes.comments.set('7','previous ordinary memo');
    assert.equal(ws.autosave({immediate:true}),true);assert.equal(await ws.flushAutosave(),true);
    const [key,prior]=[...idb.projects.entries()][0];
    assert.equal(ws.autosave(),true);assert.notEqual(ws._autosaveTimer,null);
    let release;app.notes.confirmPrimarySave=()=>new Promise(r=>{release=r;});
    const input=serializeHexProject(createHexProject({binary:binaryIdentity(app),comments:[{address:'7',value:'rejected imported memo'}]}));
    const project=await ws.importProject(input);assert.equal(ws._autosaveTimer,null);
    if(newer!=='none'){
      app.notes.comments.set('7','newer ordinary memo');assert.equal(ws.autosave({immediate:newer==='immediate'}),true);
    }
    const flush=ws.flushAutosave();release(false);
    assert.equal(await flush,newer!=='none');assert.equal(await ws.confirmImportedProjectSave(project),false);
    if(newer==='none'){assert.equal(await ws.flushAutosave(),false);assert.equal(idb.projects.get(key).payload,prior.payload);}
    else assert.match(idb.projects.get(key).payload,/newer ordinary memo/);
  }
});

it('REG-IMPORT-RECEIPT-REPEAT waits for a replacing import rather than an old successful queue',async()=>{
  const app=createMockApp(),idb=createMockIdb(),ws=new ProductWorkspace(app,{idb,storage:createMemoryStorage()});
  await ws.bind();app.notes.comments.set('7','previous ordinary memo');
  assert.equal(ws.autosave({immediate:true}),true);assert.equal(await ws.flushAutosave(),true);
  const [key,prior]=[...idb.projects.entries()][0],releases=[];
  app.notes.confirmPrimarySave=()=>new Promise(r=>releases.push(r));
  const input=value=>serializeHexProject(createHexProject({binary:binaryIdentity(app),comments:[{address:'7',value}]}));
  const first=await ws.importProject(input('first replacement'));let settled=false;
  const flush=ws.flushAutosave().then(ok=>{settled=true;return ok;});
  const second=await ws.importProject(input('second replacement'));releases[0](false);
  await new Promise(r=>setImmediate(r));assert.equal(settled,false);
  releases[1](false);assert.equal(await flush,false);assert.equal(await ws.flushAutosave(),false);
  assert.equal(await ws.confirmImportedProjectSave(first),false);assert.equal(await ws.confirmImportedProjectSave(second),false);
  assert.equal(idb.projects.get(key).payload,prior.payload);
});

it('REG-ORDINARY-IMPORT-EPOCH preserves peer memo edits received while portable input is delayed',async()=>{
  for(const mode of ['none','duplicate','same','different','delete']){
    const app=createMockApp(),storage=createMemoryStorage();
    Object.defineProperty(storage,'length',{get:()=>storage.map.size});
    storage.key=i=>[...storage.map.keys()][i]??null;
    const owner='ordinary-import-peer-'+mode;
    app.notes=new NoteStore(owner,[],{storage,enableSync:false});
    const ws=new ProductWorkspace(app,{storage});
    await ws.bind();
    assert.equal(app.notes.setComment(7n,'prior memo'),true);
    const peer=new NoteStore(owner,[],{storage,enableSync:false});
    let fresh;
    try{
      const raw=serializeHexProject(createHexProject({binary:binaryIdentity(app),
        comments:[{address:7n,value:'imported memo'}]}),{compact:true});
      const blob=new Blob([raw]),read=blob.arrayBuffer.bind(blob);
      let release,entered;
      const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
      blob.arrayBuffer=async()=>{entered();await gate;return read();};
      const pending=ws.importProject(blob);
      await started;
      if(mode==='duplicate'){
        // A repeat of the already-visible stored memo must not cancel an import.
        for(const [key,newValue] of storage.map)app.notes._handleStorageEvent({key,newValue,oldValue:newValue});
        assert.equal(app.notes.comment(7n),'prior memo');
      }else if(mode!=='none'){
        const previous=new Map(storage.map),addr=mode==='different'?8n:7n;
        assert.equal(peer.setComment(addr,mode==='delete'?'':'new peer memo'),true);
        for(const [key,newValue] of storage.map)if(previous.get(key)!==newValue)
          app.notes._handleStorageEvent({key,newValue,oldValue:previous.get(key)??null});
        assert.equal(app.notes.comment(addr),mode==='delete'?null:'new peer memo');
      }
      release();
      const conflict=!['none','duplicate'].includes(mode);
      if(conflict)await assert.rejects(pending,{code:'HEX_PROJECT_EDIT_CHANGED'});
      else assert.equal(await ws.confirmImportedProjectSave(await pending),true);
      fresh=new NoteStore(owner,[],{storage,enableSync:false});
      assert.equal(fresh.comment(7n),mode==='same'?'new peer memo':mode==='different'?'prior memo':mode==='delete'?null:'imported memo');
      assert.equal(fresh.comment(8n),mode==='different'?'new peer memo':null);
    }finally{app.notes.dispose();peer.dispose();fresh?.dispose();}
  }
});

// REG-ORDINARY-REMOTE-EDIT-EPOCH: ordinary point notifications use the
// common entry projection. A synthetic display label exercises that generic
// path without loading any analysis-derived metadata or another store kind.
it('REG-ORDINARY-REMOTE-EDIT-EPOCH delayed import observes generic actual changes, not equal duplicates',async()=>{
  for(const changed of [false,true]){
    const app=createMockApp(),storage=createMemoryStorage();
    Object.defineProperty(storage,'length',{get:()=>storage.map.size});storage.key=i=>[...storage.map.keys()][i]??null;
    const owner='ordinary-label-adapter-'+changed;
    const notes=app.notes=new NoteStore(owner,[],{storage,enableSync:false});
    const labels=new Map([['display','original label']]),mapFor=notes._mapForDelta.bind(notes);
    notes._mapForDelta=kind=>kind==='ordinary-display-label'?labels:mapFor(kind);
    const ws=new ProductWorkspace(app,{storage});
    try{
      await ws.bind();assert.equal(notes.setComment(7n,'prior ordinary memo'),true);
      const raw=serializeHexProject(createHexProject({binary:binaryIdentity(app),comments:[{address:7n,value:'replacement ordinary memo'}]}));
      const blob=new Blob([raw]),read=blob.arrayBuffer.bind(blob);let entered,release;
      const started=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
      blob.arrayBuffer=async()=>{entered();await gate;return read();};
      const pending=ws.importProject(blob);await started;
      const revision=notes.remoteVisibleRevision,localRevision=notes._revCounter;
      const key=notes._deltaKey('ordinary-display-label','display'),value=changed?'new label':'original label';
      const notice=JSON.stringify({kind:'ordinary-display-label',key:'display',generation:notes._snapshotGeneration,deleted:false,value});
      storage.setItem(key,notice);notes._handleStorageEvent({key,newValue:notice,oldValue:null});
      // Remove the synthetic adapter record before ordinary portable save;
      // the real generic event already applied the in-memory display label.
      storage.removeItem(key);assert.equal(labels.get('display'),value);assert.equal(notes._revCounter,localRevision);
      release();
      if(changed){
        await assert.rejects(pending,{code:'HEX_PROJECT_EDIT_CHANGED'});assert.equal(notes.comment(7n),'prior ordinary memo');
        assert.ok(notes.remoteVisibleRevision>revision);
      }else{
        await pending;assert.equal(notes.comment(7n),'replacement ordinary memo');assert.equal(notes.remoteVisibleRevision,revision);
      }
    }finally{notes.dispose();}
  }
});

it('REG-ORDINARY-REMOTE-EDIT-EPOCH actual ordinary storage notices change token only with visible memo content',async()=>{
  const storage=createMemoryStorage();Object.defineProperty(storage,'length',{get:()=>storage.map.size});storage.key=i=>[...storage.map.keys()][i]??null;
  const owner='ordinary-remote-epoch',a=new NoteStore(owner,[],{storage,enableSync:false});
  assert.equal(a.setComment(7n,'old ordinary memo'),true);
  const b=new NoteStore(owner,[],{storage,enableSync:false});
  try{
    const oldRevision=a.remoteVisibleRevision,localRevision=a._revCounter;
    assert.equal(b.setComment(7n,'new ordinary memo'),true);
    const key=b._deltaKey('comments','7'),raw=storage.getItem(key);
    a._handleStorageEvent({key,newValue:raw,oldValue:null});
    const changed=a.remoteVisibleRevision;assert.ok(changed>oldRevision);assert.equal(a.comment(7n),'new ordinary memo');
    a._handleStorageEvent({key,newValue:raw,oldValue:raw});assert.equal(a.remoteVisibleRevision,changed);
    a._handleBroadcastMessage({tabId:'ordinary-peer',storeId:owner,op:'delta',kind:'comments',key:'7',value:'new ordinary memo',generation:a._snapshotGeneration});
    assert.equal(a.remoteVisibleRevision,changed);assert.equal(a._revCounter,localRevision);
    assert.equal(b.clear({durable:true}),true);
    const base='hex.notes.'+owner,tombstone=storage.getItem(base);a._handleStorageEvent({key:base,newValue:tombstone});
    const cleared=a.remoteVisibleRevision;assert.ok(cleared>changed);assert.equal(a.comment(7n),null);
    a._handleStorageEvent({key:base,newValue:tombstone});assert.equal(a.remoteVisibleRevision,cleared);
  }finally{a.dispose();b.dispose();}
});

it('REG-ORDINARY-REMOTE-EDIT-EPOCH repeated equal ordinary hydration is not a new visible update',async()=>{
  let value='ordinary primary memo',revision=1;
  const idb={loadStore:async()=>({found:true,meta:{revision,generation:'ordinary-primary'},entries:{comments:new Map(value==null?[]:[['7',value]])},tombstones:new Map()})};
  const notes=new NoteStore('ordinary hydration epoch',[],{idb,storage:null,enableSync:false});
  try{
    await notes.hydrateFromIdb({migrate:false});const first=notes.remoteVisibleRevision;assert.ok(first>0);
    await notes.hydrateFromIdb({migrate:false});assert.equal(notes.remoteVisibleRevision,first);
    revision++;await notes.hydrateFromIdb({migrate:false});assert.equal(notes.remoteVisibleRevision,first);
    value='peer changed ordinary memo';revision++;await notes.hydrateFromIdb({migrate:false});
    const changed=notes.remoteVisibleRevision;assert.ok(changed>first);assert.equal(notes.comment(7n),value);
    value=null;revision++;await notes.hydrateFromIdb({migrate:false});const deleted=notes.remoteVisibleRevision;
    assert.ok(deleted>changed);assert.equal(notes.comment(7n),null);
    await notes.hydrateFromIdb({migrate:false});assert.equal(notes.remoteVisibleRevision,deleted);
  }finally{notes.dispose();}
});

// REG-EXPORT-FIRST-EDIT: the first IndexedDB write is also the transition
// from a confirmed empty primary to an authoritative note snapshot.
for (const outcome of ['commit', 'failure', 'successor edit', 'rebind', 'replace notes']) {
  it('REG-EXPORT-FIRST-EDIT: immediate project export during first memo ' + outcome, async t => {
    const { App } = await import('../js/app.js');
    const app = createMockApp(), gate = Promise.withResolvers();
    const idb = { loadStore: async () => ({ found: false }), putDelta: () => gate.promise };
    const original = app.notes;
    const notes = app.notes = new NoteStore('export-first', [], { idb, storage: null, enableSync: false });
    t.after(() => notes.dispose());
    await notes.hydrateFromIdb({ migrate: false });
    const ws = app.workspace = new ProductWorkspace(app, { storage: createMemoryStorage() });
    await ws.bind();
    notes.setComment(4096n, 'first edit');
    assert.throws(() => ws.exportProject(), { code: 'HEX_PROJECT_BACKUP_INCOMPLETE' });
    const pending = App.prototype.exportProjectFile.call(app);
    const check = outcome === 'commit'
      ? pending.then(async file => assert.equal(JSON.parse(await file.text()).user.comments[0].value, 'first edit'))
      : assert.rejects(pending, { code: ['failure', 'successor edit'].includes(outcome) ? 'HEX_PROJECT_BACKUP_INCOMPLETE' : 'HEX_WORKSPACE_STALE' });
    if (outcome === 'successor edit') notes.setComment(4097n, 'second edit');
    if (outcome === 'rebind') await ws.bind();
    if (outcome === 'replace notes') app.notes = original;
    if (outcome === 'failure') gate.reject(new Error('write rejected'));
    else gate.resolve({ revision: 1 });
    await check;
  });
}
