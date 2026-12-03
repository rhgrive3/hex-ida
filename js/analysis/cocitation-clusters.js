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

/**
 * Discover callback-anchored hub clusters and their internal co-citation
 * sub-clusters from a `ProgramIndex` and `cxxRtti`.
 */
export function discoverCocitationHubClusters({
  program,
  cxxRtti,
  maxClusters = DEFAULT_MAX_CLUSTERS,
  minHubBytes = DEFAULT_MIN_HUB_BYTES,
  maxMembersPerHub = DEFAULT_MAX_MEMBERS_PER_HUB,
  maxSubClusters = DEFAULT_MAX_SUBCLUSTERS,
} = {}) {
  if (!program || !cxxRtti) return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  const rttiByFn = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;
  if (!rttiByFn || rttiByFn.size === 0) {
    return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  }
  const refFrom = program.refFrom;
  const refTo = program.refTo;
  if (!refFrom || !refTo || refTo.length === 0) {
    return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  }
  if (
    typeof program.functionStartOf !== 'function'
    || typeof program.functionRange !== 'function'
    || typeof program.calleesOf !== 'function'
    || typeof program.callCountOf !== 'function'
  ) {
    return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  }

  // Step 1: Identify callback-registered hub functions referenced by RTTI-named functions
  const hubMap = new Map();
  const refLen = Math.min(refFrom.length, refTo.length);
  for (let i = 0; i < refLen; i++) {
    const rawTarget = refTo[i];
    const target = (rawTarget & 1n) === 1n && program.functionStartOf(rawTarget) !== rawTarget
      ? (rawTarget & ~1n)
      : rawTarget;
    if (program.functionStartOf(target) !== target) continue;
    const fromFn = program.functionStartOf(refFrom[i]);
    if (fromFn == null || fromFn === target) continue;
    const owner = rttiByFn.get(fromFn)?.primaryOwner;
    if (!owner) continue;

    let rec = hubMap.get(target);
    if (!rec) {
      const range = program.functionRange(target);
      const size = range && range.end != null && range.end > range.start ? Number(range.end - range.start) : 0;
      if (size < minHubBytes) continue;
      const cals = program.calleesOf(range.start, range.end, 100) || [];
      if (cals.length < DEFAULT_MIN_HUB_CALLEES) continue;
      rec = { hubVa: target, size, directCalleeCount: cals.length, anchors: new Set(), anchorFns: new Set() };
      hubMap.set(target, rec);
    }
    rec.anchors.add(owner);
    rec.anchorFns.add(fromFn);
  }

  // Step 2: Expand 2-hop stripped non-virtual subtree within module VA locality + co-citation sub-clusters
  const clusters = [];
  for (const rec of hubMap.values()) {
    const hubVa = rec.hubVa;
    const members = new Map(); // fnVa -> { hops, size }
    const queue = [{ va: hubVa, hops: 0 }];

    while (queue.length > 0 && members.size < maxMembersPerHub) {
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
        const cr = program.functionRange(va);
        const csz = cr && cr.end != null && cr.end > cr.start ? Number(cr.end - cr.start) : 0;
        if (csz < DEFAULT_MIN_CHILD_BYTES) continue;
        members.set(va, { hops: cur.hops + 1, size: csz });
        if (cur.hops + 1 < 2) queue.push({ va, hops: cur.hops + 1 });
        if (members.size >= maxMembersPerHub) break;
      }
    }

    if (members.size < DEFAULT_MIN_SHARED_MEMBERS) continue;

    // Co-citation: find low-fanout helpers (2..20 callers) shared by >= 3 stripped children
    const helperToMembers = new Map();
    for (const va of members.keys()) {
      const r = program.functionRange(va);
      if (!r || r.end == null || r.end <= r.start) continue;
      const cals = program.calleesOf(r.start, r.end, 40) || [];
      for (let i = 0; i < cals.length; i++) {
        const hVa = toBigIntAddr(cals[i]?.addr);
        if (hVa == null) continue;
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

    const subClusters = [];
    for (const [helperVa, set] of helperToMembers.entries()) {
      if (set.size < DEFAULT_MIN_SHARED_MEMBERS) continue;
      const list = Array.from(set);
      subClusters.push({
        helperVa,
        totalCallers: program.callCountOf(helperVa),
        memberVas: list,
        sharedCount: list.length,
      });
    }
    if (subClusters.length === 0) continue;

    subClusters.sort((a, b) => (b.sharedCount - a.sharedCount) || (a.totalCallers - b.totalCallers));
    const topSubClusters = subClusters.slice(0, maxSubClusters);
    const maxShared = topSubClusters[0].sharedCount;
    const score = Math.log2(rec.size) * Math.log2(1 + members.size) * (1 + maxShared * 0.5);

    clusters.push({
      hubVa,
      hubSize: rec.size,
      directCalleeCount: rec.directCalleeCount,
      anchors: Array.from(rec.anchors).slice(0, 4),
      anchorFns: Array.from(rec.anchorFns).slice(0, 4),
      memberCount: members.size,
      members: Array.from(members.entries()).map(([va, meta]) => ({ va, hops: meta.hops, size: meta.size })),
      subClusters: topSubClusters,
      score,
    });
  }

  clusters.sort((a, b) => b.score - a.score);
  const limit = Number.isSafeInteger(maxClusters) && maxClusters > 0 ? maxClusters : DEFAULT_MAX_CLUSTERS;
  return {
    clusters: clusters.slice(0, limit),
    stats: {
      hubsFound: hubMap.size,
      clustersFound: clusters.length,
      truncatedClusters: Math.max(0, clusters.length - limit),
    },
  };
}
