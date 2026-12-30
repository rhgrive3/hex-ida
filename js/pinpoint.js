/*
 * Audited facade over the preserved implementation.
 *
 * The legacy engine already narrows exact/literal-name queries before
 * verification. Its verification loop accidentally reset the Bayesian prior
 * to the full field universe. Re-fuse the final evidence using the same
 * narrowed candidate set so additional verified evidence cannot reduce
 * confidence merely because a round ran. See issue #274.
 *
 * Automatic analysis also arrives here with a whole-program value-shape index.
 * The legacy pinpoint stages used to call fieldAccess repeatedly per goal even
 * though that worker API can inspect many offsets in one pass. The facade now
 * turns those calls into one superset scan, caches the complete groups, and
 * serves each legacy request from that cache. Requested size filtering is
 * applied after the scan, so batching does not relax the caller's contract.
 */
import {
  pinpointFunction as legacyPinpointFunction,
  pinpointLocation as legacyPinpointLocation,
  groupSites, VERDICT,
} from './pinpoint/location-function.js';
import {
  narrowedPriorCount,
  byRecallLane,
  bestVerdict,
  runFieldPinpointCore,
} from './pinpoint/rank-core.js';
import { withCxxSemanticPreference } from './analysis/query/cxx-semantic-preference.js';
import { entriesAtOffset } from './shapes.js';

export * from './pinpoint/location-function.js';

export const DEFAULT_PER_FUNCTION_BUDGET_MS = 1500;
export const PER_FUNCTION_BUDGET_EXCEEDED_REASON = 'per-function-budget-exceeded';
// REG-PINPOINT-COLD-START (#10138, tests/pinpoint-ui-runtime.mjs).
// Only the UI adapters register a bounded startup handshake. Never call
// initialization methods on an arbitrary user-supplied analysis callback.
export const pinpointWorkerStartup = new WeakMap();
const DEFAULT_PINPOINT_ANALYSIS_TIMEOUT_MS = DEFAULT_PER_FUNCTION_BUDGET_MS;
const MAX_PINPOINT_ANALYSIS_TIMEOUT_MS = 120_000;
const DEFAULT_ACCESS_SCAN_TIMEOUT_MS = 45_000;
const MAX_ACCESS_SCAN_TIMEOUT_MS = 120_000;
/* REG-VERIFY-TIME-SHARE (tests/pinpoint-check-allowance.test.mjs)
 * All goals of one automatic run share this allowance. It used to be 48
 * functions, however fast they were. The Battle Cats spent them on the first
 * goals, so the function that applies damage (0x100036588) was never opened.
 * In three real games a check takes 4 ms (75 ms at most), so 480 fit. A check
 * that reaches its time limit costs 9 units: a stuck analyzer stops after 54
 * functions, or 80 s (72 s before). A separate watchdog cancels the
 * entire run if otherwise successful checks take too long. */
const AUTO_ANALYSIS_UNITS = 480;
const TIMEOUT_UNITS = 9;
const MAX_AUTO_UNIQUE_ANALYSES = 256;
const ANALYZE_CACHE_MAX_ENTRIES = 512;
const ANALYZE_CACHE_ALLOWED_OPT_KEYS = new Set(['signal', 'perFunctionBudgetMs']);
const ANALYZE_GUARDS = new WeakMap();
const ACCESS_BATCHES = new WeakMap();

function isObjectKey(value) {
  return value != null && (typeof value === 'object' || typeof value === 'function');
}

function burstScopedState(registry, callback, opts, createState) {
  let entry = registry.get(callback);
  if (!entry) {
    entry = { shared: null, bursts: new WeakMap() };
    registry.set(callback, entry);
  }
  const burst = opts?.shapes;
  if (isObjectKey(burst)) {
    let state = entry.bursts.get(burst);
    if (!state) {
      state = createState();
      entry.bursts.set(burst, state);
    }
    return state;
  }
  if (!entry.shared) entry.shared = createState();
  return entry.shared;
}

/*
 * ランキング核（narrowedPriorCount / byRecallLane）の唯一の定義は
 * js/pinpoint/rank-core.js に置き、facade からは re-export のみ行う（D4 解消）。
 */
export { narrowedPriorCount, byRecallLane };

/**
 * Deterministic <=255 shortlist for external Jev assistance.
 * Takes the candidates array (budget up to 400), preserves existing Hex score
 * order with stable tiebreak on candidate key/id/address, and bounds to max (<=255).
 * The full candidate lattice is NOT pruned; only the Jev request uses the shortlist.
 */
export function jevShortlist(candidates, opts = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const max = Math.max(1, Math.min(255, Number.isSafeInteger(opts?.max) ? opts.max : 64));
  return candidates.slice().sort((a, b) => {
    const laneA = a?.recallLane ? 1 : 0;
    const laneB = b?.recallLane ? 1 : 0;
    if (laneA !== laneB) return laneA - laneB;

    // If candidates have an explicit input index, preserve existing rank order within the lane
    const idxA = Number.isInteger(a?.index) ? a.index : null;
    const idxB = Number.isInteger(b?.index) ? b.index : null;
    if (idxA !== null && idxB !== null && idxA !== idxB) return idxA - idxB;

    const scoreA = Number.isFinite(a?.fusion?.logOdds) ? a.fusion.logOdds
      : (Number.isFinite(a?.probability) ? a.probability : (Number.isFinite(a?.score) ? a.score : 0));
    const scoreB = Number.isFinite(b?.fusion?.logOdds) ? b.fusion.logOdds
      : (Number.isFinite(b?.probability) ? b.probability : (Number.isFinite(b?.score) ? b.score : 0));
    if (scoreB !== scoreA) return scoreB - scoreA;

    const keyA = String(a?.key ?? a?.id ?? a?.addr ?? a?.fieldName ?? '');
    const keyB = String(b?.key ?? b?.id ?? b?.addr ?? b?.fieldName ?? '');
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  }).slice(0, max);
}

async function boundedJevCall(client, input, opts) {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RangeError('Invalid Jev timeout');
  if (opts.signal?.aborted) throw new Error('Jev query cancelled');
  const controller = new AbortController();
  let timer;
  let abort;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Jev query timeout')); }, timeoutMs);
    abort = () => { controller.abort(); reject(new Error('Jev query cancelled')); };
    opts.signal?.addEventListener('abort', abort, { once: true });
  });
  deadline.catch(() => {});
  try {
    const op = Promise.resolve().then(() => client.call({ ...input, signal: controller.signal }));
    op.catch(() => {});
    return await Promise.race([op, deadline]);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abort);
  }
}

/**
 * Safe optional preference router for Jev assistance.
 * 
 * Rules:
 * - Default disabled: { enabled = false }
 * - Jev may only express a preference among EXISTING Hex candidates.
 * - Call Jev only for partial-mode queries when Hex top1 is not strong (verdict !== 'confirmed' && verdict !== 'likely')
 * - Take Jev's choice only if it is inside the shortlist
 * - Jev's choice can change top1, but the verdict strength stays at most 'likely/ambiguous' (never promoted to strong by Jev alone)
 * - Returns { top1, source: 'hex'|'jev', advisory: { jevChoice, withinShortlist } }
 * - Returns the Hex result unchanged on any error/timeout/malformed/out-of-shortlist response (fail closed).
 */
export async function rerankWithJev(query, hexResult, opts = {}) {
  const fallback = {
    top1: hexResult?.top ?? null,
    source: 'hex',
    advisory: { jevChoice: null, withinShortlist: false },
    hexResult,
  };

  if (!opts?.enabled) return fallback;
  if (!hexResult || !Array.isArray(hexResult.candidates) || hexResult.candidates.length < 2) return fallback;

  // Determine query mode
  const mode = opts?.mode ?? (typeof query === 'object' ? query?.mode : null) ?? 'partial';
  if (mode !== 'partial') return fallback;

  // Gate: only call Jev when Hex top1 is not strong
  const verdict = hexResult.verdict ?? 'none';
  const isStrong = verdict === 'confirmed' || verdict === 'likely';
  if (isStrong) return fallback;

  // Shortlist up to 255 candidates
  const shortlist = jevShortlist(hexResult.candidates, { max: opts?.maxChoices ?? 255 });
  if (!shortlist.length) return fallback;

  try {
    const client = opts?.client;
    if (!client || typeof client.call !== 'function') return fallback;

    const lattice = hexResult.candidates;
    const top = hexResult.top;
    const keys = lattice.map(c => c.key ?? c.id);
    if (new Set(keys).size !== keys.length) return fallback;
    if (opts.isCurrent != null && (typeof opts.isCurrent !== 'function' || opts.isCurrent() !== true)) return fallback;

    const jevResponse = await boundedJevCall(client, {
      query: typeof query === 'string' ? query : (query?.text ?? query?.query ?? ''),
      mode,
      candidates: shortlist,
    }, opts);

    // The response belongs to the exact candidate view that was sent. An
    // interactive query owner can additionally bind its snapshot/revision.
    if (hexResult.candidates !== lattice || hexResult.top !== top
      || lattice.length !== keys.length || lattice.some((c, i) => (c.key ?? c.id) !== keys[i])
      || opts.signal?.aborted || (opts.isCurrent != null && opts.isCurrent() !== true)) return fallback;

    if (!jevResponse || typeof jevResponse !== 'object') return fallback;

    const hasKey = Object.hasOwn(jevResponse, 'selectedKey');
    const hasIndex = Object.hasOwn(jevResponse, 'choiceIndex');
    const choiceKey = hasKey ? jevResponse.selectedKey : null;
    const choiceIndex = hasIndex ? jevResponse.choiceIndex : null;

    // Two identities cannot contradict each other. A malformed supplied
    // identity is rejected instead of being hidden by the other valid one.
    if ((!hasKey && !hasIndex)
      || (hasKey && (typeof choiceKey !== 'string' || !choiceKey.length))
      || (hasIndex && (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= shortlist.length))) {
      return fallback;
    }

    let chosenCandidate = null;
    if (hasIndex) {
      chosenCandidate = shortlist[choiceIndex];
      if (hasKey && (chosenCandidate.key ?? chosenCandidate.id) !== choiceKey) return fallback;
    } else if (hasKey) {
      chosenCandidate = shortlist.find((c) => (c.key ?? c.id) === choiceKey) ?? null;
    }

    if (!chosenCandidate) {
      return {
        ...fallback,
        advisory: { jevChoice: choiceKey, withinShortlist: false },
      };
    }

    // Candidate must belong to existing Hex candidate lattice
    const matching = hexResult.candidates.filter((c) => (c.key ?? c.id) === (chosenCandidate.key ?? chosenCandidate.id));
    const inLattice = matching.length === 1 ? matching[0] : null;
    if (!inLattice) {
      return {
        ...fallback,
        advisory: { jevChoice: chosenCandidate.key ?? chosenCandidate.id, withinShortlist: false },
      };
    }

    return {
      top1: inLattice,
      source: 'jev',
      advisory: {
        jevChoice: inLattice.key ?? inLattice.id,
        withinShortlist: true,
        confidence: jevResponse.confidence ?? null,
        preference: jevResponse.preference ?? null,
      },
      hexResult,
    };
  } catch (_err) {
    return fallback;
  }
}

// An optional remote suggestion is separated from the committed local result.
// This removes remote-driven destruction and effective decision instability;
// it does not claim that the underlying model's suggestions became stable.
export async function adviseWithJev(query, localResult, opts = {}) {
  const proposal = await rerankWithJev(query, localResult, opts);
  return {
    ...proposal, top1: localResult?.top ?? null, source: 'hex', hexResult: localResult,
    advisory: { ...proposal.advisory, advisoryOnly: true,
      candidate: proposal.source === 'jev' ? proposal.top1 : null },
  };
}

// The public facade accepts only safe, non-negative integer limits. Explicit
// zero is meaningful; malformed values use the historical default rather than
// reaching Array#slice coercion or relative-index semantics.
function resultLimit(value, fallback = 12) {
  if (value == null) return fallback;
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function timeoutMs(opts) {
  const raw = opts?.perFunctionBudgetMs != null ? opts.perFunctionBudgetMs : opts?.analysisTimeoutMs;
  const requested = Number(raw);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_PINPOINT_ANALYSIS_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_PINPOINT_ANALYSIS_TIMEOUT_MS, Math.floor(requested)));
}

function accessTimeoutMs(opts) {
  const requested = Number(opts?.accessScanTimeoutMs);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_ACCESS_SCAN_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_ACCESS_SCAN_TIMEOUT_MS, Math.floor(requested)));
}

function uniqueAnalysisLimit(opts) {
  // `shapes` is the automatic-analysis marker: prepare() builds that one-pass
  // index before autoAnalyze. Direct pinpoint callers without shapes retain the
  // historical unlimited unique-function envelope.
  if (opts?.shapes == null) return Infinity;
  const requested = Number(opts?.maxPinpointAnalyses);
  if (!Number.isFinite(requested) || requested < 1) return AUTO_ANALYSIS_UNITS;
  return Math.max(1, Math.min(MAX_AUTO_UNIQUE_ANALYSES, Math.floor(requested)));
}

function timeoutError(ms) {
  const error = new Error(`pinpoint analysis timed out after ${ms}ms`);
  error.code = 'pinpoint-analysis-timeout';
  error.reason = PER_FUNCTION_BUDGET_EXCEEDED_REASON;
  return error;
}

function accessTimeoutError(ms) {
  const error = new Error(`pinpoint access scan timed out after ${ms}ms`);
  error.code = 'pinpoint-access-timeout';
  return error;
}

function analysisBudgetError(limit) {
  const error = new Error(`pinpoint unique-analysis budget exhausted at ${limit} functions`);
  error.code = 'pinpoint-analysis-budget';
  return error;
}

function abortError(reason) {
  const error = new Error(typeof reason === 'string' && reason ? reason : 'pinpoint analysis aborted');
  error.name = 'AbortError';
  error.code = 'pinpoint-analysis-aborted';
  if (reason !== undefined) error.reason = reason;
  return error;
}

function analysisKey(args) {
  return args.slice(0, 2).map((value) => value == null ? 'null' : value.toString()).join(':');
}

function serializeTypedCacheArg(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undef';
  const type = typeof value;
  if (type === 'bigint') return `b:${value}`;
  if (type === 'number') return `n:${Object.is(value, -0) ? '-0' : value}`;
  if (type === 'string') return `s:${JSON.stringify(value)}`;
  if (type === 'boolean') return `bool:${value}`;
  return null;
}

function analyzeCacheKey(args) {
  if (args.length > 3) return null;
  if (args.length === 3 && args[2] !== undefined) {
    const third = args[2];
    if (third === null || typeof third !== 'object') return null;
    const proto = Object.getPrototypeOf(third);
    if (proto !== Object.prototype && proto !== null) return null;
    for (const k of Object.keys(third)) {
      if (!ANALYZE_CACHE_ALLOWED_OPT_KEYS.has(k)) return null;
    }
  }
  const k0 = serializeTypedCacheArg(args[0]);
  if (k0 === null) return null;
  const k1 = serializeTypedCacheArg(args[1]);
  if (k1 === null) return null;
  return `${k0}|${k1}`;
}

function cacheAnalyzeResult(cache, key, value) {
  if (key === null || value == null) return;
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= ANALYZE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function analyzeArgsWithSignal(args, signal, budgetMs) {
  const out = args.slice();
  const third = out[2];
  if (third && typeof third === 'object' && !Array.isArray(third)) {
    out[2] = { ...third, signal, perFunctionBudgetMs: budgetMs };
  } else {
    out[2] = { signal, perFunctionBudgetMs: budgetMs };
  }
  return out;
}

function yieldToEventLoop(signal = null) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const onAbort = () => {
      if (done) return;
      done = true;
      if (timer != null) clearTimeout(timer);
      reject(abortError(signal?.reason));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
  });
}

function safeAddrKey(addr) {
  if (addr == null) return null;
  try { return BigInt(addr).toString(); } catch { return String(addr); }
}

function safeCancelOperation(operation) {
  if (typeof operation?.cancel !== 'function') return false;
  try {
    operation.cancel();
    return true;
  } catch {
    return false;
  }
}

function recordBudgetExceeded(budgetTracker, addr, elapsedMs, budgetMs) {
  if (!budgetTracker) return;
  const key = safeAddrKey(addr);
  if (key == null) return;
  budgetTracker.set(key, {
    addr,
    elapsedMs,
    budgetMs,
    status: 'unverified',
    label: '未確認',
    reason: PER_FUNCTION_BUDGET_EXCEEDED_REASON,
  });
}

function candidateMatchesBudgetTracker(c, budgetTracker) {
  if (!c || !budgetTracker || budgetTracker.size === 0) return false;
  const direct = safeAddrKey(c.addr);
  if (direct != null && budgetTracker.has(direct)) return true;
  const getter = safeAddrKey(c.accessors?.getter?.addr);
  if (getter != null && budgetTracker.has(getter)) return true;
  const setter = safeAddrKey(c.accessors?.setter?.addr);
  if (setter != null && budgetTracker.has(setter)) return true;
  if (Array.isArray(c.functions)) {
    for (const fn of c.functions) {
      const fk = safeAddrKey(fn?.addr);
      if (fk != null && budgetTracker.has(fk)) return true;
    }
  }
  return false;
}

function applyBudgetExceededMetadata(result, budgetTracker) {
  if (!result || !budgetTracker || budgetTracker.size === 0) return result;
  const exceeded = Array.from(budgetTracker.values());
  for (const c of result.candidates || []) {
    if (!candidateMatchesBudgetTracker(c, budgetTracker)) continue;
    if (!c.verified) {
      c.verified = false;
      c.unconfirmed = true;
      c.verificationStatus = 'unverified';
      c.statusLabel = '未確認';
      c.unverifiedReason = PER_FUNCTION_BUDGET_EXCEEDED_REASON;
    }
  }
  const missing = Array.isArray(result.missing) ? result.missing.slice() : [];
  if (!missing.includes(PER_FUNCTION_BUDGET_EXCEEDED_REASON)) {
    missing.push(PER_FUNCTION_BUDGET_EXCEEDED_REASON);
  }
  return {
    ...result,
    missing,
    budgetExceeded: exceeded,
    unconfirmedFunctions: exceeded,
  };
}

function linkParentSignal(controller, parentSignal) {
  if (!parentSignal) return () => {};
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(parentSignal.reason ?? 'cancelled');
  };
  parentSignal.addEventListener('abort', abort, { once: true });
  if (parentSignal.aborted) abort();
  return () => parentSignal.removeEventListener('abort', abort);
}

/*
 * One stuck function analysis must not hold the whole automatic analysis open.
 * A short circuit breaker is shared by all pinpoint calls using the same
 * analyzer, so one orphaned backend request cannot spawn dozens more while the
 * remaining goals are being examined. Automatic analysis also has a shared
 * unique-function ceiling; repeated reads of the same function remain free.
 *
 * The timeout is not merely a UI race: it aborts the analysis signal and calls
 * a cancellable operation's cancel hook when available, so backend work cannot
 * survive as a detached orphan after the pinpoint phase has moved on.
 */
function guardedAnalyze(analyze, opts, budgetTracker = null) {
  if (typeof analyze !== 'function') return analyze;
  const burstScoped = isObjectKey(opts?.shapes);
  const state = burstScopedState(ANALYZE_GUARDS, analyze, opts,
    () => ({ uniqueKeys: new Set(), timeoutUnits: 0, ...(burstScoped ? { resultCache: new Map() } : {}) }));
  const resultCache = burstScoped
    ? (state.resultCache || (state.resultCache = new Map()))
    : new Map();
  const ms = timeoutMs(opts);
  const uniqueLimit = uniqueAnalysisLimit(opts);
  const sharedAllowance = uniqueLimit === AUTO_ANALYSIS_UNITS;
  let callCount = 0;
  let lastYieldAt = Date.now();
  return async (...args) => {
    const argSignal = args[2] && typeof args[2] === 'object' ? args[2].signal : null;
    if (opts?.signal?.aborted || opts?.isCancelled?.() || argSignal?.aborted) {
      throw abortError(argSignal?.aborted ? argSignal.reason : opts?.signal?.reason);
    }
    const cacheKey = analyzeCacheKey(args);
    if (cacheKey !== null && resultCache.has(cacheKey)) {
      return resultCache.get(cacheKey);
    }
    if (callCount > 0 && Date.now() - lastYieldAt >= 12) {
      await yieldToEventLoop(opts?.signal || null);
      lastYieldAt = Date.now();
      if (opts?.signal?.aborted || opts?.isCancelled?.() || argSignal?.aborted) {
        throw abortError(argSignal?.aborted ? argSignal.reason : opts?.signal?.reason);
      }
    }
    callCount++;
    const key = analysisKey(args);
    if (!state.uniqueKeys.has(key)) {
      if (state.uniqueKeys.size + (sharedAllowance ? state.timeoutUnits : 0) >= uniqueLimit) throw analysisBudgetError(uniqueLimit);
      state.uniqueKeys.add(key);
    }
    // Start only on a real cache miss that has passed the function budget.
    // #10138: a 1.4 s cold import consumed almost all of the first method's
    // 1.5 s allowance. Worker bootstrap has a separate 30 s watchdog.
    const startup = pinpointWorkerStartup.get(analyze);
    if (startup) {
      await startup(args[0], args[1], { ...args[2], signal: argSignal || opts?.signal });
      if (opts?.signal?.aborted || opts?.isCancelled?.() || argSignal?.aborted) {
        throw abortError(argSignal?.aborted ? argSignal.reason : opts?.signal?.reason);
      }
    }
    const startedAt = Date.now();
    const controller = new AbortController();
    const unlinkParent = linkParentSignal(controller, opts?.signal || null);
    const unlinkArg = linkParentSignal(controller, argSignal || null);
    let timer = null;
    let operation = null;
    let onControllerAbort = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) controller.abort(PER_FUNCTION_BUDGET_EXCEEDED_REASON);
        safeCancelOperation(operation);
        recordBudgetExceeded(budgetTracker, args[0], Date.now() - startedAt, ms);
        reject(timeoutError(ms));
      }, ms);
      onControllerAbort = () => {
        if (controller.signal.reason === PER_FUNCTION_BUDGET_EXCEEDED_REASON) return;
        safeCancelOperation(operation);
        reject(abortError(controller.signal.reason));
      };
      controller.signal.addEventListener('abort', onControllerAbort, { once: true });
    });
    timeout.catch(() => {});
    try {
      operation = analyze(...analyzeArgsWithSignal(args, controller.signal, ms));
      const opPromise = Promise.resolve(operation);
      opPromise.catch(() => {});
      const res = await Promise.race([opPromise, timeout]);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > ms) {
        recordBudgetExceeded(budgetTracker, args[0], elapsedMs, ms);
        throw timeoutError(ms);
      }
      // REG-PIN-TOTAL (pinpoint-check-allowance.test.mjs): a second
      // synchronous 1400 ms result misses a 2000 ms run deadline before
      // the timer can fire. Never verify or cache that late result.
      if (controller.signal.aborted || opts?.isCancelled?.() || argSignal?.aborted)
        throw abortError(controller.signal.reason ?? argSignal?.reason);
      if (res != null) cacheAnalyzeResult(resultCache, cacheKey, res);
      return res;
    } catch (error) {
      if (error?.code === 'pinpoint-analysis-timeout' || error?.reason === PER_FUNCTION_BUDGET_EXCEEDED_REASON) {
        recordBudgetExceeded(budgetTracker, args[0], Date.now() - startedAt, ms);
        if (sharedAllowance) state.timeoutUnits += TIMEOUT_UNITS - 1;
      }
      throw error;
    } finally {
      if (timer != null) clearTimeout(timer);
      if (onControllerAbort) controller.signal.removeEventListener('abort', onControllerAbort);
      unlinkArg();
      unlinkParent();
    }
  };
}

function addOffset(set, value) {
  if (value == null) return;
  try { set.add(BigInt(value).toString()); } catch { return; }
}

function automaticOffsets(opts, requested) {
  const keys = new Set();
  for (const item of requested || []) addOffset(keys, item?.offset);
  for (const entry of opts?.shapes?.values?.() || []) addOffset(keys, entry?.offset);
  for (const cls of opts?.fields?.classes?.values?.() || []) {
    for (const ivar of cls?.ivars || []) addOffset(keys, ivar?.offset);
  }
  // The worker indexes requested offsets by displacement. Scanning with size=0
  // captures a lossless superset once; each legacy request is size-filtered
  // when read back from the cache below.
  return Array.from(keys, (key) => ({ offset: BigInt(key), size: 0 }));
}

function emptyGroups() { return new Map(); }
function groupAt(groups, key) {
  if (!groups) return [];
  return (groups.get ? groups.get(key) : (Object.hasOwn(groups, key) ? groups[key] : null)) || [];
}
function sizeMatches(site, size) {
  const wanted = Number(size) || 0;
  if (wanted <= 0) return true;
  return site?.size == null || site.size === wanted || (wanted > 8 && site.size === 8);
}

function safeOffsetKey(offset) {
  if (offset == null) return null;
  try { return BigInt(offset).toString(); } catch { return null; }
}

function mergeScannedGroups(state, scannedList, groups) {
  if (!state.groups) state.groups = new Map();
  const resolved = groups || emptyGroups();
  if (resolved instanceof Map) {
    for (const [k, v] of resolved.entries()) {
      const key = safeOffsetKey(k) ?? String(k);
      state.groups.set(key, Array.isArray(v) ? v : []);
    }
  } else if (resolved && typeof resolved === 'object') {
    for (const [k, v] of Object.entries(resolved)) {
      const key = safeOffsetKey(k) ?? String(k);
      state.groups.set(key, Array.isArray(v) ? v : []);
    }
  }
  for (const item of scannedList) {
    const key = safeOffsetKey(item?.offset);
    if (key == null) continue;
    state.scannedOffsets.add(key);
    if (!state.groups.has(key)) state.groups.set(key, []);
  }
}

function missingOffsets(state, opts, requested) {
  if (opts.autoWasm) {
    const keys = [];
    const append = item => {
      const key = safeOffsetKey(item?.offset);
      if (key !== null) keys.push(key);
    };
    for (const item of requested || []) append(item);
    if (state.groups == null) {
      for (const entry of opts.shapes?.values?.() || []) append(entry);
      for (const cls of opts.fields?.classes?.values?.() || []) {
        for (const field of cls?.ivars || []) append(field);
      }
    }
    return opts.autoEvidence.location.missingOffsets(keys, state.scannedOffsets);
  }
  const candidates = state.groups == null
    ? automaticOffsets(opts, requested)
    : (() => {
        const keys = new Set();
        for (const item of requested || []) addOffset(keys, item?.offset);
        return Array.from(keys, (key) => ({ offset: BigInt(key), size: 0 }));
      })();
  return candidates.filter((item) => !state.scannedOffsets.has(item.offset.toString()));
}

async function waitWithSignal(promise, signal) {
  if (!signal) {
    await promise;
    return false;
  }
  if (signal.aborted) return true;
  let onAbort = null;
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(true);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([
      promise.then(() => false, (error) => {
        if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
        return false;
      }),
      aborted,
    ]);
    return result === true;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// #5213: arm the deadline before calling scanAccess. A synchronous throw
// must release the timer and abort listener just like a settled async scan.
function startAccessScan(scanAccess, requested, controller, ms, reason = 'pinpoint-access-timeout') {
  let operation;
  let timer;
  let timedOut = false;
  let onControllerAbort;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) controller.abort(reason);
      safeCancelOperation(operation);
      reject(accessTimeoutError(ms));
    }, ms);
    onControllerAbort = () => {
      if (timedOut) return;
      safeCancelOperation(operation);
      reject(abortError(controller.signal.reason));
    };
    controller.signal.addEventListener('abort', onControllerAbort, { once: true });
  });
  timeout.catch(() => {});
  function dispose() {
    if (timer != null) clearTimeout(timer);
    if (onControllerAbort) controller.signal.removeEventListener('abort', onControllerAbort);
  }
  try {
    operation = scanAccess(requested, { signal: controller.signal });
    const opPromise = Promise.resolve(operation);
    opPromise.catch(() => {});
    return { promise: Promise.race([opPromise, timeout]), dispose, get timedOut() { return timedOut; } };
  } catch (error) {
    dispose();
    throw error;
  }
}

/*
 * fieldAccessMany is specifically designed to inspect many displacements in a
 * single executable-region pass. Build that superset on the first pinpoint
 * request and reuse it for every later goal. Supplemental scans cover any
 * requested offsets absent from the initial superset. A failed/timed-out scan
 * marks the burst as failed while preserving already-scanned groups; an aborted
 * caller never poisons the burst for subsequent non-cancelled callers.
 */
function batchedScanAccess(scanAccess, opts) {
  if (typeof scanAccess !== 'function') return scanAccess;
  const state = burstScopedState(ACCESS_BATCHES, scanAccess, opts,
    () => ({ promise: null, inFlight: null, groups: null, scannedOffsets: new Set(), failed: false }));
  const isAborted = () => Boolean(opts?.signal?.aborted || opts?.isCancelled?.());
  const awaitEntry = async (entry) => {
    const waiter = {};
    entry.waiters.add(waiter);
    try {
      const waiterAborted = await waitWithSignal(entry.promise, opts?.signal || null);
      if (waiterAborted || isAborted()) {
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0 && !entry.deferred) {
          entry.parentAborted = true;
          if (!entry.controller.signal.aborted) {
            entry.controller.abort('pinpoint-parent-abort');
          }
          if (state.promise === entry.promise) {
            state.promise = null;
            state.inFlight = null;
          }
        }
        return true;
      }
      return false;
    } finally {
      entry.waiters.delete(waiter);
    }
  };
  return async (requested = []) => {
    if (isAborted()) return emptyGroups();
    while (!state.failed && !isAborted()) {
      const toScan = missingOffsets(state, opts, requested);
      if (!toScan.length) break;

      // REG-PIN-SCAN-RETRY (pinpoint-precision-tempo.test.mjs): a
      // deferred 10 ms scan can still be settling at the next request.
      // Detach it so a fresh request with the same shapes starts scan #2.
      if (state.inFlight?.expired()) {
        state.inFlight.controller.abort(TOTAL_REASON);
        state.promise = state.inFlight = null;
      }
      if (state.promise && state.inFlight) {
        if (opts?.deferAccessScan === true && !state.groups) {
          state.promise.catch(() => {});
          return emptyGroups();
        }
        const waiterAborted = await awaitEntry(state.inFlight);
        if (waiterAborted || isAborted()) return emptyGroups();
        continue;
      }

      const ms = accessTimeoutMs(opts);
      const controller = new AbortController();
      const entry = {
        promise: null,
        controller,
        waiters: new Set(),
        parentAborted: false,
        deferred: false,
        expired: () => controller.signal.reason === TOTAL_REASON || opts.remainingTotalMs() <= 0,
      };
      // REG-PIN-BACKEND (pinpoint-precision-tempo.test.mjs): the field
      // can return while its deferred scan is pending. Keep the original
      // caller linked until settlement, including cancellation after return.
      const unlink = linkParentSignal(controller, opts.deferAccessScan ? opts.burstSignal : null);
      let scan;
      try {
        // REG-PIN-TOTAL (pinpoint-precision-tempo.test.mjs): a deferred
        // 1000 ms scan survives stage cleanup. Bound its own timer to the
        // remaining 50 ms even if no later goal waits for the result.
        const left = opts.remainingTotalMs();
        scan = left <= ms
          ? startAccessScan(scanAccess, toScan, controller, Math.max(1, Math.ceil(left)), TOTAL_REASON)
          : startAccessScan(scanAccess, toScan, controller, ms);
      } catch (error) {
        unlink();
        if (!entry.expired()) state.failed = true;
        throw error;
      }
      const inFlight = scan.promise
        .then((groups) => {
          // REG-PIN-SCAN-RETRY: 0x1300 returned at 20 ms for a 10 ms
          // request cannot seed the next request's 0x2400 cache entry.
          if (entry.expired() || scan.timedOut || entry.parentAborted || controller.signal.aborted) {
            return state.groups || emptyGroups();
          }
          mergeScannedGroups(state, toScan, groups);
          return state.groups;
        })
        .catch((error) => {
          if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
          // REG-PIN-SCAN-RETRY: a deferred 10 ms total timeout cancels
          // this request only. An ordinary worker timeout still ends reuse.
          if (!entry.expired() && (scan.timedOut || (!entry.parentAborted && !controller.signal.aborted && !isAborted()))) {
            state.failed = true;
          }
          return state.groups || emptyGroups();
        })
        .finally(() => {
          unlink();
          scan.dispose();
          if (state.promise === inFlight) {
            state.promise = null;
            state.inFlight = null;
          }
        });
      entry.promise = inFlight;
      state.promise = inFlight;
      state.inFlight = entry;

      if (opts?.deferAccessScan === true && !state.groups) {
        // Avoid stalling the initial interactive query on a whole-binary scan.
        entry.deferred = true;
        inFlight.catch(() => {});
        return emptyGroups();
      }
      const waiterAborted = await awaitEntry(entry);
      if (waiterAborted || isAborted()) return emptyGroups();
    }
    if (isAborted()) return emptyGroups();
    const groups = state.groups;
    const out = new Map();
    if (!groups) return out;
    for (const item of requested || []) {
      const offKey = safeOffsetKey(item?.offset);
      if (offKey == null || !state.scannedOffsets.has(offKey)) continue;
      const size = Number(item?.size) || 0;
      const compKey = size > 0 ? `${offKey}:${size}` : offKey;
      const sites = groupAt(groups, offKey);
      const filtered = opts.autoWasm ? opts.autoEvidence.location.accessWidths(sites,size)
        : sites.filter((site) => sizeMatches(site, size));
      out.set(compKey, filtered);
      if (compKey !== offKey && !out.has(offKey)) {
        out.set(offKey, filtered);
      }
    }
    return out;
  };
}

function guardedScanAccess(scanAccess, opts) {
  if (typeof scanAccess !== 'function') return scanAccess;
  const isAborted = () => Boolean(opts?.signal?.aborted || opts?.isCancelled?.());
  return async (requested = []) => {
    if (isAborted()) return emptyGroups();
    const ms = accessTimeoutMs(opts);
    const controller = new AbortController();
    const unlinkParent = linkParentSignal(controller, opts?.signal || null);
    let scan;
    try {
      scan = startAccessScan(scanAccess, requested, controller, ms);
      const groups = await scan.promise;
      if (isAborted()) return emptyGroups();
      return groups;
    } catch (error) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      return emptyGroups();
    } finally {
      scan?.dispose();
      unlinkParent();
    }
  };
}

function composeIsCancelled(opts) {
  const prev = typeof opts?.isCancelled === 'function' ? opts.isCancelled : null;
  const signal = opts?.signal || null;
  if (!prev && !signal) return opts?.isCancelled;
  return () => Boolean(signal?.aborted) || Boolean(prev?.());
}

function preparedOptions(opts, budgetTracker = null) {
  const o = opts || {};
  const isCancelled = composeIsCancelled(o);
  const effectiveOpts = isCancelled !== o.isCancelled ? { ...o, isCancelled } : o;
  const automaticBatch = o.shapes != null && o.forceAccessScan !== true;
  const deferScan = o.deferAccessScan === true && !automaticBatch;
  return {
    ...effectiveOpts,
    analyze: guardedAnalyze(o.analyze, effectiveOpts, budgetTracker),
    scanAccess: deferScan
      ? null
      : (automaticBatch ? batchedScanAccess(o.scanAccess, effectiveOpts) : guardedScanAccess(o.scanAccess, effectiveOpts)),
  };
}

function shapeMutationSites(shapes, offset) {
  if (!shapes || typeof shapes.values !== 'function' || offset == null) return [];
  const wanted = Number(offset);
  if (!Number.isFinite(wanted)) return [];
  const entries = entriesAtOffset(shapes, wanted);
  if (!entries.length) return [];
  const out = [];
  const seen = new Set();
  let family = null;
  let hasFamily = false;
  for (const entry of entries) {
    if (!entry) continue;
    const entryFamily = entry.identity ?? null;
    for (const site of entry.sites || []) {
      if (site?.addr == null) continue;
      if (!hasFamily) {
        family = entryFamily;
        hasFamily = true;
      } else if (family !== entryFamily) {
        // Equal displacements in different objects cannot identify this field.
        return [];
      }
      const key = site.addr.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ addr: site.addr, kind: 'store' });
    }
  }
  return out;
}

/* Shape sites are only a fallback when the exhaustive batched access scan did
 * not produce a change site. Never replace stronger full-scan evidence. */
function hydrateShapeChangeSites(pin, opts) {
  if (pin?.top?.source === 'cxx') return pin;
  if (!pin?.top || opts?.shapes == null || pin.changeSites?.length) return pin;
  const sites = opts.autoWasm
    ? opts.autoMutationSites(entriesAtOffset(opts.shapes, Number(pin.top.offset)))
    : shapeMutationSites(opts.shapes, pin.top.offset);
  if (!sites.length) return pin;
  const className = pin.kind === 'field' ? pin.top.className : null;
  const grouped = (opts.autoWasm ? opts.autoEvidence.location.groupSites : groupSites)(sites, opts.program || null, opts.fields || null, className);
  pin.top.sites = grouped;
  pin.top.siteCount = sites.length;
  pin.changeSites = grouped;
  return pin;
}

// REG-PIN-TOTAL (tests/pinpoint-check-allowance.test.mjs). 480 successful
// 1.4 s checks fit the unit allowance but take over 11 minutes. Leave room
// for 480 x 400 ms plus one access scan, then cancel and report partial work.
export const DEFAULT_TOTAL_BUDGET_MS = 240_000;
const TOTAL_REASON = 'total-budget-exceeded';

// REG-PIN-REQUEST (pinpoint-check-allowance.test.mjs): reusing the
// same shapes and analyzer for a 600 s query after a 5 ms query must
// start a fresh deadline. Only explicit bursts share one across calls.
export function createPinpointDeadline(opts = {}) {
  const requested = Number(opts.totalBudgetMs ?? opts.maxTotalMs);
  const budgetMs = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(600_000, Math.floor(requested))) : DEFAULT_TOTAL_BUDGET_MS;
  // clock-ok: monotonic cancellation watchdog, independent of wall-clock adjustments.
  const end = performance.now() + budgetMs;
  let stopped = false;
  return {
    budgetMs,
    // clock-ok: check for deadline expiry between synchronous callbacks and goals.
    remaining: () => stopped ? 0 : Math.max(0, end - performance.now()),
    get expired() { return this.remaining() <= 0; },
    expire() { stopped = true; },
  };
}

function deadlineFor(opts) {
  return opts.pinpointDeadline ?? createPinpointDeadline(opts);
}

function exhausted(result, deadline) {
  const reasons = [...new Set([...(result.completeness?.reasons || []), TOTAL_REASON])];
  const budgetExceeded = (result.budgetExceeded || []).filter(item => item.reason !== TOTAL_REASON);
  budgetExceeded.push({ reason: TOTAL_REASON, budgetMs: deadline.budgetMs, scope: 'total' });
  return {
    ...result, partial: true, partialReason: TOTAL_REASON, budgetExhausted: true, budgetExceeded,
    missing: [...new Set([...(result.missing || []), TOTAL_REASON])],
    completeness: { ...result.completeness, complete: false, partial: true, reasons },
  };
}

async function runStage(opts, kind, run, deadline = deadlineFor(opts)) {
  const controller = new AbortController();
  const unlink = linkParentSignal(controller, opts.signal);
  // REG-PIN-BACKEND (pinpoint-precision-tempo.test.mjs): a getter with
  // its own signal must also stop on caller cancellation, in either order.
  const unlinkVerification = linkParentSignal(controller, kind === 'field' ? opts.verifyCtx?.signal : null);
  const { signal } = controller;
  let timer, release, finished = false;
  const expire = () => {
    if (signal.aborted) return;
    deadline.expire();
    controller.abort(TOTAL_REASON);
  };
  let callerStopped = false;
  const cancelled = () => {
    if (!signal.aborted && deadline.expired) expire();
    return signal.aborted || (callerStopped ||= !!opts.isCancelled?.());
  };
  const empty = { goal: opts.goal, kind, verdict: VERDICT.NONE, top: null, candidates: [], checked: 0, changeSites: [] };
  let onAbort;
  try {
    // #10273 (tests/run.js, pinpoint-precision-tempo.test.mjs): a stopped
    // field search may return a name already in memory. Keep the stop
    // latched for verification. Signals and expired deadlines stop all work.
    if (cancelled()) {
      if (deadline.expired) return exhausted(empty, deadline);
      if (signal.aborted || kind !== 'field') return { ...empty, cancelled: true };
    }
    const stop = new Promise(resolve => {
      // Let cooperative stages return their completed evidence first. A custom
      // startup/read/verification hook can ignore abort and never settle.
      // REG-PIN-TOTAL (pinpoint-precision-tempo.test.mjs): an access
      // scan expiring at 50 ms already has a ranked field. Drain the abort
      // listeners before scheduling the fallback so that result survives.
      onAbort = () => queueMicrotask(() => {
        if (!finished) release = setTimeout(() => resolve({ ...empty, cancelled: true }), 0);
      });
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(expire, Math.ceil(deadline.remaining()));
    });
    const stage = run({ ...opts, signal, isCancelled: cancelled,
      burstSignal: opts.signal, remainingTotalMs: deadline.remaining });
    const result = await Promise.race([stage, stop]);
    if (deadline.expired) expire();
    // #10273 (pinpoint-precision-tempo): no-class-table and no-match
    // return before verification can mark a stopped lookup as cancelled.
    const outcome = callerStopped ? { ...result, cancelled: true } : result;
    return deadline.expired ? exhausted(outcome, deadline) : outcome;
  } catch (error) {
    if (!deadline.expired || error?.name !== 'AbortError') throw error;
    return exhausted(empty, deadline);
  } finally {
    finished = true;
    clearTimeout(timer);
    clearTimeout(release);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    unlinkVerification();
    unlink();
  }
}

// REG-PIN-DEEP-DEADLINE (pinpoint-check-allowance.test.mjs): startup
// and analysis share one signal. Startup finishing at 6000 ms must not
// launch analysis under a 5000 ms burst, even before the timer fires.
export function analyzePinpointDeep(opts, addr, end) {
  return runStage(opts, 'deep', async ({ analyze, signal, isCancelled }) => {
    const startup = pinpointWorkerStartup.get(analyze);
    if (startup) await startup(addr, end, { signal });
    if (isCancelled()) return { model: null };
    const model = await analyze(addr, end, { signal });
    return { model: isCancelled() ? null : model };
  });
}

export async function pinpointField(opts = {}) {
  return runStage(opts, 'field', runField);
}

async function runField(opts) {
  const requestedLimit = resultLimit(opts.limit);
  const budgetTracker = new Map();
  const prepared = preparedOptions(opts, budgetTracker);
  /* 唯一のランキング核（js/pinpoint/rank-core.js）を既定本番経路として実行。
     P4: field 経路でのみ trusted 2-group（metadata+structural）の likely を許可。 */
  const coreResult = await runFieldPinpointCore({
    ...prepared,
    limit: 400,
    allowTrustedTwoGroup: true,
    calibration: opts.calibration,
    evidenceTable: opts.evidenceTable,
  });
  if (!coreResult || !Array.isArray(coreResult.candidates) || !coreResult.candidates.length) {
    return applyBudgetExceededMetadata(coreResult, budgetTracker);
  }
  const preferred = opts.binaryContextPreference === true
    ? withCxxSemanticPreference(opts.goal?.text, coreResult, opts.symbols, {
        policy: opts.cxxSemanticPolicy || 'object-context-v4', goal: opts.goal,
        autoWasm: opts.autoWasm, autoTree: opts.autoWasm ? (await import('./analysis/auto-tree-wasm.js')).autoTree : null,
      })
    : coreResult;
  const hydrated = hydrateShapeChangeSites({ ...preferred, candidates: preferred.candidates.slice(0, requestedLimit) }, opts);
  return applyBudgetExceededMetadata(hydrated, budgetTracker);
}

export async function pinpointLocation(opts = {}) {
  return runStage(opts, 'location', runLocation);
}

async function runLocation(opts) {
  const requestedLimit = resultLimit(opts.limit, 10);
  const budgetTracker = new Map();
  const result = await legacyPinpointLocation({ ...preparedOptions(opts, budgetTracker), limit: requestedLimit });
  return applyBudgetExceededMetadata(hydrateShapeChangeSites(result, opts), budgetTracker);
}

export async function pinpointFunction(opts = {}) {
  return runStage(opts, 'function', runFunction);
}

async function runFunction(opts) {
  const requestedLimit = resultLimit(opts.limit, 12);
  const budgetTracker = new Map();
  const result = await legacyPinpointFunction({ ...preparedOptions(opts, budgetTracker), limit: requestedLimit });
  return applyBudgetExceededMetadata(result, budgetTracker);
}

export async function pinpoint(opts = {}) {
  const o = opts || {};
  const deadline = deadlineFor(o);
  const cancelled = () => Boolean(deadline.expired || o.signal?.aborted || o.isCancelled?.());
  let field = await runStage(o, 'field', runField, deadline);

  if (!cancelled() && !field.top && ((o.ranked && o.ranked.length) || (o.shapes && o.shapes.size))) {
    const loc = await runStage(o, 'location', runLocation, deadline);
    if (loc.top) field = loc;
  }

  let fn = null;
  if (!cancelled() && ((o.ranked && o.ranked.length) || (o.shapes && o.shapes.size) || o.shapesByGoal || Boolean(o.cxxRtti?.classes?.length || o.wasmAnalysis?.cxxRtti?.classes?.length))) {
    fn = await runStage({
      ...o,
      // Offset-only function verification cannot establish a C++ owner.
      field: field.top && field.top.source !== 'cxx' && field.top.offset != null ? {
        offset: field.top.offset, className: field.top.className,
        plain: field.top.plain, name: field.top?.field?.name ?? null,
      } : null,
    }, 'function', runFunction, deadline);
  }

  const budgetExceeded = [
    ...(Array.isArray(field?.budgetExceeded) ? field.budgetExceeded : []),
    ...(Array.isArray(fn?.budgetExceeded) ? fn.budgetExceeded : []),
  ].filter(item => item.reason !== TOTAL_REASON);
  const result = {
    goal: o.goal,
    field,
    function: fn,
    verdict: bestVerdict(field, fn),
    ...(budgetExceeded.length ? { budgetExceeded, unconfirmedFunctions: budgetExceeded } : {}),
  };
  return deadline.expired ? exhausted(result, deadline) : result;
}

export { guardedAnalyze as __guardedAnalyzeForTests };
