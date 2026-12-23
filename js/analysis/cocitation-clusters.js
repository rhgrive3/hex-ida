// @ts-check
/**
 * Generic Callback-Anchored Hub & Co-Citation Cluster Discovery.
 *
 * In stripped C++ binaries, core non-virtual logic functions (state updates,
 * calculators, handlers) often contain zero string literals and zero RTTI.
 * However, they exhibit two universal static call-graph properties:
 * 1. Callback-Anchored Hub: a central dispatcher/loop function registered via
 *    a code-to-function-pointer reference (`refTo`) from an RTTI-named class or
 *    lambda closure, fanning out to stripped non-virtual child functions within
 *    the same translation-unit VA neighborhood.
 * 2. Low-Fanout Co-Citation (Bibliographic Coupling): sibling logic functions
 *    under that hub call the same low-fanout internal helper (2..20 total
 *    callers in the binary), grouping related non-virtual methods into tight,
 *    human- and LLM-scannable sub-clusters without any domain keywords.
 *
 * WO-3 L8 guarantees:
 * - High fan-in utility functions (>= maxFanInRatio of all functions OR >= maxFanInAbsolute)
 *   are excluded and reported in `excludedHighFanIn` / `stats.excludedHighFanInCount`.
 * - Deterministic WorkBudget support (no wall-clock cutoffs); sets `partial: true, reason: 'budget'`.
 * - Async chunked variant (`discoverCocitationHubClustersAsync`) yields every `chunkUnits`
 *   so multi-million-ref binaries never block the main thread for >= 50ms.
 */

const DEFAULT_NEIGHBOR_WINDOW = 256n * 1024n; // +-256 KiB module locality
const DEFAULT_MIN_HUB_BYTES = 512;
const DEFAULT_MIN_HUB_CALLEES = 5;
const DEFAULT_MIN_CHILD_BYTES = 64;
const DEFAULT_MAX_MEMBERS_PER_HUB = 80;
const DEFAULT_HELPER_MIN_CALLERS = 2;
const DEFAULT_HELPER_MAX_CALLERS = 20;
const DEFAULT_MIN_SHARED_MEMBERS = 3;
const DEFAULT_MAX_SUBCLUSTERS = 3;
const DEFAULT_MAX_CLUSTERS = 24;
const DEFAULT_MAX_FANIN_RATIO = 0.01;
const DEFAULT_MAX_FANIN_ABSOLUTE = 500;
const DEFAULT_CHUNK_UNITS = 50000;

function toBigIntAddr(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function cmpBigInt(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function spendBudget(budget, n = 1) {
  if (!budget) return true;
  if (budget.exhausted) return false;
  if (typeof budget.trySpend === 'function') return budget.trySpend(n);
  if (typeof budget.spend === 'function') return budget.spend(n) !== false;
  return true;
}

function computeFanInThreshold(program, maxFanInRatio, maxFanInAbsolute) {
  const absCap = Number.isFinite(maxFanInAbsolute) && maxFanInAbsolute > 0
    ? Math.floor(maxFanInAbsolute)
    : DEFAULT_MAX_FANIN_ABSOLUTE;
  const totalFns = Number(program?.symbols?.functionCount || 0);
  const ratioFloor = Math.min(absCap, DEFAULT_HELPER_MAX_CALLERS + 1);
  if (totalFns > 0 && Number.isFinite(maxFanInRatio) && maxFanInRatio > 0) {
    const ratioCap = Math.max(ratioFloor, Math.floor(totalFns * maxFanInRatio));
    return Math.min(absCap, ratioCap);
  }
  return absCap;
}

// REG-AUTO-INDEX-LOOKUP (tests/cocitation-clusters.test.mjs): asking
// for containment on a data address after 150k starts walks all prior
// extents. An exact start always owns itself (SymbolIndex.functionStartAt).
// Keep containment for the source site and for legacy index adapters.
function isExactStart(program, addr) {
  if (typeof program.symbols?.isFunctionStart === 'function') {
    return program.symbols.isFunctionStart(addr) === true;
  }
  return program.functionStartOf(addr) === addr;
}

function processHubRefEntry(program, rttiByFn, minHubBytes, isHighFanIn, hubMap, rawFrom, rawTarget) {
  const target = (rawTarget & 1n) === 1n && !isExactStart(program, rawTarget)
    ? (rawTarget & ~1n)
    : rawTarget;
  if (!isExactStart(program, target)) return;
  const fromFn = program.functionStartOf(rawFrom);
  if (fromFn == null || fromFn === target) return;
  const owner = rttiByFn.get(fromFn)?.primaryOwner;
  if (!owner) return;
  if (isHighFanIn(target)) return;

  let rec = hubMap.get(target);
  if (!rec) {
    const range = program.functionRange(target);
    const size = range && range.end != null && range.end > range.start ? Number(range.end - range.start) : 0;
    if (size < minHubBytes) return;
    const cals = program.calleesOf(range.start, range.end, 100) || [];
    if (cals.length < DEFAULT_MIN_HUB_CALLEES) return;
    rec = { hubVa: target, size, directCalleeCount: cals.length, anchors: new Set(), anchorFns: new Set() };
    hubMap.set(target, rec);
  }
  rec.anchors.add(owner);
  rec.anchorFns.add(fromFn);
}

/** @param {any} opts */
function expandHubsToClusters({
  program,
  rttiByFn,
  hubMap,
  excludedHighFanInMap,
  isHighFanIn,
  fanInThreshold,
  maxClusters = DEFAULT_MAX_CLUSTERS,
  maxMembersPerHub = DEFAULT_MAX_MEMBERS_PER_HUB,
  maxSubClusters = DEFAULT_MAX_SUBCLUSTERS,
  budget = null,
  budgetExhausted = false,
}) {
  // Step 2: Expand 2-hop stripped non-virtual subtree deterministically (sorted by hubVa)
  const sortedHubs = Array.from(hubMap.values()).sort((a, b) => cmpBigInt(a.hubVa, b.hubVa));
  const clusters = [];
  for (const rec of sortedHubs) {
    if (budgetExhausted) break;
    const hubVa = rec.hubVa;
    const members = new Map(); // fnVa -> { hops, size }
    const queue = [{ va: hubVa, hops: 0 }];

    while (queue.length > 0 && members.size < maxMembersPerHub) {
      if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
      const cur = queue.shift();
      if (cur.hops >= 2) continue;
      const range = program.functionRange(cur.va);
      if (!range || range.end == null || range.end <= range.start) continue;
      const cals = program.calleesOf(range.start, range.end, 40) || [];
      for (let i = 0; i < cals.length; i++) {
        const va = toBigIntAddr(cals[i]?.addr);
        if (va == null || va === hubVa || members.has(va)) continue;
        const dist = va >= hubVa ? va - hubVa : hubVa - va;
        if (dist > DEFAULT_NEIGHBOR_WINDOW) continue;
        if (rttiByFn.has(va)) continue; // keep focus on stripped non-virtual children
        if (isHighFanIn(va)) continue;
        const cr = program.functionRange(va);
        const csz = cr && cr.end != null && cr.end > cr.start ? Number(cr.end - cr.start) : 0;
        if (csz < DEFAULT_MIN_CHILD_BYTES) continue;
        members.set(va, { hops: cur.hops + 1, size: csz });
        if (cur.hops + 1 < 2) queue.push({ va, hops: cur.hops + 1 });
        if (members.size >= maxMembersPerHub) break;
      }
    }

    if (budgetExhausted) break;
    if (members.size < DEFAULT_MIN_SHARED_MEMBERS) continue;

    // Co-citation: find low-fanout helpers (2..20 callers, below fan-in cap) shared by >= 3 stripped children
    const helperToMembers = new Map();
    const sortedMemberVas = Array.from(members.keys()).sort(cmpBigInt);
    for (const va of sortedMemberVas) {
      if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
      const r = program.functionRange(va);
      if (!r || r.end == null || r.end <= r.start) continue;
      const cals = program.calleesOf(r.start, r.end, 40) || [];
      for (let i = 0; i < cals.length; i++) {
        const hVa = toBigIntAddr(cals[i]?.addr);
        if (hVa == null) continue;
        if (isHighFanIn(hVa)) continue;
        const fanout = program.callCountOf(hVa);
        if (fanout < DEFAULT_HELPER_MIN_CALLERS || fanout > DEFAULT_HELPER_MAX_CALLERS) continue;
        let set = helperToMembers.get(hVa);
        if (!set) {
          set = new Set();
          helperToMembers.set(hVa, set);
        }
        set.add(va);
      }
    }
    if (budgetExhausted) break;

    const subClusters = [];
    for (const helperVa of Array.from(helperToMembers.keys()).sort(cmpBigInt)) {
      const set = helperToMembers.get(helperVa);
      if (set.size < DEFAULT_MIN_SHARED_MEMBERS) continue;
      const list = Array.from(set).sort(cmpBigInt);
      subClusters.push({
        helperVa,
        totalCallers: program.callCountOf(helperVa),
        memberVas: list,
        sharedCount: list.length,
      });
    }
    if (subClusters.length === 0) continue;

    subClusters.sort((a, b) => (b.sharedCount - a.sharedCount) || (a.totalCallers - b.totalCallers) || cmpBigInt(a.helperVa, b.helperVa));
    const topSubClusters = subClusters.slice(0, maxSubClusters);
    const maxShared = topSubClusters[0].sharedCount;
    const score = Math.log2(rec.size) * Math.log2(1 + members.size) * (1 + maxShared * 0.5);

    clusters.push({
      hubVa,
      hubSize: rec.size,
      directCalleeCount: rec.directCalleeCount,
      anchors: Array.from(rec.anchors).sort(cmpStr).slice(0, 4),
      anchorFns: Array.from(rec.anchorFns).sort(cmpBigInt).slice(0, 4),
      memberCount: members.size,
      members: sortedMemberVas.map((va) => ({ va, hops: members.get(va).hops, size: members.get(va).size })),
      subClusters: topSubClusters,
      score,
    });
  }

  clusters.sort((a, b) => (b.score - a.score) || (b.memberCount - a.memberCount) || cmpBigInt(a.hubVa, b.hubVa));
  const limit = Number.isSafeInteger(maxClusters) && maxClusters > 0 ? maxClusters : DEFAULT_MAX_CLUSTERS;
  const excludedHighFanIn = Array.from(excludedHighFanInMap.entries())
    .sort((a, b) => cmpBigInt(a[0], b[0]))
    .map(([addr, callCount]) => ({ addr, callCount }));

  return {
    clusters: clusters.slice(0, limit),
    excludedHighFanIn,
    partial: budgetExhausted,
    reason: budgetExhausted ? 'budget' : null,
    stats: {
      hubsFound: hubMap.size,
      clustersFound: clusters.length,
      truncatedClusters: Math.max(0, clusters.length - limit),
      excludedHighFanInCount: excludedHighFanIn.length,
      fanInThreshold,
    },
  };
}

/** @param {any} [opts] */
function runCocitationSyncOrStep({
  program,
  cxxRtti,
  maxClusters = DEFAULT_MAX_CLUSTERS,
  minHubBytes = DEFAULT_MIN_HUB_BYTES,
  maxMembersPerHub = DEFAULT_MAX_MEMBERS_PER_HUB,
  maxSubClusters = DEFAULT_MAX_SUBCLUSTERS,
  maxFanInRatio = DEFAULT_MAX_FANIN_RATIO,
  maxFanInAbsolute = DEFAULT_MAX_FANIN_ABSOLUTE,
  budget = null,
} = {}) {
  const empty = { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  if (!program || !cxxRtti) return empty;
  const rttiByFn = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;
  if (!rttiByFn || rttiByFn.size === 0) return empty;
  const refFrom = program.refFrom;
  const refTo = program.refTo;
  if (!refFrom || !refTo || refTo.length === 0) return empty;
  if (
    typeof program.functionStartOf !== 'function'
    || typeof program.functionRange !== 'function'
    || typeof program.calleesOf !== 'function'
    || typeof program.callCountOf !== 'function'
  ) {
    return empty;
  }

  const fanInThreshold = computeFanInThreshold(program, maxFanInRatio, maxFanInAbsolute);
  const excludedHighFanInMap = new Map();
  let budgetExhausted = false;

  const isHighFanIn = (va) => {
    const cnt = program.callCountOf(va);
    if (cnt >= fanInThreshold) {
      if (!excludedHighFanInMap.has(va)) excludedHighFanInMap.set(va, cnt);
      return true;
    }
    return false;
  };

  // Step 1: Identify callback-registered hub functions referenced by RTTI-named functions
  const hubMap = new Map();
  const refLen = Math.min(refFrom.length, refTo.length);
  for (let i = 0; i < refLen; i++) {
    if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
    processHubRefEntry(program, rttiByFn, minHubBytes, isHighFanIn, hubMap, refFrom[i], refTo[i]);
  }

  return expandHubsToClusters({
    program,
    rttiByFn,
    hubMap,
    excludedHighFanInMap,
    isHighFanIn,
    fanInThreshold,
    maxClusters,
    maxMembersPerHub,
    maxSubClusters,
    budget,
    budgetExhausted,
  });
}

/**
 * Synchronous entry point (deterministic, fan-in filtered, WorkBudget-aware).
 */
/** @param {any} [options] */
export function discoverCocitationHubClusters(options = {}) {
  if (options?.autoWasm) {
    if (typeof options.autoStructure?.clusters !== 'function') {
      throw Object.assign(new Error('自動解析に必要な WASM 処理がありません（co-citation）'), { code: 'AUTO_WASM_REQUIRED' });
    }
    return options.autoStructure.clusters(options, spendBudget);
  }
  return runCocitationSyncOrStep(options);
}

/**
 * Chunked async entry point: yields to the event loop every `chunkUnits` ref-scans
 * so 3M-ref binaries never block the main thread for >= 50ms (WO-3 T7).
 */
/** @param {any} [opts] */
export async function discoverCocitationHubClustersAsync({
  program,
  cxxRtti,
  maxClusters = DEFAULT_MAX_CLUSTERS,
  minHubBytes = DEFAULT_MIN_HUB_BYTES,
  maxMembersPerHub = DEFAULT_MAX_MEMBERS_PER_HUB,
  maxSubClusters = DEFAULT_MAX_SUBCLUSTERS,
  maxFanInRatio = DEFAULT_MAX_FANIN_RATIO,
  maxFanInAbsolute = DEFAULT_MAX_FANIN_ABSOLUTE,
  budget = null,
  chunkUnits = DEFAULT_CHUNK_UNITS,
  yieldFn = null,
} = {}) {
  const yieldControl = typeof yieldFn === 'function'
    ? yieldFn
    : () => new Promise((resolve) => {
        if (typeof /** @type {any} */ (globalThis).setImmediate === 'function') /** @type {any} */ (globalThis).setImmediate(resolve);
        else setTimeout(resolve, 0); // clock-ok: cooperative event-loop yield
      });
  const chunk = Math.max(1, Math.floor(Number(chunkUnits) || DEFAULT_CHUNK_UNITS));
  const refFrom = program?.refFrom;
  const refTo = program?.refTo;
  const refLen = Math.min(refFrom?.length || 0, refTo?.length || 0);
  if (
    !program || !cxxRtti || !(cxxRtti.byFunction instanceof Map) || cxxRtti.byFunction.size === 0
    || !refFrom || !refTo || refLen === 0
    || typeof program.functionStartOf !== 'function'
    || typeof program.functionRange !== 'function'
    || typeof program.calleesOf !== 'function'
    || typeof program.callCountOf !== 'function'
  ) {
    return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  }

  const fanInThreshold = computeFanInThreshold(program, maxFanInRatio, maxFanInAbsolute);
  const excludedHighFanInMap = new Map();
  const isHighFanIn = (va) => {
    const cnt = program.callCountOf(va);
    if (cnt >= fanInThreshold) {
      if (!excludedHighFanInMap.has(va)) excludedHighFanInMap.set(va, cnt);
      return true;
    }
    return false;
  };

  // Scan refFrom/refTo in bounded chunks, yielding between slices so main thread never blocks.
  // Each ref is charged to WorkBudget exactly once and partial hub/fan-in discoveries are preserved.
  let chunksYielded = 0;
  let budgetExhausted = false;
  const rttiByFn = cxxRtti.byFunction;
  const hubMap = new Map();
  for (let start = 0; start < refLen; start += chunk) {
    const end = Math.min(refLen, start + chunk);
    for (let i = start; i < end; i++) {
      if (!spendBudget(budget, 1)) { budgetExhausted = true; break; }
      processHubRefEntry(program, rttiByFn, minHubBytes, isHighFanIn, hubMap, refFrom[i], refTo[i]);
    }
    if (budgetExhausted) break;
    if (end < refLen) {
      chunksYielded++;
      await yieldControl();
    }
  }

  const res = expandHubsToClusters({
    program,
    rttiByFn,
    hubMap,
    excludedHighFanInMap,
    isHighFanIn,
    fanInThreshold,
    maxClusters,
    maxMembersPerHub,
    maxSubClusters,
    budget,
    budgetExhausted,
  });
  res.stats.chunksYielded = chunksYielded;
  return res;
}
