import { requestUsesEngine } from '../../core/hex-engine-bridge.js';
import { isStringCandidate, isUnmappedFileRegion } from '../../binary/region-lookup.js';
import { classifyFunction, discoverSubsystems } from '../../recognition/classifier.js';
import { recognitionVendorContext } from '../library-code.js';
import { reportBeforeEdit } from '../auto-report-identity.js';
import { incompleteResult } from '../status.js';
import { assertAnalysisSnapshot } from './snapshot.js';
import { STRING_SCAN_BUDGET, canReplayStringCursor, resumeRequestedStrings, CompactStringTable, computeStringBatchBudget, createStringCursor, scanStringBatch } from '../../string-budget.js';
import { jsonSafe, stableDigest } from '../../core/identity/index.js';

const REPORT_BINDINGS = new WeakMap();
const STRING_STATES = new WeakMap();
const BACKEND_IDS = new WeakMap();
let nextBackendId = 1;
const CANONICAL_VERDICTS = new Set(['confirmed','supported','likely','inconclusive','unverified','contradicted','unknown']);

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('AbortError');
  error.name = 'AbortError';
  return error;
}

function abortIfNeeded(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function pageOf(page = {}) {
  const offset = page.offset ?? 0;
  const limit = page.limit ?? 200;
  return {
    offset: typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
    limit: typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? Math.min(5000, limit) : 200,
  };
}

function sameSnapshot(left, right) {
  return !!left && !!right && left.snapshotId === right.snapshotId;
}

function queryText(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function claimIdFilter(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('analysis-product-claim-id-invalid');
  return value.trim();
}
function verdictFilter(values) {
  if (!Array.isArray(values) || !values.length) return null;
  if (values.some((value) => typeof value !== 'string' || !value.trim())) throw new TypeError('analysis-product-verdict-invalid');
  const set = new Set();
  for (const value of values) {
    const norm = value.trim().toLowerCase();
    if (!CANONICAL_VERDICTS.has(norm)) throw new TypeError('analysis-product-verdict-invalid');
    set.add(norm);
  }
  return set;
}
function functionAddress(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError('analysis-product-function-id-invalid');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('analysis-product-function-id-invalid');
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text)) throw new TypeError('analysis-product-function-id-invalid');
    return BigInt(text);
  }
  throw new TypeError('analysis-product-function-id-invalid');
}

function canonicalRecognitionConfidence(value) {
  // REG-RESULT-HARDENED (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // #6109 preserves a zero for malformed, present inputs. Only a measured
  // zero should display as 0% when semantic analysis is unavailable.
  if (Number.isFinite(value) && value >= 0 && value <= 1) {
    return { confidence:value, confidenceCertainty:'confirmed' };
  }
  return { confidence:value == null ? null : 0, confidenceCertainty:'unknown' };
}

async function assertCurrentSnapshot(app, snapshot, options = {}) {
  abortIfNeeded(options.signal);
  // Product surface answers carry snapshot-attributed evidence, so the caller
  // supplied envelope must satisfy the same canonical AnalysisSnapshot
  // contract AnalysisQueryAPI enforces before any query. snapshotId string
  // equality alone would accept a forged envelope whose other identity fields
  // are missing or contradictory while it names the current snapshot (#5344).
  assertAnalysisSnapshot(snapshot);
  const current = await app.analysisQueries.snapshot(options);
  abortIfNeeded(options.signal);
  if (!sameSnapshot(snapshot, current)) {
    const error = new Error('analysis-product-snapshot-stale');
    error.name = 'AnalysisSnapshotStaleError';
    error.code = 'ANALYSIS_SNAPSHOT_STALE';
    throw error;
  }
}

function queryEnvelope(snapshot, value, completeness, status = {}, page = null) {
  return Object.freeze({
    snapshotId: snapshot.snapshotId,
    analysisEpoch: snapshot.analysisEpoch,
    completeness,
    value,
    status: Object.freeze({ ...status, completeness }),
    page,
  });
}

/**
 * REG-UI-UNMAPPED-STRINGS: an ELF section without SHF_ALLOC (.shstrtab,
 * .strtab, ...) is listed with vmAddr 0 and no read/write/exec permission. Its
 * strings have no memory address: prog.elf's Strings tab opened with
 * ".rodata 0x00000001", ".text 0x00000009", ... (section names from .shstrtab,
 * shown as if they were addresses) ahead of the program's own strings. Such
 * regions are scanned last and rendered with their file offset.
 * Regression: tests/reg-ui-unmapped-strings.test.mjs.
 */
export { isUnmappedFileRegion };

/** REG-UI-UNMAPPED-STRINGS: file offset of a string from a non-loaded section. */
export function unmappedStringFileOffset(item) {
  try {
    const region = item?.region;
    if (region?.fileOffset == null || item?.addr == null) return null;
    if (typeof item.addr === 'boolean' || typeof region.fileOffset === 'boolean' || typeof region.vmAddr === 'boolean') return null;
    if (typeof item.addr === 'string' && item.addr.trim() === '') return null;
    if (typeof region.fileOffset === 'string' && region.fileOffset.trim() === '') return null;
    if (typeof region.vmAddr === 'string' && region.vmAddr.trim() === '') return null;
    const addr = BigInt(item.addr);
    const vmAddr = BigInt(region.vmAddr ?? 0n);
    const fileOffset = BigInt(region.fileOffset);
    const delta = addr - vmAddr;
    if (delta < 0n) return null;
    const off = fileOffset + delta;
    return off >= 0n ? off : null;
  } catch { return null; }
}

function stringPriority(region) {
  if (isUnmappedFileRegion(region)) return 3;
  const section = region?.section || '';
  if (region?.cstrings || /^__(cstring|objc_methname|objc_classname|swift5_reflstr|oslogstring)$/.test(section)) return 0;
  if (/string|objc_method|objc_class|ustring/i.test(section)) return 1;
  return 2;
}

function backendInstanceId(backend) {
  if (!backend || (typeof backend !== 'object' && typeof backend !== 'function')) return 'none';
  let id = BACKEND_IDS.get(backend);
  if (!id) { id = nextBackendId++; BACKEND_IDS.set(backend, id); }
  return `b${id}`;
}

function canonicalDimensionToken(value, fallback) {
  if (value == null || (typeof value === 'string' && !value)) return fallback;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    const text = String(value);
    return `p:${typeof value}:${text.length}:${text}`;
  }
  try { return `s:${stableDigest(jsonSafe(value))}`; } catch { return `s:opaque:${typeof value}`; }
}

function canonicalSliceStateDimension(app, snapshot = null) {
  // The state key must track the same identity dimensions the snapshot uses:
  // backend instance, binaryId, analysis generation, and type-preserving slice
  // index (#5585). Omitting binaryId or backend identity lets a newly loaded
  // binary at the same gen/slice inherit stale string rows.
  const backendId = backendInstanceId(app?.backend);
  const binaryId = canonicalDimensionToken(snapshot?.binaryId ?? app?.backend?.binaryId ?? null, 'unbound');
  const gen = canonicalDimensionToken(app?.backend?.gen ?? snapshot?.analysisEpoch ?? 0, '0');
  const slice = canonicalDimensionToken(app?.store?.get?.('sliceIndex'), '-1');
  return `${backendId}|${binaryId}|${gen}|${slice}`;
}

function newStringState(app, snapshot, { epochReset, autoWasm }) {
  const regions = app.store?.get?.('regions') || [];
  const targets = regions.filter((region) => region?.size > 0n &&
    isStringCandidate(region))
    .sort((a, b) => stringPriority(a) - stringPriority(b));
  const current = app.store?.get?.('currentRegion') || null;
  if (!targets.length && current?.size > 0n && !current.stringMetadata) targets.push(current);
  const totalInputBytes = targets.reduce((sum, r) => sum + Number(r?.size || 0), 0);
  const batchConfig = computeStringBatchBudget(totalInputBytes, STRING_SCAN_BUDGET);
  const epoch = Number(app?.backend?.gen ?? snapshot?.analysisEpoch ?? 0);
  const sliceIndex = Number(app?.store?.get?.('sliceIndex') ?? -1);
  return {
    key: canonicalSliceStateDimension(app, snapshot),
    backendId: backendInstanceId(app?.backend),
    binaryId: canonicalDimensionToken(snapshot?.binaryId ?? app?.backend?.binaryId ?? null, 'unbound'),
    batchConfig,
    autoWasm,
    requestedBytes:0,
    targets,
    totalRegions: targets.length,
    cursor: createStringCursor({ regionIndex: 0, byteOffset: 0, acceptedInRegion: 0, epoch, sliceIndex }),
    table: new CompactStringTable(),
    scannedBytes: 0,
    gaps: new Map(),
    batchExhausted: false,
    canContinue: targets.length > 0,
    complete: targets.length === 0,
    truncationReason: null,
    epochReset,
    recentMatches: [],
    inFlight: null,
  };
}

function stringState(app, snapshot, autoWasm) {
  const key = canonicalSliceStateDimension(app, snapshot);
  let state = STRING_STATES.get(app);
  // REG-INDEX-STRICT: neither a manual prefix nor its pending producer
  // can supply strict evidence, even when the binary and slice match.
  if (!state || state.key !== key || state.autoWasm !== autoWasm) {
    const nextBackendId = backendInstanceId(app?.backend);
    const nextBinaryId = canonicalDimensionToken(snapshot?.binaryId ?? app?.backend?.binaryId ?? null, 'unbound');
    const epochReset = Boolean(
      state && state.key !== key &&
      state.backendId === nextBackendId &&
      state.binaryId === nextBinaryId &&
      (state.table.length > 0 || state.cursor.regionIndex > 0 || state.cursor.byteOffset > 0),
    );
    state = newStringState(app, snapshot, { epochReset, autoWasm });
    STRING_STATES.set(app, state);
  }
  return state;
}

// REG-DEVICE-REPORT-12 (tests/investigation-report.test.mjs): Explorer
// may have rows before app.stringIndex exists. A synchronous export must
// neither scan nor borrow a previous binary, generation or slice's table.
export function cachedProductStrings(app, limit, matchesOnly = false) {
  const state = STRING_STATES.get(app);
  if (!state || state.key !== canonicalSliceStateDimension(app)) return null;
  const rows = matchesOnly ? [] : state.table.sliceRows(0, pageOf({ limit }).limit);
  return { rows, total: state.table.length, complete: state.complete, matches: state.recentMatches };
}

function waitForShared(entry, signal) {
  if (signal?.aborted) {
    // A signal that died before this waiter registered owns nothing, but the
    // entry may be a just-started producer with no other consumer (#5793):
    // leaving it running would keep a zero-waiter backend request alive with
    // nobody able to cancel it.
    if (entry.waiters === 0 && !entry.settled) {
      void Promise.resolve(entry.promise).catch(() => {});
      entry.cancel?.();
    }
    throw abortError(signal);
  }
  entry.waiters++;
  if (!signal) return entry.promise.finally(() => { entry.waiters = Math.max(0, entry.waiters - 1); });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      fn(value);
    };
    const onAbort = () => {
      if (settled) return;
      entry.waiters = Math.max(0, entry.waiters - 1);
      signal.removeEventListener('abort', onAbort);
      settled = true;
      if (entry.waiters === 0) entry.cancel?.();
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once:true });
    entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
    if (signal.aborted) {
      onAbort();
      return;
    }
  });
}

async function scanNextStringBatch(app, state, options = {}, maxWorkBytes = STRING_SCAN_BUDGET.inputBytes, filteredPage = null) {
  if (!state.canContinue || state.batchExhausted) return false;
  if (!state.inFlight) {
    const controller = new AbortController();
    // REG-INDEX-ROLLBACK: B may be malformed when C is cancelled. Publish
    // neither its skipped cursor nor any rows from this batch on abort.
    const before = state.cursor;
    const cursor = createStringCursor(before);
    const table = state.table.forkForAppend();
    const entry = { waiters:0, retired:false, settled:false, cancel:null, promise:null };
    entry.cancel = () => {
      if (entry.retired) return;
      entry.retired = true;
      controller.abort('cancelled');
      if (state.inFlight === entry) state.inFlight = null;
    };
    entry.promise = scanStringBatch({
      backend: app.backend,
      targets: state.targets,
      table,
      cursor,
      priorGaps:state.gaps,
      filteredPage,
      autoWasm:state.autoWasm,
      maxWorkBytes:options.completeScan ? maxWorkBytes : Infinity,
      batchConfig: state.batchConfig,
      tableHeapLimit: STRING_SCAN_BUDGET.estimatedHeapBytes,
      signal: controller.signal,
      epoch: state.cursor.epoch,
      // Only a real function observes progress. A truthy non-function would
      // build a callback that throws TypeError on first progress and fail an
      // otherwise healthy scan, so malformed observers are ignored instead.
      onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
    }).then((res) => {
      if (entry.retired) return;
      state.cursor = cursor;
      state.table = table;
      state.requestedBytes = res.requestedBytes;
      state.scannedBytes += res.scannedBytes;
      state.gaps = res.gaps;
      state.complete = res.complete;
      const advanced = state.cursor.regionIndex > before.regionIndex || state.cursor.byteOffset > before.byteOffset
        || state.cursor.acceptedInRegion > before.acceptedInRegion;
      state.canContinue = advanced && !res.retentionLimited && !res.stalled && state.cursor.regionIndex < state.targets.length;
      state.truncationReason = res.truncationReason;
      state.batchExhausted = !res.complete && res.truncationReason !== 'page-full';
    }).finally(() => {
      entry.settled = true;
      if (state.inFlight === entry) state.inFlight = null;
    });
    state.inFlight = entry;
    if (options.signal?.aborted) {
      // The consumer aborted between the outer check and waiter registration:
      // observe the detached promise before cancelling so a cancellation
      // rejection cannot escape as an unhandled promise rejection (#5793).
      void Promise.resolve(entry.promise).catch(() => {});
      entry.cancel?.();
      if (state.inFlight === entry) state.inFlight = null;
    }
  }
  if (!state.inFlight) abortIfNeeded(options.signal);
  else await waitForShared(state.inFlight, options.signal);
  return true;
}

export function canonicalClaimVerdict(item) {
  const raw = item?.verdict ?? item?.evidenceVerdict ?? item?.proof?.verdict ?? item?.claim?.verdict ?? null;
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  return normalized && CANONICAL_VERDICTS.has(normalized) ? normalized : 'unverified';
}

function canonicalClaimId(item, index) {
  const raw = item?.claimId ?? item?.id ?? item?.key;
  if (raw == null) return `claim-${index}`;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim();
}

function canonicalClaimConfidence(value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined;
  return value;
}

function canonicalClaimEvidenceIds(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const ids = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    ids.push(raw.trim());
  }
  return ids;
}

// REG-DEVICE-REPORT-12B: Results and downloaded reports must agree on
// invalid confidence, claim IDs and evidence IDs, and on coverage gaps.
export function canonicalClaimFields(item, index = 0) {
  const claimId = canonicalClaimId(item, index);
  const confidence = canonicalClaimConfidence(item?.confidence);
  const evidenceIds = canonicalClaimEvidenceIds(item?.evidenceIds);
  if (claimId == null || confidence === undefined || evidenceIds == null) return null;
  return { claimId, confidence, evidenceIds };
}

// REG-RESULT-HARDENED: {status:'failed', findings:[]} used to export
// partial coverage while the Results query claimed zero matches.
export function reportHasGaps(report) {
  return incompleteResult(report)
    || report?.stats?.capped === true || report?.stats?.statsComplete === false
    || (Array.isArray(report?.unexamined) && report.unexamined.length > 0);
}

/** Which parts of the main analysis are missing, for the screens (REG-PARTIAL-REASON). */
export function reportCoverage(report) {
  const lanes = Array.isArray(report?.completeness?.lanes) ? report.completeness.lanes : [];
  return { lanes, truncated:report?.truncated === true,
    statsCapped:report?.stats?.capped === true || report?.stats?.statsComplete === false };
}

function claimRows(report, snapshot) {
  const structured = [
    ...(Array.isArray(report?.confirmed) ? report.confirmed : []),
    ...(Array.isArray(report?.pinned) ? report.pinned : []),
    ...(Array.isArray(report?.goals) ? report.goals : []),
  ];
  const source = structured.length
    ? [...structured, ...(Array.isArray(report?.findings) ? report.findings : [])]
    : (report?.findings || report?.results || []);
  if (!Array.isArray(source)) return { rows:[], invalidCount:0 };
  const rows = [];
  // REG-AUTO-OUTCOME (tests/issue-2528-canonical-claims.mjs): a signal ID
  // names a category. Tapping the second occurrence opened the first one.
  // Allocate occurrence IDs before paging, reserving existing deep links.
  const reserved = new Set(source.map(canonicalClaimId));
  const seen = new Set();
  let invalidCount = 0;
  for (let index = 0; index < source.length; index++) {
    const item = source[index];
    // REG-AUTO-OUTCOME: a pin's .function may be an alternative
    // assessment object, not an address. Keep legacy scalar addresses.
    const raw = item?.top?.addr ?? item?.addr ?? item?.address ?? item?.functionAddr ?? item?.function;
    const address = ['string', 'number', 'bigint'].includes(typeof raw) ? raw : null;
    const fields = canonicalClaimFields(item, index);
    if (!fields) {
      invalidCount++;
      continue;
    }
    const { confidence, evidenceIds } = fields;
    let { claimId } = fields;
    if (seen.has(claimId) && item?.claimId == null && item?.id && Array.isArray(item.users)) {
      let suffix = index;
      const category = claimId;
      do { claimId = category + '-' + suffix++; } while (reserved.has(claimId) || seen.has(claimId));
    }
    seen.add(claimId);
    rows.push({
      claimId,
      title:String(item?.title || item?.label || item?.goal?.ja || item?.goal?.en || item?.goal?.text || item?.goal || 'Finding'),
      address,
      verdict:canonicalClaimVerdict(item),
      confidence,
      evidenceIds,
      contradictions:Array.isArray(item?.contradictions) ? item.contradictions : [],
      assumptions:Array.isArray(item?.assumptions) ? item.assumptions : [],
      summary:item?.summary || item?.description || item?.detail || null,
      snapshotId:snapshot.snapshotId,
      // The same after a reload, which gives a stored report a new snapshot.
      originSnapshotId:report?.originSnapshotId ?? snapshot.snapshotId,
      source:item,
    });
  }
  // REG-AUTO-STRUCTURE (tests/issue-2528-canonical-claims.mjs): closing
  // the sheet hid anonymous observations. Append after legacy ID allocation;
  // structural observations never inherit a stored verdict or confidence.
  if (Array.isArray(report?.structuralLeads)) {
    let suffix = 0;
    for (const lead of report.structuralLeads) {
      if (lead?.structuralOnly !== true || !Array.isArray(lead.reasons)) { invalidCount++; continue; }
      let address;
      try { address = functionAddress(lead.addr); }
      catch { invalidCount++; continue; }
      let claimId;
      do { claimId = 'structure-' + suffix++; } while (reserved.has(claimId) || seen.has(claimId));
      rows.push({
        claimId, address, title:'Structural lead', verdict:'unverified', confidence:0,
        evidenceIds:[], contradictions:[], assumptions:[], summary:null, snapshotId:snapshot.snapshotId,
        originSnapshotId:report.originSnapshotId ?? snapshot.snapshotId,
        source:{ addr:address, structuralOnly:true, reasons:lead.reasons },
      });
    }
  }
  return { rows, invalidCount };
}

function findRecognitionRecord(app, address) {
  const records = app?.recognition?.records || [];
  return records.find((row) => {
    // Recognition addresses use the same typed contract as query addresses.
    // A bare BigInt() would stringify Array/object identities (e.g.
    // BigInt(['4096']) === 4096n) and misjoin a malformed record to a real
    // function, so anything outside the canonical form never matches.
    let recordAddress = null;
    try { recordAddress = functionAddress(row.address); } catch { return false; }
    return recordAddress === address;
  }) || null;
}

/* The function model publishes its CFG as `basicBlocks`; older producers used
   `blocks`. Counting only `blocks` left the overview stuck on 「計算中」. */
function functionBlockCount(model) {
  const blocks = model?.basicBlocks || model?.blocks;
  return Array.isArray(blocks) ? blocks.length : 0;
}

export function buildClassificationInput(app, address, result) {
  const owner = app.ownerOf?.(address);
  const model = result?.model || {};
  const semantic = result?.semanticFacts || result?.semantic || {};
  const fn = app.symbols?.functionAt?.(address);
  const instructions = (model.instructions || []).map((item) => ({ mnemonic:item.mnemonic || item.mn || '', operands:item.operands || item.ops || '' }));
  const blocks = model.blocks || [];
  const calls = (semantic.calls || []).map((call) => call?.name).filter(Boolean);
  const writes = (semantic.stores || []).map((store) => store?.location?.key || store?.location?.text || store?.lhsText).filter(Boolean);
  const operations = [];
  for (const store of semantic.stores || []) {
    const op = store?.readModifyWrite?.kind || store?.expression?.op || store?.expression?.name;
    if (op) operations.push(op);
  }
  return {
    address,
    name:app.symbols?.nameAt?.(address) || null,
    architecture:String(app.store?.get?.('architecture') || app.store?.get?.('capability')?.architecture || 'unknown').toLowerCase(),
    size:fn?.end != null && fn.end > fn.start ? Number(fn.end - fn.start) : 0,
    instructions,
    cfg:{ blocks:blocks.length, edges:blocks.reduce((sum, block) => sum + (block.succ?.length || block.successors?.length || 0), 0), exits:blocks.filter((block) => !(block.succ?.length || block.successors?.length)).length, calls:calls.length },
    semantic:{ writes, calls, operations, reads:[], thresholds:[] },
    calls,
    objcClass:owner?.className || null,
    objcSelector:owner?.sel || null,
  };
}

export function createProductSurfaceQueries(app) {
  if (!app?.analysisQueries?.snapshot) throw new TypeError('analysis-query-api-required');
  return Object.freeze({
    snapshot:(options = {}) => app.analysisQueries.snapshot(options),

    async strings(snapshot, query = {}, page = {}, options = {}) {
      await assertCurrentSnapshot(app, snapshot, options);
      const state = stringState(app, snapshot, requestUsesEngine(app, options));
      const initialCursor = state.cursor;
      const needle = queryText(query.text ?? query.query ?? '');
      const { offset, limit } = pageOf(page);
      const wantContinue = options?.continueScan === true || query?.continueScan === true;
      if (wantContinue && state.canContinue) {
        // A sparse page still advances coverage. Do not replay larger
        // prefixes in this same action just because it yielded no rows.
        abortIfNeeded(options.signal);
        state.batchExhausted = false;
        await scanNextStringBatch(app, state, options);
      } else {
        while (true) {
          abortIfNeeded(options.signal);
          const { totalMatches } = state.table.search(needle, offset, limit);
          if (totalMatches >= offset + limit || state.complete || state.batchExhausted || state.cursor.regionIndex >= state.targets.length) break;
          const prevCount = state.table.length;
          const prevRegion = state.cursor.regionIndex;
          const prevByte = state.cursor.byteOffset;
          const filteredPage = needle && !options.completeScan
            ? { needle, remaining: offset + limit - totalMatches } : null;
          const progressed = await scanNextStringBatch(app, state, options, undefined, filteredPage);
          if (progressed === false || (state.table.length === prevCount && state.cursor.regionIndex === prevRegion && state.cursor.byteOffset === prevByte)) break;
        }
      }
      // REG-REQUESTED-INDEX (issue-bainary-L2-strings-continuation): a
      // filtered search should not inherit the first browse page as its scope.
      if (needle && !offset && !options.budget && !wantContinue && options.completeScan === true) {
        await resumeRequestedStrings(state, async remaining => {
          await assertCurrentSnapshot(app, snapshot, options);
          // REG-INDEX-RACE: snapshot validation can also yield. Keep the
          // newer page and its continuation status when replay cannot fit.
          if (!state.canContinue || !canReplayStringCursor(state.cursor, remaining)) return state;
          state.batchExhausted = false;
          await scanNextStringBatch(app, state, options, remaining);
          return state;
        }, options.signal, initialCursor === state.cursor);
      }
      const { rows: value, totalMatches } = state.table.search(needle, offset, limit);
      const globallyComplete = state.complete === true;
      const next = offset + value.length < totalMatches || (!globallyComplete && value.length === limit) ? offset + value.length : null;
      await assertCurrentSnapshot(app, snapshot, options);
      // REG-DEVICE-REPORT-12B (tests/investigation-report.test.mjs): the first
      // hit for a query can be far beyond the export sample. Keep only its
      // bounded first page with this validated slice, without a second search.
      if (needle && offset === 0) {
        state.recentMatches = value.slice(0, 256).map(({ addr, text, region }) =>
          ({ addr, text: text.slice(0, 257), region }));
      }
      const partiallyScanned = [];
      const unscanned = [];
      for (const [index, gap] of state.gaps) {
        if (index < state.cursor.regionIndex) (gap.partial ? partiallyScanned : unscanned).push(state.targets[index].id);
      }
      for (let i = state.cursor.regionIndex; i < state.targets.length; i++) {
        const partial = i === state.cursor.regionIndex && state.cursor.byteOffset > 0;
        (partial ? partiallyScanned : unscanned).push(state.targets[i].id);
      }
      const scannedRegions = state.totalRegions - partiallyScanned.length - unscanned.length;
      const epochReset = state.epochReset;
      if (epochReset) state.epochReset = false;
      return queryEnvelope(snapshot, value, globallyComplete ? 'complete' : 'partial', {
        reason:globallyComplete ? null : state.truncationReason || 'string-artifact-incomplete',
        producer:'canonical-product-string-artifact/v1',
        scannedRegions,
        totalRegions:state.totalRegions,
        scannedBytes:state.scannedBytes,
        scannedCount:state.table.length,
        // Hits so far. `total` stays null until every region was read.
        matchedCount:totalMatches,
        canContinue:state.canContinue,
        estimatedHeapBytes:state.table.estimatedHeapBytes,
        cursor:{ ...state.cursor },
        epochReset,
        partiallyScannedRegions:partiallyScanned,
        unscannedRegions:unscanned,
      }, { offset, limit, returned:value.length, total:globallyComplete ? totalMatches : null, next });
    },

    async claims(snapshot, query = {}, page = {}, options = {}) {
      await assertCurrentSnapshot(app, snapshot, options);
      const report = app?.autoReport?.report ?? null;
      if (!report || typeof report !== 'object') {
        // REG-RESULTS-AFTER-EDIT: only a caller that says it shows them as
        // findings from before the edit gets them, and never as complete.
        const earlier = query.beforeEdit === true ? reportBeforeEdit(app) : null;
        if (earlier) {
          let rows = claimRows(earlier, { snapshotId:earlier.snapshotId ?? null }).rows;
          const wanted = claimIdFilter(query.claimId);
          if (wanted != null) rows = rows.filter((row) => row.claimId === wanted);
          const accepted = verdictFilter(query.verdict);
          if (accepted) rows = rows.filter((row) => accepted.has(row.verdict));
          const { offset, limit } = pageOf(page);
          const value = rows.slice(offset, offset + limit);
          return queryEnvelope(snapshot, value, 'partial', { hasReport:false, beforeEdit:true, reason:'claim-report-before-edit', producer:'canonical-claim-adapter/v1' },
            { offset, limit, returned:value.length, total:rows.length, next:offset + value.length < rows.length ? offset + value.length : null });
        }
        return queryEnvelope(snapshot, [], 'complete', { hasReport:false, producer:'canonical-claim-adapter/v1' }, { offset:0, limit:pageOf(page).limit, returned:0, total:0, next:null });
      }
      // Reports generated by InvestigationService carry their origin snapshot
      // identity. A never-bound stale report must not be first-bound to a
      // newer snapshot and re-attributed as current claims. The WeakMap below
      // remains only a fallback for legacy reports without any identity.
      const reportSnapshotId = typeof report.snapshotId === 'string' && report.snapshotId ? report.snapshotId : null;
      const autoSnapshotId = typeof app?.autoReport?.snapshotId === 'string' && app.autoReport.snapshotId ? app.autoReport.snapshotId : null;
      if ((reportSnapshotId != null && reportSnapshotId !== snapshot.snapshotId) ||
        (autoSnapshotId != null && autoSnapshotId !== snapshot.snapshotId)) {
        return queryEnvelope(snapshot, [], 'unsupported', { reason:'claim-report-snapshot-mismatch', producer:'canonical-claim-adapter/v1' }, null);
      }
      const bound = REPORT_BINDINGS.get(report);
      if (bound && bound !== snapshot.snapshotId) {
        return queryEnvelope(snapshot, [], 'unsupported', { reason:'claim-report-snapshot-mismatch', producer:'canonical-claim-adapter/v1' }, null);
      }
      if (!bound) REPORT_BINDINGS.set(report, snapshot.snapshotId);
      const projected = claimRows(report, snapshot);
      let rows = projected.rows;
      const claimId = claimIdFilter(query.claimId);
      if (claimId != null) rows = rows.filter((row) => row.claimId === claimId);
      const accepted = verdictFilter(query.verdict);
      if (accepted) rows = rows.filter((row) => accepted.has(row.verdict));
      const { offset, limit } = pageOf(page);
      const value = rows.slice(offset, offset + limit);
      const sourceInvalid = projected.invalidCount > 0;
      const unexamined = Array.isArray(report.unexamined) ? report.unexamined.length : 0;
      const reportIncomplete = reportHasGaps(report);
      const incomplete = sourceInvalid || reportIncomplete;
      await assertCurrentSnapshot(app, snapshot, options);
      return queryEnvelope(snapshot, value, incomplete ? 'partial' : 'complete', {
        hasReport:true, unexamined,
        ...(Array.isArray(report.notes) && report.notes.length ? { notes:report.notes.filter(n => typeof n === 'string') } : null),
        ...(report.coverageGaps ? { coverageGaps:report.coverageGaps } : null),
        ...(reportIncomplete ? { coverage:reportCoverage(report) } : null),
        reason:reportIncomplete ? 'auto-report-incomplete' : sourceInvalid ? 'claim-source-invalid' : null,
        producer:'canonical-claim-adapter/v1',
      }, { offset, limit, returned:value.length, total:incomplete ? null : rows.length, next:offset + value.length < rows.length ? offset + value.length : null });
    },

    async classification(snapshot, functionId, options = {}) {
      await assertCurrentSnapshot(app, snapshot, options);
      const address = functionAddress(functionId);
      let base = findRecognitionRecord(app, address);
      if (!base && typeof app.ensureRecognition === 'function') {
        await app.ensureRecognition({ signal:options.signal, maxFunctions:350000 });
        base = findRecognitionRecord(app, address);
      }
      abortIfNeeded(options.signal);
      let local = null;
      try { local = await app.analyzeFunctionAt(address, { signal:options.signal }); } catch (error) { if (options.signal?.aborted) throw error; }
      const baseResult = base ? {
        classification:base.classification || 'UNKNOWN',
        ...canonicalRecognitionConfidence(base.confidence),
        evidence:Array.isArray(base.evidence) ? base.evidence.slice() : [],
        knowledgeSourceId:base.knowledgeSourceId || null,
      } : null;
      if (!local?.model) {
        const value = {
          classification:baseResult?.classification || 'UNKNOWN',
          confidence:baseResult?.confidence ?? null,
          confidenceCertainty:baseResult?.confidenceCertainty ?? 'unknown',
          evidence:baseResult?.evidence || [],
          base:baseResult,
          refinement:null,
          subsystems:[],
          refinementReason:'semantic-evidence-unavailable',
        };
        await assertCurrentSnapshot(app, snapshot, options);
        return queryEnvelope(snapshot, value, 'partial', { reason:'semantic-evidence-unavailable', producer:'function-classification-artifact/v1' });
      }
      const input = buildClassificationInput(app, address, local);
      const signature = base?.knowledge?.classification ? {
        classification:base.knowledge.classification,
        confidence:base.knowledgeConfidence || base.knowledge.confidence || 0,
        exact:base.knowledge.exact === true,
        identity:base.knowledge.identity || null,
        name:base.knowledge.names?.[0] || null,
      } : null;
      const refined = classifyFunction(input, { ...recognitionVendorContext(app, address), ...(signature ? { signature } : {}) });
      const subsystems = discoverSubsystems(input);
      const value = {
        classification:refined.classification,
        confidence:refined.confidence,
        evidence:refined.evidence,
        base:baseResult,
        refinement:{ classification:refined.classification, confidence:refined.confidence, evidence:refined.evidence, from:baseResult?.classification || null },
        subsystems,
        refinementReason:baseResult && baseResult.classification !== refined.classification ? 'semantic-evidence-refined-classification' : 'semantic-evidence-confirmed-classification',
        facts:{ instructions:local.instructions || local.model?.instructions?.length || 0, blocks:functionBlockCount(local.model), address },
      };
      await assertCurrentSnapshot(app, snapshot, options);
      return queryEnvelope(snapshot, value, local?.completeness?.complete === false || local?.truncated ? 'partial' : 'complete', {
        reason:local?.truncated ? 'function-analysis-truncated' : local?.completeness?.complete === false ? local.completeness.reason || 'function-analysis-partial' : null,
        producer:'function-classification-artifact/v1',
      });
    },
  });
}
