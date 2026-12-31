import { idbRequest, txDone } from './analysis-cache.js';
import { SymbolIndex } from '../symbols.js';
import { ProgramIndex, artifactPatchKey, artifactSourceGeneration, sourceObjectId } from '../program.js';
import { stableDigest } from '../core/identity/index.js';
import { DEPLOYMENT_COMMIT } from '../userscript/deployment-identity.generated.js';

const DB_NAME = 'hex-analysis-resume-v1';
const DB_VERSION = 1;
const STORE = 'kv';
const LAST_FILE_KEY = 'last-file';
const LAST_FILE_META_KEY = 'last-file-meta';
const SESSION_PREFIX = 'session:';
const OVERVIEW_PREFIX = 'overview:';
const SESSION_SCHEMA = 2;
// REG-DEVICE-STRING-RESUME (tests/analysis-resume-persistence.test.mjs):
// pre-filter indexes can return .dynstr's libc.so.6 or resume at the wrong
// region. Version the entire field so even a same-build older tab merging
// its own stringIndex cannot inherit a current tag. Keep other phases.
const STRING_INDEX_KEY = 'stringIndexV2';
const STRING_ENGINE_KEY = 'stringIndexEngine';
const LAST_FILE_SCHEMA = 1;
const DEVELOPMENT_IDENTITY = 'hex-analysis-resume-development-v2';

function runtimeAnalysisIdentity(globalObject = globalThis) {
  const candidates = [
    globalObject?.__HEX_DEPLOYMENT_COMMIT__,
    globalObject?.__HEX_SECURE_LOADER__?.buildId,
    DEPLOYMENT_COMMIT,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase();
  }
  return DEVELOPMENT_IDENTITY;
}

function sessionKey(binaryId, sliceIndex) {
  return `${SESSION_PREFIX}${String(binaryId)}:${Number(sliceIndex)}`;
}

function validSliceIndex(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function defineShapeMeta(map, snapshot) {
  for (const key of ['complete', 'capped', 'unsupported', 'incompleteReason']) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key)) continue;
    Object.defineProperty(map, key, { value:snapshot[key], enumerable:false, configurable:true });
  }
  return map;
}

function captureSymbols(app) {
  const sym = app?.symbols;
  if (!sym || !sym.funcs || !sym.addrs) return null;
  return {
    addrs:sym.addrs,
    kinds:sym.kinds,
    names:Array.isArray(sym.names) ? [...sym.names] : [],
    flags:sym.flags,
    funcs:sym.funcs,
    funcEnds:sym.funcEnds || null,
    funcPrototypes:sym.funcPrototypes instanceof Map ? Object.fromEntries(sym.funcPrototypes) : {},
    // REG-DEVICE-DWARF (dwarf-and-rename-wiring): resuming the symbol
    // checkpoint used to keep Player *p but discard its field layout.
    dwarfTypes:sym.dwarfTypes instanceof Map ? Object.fromEntries(sym.dwarfTypes) : {},
    functionDwarfTypes:sym.functionDwarfTypes instanceof Map ? Object.fromEntries(sym.functionDwarfTypes) : {},
    dwarfGlobals:sym.dwarfGlobals instanceof Map ? Object.fromEntries(sym.dwarfGlobals) : {},
    dwarfEnums:sym.dwarfEnums instanceof Map ? Object.fromEntries(sym.dwarfEnums) : {},
    regions:app?.store?.get?.('regions') || [],
    capped:!!sym.capped,
    symbolTruth:sym.symbolTruth || null,
    allSeedsExact:sym.allSeedsExact === true,
    functionStartsComplete:sym.functionStartsComplete === true,
    functionStartsCapped:!!sym.functionStartsCapped,
    functionDiscovery:sym.functionDiscovery || null,
    nameProvenance:Array.from(sym.addrs, (addr) => sym.nameProvenance?.get?.(addr.toString()) || null),
    functionProvenance:Array.from(sym.funcs, (addr) => sym.functionProvenance?.get?.(addr.toString()) || null),
    guessed:!!sym.guessed,
    functionTopologyRevision:Number(sym.functionTopologyRevision || 0),
    functionTopologyEnds:Array.from(sym.functionTopologyEnds?.entries?.() || []),
  };
}

function captureShapes(shapes) {
  if (!(shapes instanceof Map)) return null;
  return {
    entries:Array.from(shapes.entries()),
    complete:shapes.complete,
    capped:shapes.capped,
    unsupported:shapes.unsupported,
    incompleteReason:shapes.incompleteReason ?? null,
  };
}

// REG-AUTO-RETRY (tests/analysis-resume-persistence.test.mjs and
// tests/ux-review-51-staged-auto-analysis.test.mjs): a graph with no
// successful reader is different from a region containing zero edges.
export function noProgramRegionsRead(scan) {
  const coverage = scan?.completeness;
  return coverage?.regionCount === 0 && coverage.expectedRegionCount > 0;
}

function exhaustiveDiscovery(symbols) {
  return symbols?.functionStartsComplete === true && symbols.functionDiscovery?.complete === true
    && symbols.functionDiscovery.skippedLargeExactSeeds !== true
    && !symbols.functionStartsCapped && !symbols.functionDiscovery.capped;
}

// PR #10239 (tests/x86-64-analysis-completion.test.mjs): a symbols-only
// checkpoint can add a 501st function without replacing the old one-edge scan.
// Keep the exact starts inside the scan so a later save cannot relabel it.
// Keep an independent copy so even in-place changes to the symbol checkpoint
// cannot silently change the evidence for this scan.
function captureProgramScan(app) {
  const scan = app?.programScan;
  if (!scan) return null;
  if (Object.hasOwn(scan, 'exhaustiveStarts')) return scan;
  const current = !app.program || app.program.gen === app.symbols?.gen;
  return { ...scan, exhaustiveStarts:current && exhaustiveDiscovery(app.symbols) ? app.symbols.funcs.slice() : null };
}

function matchesDiscovery(scan, symbols) {
  const starts = scan.exhaustiveStarts;
  return exhaustiveDiscovery(symbols) && starts instanceof BigUint64Array
    && starts.length === symbols.funcs.length
    && starts.every((address, i) => address === symbols.funcs[i]);
}

// REG-DISCOVERY-REFRESH (tests/x86-64-analysis-completion.test.mjs):
// confirming existing starts can finish discovery without changing gen.
export function hasStaleDiscoveryReason(program, symbols) {
  const reasons = program?.completeness?.reasons;
  return exhaustiveDiscovery(symbols) && Array.isArray(reasons) && reasons.includes('function-discovery-incomplete');
}

export function reusableProgramScan(scan, symbols) {
  if (!scan || noProgramRegionsRead(scan)) return null;
  if (!hasStaleDiscoveryReason(scan, symbols)) return scan;
  const reasons = scan.completeness.reasons.filter(reason => reason !== 'function-discovery-incomplete');
  // Only another scan can prove completion. If independent limits remain,
  // retain the observed edges and remove only the obsolete diagnostic.
  if (!reasons.length && !scan.unsupported && !scan.callsCapped && !scan.refsCapped && !scan.callKindIncomplete) return null;
  return { ...scan, completeness:{ ...scan.completeness, complete:false, reasons } };
}

function hasLiveTree(autoReport) {
  const tree = autoReport?.report?.wasmAnalysis?.virtualTree;
  return !!tree && typeof tree === 'object' && Object.values(tree).some(value => typeof value === 'function');
}

// REG-PATCH-RESTORE (tests/ux-review-51-staged-auto-analysis.test.mjs):
// strings and graph can be saved separately. A patch at offset 4 must
// never certify an older unpatched index during a later checkpoint.
function checkpointPatchKey(app, index) {
  if (!index || (index.__hexSourceGeneration ?? 1) !== artifactSourceGeneration(app)) return null;
  const key = artifactPatchKey(app);
  return key ? stableDigest(key) : '';
}

const restoredIndexes = new WeakMap();
function installCheckpoint(app, index, key = '') {
  restoredIndexes.set(index, {
    owner:sourceObjectId(app), backend:sourceObjectId(app.backend), file:sourceObjectId(app.store?.get?.('file')),
    epoch:app.backend?.gen, slice:app.store?.get?.('sliceIndex'), key,
  });
  bindCheckpointSource(app, index);
}

// REG-PATCH-RESTORE (tests/analysis-resume-persistence.test.mjs):
// the analysis loads before the delta. A saved byte 1 cannot serve byte 2,
// and matching patches cannot certify a checkpoint after a file switch.
export function bindCheckpointSource(app, index) {
  const checkpoint = restoredIndexes.get(index);
  if (!checkpoint || checkpoint.owner !== sourceObjectId(app) ||
      checkpoint.backend !== sourceObjectId(app.backend) || checkpoint.epoch !== app.backend?.gen ||
      checkpoint.file !== sourceObjectId(app.store?.get?.('file')) || checkpoint.slice !== app.store?.get?.('sliceIndex')) return;
  const key = artifactPatchKey(app);
  const generation = artifactSourceGeneration(app);
  const matches = checkpoint.key === (key ? stableDigest(key) : '');
  Object.defineProperty(index, '__hexSourceGeneration', {value:matches ? generation : 0, configurable:true});
}

export function captureAppAnalysisState(app, fields = null) {
  const wanted = fields == null ? null : new Set(fields);
  const has = (name) => wanted == null || wanted.has(name);
  const out = { schemaVersion:SESSION_SCHEMA, savedAt:Date.now() };
  if (has('symbols')) out.symbols = captureSymbols(app);
  if (has('strings')) {
    out[STRING_INDEX_KEY] = app?.stringIndex ?? null;
    out.stringPatchKey = checkpointPatchKey(app, app?.stringIndex);
    // The tag on the rows is not enumerable. Without it a restored index of the
    // engine was scanned again when Strings was opened.
    out[STRING_ENGINE_KEY] = app?.stringIndex?.__hexAutoWasm === true;
  }
  if (has('programScan') || has('programKey')) {
    const unread = noProgramRegionsRead(app?.programScan);
    if (has('programScan')) {
      out.programScan = unread ? null : captureProgramScan(app);
      out.programPatchKey = checkpointPatchKey(app, app?.program);
    }
    if (has('programKey')) out.programKey = unread ? null : app?.programKey ?? null;
  }
  if (has('shapes')) out.shapes = captureShapes(app?.shapes);
  if (has('schemas')) out.schemas = app?.schemas ?? null;
  // REG-RESUME-LIVE-REPORT (analysis-resume-persistence.test.mjs). A report
  // with a folder tree carries functions, which storage rejects only after
  // copying everything before them: seconds on a 46 MB binary, and then the
  // whole checkpoint is lost. Clear it explicitly so a newer save does not
  // leave a previous report paired with a newer lastGoal.
  if (has('autoReport')) out.autoReport = hasLiveTree(app?.autoReport) ? null : (app?.autoReport ?? null);
  if (has('lastGoal')) out.lastGoal = app?.lastGoal ?? null;
  return out;
}

// REG-RELOAD-REPORT (tests/reload-resume.test.mjs): what the automatic report
// was computed from, named by content. Generations and serials restart with the
// page, so 174,698 functions before and after a reload never had equal snapshot
// ids. One renamed function or one patched byte must give a different key. The
// graph is a product of these inputs and is scanned again after a reload; its
// totals are left out because the second scan finds 385,803 references where
// the first, made while functions were still being discovered, had 385,667.
export function overviewInputKey(app) {
  const symbols = app?.symbols;
  const program = app?.program;
  const strings = app?.stringIndex;
  const allStrings = strings?.complete !== false;
  if (!symbols?.functionCount || !program || !Array.isArray(strings)) return null;
  const names = [];
  for (const { addr, name } of app.notes?.nameEntries?.() || []) names.push(`${addr}=${name}`);
  const patches = [];
  for (const patch of app.patches?.list?.() || []) {
    patches.push(`${patch.offset}:${Array.from(patch.after || []).join(' ')}`);
  }
  return stableDigest([
    String(app.store?.get?.('architecture') ?? ''),
    Number(symbols.functionCount), Number(symbols.functionTopologyRevision || 0), Number(symbols.addrs?.length ?? 0),
    program.completeness?.complete === true, strings.length, allStrings,
    names.sort(), patches.sort(),
  ]);
}

/**
 * The part of a report that storage accepts. The class trees and the engine
 * indexes behind them (129 MB and live functions on bainary-test) are rebuilt.
 */
export function storableOverview(app) {
  const entry = app?.autoReport;
  const report = entry?.report;
  // Only a finished automatic report has a producer snapshot. An imported or a
  // cancelled one must run again instead of coming back as a result.
  if (!report || !entry.snapshotId || !Array.isArray(report.goals) || report.notes?.includes?.('cancelled')) return null;
  const inputKey = overviewInputKey(app);
  if (!inputKey) return null;
  const { wasmAnalysis: _live, sourceIdentity: _identity, ...rest } = report;
  return {
    inputKey,
    regionId:entry.key ?? null,
    originSnapshotId:report.originSnapshotId ?? entry.snapshotId,
    report:rest,
  };
}

function prepareAnalysisState(app, snapshot) {
  if (!app || !snapshot || snapshot.schemaVersion !== SESSION_SCHEMA) return null;
  const prepared = {};
  let symbols = app.symbols;

  if (snapshot.symbols) {
    /** @type {SymbolIndex & {restoredWithoutObjcOwners?: boolean}} */
    const sym = new SymbolIndex(snapshot.symbols);
    // Symbol checkpoints do not serialize the ObjC IMP owner graph. The
    // Explorer can request it lazily before classifying this restored index.
    sym.restoredWithoutObjcOwners = true;
    sym.guessed = !!snapshot.symbols.guessed;
    sym.functionTopologyRevision = Number(snapshot.symbols.functionTopologyRevision || 0);
    sym.functionTopologyEnds = new Map(snapshot.symbols.functionTopologyEnds || []);
    const noteEntries = app.notes?.nameEntries?.() || [];
    if (typeof sym.renameMany === 'function') sym.renameMany(noteEntries, { replace: true });
    else for (const entry of noteEntries) sym.rename(entry.addr, entry.name);
    prepared.symbols = sym;
    symbols = sym;
  }

  if (Object.prototype.hasOwnProperty.call(snapshot, STRING_INDEX_KEY) && snapshot[STRING_INDEX_KEY] != null) {
    prepared.stringIndex = snapshot[STRING_INDEX_KEY];
    prepared.stringIndexEngine = snapshot[STRING_ENGINE_KEY] === true;
  }

  // REG-AUTO-RETRY (tests/analysis-resume-persistence.test.mjs): older
  // sessions saved a graph even if none of the requested regions was read.
  // Preserve independent checkpoints and any actual partial coverage.
  if (Object.prototype.hasOwnProperty.call(snapshot, 'programScan') && snapshot.programScan != null
      && !noProgramRegionsRead(snapshot.programScan)) {
    const primary = app.codeRegion?.() || null;
    // REG-DISCOVERY-RESUME (tests/x86-64-analysis-completion.test.mjs):
    // old skippedLargeExactSeeds snapshots also persisted a complete graph.
    // Keep observed edges but downgrade both the scan cache and live index.
    const scan = snapshot.programScan;
    const exhaustive = matchesDiscovery(scan, symbols) && !symbols.functionStartsCapped;
    const reasons = Array.isArray(scan.completeness?.reasons) ? scan.completeness.reasons : [];
    // A partial legacy scan may have no diagnostic of its own. Keep its
    // independent limitation even after the discovery reason is resolved.
    const unnamedLimit = !reasons.length && (scan.completeness?.complete === false || scan.complete === false || scan.truncated);
    prepared.programScan = exhaustive ? scan : {
      ...scan, exhaustiveStarts:null, complete:false, truncated:true,
      completeness:{
        ...scan.completeness, complete:false,
        reasons:[...new Set([...(unnamedLimit ? ['program-analysis-incomplete'] : reasons), 'function-discovery-incomplete'])],
      },
    };
    prepared.programKey = Object.prototype.hasOwnProperty.call(snapshot, 'programKey') ? snapshot.programKey : null;
    prepared.program = new ProgramIndex(prepared.programScan, symbols, primary);
  }

  if (snapshot.shapes?.entries) {
    if (!Array.isArray(snapshot.shapes.entries)) throw new TypeError('analysis-resume-shapes-invalid');
    prepared.shapes = defineShapeMeta(new Map(snapshot.shapes.entries), snapshot.shapes);
  }

  if (Object.prototype.hasOwnProperty.call(snapshot, 'schemas') && snapshot.schemas != null) prepared.schemas = snapshot.schemas;
  if (Object.prototype.hasOwnProperty.call(snapshot, 'autoReport') && snapshot.autoReport != null) prepared.autoReport = snapshot.autoReport;
  if (Object.prototype.hasOwnProperty.call(snapshot, 'lastGoal') && snapshot.lastGoal != null) prepared.lastGoal = snapshot.lastGoal;
  return prepared;
}

export function applyAppAnalysisState(app, snapshot) {
  let prepared;
  try { prepared = prepareAnalysisState(app, snapshot); }
  catch { return false; }
  if (!prepared) return false;

  let restored = false;
  if (prepared.symbols) {
    app.symbols = prepared.symbols;
    app.viewer?.setSymbols?.(prepared.symbols);
    if (typeof app.syncSymbolsStore === 'function') app.syncSymbolsStore(true);
    else app.store?.set?.({ symbolsGen: prepared.symbols?.gen ?? 0, symbolsReady: true });
    restored = true;
  }
  if (Object.prototype.hasOwnProperty.call(prepared, 'stringIndex')) {
    app.stringIndex = prepared.stringIndex;
    if (Array.isArray(app.stringIndex)) {
      Object.defineProperty(app.stringIndex, '__hexAutoWasm', { value:prepared.stringIndexEngine === true, configurable:true });
      installCheckpoint(app, app.stringIndex, snapshot.stringPatchKey);
    }
    restored = true;
  }
  if (Object.prototype.hasOwnProperty.call(prepared, 'programScan')) {
    app.programScan = prepared.programScan;
    app.programKey = prepared.programKey;
    app.program = prepared.program;
    installCheckpoint(app, app.program, snapshot.programPatchKey);
    restored = true;
  }
  if (prepared.shapes) { app.shapes = prepared.shapes; restored = true; }
  if (Object.prototype.hasOwnProperty.call(prepared, 'schemas')) { app.schemas = prepared.schemas; restored = true; }
  if (Object.prototype.hasOwnProperty.call(prepared, 'autoReport')) { app.autoReport = prepared.autoReport; restored = true; }
  if (Object.prototype.hasOwnProperty.call(prepared, 'lastGoal')) { app.lastGoal = prepared.lastGoal; restored = true; }
  app.updateChrome?.();
  return restored;
}

export class AnalysisResumeStore {
  constructor(options = {}) {
    this.indexedDB = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB;
    this.storage = options.storage === undefined ? globalThis.navigator?.storage : options.storage;
    const identity = options.analysisIdentity ?? runtimeAnalysisIdentity(options.globalObject ?? globalThis);
    if (typeof identity !== 'string' || !identity.trim()) throw new TypeError('analysis-resume-identity-invalid');
    this.analysisIdentity = identity.trim().toLowerCase();
    this.dbPromise = null;
    this.writeChain = Promise.resolve();
    this.fileWriteChain = Promise.resolve();
    this.persistRequest = null;
    /** Why the last load() had nothing: 'none' or 'version'. */
    this.lastMiss = null;
  }

  async db() {
    if (!this.indexedDB) return null;
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      const request = this.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          try { db.close(); } catch {}
          return;
        }
        settled = true;
        db.onversionchange = () => { try { db.close(); } catch {} this.dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(request.error || new Error('analysis-resume-open-failed'));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error('analysis-resume-open-blocked'));
      };
    }).catch((error) => {
      this.dbPromise = null;
      throw error;
    });
    return this.dbPromise;
  }

  async get(key) {
    const db = await this.db();
    if (!db) return null;
    const tx = db.transaction(STORE, 'readonly');
    const value = await idbRequest(tx.objectStore(STORE).get(key));
    await txDone(tx);
    return value ?? null;
  }

  async put(key, value) {
    const db = await this.db();
    if (!db) return false;
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    await txDone(tx);
    return true;
  }

  async putMany(entries) {
    const db = await this.db();
    if (!db) return false;
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const [key, value] of entries) store.put(value, key);
    await txDone(tx);
    return true;
  }

  async deleteKey(key) {
    const db = await this.db();
    if (!db) return false;
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    await txDone(tx);
    return true;
  }

  async requestPersistentStorage() {
    if (!this.storage?.persist) return false;
    if (this.persistRequest) return this.persistRequest;
    this.persistRequest = (async () => {
      try {
        if (typeof this.storage.persisted === 'function' && await this.storage.persisted()) return true;
        return !!(await this.storage.persist());
      } catch { return false; }
    })();
    return this.persistRequest;
  }

  async deleteSessionsForBinary(binaryId) {
    if (!binaryId) return false;
    const db = await this.db();
    if (!db) return false;
    const targetBinaryId = String(binaryId);
    const prefix = `${SESSION_PREFIX}${targetBinaryId}:`;
    const overviewPrefix = `${OVERVIEW_PREFIX}${targetBinaryId}:`;
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const txPromise = txDone(tx);
    const request = store.openKeyCursor();
    const cursorDone = new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (!cursor) {
            resolve();
            return;
          }
          const key = cursor.primaryKey !== undefined ? cursor.primaryKey : cursor.key;
          // Key-only cursor (no value reads): the slice suffix must be all digits,
          // so a binary id that itself contains ':' cannot claim another's sessions.
          const own = key == null ? null : [prefix, overviewPrefix].find((start) => String(key).startsWith(start));
          const matches = own != null && /^\d+$/.test(String(key).slice(own.length));
          if (matches) {
            store.delete(key);
          }
          cursor.continue();
        } catch (error) {
          try { tx.abort(); } catch {}
          reject(error);
        }
      };
      request.onerror = () => {
        try { tx.abort(); } catch {}
        reject(request.error || new Error('indexeddb-request-failed'));
      };
    });
    await Promise.all([cursorDone, txPromise]);
    return true;
  }

  async saveLastFile(file, meta = {}) {
    if (!file || typeof file.slice !== 'function') return false;
    const task = async () => {
      const previous = await this.get(LAST_FILE_META_KEY).catch(() => null)
        || await this.get(LAST_FILE_KEY).catch(() => null);
      const supersededBinaryId = previous?.binaryId || previous?.supersededBinaryId || null;
      const savedAt = Date.now();
      const baseMeta = {
        schemaVersion:LAST_FILE_SCHEMA,
        name:String(file.name || 'binary'),
        type:String(file.type || ''),
        lastModified:Number(file.lastModified || Date.now()),
        size:Number(file.size || 0),
        ...meta,
        supersededBinaryId:meta.binaryId ? null : supersededBinaryId,
        savedAt,
      };
      const record = {
        ...baseMeta,
        blob:file.slice(0, file.size, file.type || 'application/octet-stream'),
      };
      const saved = await this.putMany([
        [LAST_FILE_KEY, record],
        [LAST_FILE_META_KEY, baseMeta],
      ]);
      if (saved) {
        void this.requestPersistentStorage();
        if (meta.binaryId && supersededBinaryId && supersededBinaryId !== meta.binaryId) {
          const cleanupTask = () => this.deleteSessionsForBinary(supersededBinaryId).catch(() => false);
          const queued = this.writeChain.then(cleanupTask, cleanupTask);
          this.writeChain = queued.catch(() => false);
          await queued;
        }
      }
      return saved;
    };
    const pending = this.fileWriteChain.then(task, task);
    this.fileWriteChain = pending.catch(() => false);
    return pending;
  }

  async updateLastFileMeta(meta = {}) {
    const task = async () => {
      let previousMeta = await this.get(LAST_FILE_META_KEY).catch(() => null);
      if (!previousMeta || previousMeta.schemaVersion !== LAST_FILE_SCHEMA) {
        const previous = await this.get(LAST_FILE_KEY).catch(() => null);
        if (!previous?.blob || previous.schemaVersion !== LAST_FILE_SCHEMA) return false;
        const { blob: _ignoredBlob, ...extracted } = previous;
        previousMeta = extracted;
      }
      const supersededBinaryId = previousMeta.supersededBinaryId || null;
      const entries = Object.entries(meta || {});
      const unchanged = !supersededBinaryId
        && entries.every(([key, value]) => previousMeta[key] === value);
      if (unchanged) return true;
      const clearSuperseded = Boolean(meta?.binaryId);
      const nextMeta = { ...previousMeta, ...meta, supersededBinaryId: clearSuperseded ? null : supersededBinaryId, savedAt:Date.now() };
      const saved = await this.put(LAST_FILE_META_KEY, nextMeta);
      if (saved && meta.binaryId && supersededBinaryId && supersededBinaryId !== meta.binaryId) {
        const cleanupTask = () => this.deleteSessionsForBinary(supersededBinaryId).catch(() => false);
        const queued = this.writeChain.then(cleanupTask, cleanupTask);
        this.writeChain = queued.catch(() => false);
        await queued;
      }
      return saved;
    };
    const pending = this.fileWriteChain.then(task, task);
    this.fileWriteChain = pending.catch(() => false);
    return pending;
  }

  async loadLastFile() {
    const [record, meta] = await Promise.all([
      this.get(LAST_FILE_KEY),
      this.get(LAST_FILE_META_KEY).catch(() => null),
    ]);
    if (!record?.blob || record.schemaVersion !== LAST_FILE_SCHEMA) return null;
    const metaMatches = meta
      && meta.schemaVersion === LAST_FILE_SCHEMA
      && meta.name === record.name
      && meta.size === record.size
      && meta.lastModified === record.lastModified;
    const merged = metaMatches ? { ...record, ...meta, blob:record.blob } : record;
    let file;
    if (typeof File === 'function') {
      file = new File([merged.blob], merged.name || 'binary', { type:merged.type || '', lastModified:merged.lastModified || Date.now() });
    } else {
      file = merged.blob;
      try { Object.defineProperty(file, 'name', { value:merged.name || 'binary', configurable:true }); } catch { /* test/runtime fallback */ }
    }
    return { ...merged, file };
  }

  async save(binaryId, sliceIndex, patch) {
    if (!binaryId || !validSliceIndex(sliceIndex)) return false;
    const task = async () => {
      const key = sessionKey(binaryId, sliceIndex);
      const observed = await this.get(key);
      const previous = observed?.schemaVersion === SESSION_SCHEMA
        && observed.analysisIdentity === this.analysisIdentity
        && observed.binaryId === String(binaryId)
        && observed.sliceIndex === sliceIndex
        ? observed
        : { schemaVersion:SESSION_SCHEMA, analysisIdentity:this.analysisIdentity, binaryId:String(binaryId), sliceIndex };
      const next = {
        ...previous,
        ...patch,
        schemaVersion:SESSION_SCHEMA,
        analysisIdentity:this.analysisIdentity,
        binaryId:String(binaryId),
        sliceIndex,
        savedAt:Date.now(),
      };
      delete next.stringIndex; // Retire the unversioned rows and cursor on any checkpoint.
      return this.put(key, next);
    };
    const pending = this.writeChain.then(task, task);
    this.writeChain = pending.catch(() => false);
    return pending;
  }

  async load(binaryId, sliceIndex) {
    if (!binaryId || !validSliceIndex(sliceIndex)) return null;
    const key = sessionKey(binaryId, sliceIndex);
    const isValid = (record) => record?.schemaVersion === SESSION_SCHEMA
      && record.analysisIdentity === this.analysisIdentity
      && record.binaryId === String(binaryId)
      && record.sliceIndex === sliceIndex;
    const value = await this.get(key);
    this.lastMiss = null;
    if (isValid(value)) {
      delete value.stringIndex;
      return value;
    }
    this.lastMiss = value?.binaryId === String(binaryId) && value.analysisIdentity !== this.analysisIdentity ? 'version' : 'none';
    if (value != null) {
      const task = async () => {
        const latest = await this.get(key);
        if (latest == null || isValid(latest)) return false;
        if (
          !Object.is(latest.savedAt, value.savedAt)
          || !Object.is(latest.schemaVersion, value.schemaVersion)
          || !Object.is(latest.analysisIdentity, value.analysisIdentity)
          || !Object.is(latest.binaryId, value.binaryId)
          || !Object.is(latest.sliceIndex, value.sliceIndex)
        ) {
          return false;
        }
        return this.deleteKey(key);
      };
      const pending = this.writeChain.then(task, task);
      this.writeChain = pending.catch(() => false);
      await pending.catch(() => false);
    }
    return null;
  }

  /*
   * The automatic report has its own record. It is 10 MB on bainary-test, and
   * save() copies the whole session on every checkpoint.
   */
  async saveOverview(binaryId, sliceIndex, overview) {
    if (!binaryId || !validSliceIndex(sliceIndex) || !overview?.inputKey || !overview.report) return false;
    const task = () => this.put(`${OVERVIEW_PREFIX}${binaryId}:${sliceIndex}`, {
      ...overview,
      schemaVersion:SESSION_SCHEMA,
      analysisIdentity:this.analysisIdentity,
      binaryId:String(binaryId),
      sliceIndex,
    });
    const pending = this.writeChain.then(task, task);
    this.writeChain = /** @type {Promise<any>} */ (pending.catch(() => false));
    return pending;
  }

  async loadOverview(binaryId, sliceIndex) {
    if (!binaryId || !validSliceIndex(sliceIndex)) return null;
    const value = await this.get(`${OVERVIEW_PREFIX}${binaryId}:${sliceIndex}`);
    return value?.schemaVersion === SESSION_SCHEMA && value.analysisIdentity === this.analysisIdentity
      && value.binaryId === String(binaryId) && value.sliceIndex === sliceIndex ? value : null;
  }

  async delete(binaryId, sliceIndex) {
    if (!binaryId || !validSliceIndex(sliceIndex)) return false;
    const key = sessionKey(binaryId, sliceIndex);
    const task = () => this.deleteKey(key);
    const pending = this.writeChain.then(task, task);
    this.writeChain = pending.catch(() => false);
    return pending;
  }

}
