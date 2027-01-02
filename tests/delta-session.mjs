import assert from 'node:assert/strict';
import {
  BookmarkStore,
  DeltaSessionStore,
  DELTA_SESSION_FORMAT,
  DELTA_SESSION_VERSION,
  MAX_BOOKMARKS,
  MAX_DELTA_ENTRY_BYTES,
  makeDeltaKey,
  countDeltaItems,
  serializeDeltaJson,
  parseDeltaJson,
} from '../js/cache/delta-session.js';
import { NoteStore } from '../js/names.js';

/* ── Mock Storage Helpers ────────────────────────────────────── */

function createMemoryLocalStorage({ quotaBytes = Infinity } = {}) {
  const map = new Map();
  const byteSize = () => {
    let total = 0;
    for (const [k, v] of map) total += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
    return total;
  };
  return {
    get length() { return map.size; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    getItem(k) { return map.has(String(k)) ? map.get(String(k)) : null; },
    setItem(k, v) {
      const key = String(k);
      const val = String(v);
      const prev = map.has(key) ? Buffer.byteLength(key, 'utf8') + Buffer.byteLength(map.get(key), 'utf8') : 0;
      const next = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(val, 'utf8');
      if (byteSize() - prev + next > quotaBytes) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(key, val);
    },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
    _map: map,
  };
}

function createMockIndexedDB() {
  const stores = new Map(); // storeName -> { keyPath, indexes: Map, data: Map }
  const clone = (val) => (val === undefined ? undefined : JSON.parse(JSON.stringify(val)));

  const makeReq = (fn) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: {
      contains(name) { return stores.has(name); },
    },
    createObjectStore(name, opts = {}) {
      const meta = { keyPath: opts.keyPath || null, indexes: new Map(), data: new Map() };
      stores.set(name, meta);
      return {
        createIndex(idxName, keyPath, idxOpts) {
          meta.indexes.set(idxName, { keyPath, opts: idxOpts });
        },
      };
    },
    transaction(storeNames, _mode) {
      const tx = { oncomplete: null, onabort: null, onerror: null, error: null };
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      for (const n of names) {
        if (!stores.has(n)) throw new Error(`missing-store:${n}`);
      }
      let scheduled = false;
      const scheduleComplete = () => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => { tx.oncomplete?.(); }, 0);
      };
      scheduleComplete();
      tx.objectStore = (name) => {
        const meta = stores.get(name);
        return {
          put(value) {
            const key = meta.keyPath ? value[meta.keyPath] : undefined;
            return makeReq(() => {
              meta.data.set(String(key), clone(value));
              return key;
            });
          },
          get(key) {
            return makeReq(() => clone(meta.data.get(String(key))));
          },
          getAll() {
            return makeReq(() => Array.from(meta.data.values(), clone));
          },
          delete(key) {
            return makeReq(() => {
              meta.data.delete(String(key));
              return undefined;
            });
          },
          clear() {
            return makeReq(() => {
              meta.data.clear();
              return undefined;
            });
          },
        };
      };
      return tx;
    },
    close() {},
  };

  return {
    _stores: stores,
    open(_name, _version) {
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        if (stores.size === 0) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

/* ── 1. BookmarkStore Tests ──────────────────────────────────── */
{
  const events = [];
  const onChangeEvents = [];
  const bm = new BookmarkStore({ onChange: (e) => onChangeEvents.push(e) });
  const unsub = bm.subscribe((e) => events.push(e));

  // BigInt addresses > 2^53 must not collide!
  const hiA = 0x1000000000000101n; // > 2^53
  const hiB = 0x1000000000000102n; // > 2^53, distinct only in low bit

  assert.equal(bm.count, 0);
  assert.equal(bm.toggle(hiA, { name: 'fn_high_a', note: 'entry', tag: 'crypto' }), true);
  assert.equal(bm.toggle(hiB, { name: 'fn_high_b' }), true);
  assert.equal(bm.count, 2);
  assert.equal(bm.has(hiA), true);
  assert.equal(bm.has(hiB), true);
  assert.equal(bm.has(hiA.toString()), true);
  assert.equal(bm.get(hiA).addr, hiA);
  assert.equal(bm.get(hiB).addr, hiB);
  assert.equal(bm.get(hiA).name, 'fn_high_a');
  assert.equal(bm.get(hiA).note, 'entry');
  assert.equal(bm.get(hiA).tag, 'crypto');

  // setNote updates existing and creates missing
  const updated = bm.setNote(hiA, { note: 'updated note', tag: 'auth' });
  assert.equal(updated.note, 'updated note');
  assert.equal(updated.tag, 'auth');
  assert.equal(bm.get(hiA).note, 'updated note');

  const hiC = 0x2000000000000005n;
  bm.setNote(hiC, { note: 'auto-created', tag: 'net' });
  assert.equal(bm.has(hiC), true);
  assert.equal(bm.count, 3);

  // toggle removes existing
  assert.equal(bm.toggle(hiB), false);
  assert.equal(bm.has(hiB), false);
  assert.equal(bm.count, 2);

  // remove
  assert.equal(bm.remove(hiC), true);
  assert.equal(bm.remove(hiC), false);
  assert.equal(bm.count, 1);

  // list() & restore()
  const exported = bm.list();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].addr, hiA);

  bm.clear();
  assert.equal(bm.count, 0);
  bm.restore(exported);
  assert.equal(bm.count, 1);
  assert.equal(bm.get(hiA).note, 'updated note');

  // subscribers & onChange fired
  assert.ok(events.length >= 6);
  assert.equal(onChangeEvents.length, events.length);
  unsub();
  const prevLen = events.length;
  bm.toggle(0x1000n);
  assert.equal(events.length, prevLen, 'unsubscribed listener must not fire');

  // 500-entry cap enforcement
  const capped = new BookmarkStore();
  for (let i = 0; i < MAX_BOOKMARKS + 25; i++) {
    capped.toggle(BigInt(0x1000 + i * 4), { name: `fn_${i}` });
  }
  assert.equal(capped.count, MAX_BOOKMARKS);
  assert.equal(capped.has(0x1000n), false, 'oldest bookmark should be evicted past 500 cap');
  assert.equal(capped.has(BigInt(0x1000 + (MAX_BOOKMARKS + 24) * 4)), true);
}

/* ── 2. makeDeltaKey & countDeltaItems ───────────────────────── */
{
  const k1 = makeDeltaKey({ sha256: 'AABBCCDD', sliceIndex: 0, architecture: 'arm64' });
  const k2 = makeDeltaKey({ sha256: 'aabbccdd', sliceIndex: 0, architecture: 'ARM64' });
  const k3 = makeDeltaKey({ sha256: 'aabbccdd', sliceIndex: 1, architecture: 'x86_64' });
  assert.equal(k1, k2, 'makeDeltaKey must normalize case');
  assert.notEqual(k1, k3, 'different slices must produce distinct deltaKeys');
  assert.equal(makeDeltaKey({}), null);

  const count = countDeltaItems({
    names: { '4096': 'main', '4100': 'helper' },
    comments: { '4096': 'entry' },
    vars: { '4096:v0': 'hp' },
    types: { '4096:ret': 'int' },
    structs: [{ name: 'Player', fields: [] }],
    bookmarks: [{ addr: 4096n }],
    patches: [{ offset: 16n, before: [0], after: [1] }],
    projectAnnotations: [{ id: 'a1' }],
  });
  assert.equal(count, 9);
}

/* ── 3. serializeDeltaJson / parseDeltaJson & Zero-Bloat ─────── */
{
  const bigAddr1 = 0x1000000000000123n; // > 2^53
  const bigAddr2 = 0x1000000000000125n; // > 2^53
  const payloadWithBloat = {
    format: DELTA_SESSION_FORMAT,
    version: DELTA_SESSION_VERSION,
    fingerprint: {
      sha256: 'deadbeef0123456789abcdef',
      name: 'GameApp',
      size: 12345678,
      format: 'macho',
      sliceIndex: 0,
      uuid: 'UUID-1',
      architecture: 'arm64',
    },
    updatedAt: 1700000000000,
    // Banned bloat fields that MUST be stripped:
    rawBytes: new Uint8Array([1, 2, 3, 4]),
    blob: { size: 9999999 },
    symbols: { funcs: [1, 2, 3] },
    programScan: { calls: [] },
    stringIndex: [{ text: 'secret' }],
    autoReport: { confirmed: [] },
    delta: {
      names: { [bigAddr1.toString()]: 'Player::takeDamage' },
      comments: { [bigAddr2.toString()]: 'checks shield' },
      vars: { [`${bigAddr1}:x0`]: 'self' },
      types: { [`${bigAddr1}:ret`]: 'void' },
      structs: [{ name: 'Player', size: 64 }],
      bookmarks: [{ addr: bigAddr1, name: 'Player::takeDamage', note: 'important', tag: 'combat', createdAt: 1700000000000 }],
      patches: [{ offset: bigAddr2, before: [0x1f, 0x20, 0x03, 0xd5], after: [0xc0, 0x03, 0x5f, 0xd6], addr: bigAddr2, label: 'ret', reason: 'bypass' }],
      projectAnnotations: [{ id: 'ann-1', text: 'verified' }],
    },
    resume: {
      lastAddress: bigAddr1,
      lastFunction: bigAddr1,
      lastRegionId: '__text',
      displayMode: 'asm',
      routePath: '/code',
      history: [{ key: '__text:1:asm', regionId: '__text', addr: bigAddr2, mode: 'asm', label: 'shield' }],
      historyIndex: 0,
      lastGoal: { text: 'find damage' },
    },
  };

  const json = serializeDeltaJson(payloadWithBloat);
  const rawObj = JSON.parse(json);

  // Zero-bloat assertion
  assert.equal('rawBytes' in rawObj, false);
  assert.equal('blob' in rawObj, false);
  assert.equal('symbols' in rawObj, false);
  assert.equal('programScan' in rawObj, false);
  assert.equal('stringIndex' in rawObj, false);
  assert.equal('autoReport' in rawObj, false);
  assert.deepEqual(
    Object.keys(rawObj).sort(),
    ['delta', 'fingerprint', 'format', 'resume', 'savedCount', 'updatedAt', 'version'],
  );

  // Exact decimal string serialization in JSON
  assert.equal(rawObj.resume.lastAddress, bigAddr1.toString());
  assert.equal(rawObj.delta.bookmarks[0].addr, bigAddr1.toString());
  assert.equal(rawObj.delta.patches[0].offset, bigAddr2.toString());

  // parseDeltaJson matching hash
  const parsedOk = parseDeltaJson(json, 'DEADBEEF0123456789ABCDEF');
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.hashMismatch, false);
  assert.equal(parsedOk.error, null);
  assert.equal(parsedOk.record.resume.lastAddress, bigAddr1);
  // REG-DEVICE-RAW: only explicit, supported decoder choices survive import.
  for (const rawArchitecture of ['arm64', 'x86_64', 'riscv64', 'unknown', 'mips', ['arm64']]) {
    const record = { ...payloadWithBloat, resume: { ...payloadWithBloat.resume, rawArchitecture } };
    const roundTrip = parseDeltaJson(serializeDeltaJson(record));
    assert.equal(roundTrip.ok, true);
    assert.equal(roundTrip.record.resume.rawArchitecture,
      ['unknown', 'arm64', 'x86_64', 'riscv64'].includes(rawArchitecture) ? rawArchitecture : undefined);
  }
  assert.equal(parsedOk.record.delta.bookmarks[0].addr, bigAddr1);
  assert.equal(parsedOk.record.delta.patches[0].offset, bigAddr2);
  assert.equal(parsedOk.record.resume.history[0].addr, bigAddr2);
  assert.equal(parsedOk.record.savedCount, 8);

  // parseDeltaJson hashMismatch detection
  const parsedMismatch = parseDeltaJson(json, '000000000000000000000000');
  assert.equal(parsedMismatch.ok, true);
  assert.equal(parsedMismatch.hashMismatch, true);

  // parseDeltaJson invalid inputs
  assert.equal(parseDeltaJson('{bad json').ok, false);
  assert.equal(parseDeltaJson(JSON.stringify({ format: 'wrong', version: 1, delta: {} })).ok, false);
  assert.equal(parseDeltaJson(JSON.stringify({ format: DELTA_SESSION_FORMAT, version: 99, delta: {} })).ok, false);
  assert.equal(parseDeltaJson('x'.repeat(MAX_DELTA_ENTRY_BYTES + 10)).ok, false);
}

// REG-DELTA-ANNOTATION-LENGTH: preserve accepted UTF-16 lengths, including
// a surrogate pair straddling the old 500-unit cutoff, across all transports.
{
  const ending = '終🙂';
  const comments = Object.fromEntries([499, 500, 501, 600, 2000].map(length =>
    [String(length), '日'.repeat(length - ending.length) + ending]));
  const fields = {
    comments,
    names: { 4096: 'N'.repeat(253) + ending },
    vars: { '4096:v0': 'V'.repeat(253) + ending },
    types: { '4096:ret': 'T'.repeat(125) + ending },
  };
  const record = { delta: fields };
  const check = (delta) => {
    for (const key of Object.keys(fields)) assert.deepEqual(delta[key], fields[key]);
  };
  const json = serializeDeltaJson(record);
  check(parseDeltaJson(json).record.delta);
  for (const indexedDB of [null, createMockIndexedDB()]) {
    const store = new DeltaSessionStore({ indexedDB, localStorage: createMemoryLocalStorage() });
    assert.equal(await store.save('length', record), true);
    check((await store.load('length')).delta);
    for (const [field, entries] of Object.entries(fields)) {
      const [key, value] = Object.entries(entries).at(-1);
      const invalid = { ...JSON.parse(json), delta: { [field]: { [key]: value + '!' } } };
      assert.throws(() => serializeDeltaJson(invalid), { code: 'DELTA_ANNOTATION_TOO_LONG' });
      assert.equal(parseDeltaJson(JSON.stringify(invalid)).error, 'delta-json-annotation-too-long');
      assert.equal(await store.save('length', invalid), false);
      assert.equal(store.lastError.code, 'DELTA_ANNOTATION_TOO_LONG');
    }
    // The per-record budget must be checked against the complete UTF-8 payload.
    const oversized = { delta: { comments: Object.fromEntries(
      Array.from({ length: 90 }, (_, i) => [i, comments[2000]])) } };
    assert.throws(() => serializeDeltaJson(oversized), { code: 'DELTA_JSON_TOO_LARGE' });
    assert.equal(await store.save('length', oversized), false);
    assert.equal(store.lastError.code, 'ENTRY_TOO_LARGE');
    check((await store.load('length')).delta);
  }
}

// REG-PATCH-SESSION-STATE: mixed active and parked entries, including all
// descriptive fields, must survive both the storage and hydration steps.
{
  const patches = [true, false].map((enabled, i) => ({
    offset: BigInt(i), before: [0, 255], after: [0, 255], addr: 0x100000000n + BigInt(i),
    text: '行'.repeat(200) + '🙂', lines: ['行', String(i)], source: 'editor',
    label: '名称' + i, reason: '確認', enabled,
  }));
  const record = { delta: { patches } };
  const json = serializeDeltaJson(record);
  assert.deepEqual(JSON.parse(json).delta.patches.map(p => p.enabled), [true, false]);
  assert.deepEqual(parseDeltaJson(json).record.delta.patches, patches);
  for (const indexedDB of [null, createMockIndexedDB()]) {
    const store = new DeltaSessionStore({ indexedDB, localStorage: createMemoryLocalStorage() });
    assert.equal(await store.save('mixed', record), true);
    assert.deepEqual((await store.load('mixed')).delta.patches, patches);
  }
  const legacy = JSON.parse(json);
  legacy.delta.patches = legacy.delta.patches.slice(0, 1);
  delete legacy.delta.patches[0].enabled;
  for (const version of [1, 2]) {
    legacy.version = version;
    assert.equal(parseDeltaJson(JSON.stringify(legacy)).record.delta.patches[0].enabled, true);
  }
  const [first, parked] = JSON.parse(json).delta.patches;
  for (const bad of [
    [first, { ...parked, enabled: 'false' }],
    [first, { ...parked, enabled: true }],
    [first, { ...parked, offset: first.offset }],
    [{ ...parked, after: [256, 0] }],
    [{ ...parked, before: [0] }],
    [{ ...parked, lines: [{}] }],
  ]) {
    const invalid = { ...legacy, delta: { patches: bad } };
    assert.equal(parseDeltaJson(JSON.stringify(invalid)).error, 'delta-json-invalid-patch');
    assert.throws(() => serializeDeltaJson(invalid), { code: 'DELTA_INVALID_PATCH' });
  }
  // An older file could omit both flags despite overlapping ranges. With
  // no way to choose an active entry, leave the stored original recoverable.
  const ls = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage: ls });
  const ambiguous = JSON.parse(json);
  for (const p of ambiguous.delta.patches) delete p.enabled;
  const original = JSON.stringify(ambiguous);
  ls.setItem(store._lsKey('old'), original);
  assert.equal(await store.load('old'), null);
  assert.equal(ls.getItem(store._lsKey('old')), original);

  // PR #10214 (PRRT_kwDOTzQT387JWD5j): pagehide saves an empty session
  // after a rejected restore. Neither that write nor pruning for another
  // binary may discard the original, even when a valid fallback was loaded.
  for (const rejected of ['local', 'idb']) {
    for (const fallback of [false, true]) {
      const localStorage = createMemoryLocalStorage();
      const indexedDB = rejected === 'idb' || fallback ? createMockIndexedDB() : null;
      const sessions = new DeltaSessionStore({ indexedDB, localStorage, maxRecents: 1 });
      const valid = { delta: { comments: { 4096: 'fallback' } }, updatedAt: 10 };
      // Seed real recents entries before substituting the legacy payload.
      if (indexedDB) assert.equal(await sessions.save('old', valid), true);
      if (rejected === 'local' || fallback) {
        const local = new DeltaSessionStore({ indexedDB: null, localStorage });
        assert.equal(await local.save('old', valid), true);
      }
      const key = sessions._lsKey('old');
      const rows = indexedDB?._stores.get('sessions').data;
      if (rejected === 'local') localStorage.setItem(key, original);
      else rows.set('old', { deltaKey: 'old', ...JSON.parse(original) });
      const originals = () => [localStorage.getItem(key), JSON.stringify(rows?.get('old'))];
      const before = originals();
      // Cover both an already rejected load and pagehide while IDB is still reading.
      const restoring = sessions.load('old');
      const autosave = () => sessions.save('old', { delta: {} });
      const queued = fallback ? autosave() : null;
      const loaded = await restoring;
      if (fallback) assert.equal(loaded.delta.comments['4096'], 'fallback');
      else assert.equal(loaded, null);
      assert.equal(await (queued ?? autosave()), false, `${rejected} lost to autosave`);
      assert.equal(sessions.lastError.code, 'DELTA_RESTORE_BLOCKED');
      assert.equal(sessions.isSaveBlocked('old'), true);
      assert.deepEqual(originals(), before);

      assert.equal(sessions.isSaveBlocked('other'), false);
      assert.equal(await sessions.save('other', { ...valid, updatedAt: 20 }), true);
      assert.equal((await sessions.load('other')).delta.comments['4096'], 'fallback');
      assert.equal(sessions.isSaveBlocked('old'), true);
      assert.deepEqual(originals(), before);
      assert.equal(await sessions.remove('old'), true);
      assert.equal(sessions.isSaveBlocked('old'), false);
      assert.deepEqual(originals(), [null, undefined]);
      assert.equal(await sessions.save('old', { delta: {}, updatedAt: 30 }), true);
      assert.deepEqual((await sessions.load('old')).delta.patches, []);
    }
  }

  // A failed removal keeps the guard. Repairing the saved flags clears it.
  const remove = ls.removeItem;
  ls.removeItem = () => { throw Error('storage unavailable'); };
  assert.equal(await store.remove('old'), false);
  ls.removeItem = remove;
  assert.equal(store.isSaveBlocked('old'), true);
  ls.setItem(store._lsKey('old'), json);
  assert.deepEqual((await store.load('old')).delta.patches, patches);
  assert.equal(store.isSaveBlocked('old'), false);
}

/* ── 4. DeltaSessionStore (localStorage fallback + guards + LRU) */
{
  const ls = createMemoryLocalStorage();
  ls.setItem('unrelated.app.key', 'keep-me');
  const store = new DeltaSessionStore({ indexedDB: null, localStorage: ls });

  const bigAddr = 0x3000000000000077n; // > 2^53
  const fp1 = { sha256: 'hash_a', name: 'Alpha.bin', size: 1000, format: 'elf', sliceIndex: 0, architecture: 'arm64' };
  const key1 = makeDeltaKey(fp1);

  const ok = await store.save(key1, {
    fingerprint: fp1,
    updatedAt: 1000,
    rawBytes: new Uint8Array(64),
    delta: {
      names: { [bigAddr.toString()]: 'alpha_main' },
      bookmarks: [{ addr: bigAddr, name: 'alpha_main', note: 'start', tag: 'entry', createdAt: 1000 }],
    },
    resume: {
      lastAddress: bigAddr,
      displayMode: 'asm',
      routePath: '/functions',
    },
  });
  assert.equal(ok, true);

  // Verify raw localStorage has zero bloat
  const rawStored = JSON.parse(ls.getItem(`hex.delta.v1.${key1}`));
  assert.equal('rawBytes' in rawStored, false);
  assert.equal(rawStored.resume.lastAddress, bigAddr.toString());

  // Load back & verify BigInt > 2^53 round-trip
  const loaded = await store.load(key1);
  assert.ok(loaded);
  assert.equal(loaded.resume.lastAddress, bigAddr);
  assert.equal(loaded.delta.bookmarks[0].addr, bigAddr);
  assert.equal(loaded.delta.names[bigAddr.toString()], 'alpha_main');
  assert.equal(loaded.savedCount, 2);

  // 512 KiB per-binary size guard
  const hugeComments = {};
  for (let i = 0; i < 1500; i++) {
    hugeComments[String(0x1000 + i * 4)] = 'A'.repeat(450);
  }
  const tooBigOk = await store.save('huge_key', {
    fingerprint: { sha256: 'huge', name: 'Huge.bin', size: 10 },
    delta: { comments: hugeComments },
  });
  assert.equal(tooBigOk, false);
  assert.equal(store.lastError?.code, 'ENTRY_TOO_LARGE');

  // listRecent sorting & onlyWithDelta filter
  const fp2 = { sha256: 'hash_b', name: 'Beta.bin', size: 2000, format: 'macho', sliceIndex: 0, architecture: 'arm64' };
  const fp3 = { sha256: 'hash_c', name: 'Gamma.bin', size: 3000, format: 'pe', sliceIndex: 0, architecture: 'x86_64' };
  const key2 = makeDeltaKey(fp2);
  const key3 = makeDeltaKey(fp3);

  await store.save(key2, { fingerprint: fp2, updatedAt: 3000, delta: {} }); // savedCount = 0
  await store.save(key3, { fingerprint: fp3, updatedAt: 2000, delta: { names: { '4096': 'gamma' } } });

  const allRecents = await store.listRecent({ onlyWithDelta: false, limit: 10 });
  assert.deepEqual(allRecents.map((r) => r.name), ['Beta.bin', 'Gamma.bin', 'Alpha.bin']);

  const withDeltaOnly = await store.listRecent({ onlyWithDelta: true, limit: 10 });
  assert.deepEqual(withDeltaOnly.map((r) => r.name), ['Gamma.bin', 'Alpha.bin']);

  // remove()
  await store.remove(key3);
  assert.equal(await store.load(key3), null);
  const afterRemove = await store.listRecent({ onlyWithDelta: false, limit: 10 });
  assert.deepEqual(afterRemove.map((r) => r.name), ['Beta.bin', 'Alpha.bin']);

  // LRU eviction when total budget is approached
  const smallBudgetStore = new DeltaSessionStore({
    indexedDB: null,
    localStorage: createMemoryLocalStorage(),
    maxEntryBytes: 10 * 1024,
    maxTotalBytes: 12 * 1024,
  });
  const makeChunkDelta = (label, ts) => {
    const comments = {};
    for (let i = 0; i < 12; i++) comments[String(0x1000 + i * 4)] = `${label}-${'X'.repeat(300)}`;
    return {
      fingerprint: { sha256: `sha_${label}`, name: `${label}.bin`, size: 100 },
      updatedAt: ts,
      delta: { comments },
    };
  };
  assert.equal(await smallBudgetStore.save('lru_1', makeChunkDelta('one', 100)), true);
  assert.equal(await smallBudgetStore.save('lru_2', makeChunkDelta('two', 200)), true);
  assert.equal(await smallBudgetStore.save('lru_3', makeChunkDelta('three', 300)), true);
  // Oldest ('lru_1') must have been evicted to stay within maxTotalBytes
  assert.equal(await smallBudgetStore.load('lru_1'), null, 'oldest entry must be LRU-evicted');
  assert.ok(await smallBudgetStore.load('lru_3'), 'newest entry must remain');

  // clearAll preserves unrelated localStorage keys
  await store.clearAll();
  assert.equal(await store.load(key1), null);
  assert.equal(ls.getItem('unrelated.app.key'), 'keep-me');
}

/* ── 5. DeltaSessionStore (Mock IndexedDB + 25-recent cap) ───── */
{
  const mockIdb = createMockIndexedDB();
  const ls = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: mockIdb, localStorage: ls });

  const bigAddr = 0x7ffffffffffff123n; // > 2^53
  const fp = { sha256: 'idb_hash_1', name: 'IdbApp', size: 4096, format: 'macho', sliceIndex: 0, architecture: 'arm64' };
  const key = makeDeltaKey(fp);

  assert.equal(await store.save(key, {
    fingerprint: fp,
    updatedAt: 5000,
    delta: {
      names: { [bigAddr.toString()]: 'idb_fn' },
      bookmarks: [{ addr: bigAddr, name: 'idb_fn', note: 'idb note', tag: 'idb', createdAt: 5000 }],
    },
    resume: { lastAddress: bigAddr, routePath: '/code' },
  }), true);

  // Verify it wrote to IndexedDB, NOT localStorage
  assert.equal(ls.getItem(`hex.delta.v1.${key}`), null);
  const loaded = await store.load(key);
  assert.ok(loaded);
  assert.equal(loaded.resume.lastAddress, bigAddr);
  assert.equal(loaded.delta.bookmarks[0].addr, bigAddr);

  // Verify 25 recent cap pruning in IDB
  for (let i = 0; i < 30; i++) {
    const k = `idb_cap_${i}`;
    await store.save(k, {
      fingerprint: { sha256: k, name: `App_${i}`, size: 100 + i },
      updatedAt: 10000 + i,
      delta: { names: { '4096': `fn_${i}` } },
    });
  }
  const recents = await store.listRecent({ onlyWithDelta: true, limit: 50 });
  assert.equal(recents.length, 25, 'IDB recents must be capped at 25');
  assert.equal(recents[0].name, 'App_29', 'newest binary must be first');
  assert.equal(recents[24].name, 'App_5', 'oldest kept binary must be App_5');
  assert.equal(await store.load('idb_cap_0'), null, 'pruned binary session must be deleted');

  // remove & clearAll in IDB
  await store.remove('idb_cap_29');
  assert.equal(await store.load('idb_cap_29'), null);
  await store.clearAll();
  assert.deepEqual(await store.listRecent({ onlyWithDelta: false, limit: 10 }), []);
}

/* ── 6. NoteStore.onChange hook (js/names.js) ────────────────── */
{
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = createMemoryLocalStorage();
  try {
    const notes = new NoteStore('delta-onchange-test');
    const seen = [];
    notes.setOnChange((ev) => seen.push(ev.kind));
    notes.setName(0x1000n, 'myFunc');
    notes.setComment(0x1000n, 'note here');
    notes.setVarName(0x1000n, 'x0', 'ctx');
    notes.setType(0x1000n, 'ret', 'int');
    notes.save();
    notes.clear();
    assert.ok(seen.includes('name'));
    assert.ok(seen.includes('comment'));
    assert.ok(seen.includes('var'));
    assert.ok(seen.includes('type'));
    assert.ok(seen.includes('save'));
    assert.ok(seen.includes('clear'));
  } finally {
    globalThis.localStorage = prevLS;
  }
}

/* ── 7. C1: _saveLocalStorage total budget, LRU, and browser quota ── */
{
  // (a1) An entry that cannot fit even by itself must not alter storage.
  const ls1 = createMemoryLocalStorage();
  ls1.setItem('unrelated.app.key', 'keep-me');
  const store1 = new DeltaSessionStore({
    indexedDB: null,
    localStorage: ls1,
    maxEntryBytes: 10 * 1024,
    maxTotalBytes: 2 * 1024,
  });
  for (const [key, updatedAt] of [['quota_old_a', 100], ['quota_old_b', 110]]) {
    assert.equal(await store1.save(key, {
      fingerprint: { sha256: key, name: key + '.bin', size: 100 },
      updatedAt,
      delta: { names: { '4096': key + '_fn' } },
    }), true);
  }
  const snapshot = [...ls1._map.entries()];
  const recentSnapshot = await store1.listRecent({ onlyWithDelta: false, limit: 10 });
  assert.equal(recentSnapshot.length, 2);
  const mutations = [];
  ls1.setItem = (key) => { mutations.push(['set', key]); throw new Error('unexpected write'); };
  ls1.removeItem = (key) => { mutations.push(['remove', key]); throw new Error('unexpected removal'); };

  // Entry larger than maxTotalBytes (2 KiB) but smaller than maxEntryBytes (10 KiB).
  const bigComments = {};
  for (let i = 0; i < 10; i++) bigComments[String(0x1000 + i * 4)] = 'Z'.repeat(300);
  const tooLarge = {
    fingerprint: { sha256: 'sha_big', name: 'Big.bin', size: 200 },
    updatedAt: 200,
    delta: { comments: bigComments },
  };
  for (const key of ['quota_impossible', 'quota_old_b']) {
    assert.equal(await store1.save(key, tooLarge), false);
    assert.equal(store1.lastError?.code, 'TOTAL_QUOTA_EXCEEDED');
    assert.ok(store1.lastError.bytes > store1.maxTotalBytes);
    assert.ok(store1.lastError.bytes < store1.maxEntryBytes);
  }
  assert.deepEqual(mutations, [], 'impossible insert or replacement must not write or evict');
  assert.deepEqual([...ls1._map.entries()], snapshot, 'all session, recents, and unrelated bytes survive unchanged');
  assert.deepEqual(await store1.listRecent({ onlyWithDelta: false, limit: 10 }), recentSnapshot);
  assert.equal(await store1.load('quota_impossible'), null);
  assert.equal((await store1.load('quota_old_b'))?.delta.names['4096'], 'quota_old_b_fn');

  // (a2) Evict existing entries then fail with QuotaExceededError (evictable.length === 0)
  const ls2 = createMemoryLocalStorage({ quotaBytes: 2200 });
  const store2 = new DeltaSessionStore({
    indexedDB: null,
    localStorage: ls2,
    maxEntryBytes: 10 * 1024,
    maxTotalBytes: 10 * 1024,
  });
  assert.equal(await store2.save('quota_old', {
    fingerprint: { sha256: 'sha_q_old', name: 'QuotaOld.bin', size: 100 },
    updatedAt: 100,
    delta: { names: { '4096': 'q_old' } },
  }), true);
  assert.equal((await store2.listRecent({ onlyWithDelta: false, limit: 10 })).length, 1);

  const okQuota = await store2.save('quota_new', {
    fingerprint: { sha256: 'sha_q_new', name: 'QuotaNew.bin', size: 200 },
    updatedAt: 200,
    delta: { comments: bigComments },
  });
  assert.equal(okQuota, false);
  assert.equal(store2.lastError?.code, 'QuotaExceededError');
  assert.equal(await store2.load('quota_old'), null, 'victim entry should be evicted during quota retry');
  const recentsAfterQuotaFail = await store2.listRecent({ onlyWithDelta: false, limit: 10 });
  assert.deepEqual(recentsAfterQuotaFail, [], 'evicted entry must be pruned from listRecent() after QuotaExceededError');
}

// Define the fixtures' exact UTF-8 sizes via the public save path with a generous
// budget; the edge cases below then use a fresh store with the intended limit.
function quotaPayload(key, updatedAt, note = 'comment') {
  return {
    fingerprint: { sha256: key, name: key + '.bin', size: 100 },
    updatedAt,
    delta: { comments: { '4096': note } },
  };
}

async function serializedQuotaBytes(fixtures) {
  const localStorage = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage, maxTotalBytes: 128 * 1024 });
  const sizes = [];
  for (const [key, payload] of fixtures) {
    assert.equal(await store.save(key, payload), true);
    const serialized = localStorage.getItem('hex.delta.v1.' + key);
    assert.ok(serialized);
    sizes.push(Buffer.byteLength(serialized, 'utf8'));
  }
  return sizes;
}

// Ordinary aggregate pressure still evicts the least-recent record, not the
// record written first, while a normal-size incoming entry is admitted.
{
  const newest = quotaPayload('lru_newest', 300, '維持');
  const oldest = quotaPayload('lru_oldest', 100, '退避');
  const incoming = quotaPayload('lru_incoming', 400, '追加');
  const [newestBytes, oldestBytes, incomingBytes] = await serializedQuotaBytes([
    ['lru_newest', newest], ['lru_oldest', oldest], ['lru_incoming', incoming],
  ]);
  const maxTotalBytes = Math.max(newestBytes + oldestBytes, newestBytes + incomingBytes) + 1;
  assert.ok(newestBytes + oldestBytes + incomingBytes > maxTotalBytes);
  const localStorage = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage, maxTotalBytes });
  assert.equal(await store.save('lru_newest', newest), true);
  assert.equal(await store.save('lru_oldest', oldest), true);
  const newestBefore = localStorage.getItem('hex.delta.v1.lru_newest');
  assert.equal(await store.save('lru_incoming', incoming), true);
  assert.equal(store.lastError, null);
  assert.equal(await store.load('lru_oldest'), null);
  assert.equal(localStorage.getItem('hex.delta.v1.lru_newest'), newestBefore);
  assert.ok(await store.load('lru_incoming'));
  assert.deepEqual((await store.listRecent({ onlyWithDelta: false, limit: 10 })).map((r) => r.deltaKey),
    ['lru_incoming', 'lru_newest']);
}

// Equality is allowed, including replacement where only the old target's
// bytes are excluded from the aggregate calculation.
{
  const other = quotaPayload('equal_other', 100, '既存');
  const prior = quotaPayload('equal_target', 200, '前');
  const replacement = quotaPayload('equal_target', 300, '新しい内容');
  const [otherBytes, priorBytes, replacementBytes] = await serializedQuotaBytes([
    ['equal_other', other], ['equal_target', prior], ['equal_target', replacement],
  ]);
  assert.ok(replacementBytes > priorBytes);
  const maxTotalBytes = otherBytes + replacementBytes;
  const localStorage = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage, maxTotalBytes });
  assert.equal(await store.save('equal_other', other), true);
  assert.equal(await store.save('equal_target', prior), true);
  const otherBefore = localStorage.getItem('hex.delta.v1.equal_other');
  assert.equal(await store.save('equal_target', replacement), true);
  assert.equal(store.lastError, null);
  assert.equal(localStorage.getItem('hex.delta.v1.equal_other'), otherBefore);
  const target = await store.load('equal_target');
  assert.equal(target?.delta.comments['4096'], '新しい内容');
  const storedTarget = localStorage.getItem('hex.delta.v1.equal_target');
  assert.equal(Buffer.byteLength(otherBefore, 'utf8') + Buffer.byteLength(storedTarget, 'utf8'), maxTotalBytes);
  assert.deepEqual((await store.listRecent({ onlyWithDelta: false, limit: 10 })).map((r) => r.deltaKey),
    ['equal_target', 'equal_other']);

  const soleStorage = createMemoryLocalStorage();
  const soleStore = new DeltaSessionStore({ indexedDB: null, localStorage: soleStorage, maxTotalBytes: replacementBytes });
  assert.equal(await soleStore.save('equal_target', replacement), true, 'a single entry may exactly fill the total cap');
  assert.equal(Buffer.byteLength(soleStorage.getItem('hex.delta.v1.equal_target'), 'utf8'), replacementBytes);
}

/* ── 8. C3: resume UI fields round-trip & invalid rejection ─── */
{
  const ls = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage: ls });
  const fp = { sha256: 'ui_resume_hash', name: 'UiResume.bin', size: 512 };
  const key = makeDeltaKey(fp);

  // Valid values round-trip via DeltaSessionStore + JSON serialize/parse
  const payload = {
    fingerprint: fp,
    updatedAt: 7000,
    delta: { names: { '4096': 'fn_ui' } },
    resume: {
      explorerFilter: 'saved',
      explorerSort: 'priority',
      lastFunctionTab: 'pseudocode',
    },
  };
  assert.equal(await store.save(key, payload), true);
  const loaded = await store.load(key);
  assert.equal(loaded.version, DELTA_SESSION_VERSION);
  assert.equal(loaded.resume.explorerFilter, 'saved');
  assert.equal(loaded.resume.explorerSort, 'priority');
  assert.equal(loaded.resume.lastFunctionTab, 'pseudocode');

  const parsed = parseDeltaJson(serializeDeltaJson(payload));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.record.resume.explorerFilter, 'saved');
  assert.equal(parsed.record.resume.explorerSort, 'priority');
  assert.equal(parsed.record.resume.lastFunctionTab, 'pseudocode');

  // Invalid values rejected -> normalized to defaults
  const badPayload = {
    fingerprint: fp,
    updatedAt: 7001,
    delta: {},
    resume: {
      explorerFilter: 'invalid_filter',
      explorerSort: 'random_sort',
      lastFunctionTab: 'unknown_tab',
    },
  };
  const parsedBad = parseDeltaJson(serializeDeltaJson(badPayload));
  assert.equal(parsedBad.ok, true);
  assert.equal(parsedBad.record.resume.explorerFilter, 'all');
  assert.equal(parsedBad.record.resume.explorerSort, 'address');
  assert.equal(parsedBad.record.resume.lastFunctionTab, null);

  // Legacy v1 JSON without UI fields defaults cleanly
  const legacyJson = JSON.stringify({
    format: DELTA_SESSION_FORMAT,
    version: DELTA_SESSION_VERSION,
    fingerprint: fp,
    delta: {},
    resume: { displayMode: 'asm' },
  });
  const parsedLegacy = parseDeltaJson(legacyJson);
  assert.equal(parsedLegacy.ok, true);
  assert.equal(parsedLegacy.record.resume.explorerFilter, 'all');
  assert.equal(parsedLegacy.record.resume.explorerSort, 'address');
  assert.equal(parsedLegacy.record.resume.lastFunctionTab, null);
}

/* ── 9. C2: NoteStore.subscribe coexists with onChange ──────── */
{
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = createMemoryLocalStorage();
  try {
    const notes = new NoteStore('delta-subscribe-test');
    const onChangeKinds = [];
    const sub1Kinds = [];
    const sub2Kinds = [];

    notes.setOnChange((ev) => onChangeKinds.push(ev.kind));
    const unsub1 = notes.subscribe((ev) => sub1Kinds.push(ev.kind));
    // Throwing subscriber must be isolated and not block other subscribers
    const unsubThrow = notes.subscribe(() => { throw new Error('boom'); });
    const unsub2 = notes.subscribe((ev) => sub2Kinds.push(ev.kind));

    notes.setName(0x2000n, 'alpha');
    notes.setComment(0x2000n, 'note');
    assert.deepEqual(onChangeKinds, ['save', 'name', 'comment']);
    assert.deepEqual(sub1Kinds, ['save', 'name', 'comment']);
    assert.deepEqual(sub2Kinds, ['save', 'name', 'comment']);

    // Unsubscribe sub1; onChange and sub2 still fire
    unsub1();
    unsubThrow();
    notes.setVarName(0x2000n, 'x0', 'self');
    assert.deepEqual(sub1Kinds, ['save', 'name', 'comment']);
    assert.deepEqual(onChangeKinds, ['save', 'name', 'comment', 'var']);
    assert.deepEqual(sub2Kinds, ['save', 'name', 'comment', 'var']);

    // Works even when onChange is null
    notes.setOnChange(null);
    notes.setType(0x2000n, 'ret', 'void');
    assert.deepEqual(sub2Kinds, ['save', 'name', 'comment', 'var', 'type']);
    unsub2();
  } finally {
    globalThis.localStorage = prevLS;
  }
}

// R2-H-03 / R2-H-04: a failed recents write cannot orphan a fresh session or
// discard an already indexed session. The failure remains observable.
{
  const ls = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage: ls });
  const old = { fingerprint: { name: 'before' }, delta: {}, updatedAt: 10 };
  const next = { fingerprint: { name: 'after' }, delta: {}, updatedAt: 20 };
  assert.equal(await store.save('stable', old), true);
  const recentsKey = [...ls._map].find(([, value]) => Array.isArray(JSON.parse(value)))?.[0];
  assert.ok(recentsKey);
  const set = ls.setItem.bind(ls);
  ls.setItem = (key, value) => {
    if (key === recentsKey) throw Error('fixture index write failed');
    return set(key, value);
  };
  const prior = new Map(ls._map);
  assert.equal(await store.save('new', next), false);
  assert.deepEqual(ls._map, prior);
  assert.equal(await store.save('stable', next), false);
  assert.equal((await store.load('stable')).fingerprint.name, 'before');
  assert.ok(store.storageFailureCount >= 2);
  assert.equal(store.lastStorageFailure.code, 'RECENTS_WRITE_FAILED');
}

// R2-H-05: over-depth JSON is rejected even with entirely benign names.
{
  const base = { format: DELTA_SESSION_FORMAT, version: DELTA_SESSION_VERSION, delta: {} };
  let nested = {};
  for (let i = 0; i < 36; i++) nested = { child: nested };
  assert.equal(parseDeltaJson(JSON.stringify(base)).ok, true);
  assert.equal(parseDeltaJson(JSON.stringify({ ...base, extra: nested })).ok, false);
}



// #10174: a failed replacement must keep its previous recents entry even
// when the quota retry evicted a different session before giving up.
{
  const ls = createMemoryLocalStorage();
  const store = new DeltaSessionStore({ indexedDB: null, localStorage: ls });
  for (const name of ['A', 'B']) assert.ok(await store.save(name, quotaPayload(name, 10)));
  const previous = await store.load('A');
  const set = ls.setItem.bind(ls);
  ls.setItem = (key, value) => {
    if (key === store._lsKey('A')) throw Error('quota');
    set(key, value);
  };
  assert.equal(await store.save('A', quotaPayload('A', 20)), false);
  assert.deepEqual(await store.load('A'), previous);
  assert.equal(await store.load('B'), null);
  assert.deepEqual((await store.listRecent()).map(row => row.deltaKey), ['A']);
}

// A readable, valid copy (no validation guard) in either source can resurrect
// user edits. A successful delete on the other source is not a durable reset.
for (const fault of ['none','idb','local','both','blocked-open']) {
  const localStorage=createMemoryLocalStorage(), indexedDB=createMockIndexedDB();
  const dual=new DeltaSessionStore({indexedDB,localStorage});
  const local=new DeltaSessionStore({indexedDB:null,localStorage});
  const payload={delta:{comments:{16:'old'}}};
  await dual.save('A',payload); await local.save('A',payload);
  await dual.save('B',payload); await local.save('B',payload);
  const db=await dual._openDb();
  const realTransaction=db.transaction.bind(db);
  db.transaction=(names,mode)=>{
    if(mode==='readwrite' && ['idb','both'].includes(fault))throw Error('fixture: IDB delete failed');
    return realTransaction(names,mode);
  };
  const original=localStorage.removeItem;
  localStorage.removeItem=k=>{
    if(k===local._lsKey('A') && ['local','both'].includes(fault))throw Error('fixture: local delete failed');
    return original(k);
  };
  if(fault==='blocked-open')dual._openDb=async()=>null;
  assert.equal(await dual.remove('A'),fault==='none',fault);
  dual._openDb=async()=>db;
  assert.equal((await dual.load('A'))?.delta.comments[16],fault==='none'?undefined:'old',fault);
  assert.equal((await dual.load('B'))?.delta.comments[16],'old',fault);
}

// An unreadable or unwritable recent index is not proof of removal. The
// rejected body and its overwrite protection must survive until a retry.
for (const fault of ['read', 'write']) {
  const localStorage = createMemoryLocalStorage(), indexedDB = createMockIndexedDB();
  const store = new DeltaSessionStore({ indexedDB, localStorage });
  const local = new DeltaSessionStore({ indexedDB: null, localStorage });
  const payload = { delta: {comments: {16: 'keep'}} };
  assert.equal(await store.save('A', payload), true);
  assert.equal(await local.save('A', payload), true);
  assert.equal(await local.save('B', payload), true);
  const key = store._lsKey('A'), body = JSON.parse(localStorage.getItem(key));
  body.delta.patches = [{address:'16', bytes:[1,2]}, {address:'17', bytes:[3,4]}];
  localStorage.setItem(key, JSON.stringify(body));
  await store.load('A');
  assert.equal(store.isSaveBlocked('A'), true);
  const index = [...localStorage._map].find(([, value]) => Array.isArray(JSON.parse(value)))?.[0];
  assert.ok(index);
  const get = localStorage.getItem.bind(localStorage), set = localStorage.setItem.bind(localStorage);
  const before = new Map(localStorage._map);
  localStorage.getItem = (k) => {
    if (fault === 'read' && k === index) throw Error('fixture: recents read failed');
    return get(k);
  };
  localStorage.setItem = (k, v) => {
    if (fault === 'write' && k === index) throw Error('fixture: recents write failed');
    return set(k, v);
  };
  assert.equal(await store.remove('A'), false);
  assert.equal(store.isSaveBlocked('A'), true);
  assert.deepEqual(localStorage._map, before);
  assert.equal((await store.load('A'))?.delta.comments[16], 'keep', 'retained IndexedDB copy');
  localStorage.getItem = get;
  localStorage.setItem = set;
  assert.equal(await store.remove('A'), true);
  assert.equal(store.isSaveBlocked('A'), false);
  assert.equal(await store.load('A'), null);
  assert.deepEqual((await store.listRecent()).map((r) => r.deltaKey), ['B']);
}

// A second store (another tab) can commit during the IndexedDB await. The
// remove must neither erase a newly written payload nor prune another recent
// opportunistically while rolling back the old metadata.
for (const concurrent of ['same-key', 'full-recents', 'unrelated']) {
  const localStorage = createMemoryLocalStorage();
  const options = { indexedDB: null, localStorage, maxRecents: 2 };
  const local = new DeltaSessionStore(options);
  const dual = new DeltaSessionStore(options);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const tx = { objectStore() { return { delete() {} }; } };
  const db = { transaction() { entered(); return tx; } };
  dual._openDb = async () => db;
  const record = (text, updatedAt) => ({ delta: {comments: {16: text}}, updatedAt });
  assert.equal(await local.save('B', record('B', 10)), true);
  assert.equal(await local.save('A', record('A', 20)), true);
  const removal = dual.remove('A');
  await started;
  const key = concurrent === 'same-key' ? 'A' : 'C';
  assert.equal(await local.save(key, record('new', 30)), true);
  if (concurrent === 'full-recents') tx.onabort();
  else tx.oncomplete();
  assert.equal(await removal, concurrent === 'unrelated');
  assert.equal((await local.load(key))?.delta.comments[16], 'new');
  assert.equal((await local.load('B'))?.delta.comments[16], 'B');
  const recent = (await local.listRecent()).map((r) => r.deltaKey).sort();
  assert.deepEqual(recent, ['B', key].sort());
  if (concurrent === 'full-recents') assert.equal((await local.load('A'))?.delta.comments[16], 'A');
  if (concurrent === 'unrelated') assert.equal(await local.load('A'), null);
}

// A reset whose source was rebound or edited while the provider was busy
// cannot start a destructive transaction or remove the surviving fallback.
for (const stage of ['before-transaction', 'during-transaction']) {
  const localStorage = createMemoryLocalStorage();
  const local = new DeltaSessionStore({ indexedDB: null, localStorage });
  const dual = new DeltaSessionStore({ indexedDB: null, localStorage });
  assert.equal(await local.save('source', { delta: { comments: {16:'keep'} } }), true);
  let entered, release, deletes = 0, current = true;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const tx = { objectStore() { return { delete() { deletes++; } }; } };
  const db = { transaction() { if (stage === 'during-transaction') entered(); return tx; } };
  dual._openDb = () => stage === 'during-transaction'
    ? Promise.resolve(db)
    : new Promise((resolve) => { release = () => resolve(db); entered(); });
  const pending = dual.remove('source', { canRemove: () => current });
  await waiting;
  current = false;
  if (stage === 'before-transaction') release();
  else tx.oncomplete();
  assert.equal(await pending, false);
  assert.equal(deletes, stage === 'during-transaction' ? 2 : 0);
  assert.deepEqual((await local.listRecent()).map((r) => r.deltaKey), ['source']);
  assert.equal((await local.load('source')).delta.comments[16], 'keep');
}

// Transient recents read failure after IDB delete must restore metadata before returning false.
{
  const localStorage = createMemoryLocalStorage(), indexedDB = createMockIndexedDB();
  const dual = new DeltaSessionStore({ indexedDB, localStorage });
  const local = new DeltaSessionStore({ indexedDB: null, localStorage });
  await dual.save('A', { delta: { comments: { 16: 'surviving-body' } } });
  await local.save('A', { delta: { comments: { 16: 'surviving-body' } } });
  const indexKey = [...localStorage._map.keys()].find((k) => Array.isArray(JSON.parse(localStorage._map.get(k))));
  const origGet = localStorage.getItem.bind(localStorage);
  let reads = 0;
  localStorage.getItem = (k) => {
    if (k === indexKey && ++reads === 2) throw new Error('fixture: transient recents read error');
    return origGet(k);
  };
  assert.equal(await dual.remove('A'), false);
  localStorage.getItem = origGet;
  assert.equal((await dual.load('A'))?.delta.comments[16], 'surviving-body');
  assert.deepEqual((await dual.listRecent()).map((r) => r.deltaKey), ['A']);
}

// Transient recents read failure during _saveLocalStorage must not wipe other recents.
{
  const localStorage = createMemoryLocalStorage();
  const local = new DeltaSessionStore({ indexedDB: null, localStorage });
  await local.save('B', { delta: { comments: { 16: 'keep-B' } } });
  const indexKey = [...localStorage._map.keys()].find((k) => Array.isArray(JSON.parse(localStorage._map.get(k))));
  const origGet = localStorage.getItem.bind(localStorage);
  localStorage.getItem = (k) => {
    if (k === indexKey) throw new Error('fixture: transient recents read error');
    return origGet(k);
  };
  assert.equal(await local.save('A', { delta: { comments: { 16: 'save-A' } } }), false);
  assert.equal(local.lastError?.code, 'RECENTS_READ_FAILED');
  localStorage.getItem = origGet;
  assert.deepEqual((await local.listRecent()).map((r) => r.deltaKey), ['B']);
}

// LocalStorage-only remove() rollback preserves body and _rejectedLs if recents update fails,
// and getPendingUnsaved tracks failed saves until a subsequent IDB save or remove succeeds.
{
  const localStorage = createMemoryLocalStorage();
  const local = new DeltaSessionStore({ indexedDB: null, localStorage });
  await local.save('R1', { delta: { comments: { 16: 'keep-body' } } });
  local._rejectedLs.add('R1');
  const bodyKey = [...localStorage._map.keys()].find((k) => k.endsWith('.R1'));
  const beforeBody = localStorage.getItem(bodyKey);
  const origWrite = local._writeLsRecents.bind(local);
  local._writeLsRecents = () => false;
  assert.equal(await local.remove('R1'), false);
  assert.equal(localStorage.getItem(bodyKey), beforeBody, 'failed recents update must roll back deleted body');
  assert.equal(local.isSaveBlocked('R1'), true, 'rolled-back remove must preserve _rejectedLs guard');
  local._writeLsRecents = origWrite;

  // getPendingUnsaved lifecycle across failed LS save -> successful IDB save
  const mockIdb = createMockIndexedDB();
  const failingLs = createMemoryLocalStorage();
  failingLs.setItem = () => { throw new Error('quota'); };
  const dual = new DeltaSessionStore({ indexedDB: null, localStorage: failingLs });
  assert.equal(await dual.save('P1', { delta: { comments: { 16: 'unsaved-draft' } } }), false);
  assert.equal(dual.getPendingUnsaved('P1')?.delta.comments[16], 'unsaved-draft');
  dual.indexedDB = mockIdb;
  assert.equal(await dual.save('P1', { delta: { comments: { 16: 'saved-draft' } } }), true);
  assert.equal(dual.getPendingUnsaved('P1'), null, 'IDB save success must clear pending unsaved draft');
}

// REG-BOOKMARK-FOLDER: folders organize existing user marks; moving or deleting
// a folder must never remove its members, change notes/tags, or make new marks.
{
  const changes = [], bm = new BookmarkStore({ onChange: e => changes.push(e) });
  const original = { addr: 0x20000000000001n, name: 'Alpha', note: 'memo', tag: 'review', createdAt: 17 };
  bm.restore([original, { ...original, addr: 2n }, { ...original, addr: 3n }]);
  assert.equal(bm.moveToFolder(original.addr, ' 予\u5b9a '), true);
  bm.moveToFolder(2n, '予定');
  assert.deepEqual(bm.get(original.addr), { ...original, folder: '予定' });
  assert.equal(bm.moveToFolder(99n, '予定'), false);
  assert.equal(bm.moveToFolder(2n, 'X'.repeat(65)), false);
  assert.equal(bm.moveToFolder(2n, 'a\nb'), false);
  assert.equal(bm.moveToFolder(2n, '\u200b'), false, 'invisible-only name rejected');
  assert.equal(bm.moveToFolder(2n, '\ud800'), false, 'lone surrogate rejected');
  assert.equal(bm.moveToFolder(2n, '👩‍🔬'), true, 'valid emoji ZWJ retained');
  assert.equal(bm.moveToFolder(2n, '予定'), true);
  const before = changes.length;
  assert.equal(bm.renameFolder('予定', '実測'), 2);
  assert.equal(changes.length - before, 1, 'one notification per folder action, not per member');
  assert.equal(bm.renameFolder('実測', 'X'.repeat(65)), 0);
  assert.equal(bm.moveToFolder(3n, 'Other'), true);
  assert.equal(bm.renameFolder('実測', 'Other'), 0, 'never merge folders implicitly');
  const parsed = parseDeltaJson(serializeDeltaJson({ delta: { bookmarks: bm.list() } }));
  assert.equal(parsed.ok, true);
  const fresh = new BookmarkStore(); fresh.restore(parsed.record.delta.bookmarks);
  assert.deepEqual(fresh.list(), bm.list(), 'delta JSON round trip');
  assert.equal(fresh.renameFolder('実測', ''), 2, 'deleting folder unfiles members');
  assert.deepEqual(fresh.get(original.addr), original);
  assert.equal(fresh.get(3n).folder, 'Other');
  assert.equal(fresh.count, 3);
  fresh.restore([{ ...original, folder: { bad: true } }]);
  assert.deepEqual(fresh.get(original.addr), original, 'invalid imported folder leaves mark intact');
}

// REG-BOOKMARK-NOTE-LIMIT: reject atomically, without truncating UTF-16,
// evicting an old entry, or clearing all current entries on a failed import.
{
  const bm = new BookmarkStore({ maxEntries:1 });
  const good = 'a'.repeat(498) + '😀';
  bm.setNote(1n, { note:good });
  for (const over of ['a'.repeat(501), 'a'.repeat(499) + '😀']) {
    for (const attempt of [
      () => bm.setNote(1n, { note:over }),
      () => bm.setNote(2n, { note:over }),
      () => bm.toggle(2n, { note:over }),
      () => bm.restore([{ addr:2n, note:over }]),
    ]) {
      assert.throws(attempt, { code:'DELTA_ANNOTATION_TOO_LONG' });
      assert.equal(bm.count, 1);
      assert.equal(bm.get(1n)?.note, good);
    }
  }
}

// Integration #10265/#10268: validate notes before eviction without losing the folder.
{
  const bm = new BookmarkStore({ maxEntries: 1 });
  const note = 'あ'.repeat(498) + '😀';
  assert.equal(bm.toggle(7n, { note, folder: 'Review' }), true);
  const original = bm.get(7n);
  assert.equal(original.note, note);
  assert.equal(original.folder, 'Review');
  assert.throws(() => bm.toggle(8n, { note: note + 'x', folder: 'Other' }), { code: 'DELTA_ANNOTATION_TOO_LONG' });
  assert.deepEqual(bm.list(), [original]);
}

console.log('delta-session tests: PASS');

// The fallback is not durable success merely because localStorage.setItem
// succeeded: load() may prefer an existing IndexedDB copy. Exercise ordinary
// user annotations and bookmarks only.
{
  const indexedDB = createMockIndexedDB(), localStorage = createMemoryLocalStorage();
  const options = { indexedDB, localStorage };
  const primary = new DeltaSessionStore(options), fallback = new DeltaSessionStore(options);
  const row = addr => ({addr, name:null, note:'memo', tag:'', createdAt:1});
  const record = (updatedAt, text, addr=1n) => ({updatedAt, delta:{comments:{'1':text},names:{'1':'label'},bookmarks:[row(addr)]}});
  const key = 'ordinary-fallback';
  assert.equal(await primary.save(key,record(102,'first')),true);
  assert.equal(await primary.save('unrelated',record(50,'unrelated')),true);
  const original = JSON.stringify(indexedDB._stores.get('sessions').data.get(key));
  fallback._saveIndexedDB = async () => { throw Error('fixture: IDB write failed'); };
  for (const updatedAt of [101,102]) {
    assert.equal(await fallback.save(key,record(updatedAt,'second',2n)),false);
    assert.equal(fallback.lastError.code,'DELTA_FALLBACK_CONFLICT');
    assert.ok(fallback.getPendingUnsaved(key));
    assert.equal(fallback.getPendingFallbackError(key)?.code,'DELTA_FALLBACK_CONFLICT');
    assert.equal(fallback.getPendingFallbackError('another'),null);
    assert.equal(localStorage.getItem(fallback._lsKey(key)),null);
    assert.equal(JSON.stringify(indexedDB._stores.get('sessions').data.get(key)),original);
    assert.equal((await new DeltaSessionStore(options).load(key)).delta.comments['1'],'first');
  }
  // The desired content is already durable; a failed duplicate write does
  // not turn an unchanged view into a false failure.
  assert.equal(await fallback.save(key,record(100,'first')),true);
  assert.equal(fallback.getPendingUnsaved(key),null);
  assert.equal(fallback.getPendingFallbackError(key),null);
  // A newer fallback really is returned by the subsequent normal load path.
  assert.equal(await fallback.save(key,record(103,'second',2n)),true);
  const reopened = new DeltaSessionStore(options);
  assert.equal((await reopened.load(key)).delta.comments['1'],'second');
  assert.equal((await reopened.load(key)).delta.bookmarks[0].addr,2n);
  assert.equal((await reopened.load('unrelated')).delta.comments['1'],'unrelated');
  assert.equal(await fallback.save(key,record(101,'second',2n)),true);
  assert.equal(localStorage.getItem(fallback._lsKey(key)) !== null,true);
  assert.equal(await fallback.save(key,record(103,'same-timestamp local edit',2n)),true);
  assert.equal((await reopened.load(key)).delta.comments['1'],'same-timestamp local edit');
  // Successful IDB recovery is not affected by the fallback verification.
  assert.equal(await primary.save(key,record(104,'third',3n)),true);
  assert.equal(localStorage.getItem(fallback._lsKey(key)),null);
  assert.equal((await new DeltaSessionStore(options).load(key)).delta.comments['1'],'third');
  // Inject a competing newer IDB receipt between local write and readback.
  const saveLocal = fallback._saveLocalStorage.bind(fallback);
  fallback._saveLocalStorage = (...args) => {
    const ok = saveLocal(...args);
    if (ok) indexedDB._stores.get('sessions').data.set(key, {
      ...indexedDB._stores.get('sessions').data.get(key), updatedAt:106,
    });
    return ok;
  };
  assert.equal(await fallback.save(key,record(105,'fourth',4n)),false);
  assert.equal(fallback.lastError.code,'DELTA_FALLBACK_CONFLICT');
  assert.ok(fallback.getPendingUnsaved(key));
  assert.equal((await new DeltaSessionStore(options).load(key)).delta.comments['1'],'third');
  // Unreadable IDB leaves the existing local rescue copy intact.
  const existingLocal = localStorage.getItem(fallback._lsKey(key));
  fallback._fallbackCopy = async () => {throw Error('fixture: IDB read failed');};
  assert.equal(await fallback.save(key,record(107,'fifth',5n)),false);
  assert.equal(fallback.lastError.code,'DELTA_FALLBACK_UNVERIFIED');
  assert.equal(localStorage.getItem(fallback._lsKey(key)),existingLocal);
}
{
  const indexedDB = createMockIndexedDB(), localStorage = createMemoryLocalStorage({quotaBytes:64});
  const options = {indexedDB,localStorage};
  const primary = new DeltaSessionStore(options), fallback = new DeltaSessionStore(options);
  assert.equal(await primary.save('quota-fallback',{updatedAt:1,delta:{comments:{'1':'durable'}}}),true);
  fallback._saveIndexedDB=async()=>{throw Error('fixture: IDB write failed');};
  assert.equal(await fallback.save('quota-fallback',{updatedAt:2,delta:{comments:{'1':'unsaved'}}}),false);
  assert.ok(fallback.getPendingUnsaved('quota-fallback'));
  assert.equal((await new DeltaSessionStore(options).load('quota-fallback')).delta.comments['1'],'durable');
}

// A malformed existing LS copy is not evidence of successful durable save.
{
  const indexedDB = createMockIndexedDB(), localStorage = createMemoryLocalStorage();
  const store = new DeltaSessionStore({indexedDB,localStorage});
  const key='ordinary-invalid-copy';
  assert.equal(await store.save(key,{updatedAt:10,delta:{comments:{'1':'memo'}}}),true);
  const desired=JSON.parse(JSON.stringify(indexedDB._stores.get('sessions').data.get(key)));
  desired.updatedAt=12; desired.delta.comments['1']='desired memo';
  let deep = null;
  for (let i=0;i<40;i++) deep={metadata:deep};
  const invalidCopies=[
    JSON.stringify(desired).replace(/^\{/, '{"__proto__":{},'),
    JSON.stringify({...desired,unknownMetadata:deep}),
  ];
  store._saveIndexedDB=async()=>{throw Error('fixture failure');};
  for (const raw of invalidCopies) {
    localStorage.setItem(store._lsKey(key),raw);
    assert.equal(await store.save(key,{updatedAt:11,delta:{comments:{'1':'desired memo'}}}),false);
    assert.equal(store.lastError.code,'DELTA_FALLBACK_UNVERIFIED');
    assert.equal(localStorage.getItem(store._lsKey(key)),raw);
    assert.ok(store.getPendingUnsaved(key));
  }
  assert.equal((await new DeltaSessionStore({indexedDB,localStorage}).load(key)).delta.comments['1'],'memo');
}

// REG-RECENTS-KEEP-SAVED: a clock correction or equal-millisecond writes at
// capacity must not erase the ordinary note for which save() just returned true.
for (const indexed of [false, true]) {
  for (const times of [[10, 20, 5], [10, 20, 10], [10, 20, 30]]) {
    const options = { indexedDB: indexed ? createMockIndexedDB() : null,
      localStorage: createMemoryLocalStorage(), maxRecents: 2 };
    const store = new DeltaSessionStore(options);
    for (const [i, key] of ['a', 'b', 'z'].entries()) {
      assert.equal(await store.save(key, {updatedAt: times[i], delta: {comments: {'1': key}}}), true);
    }
    const reopen = new DeltaSessionStore(options);
    assert.equal((await reopen.load('z'))?.delta.comments['1'], 'z');
    assert.equal((await reopen.load('b'))?.delta.comments['1'], 'b');
    assert.equal(await reopen.load('a'), null);
    assert.deepEqual((await reopen.listRecent()).map(r => r.deltaKey).sort(), ['b', 'z']);
  }
}

// Separate store instances do not share their save queues. At least one
// recent must survive two concurrent saves; the cap is never an empty slot.
for (const times of [[12, 11], [11, 11], [11, 12]]) {
  const options = { indexedDB: createMockIndexedDB(), localStorage: createMemoryLocalStorage(), maxRecents: 1 };
  const [a, b] = [new DeltaSessionStore(options), new DeltaSessionStore(options)];
  const save = (s, key, time) => s.save(key, {updatedAt: time, delta: {comments: {'1': key}}});
  assert.deepEqual(await Promise.all([save(a, 'a', times[0]), save(b, 'b', times[1])]), [true, true]);
  const fresh = new DeltaSessionStore(options);
  const rows = await fresh.listRecent();
  assert.equal(rows.length, 1);
  assert.equal((await fresh.load(rows[0].deltaKey))?.delta.comments['1'], rows[0].deltaKey);
  assert.equal(await fresh.load(rows[0].deltaKey === 'a' ? 'b' : 'a'), null);
}

// REG-RECENTS-ABORT (#10282): failure to prune must reject the entire
// IndexedDB write. Do not discard a fallback copy after an aborted write.
{
  const localStorage = createMemoryLocalStorage();
  const store = new DeltaSessionStore({indexedDB:null, localStorage, maxRecents:1});
  localStorage.setItem(store._lsKey('old'), 'still needed');
  const failure = new Error('could not prune');
  const req = {result:[{deltaKey:'new'}, {deltaKey:'old'}]};
  const deleted = [];
  const tx = {
    objectStore(name) {
      return {put() {}, getAll() { return req; }, delete(key) { deleted.push([name, key]); }};
    },
    abort() { this.abortedAgain = true; },
  };
  const pending = store._saveIndexedDB({transaction:() => tx}, 'new', {}, {deltaKey:'new'});
  req.onsuccess();
  assert.deepEqual(deleted, [['sessions','old'], ['recents','old']]);
  tx.error = failure;
  tx.onabort();
  await assert.rejects(pending, error => error === failure);
  assert.equal(tx.abortedAgain, undefined, 'the request failure is already terminal');
  assert.equal(localStorage.getItem(store._lsKey('old')), 'still needed');
}

// REG-DELTA-REMOVE-ATOMIC: a synchronous second-store request failure
// cannot commit the first queued delete. A real transaction abort is required.
{
  const records=new Set(['ordinary-backup']);
  let aborted=false,queued=false;
  const db={transaction(){
    const tx={
      abort(){aborted=true;queueMicrotask(()=>tx.onabort?.());},
      objectStore(name){return {delete(){if(name==='recents')throw Error('second store delete rejected');queued=true;}};}
    };
    setTimeout(()=>{if(!aborted){if(queued)records.delete('ordinary-backup');tx.oncomplete?.();}},0);
    return tx;
  }};
  const store=new DeltaSessionStore({indexedDB:null,localStorage:null});
  store._openDb=async()=>db;
  assert.equal(await store.remove('ordinary-backup'),false);
  await new Promise(r=>setTimeout(r,10));
  assert.equal(aborted,true);
  assert.equal(records.has('ordinary-backup'),true);
}
