/**
 * Generic Call-Graph Context Propagation, C++ RTTI Goal Seeding, and
 * Reader-to-Writer Data/Field Correlation for Stripped Binaries.
 *
 * Implements four domain-independent static analysis techniques:
 * 1. Unified Indirect Caller Graph: combines direct calls (`BL`/`B`) with
 *    code-to-function-pointer references (`ADRP+ADD` / `ADR` via `program.functionsReferencing`).
 * 2. C++ RTTI Class/Vtable Seeding: surfaces non-inherited methods of RTTI-recovered
 *    classes matching a query, using vendor/SDK separation, function size, RMW density,
 *    and display/asset/log leaf classification rather than hardcoded domain word lists.
 * 3. Shared-Data & Class-Field Reader->Writer Correlation: correlates RMW writers
 *    sharing either a C++ `(className, offset)` in `classFields` or a low-fanout
 *    non-string global/singleton data reference (`refsFrom` -> `functionsReferencing`).
 * 4. Bounded Multi-Hop Context Propagation: propagates decaying semantic context from
 *    string/RTTI anchors across direct and function-pointer call edges into stringless
 *    non-virtual logic functions.
 */

const ASSET_PATH_RE = /(?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|html?|css)(?:$|\b|[\s"')\]:])/i;
const LOG_OR_FMT_RE = /^(?:\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[])|[^A-Za-z]*%[0-9.#+-]*[diouxXeEfFgGaAcspn%]+[^A-Za-z]*$)/i;

const TRIVIAL_FN_MAX_BYTES_FIXED4 = 24;
const TRIVIAL_FN_MAX_BYTES_VARLEN = 8;
const SHARED_DATA_MIN_USERS = 2;
const SHARED_DATA_MAX_USERS = 24;
const RMW_COUNT_CACHE = new WeakMap();
const STRING_ADDR_SET_CACHE = new WeakMap();

function trivialMaxBytesFor(program) {
  const arch = String(program?.architecture || '').toLowerCase();
  if (arch.includes('x86') || arch.includes('amd64') || arch.includes('i386')) {
    return TRIVIAL_FN_MAX_BYTES_VARLEN;
  }
  return TRIVIAL_FN_MAX_BYTES_FIXED4;
}

function getCachedStringAddrSet(strings) {
  if (!Array.isArray(strings) || strings.length === 0) return null;
  const hit = STRING_ADDR_SET_CACHE.get(strings);
  if (hit && hit.length === strings.length) return hit.set;
  const set = new Set();
  for (let i = 0; i < strings.length; i++) {
    const a = toBigIntAddr(strings[i]?.addr);
    if (a != null) set.add(a);
  }
  STRING_ADDR_SET_CACHE.set(strings, { length: strings.length, set });
  return set;
}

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

function getFunctionRange(program, addr) {
  if (!program) return null;
  if (typeof program.functionRange === 'function') return program.functionRange(addr);
  if (typeof program.functionRangeOf === 'function') return program.functionRangeOf(addr);
  return null;
}

function getFunctionByteSize(program, addr) {
  const range = getFunctionRange(program, addr);
  if (!range || range.start == null || range.end == null || range.end <= range.start) return null;
  const diff = range.end - range.start;
  return diff <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(diff) : null;
}

/**
 * Classify whether a function's referenced strings indicate a pure display/asset/log
 * leaf rather than state-mutating logic.
 */
export function classifyDisplayOrLogLeaf(strings, rmwCount = 0) {
  const list = Array.isArray(strings) ? strings : [];
  if (list.length === 0) {
    return { isDisplayLeaf: false, assetCount: 0, logCount: 0, total: 0 };
  }
  let assetCount = 0;
  let logCount = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const text = typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '');
    if (!text) continue;
    if (ASSET_PATH_RE.test(text)) assetCount++;
    else if (LOG_OR_FMT_RE.test(text)) logCount++;
  }
  const nonLogicCount = assetCount + logCount;
  const isDisplayLeaf = rmwCount === 0 && nonLogicCount > 0 && (nonLogicCount / list.length) >= 0.6;
  return { isDisplayLeaf, assetCount, logCount, total: list.length };
}

/**
 * Build a fast Map<bigint, number> of RMW hit counts per function address from
 * `wasmAnalysis.rmw` (when available).
 */
export function buildRmwCountByFunction(wasmAnalysis, opts = {}) {
  if (!wasmAnalysis || typeof wasmAnalysis !== 'object') return new Map();
  const program = opts?.program || null;
  const cached = RMW_COUNT_CACHE.get(wasmAnalysis);
  if (cached && cached.program === program) return cached.map;

  const map = new Map();
  const textVa = toBigIntAddr(opts?.textVa ?? wasmAnalysis?.textVa ?? program?.vmAddr);
  const canResolveOff = Boolean(textVa != null && program && typeof program.functionStartOf === 'function');
  const sources = [
    Array.isArray(wasmAnalysis?.rmw?.hits) ? wasmAnalysis.rmw.hits : (Array.isArray(wasmAnalysis?.rmw) ? wasmAnalysis.rmw : null),
    Array.isArray(wasmAnalysis?.x86Rmw?.hits) ? wasmAnalysis.x86Rmw.hits : (Array.isArray(wasmAnalysis?.x86Rmw) ? wasmAnalysis.x86Rmw : null),
  ];
  for (let si = 0; si < sources.length; si++) {
    const hits = sources[si];
    if (!hits) continue;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (!h || typeof h !== 'object') continue;
      let va = toBigIntAddr(h.fnVa ?? h.funcVa ?? h.funcAddr ?? h.functionStart);
      if (va == null && canResolveOff) {
        const rawOff = h.loadOff ?? h.storeOff ?? h.arithOff ?? h.pcOff ?? h.offset;
        const offBig = toBigIntAddr(rawOff);
        if (offBig != null) {
          va = toBigIntAddr(program.functionStartOf(textVa + offBig));
        }
      }
      if (va == null) continue;
      map.set(va, (map.get(va) || 0) + 1);
    }
  }
  RMW_COUNT_CACHE.set(wasmAnalysis, { program, map });
  return map;
}

/**
 * Collect all static incoming callers/references to `targetVa`:
 * - Direct calls (`program.callersOf`)
 * - Code-to-function-pointer references (`program.functionsReferencing`, e.g. ADRP+ADD callbacks/lambdas)
 */
export function collectIndirectCallers(targetVa, opts = {}) {
  const target = toBigIntAddr(targetVa);
  if (target == null) return [];
  const program = opts.program || null;
  const limit = Number.isSafeInteger(opts.limit) && opts.limit > 0 ? opts.limit : 32;
  const out = [];
  const seen = new Set();

  const push = (rawAddr, site, via, extra = null) => {
    if (out.length >= limit) return;
    const addr = toBigIntAddr(rawAddr);
    if (addr == null || addr === target) return;
    const key = addr.toString();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(extra ? { addr, site: toBigIntAddr(site), via, ...extra } : { addr, site: toBigIntAddr(site), via });
  };

  if (program && typeof program.indirectCallersOf === 'function') {
    const merged = program.indirectCallersOf(target, limit) || [];
    for (let i = 0; i < merged.length; i++) {
      const c = merged[i];
      if (!c) continue;
      push(c.addr, c.site, c.via || 'call');
    }
    return out;
  }

  if (program && typeof program.callersOf === 'function') {
    const direct = program.callersOf(target, limit) || [];
    for (let i = 0; i < direct.length; i++) {
      const c = direct[i];
      if (!c) continue;
      push(typeof c === 'object' ? c.addr : c, typeof c === 'object' ? c.site : null, 'call');
    }
  }

  if (out.length < limit && program && typeof program.functionsReferencing === 'function') {
    const isFuncEntry = typeof program.functionStartOf !== 'function' || program.functionStartOf(target) === target;
    if (isFuncEntry) {
      const refs = program.functionsReferencing(target, 1n, limit) || [];
      for (let i = 0; i < refs.length; i++) {
        const r = refs[i];
        if (!r) continue;
        push(typeof r === 'object' ? r.addr : r, typeof r === 'object' ? r.site : null, 'func-ptr');
      }
    }
  }

  return out;
}

/**
 * Match C++ RTTI recovered classes and their non-inherited virtual methods against a goal.
 * Uses vendor/SDK demotion, UI/wire wrapper demotion, trivial/tiny function filtering,
 * display-leaf demotion, and structural size/RMW signals.
 */
export function collectCxxRttiGoalSeeds(goal, opts = {}) {
  const cxxRtti = opts.cxxRtti || opts.wasmAnalysis?.cxxRtti || null;
  const matchText = typeof opts.matchText === 'function' ? opts.matchText : null;
  if (!goal || !cxxRtti || !Array.isArray(cxxRtti.classes) || !matchText) return [];

  const maxSeeds = Number.isSafeInteger(opts.maxSeeds) && opts.maxSeeds > 0 ? opts.maxSeeds : 24;
  const maxMethodsPerClass = Number.isSafeInteger(opts.maxMethodsPerClass) && opts.maxMethodsPerClass > 0
    ? opts.maxMethodsPerClass
    : 12;
  const prefersStore = Boolean(goal.expects?.store);
  const program = opts.program || null;
  const vendorOfFn = typeof opts.vendorOf === 'function' ? opts.vendorOf : null;
  const vendorConflictsFn = typeof opts.vendorConflicts === 'function' ? opts.vendorConflicts : null;
  const rmwByFunc = opts.rmwByFunc instanceof Map ? opts.rmwByFunc : buildRmwCountByFunction(opts.wasmAnalysis, { program, textVa: opts.textVa });
  const stringsByFunc = opts.stringsByFunc instanceof Map ? opts.stringsByFunc : null;
  const tinyByAddr = opts.tinyFunctions?.byAddress instanceof Map
    ? opts.tinyFunctions.byAddress
    : (opts.wasmAnalysis?.tinyFunctions?.byAddress instanceof Map ? opts.wasmAnalysis.tinyFunctions.byAddress : null);

  const matchedClasses = [];
  for (let i = 0; i < cxxRtti.classes.length; i++) {
    const cls = cxxRtti.classes[i];
    if (!cls || typeof cls.className !== 'string' || !cls.className) continue;
    const methods = Array.isArray(cls.methods) ? cls.methods : [];
    if (methods.length === 0) continue;

    const hit = matchText(goal, cls.className);
    if (!hit || !(hit.score > 0)) continue;

    const isLambda = cls.className.includes('$_') || cls.className.includes('::lambda');
    const vendorHit = vendorOfFn ? vendorOfFn(cls.className) : null;
    const isThirdPartyVendor = Boolean(vendorHit && vendorHit.confidence !== 'low');
    const hasVendorConflict = Boolean(isThirdPartyVendor && vendorConflictsFn && vendorConflictsFn(goal.id, vendorHit));

    let classRank = hit.score;
    if (hasVendorConflict) classRank *= 0.25;
    else if (isThirdPartyVendor) classRank *= 0.45;
    if (isLambda) classRank *= 0.65;

    matchedClasses.push({ cls, hit, classRank, isLambda, isThirdPartyVendor });
  }

  if (matchedClasses.length === 0) return [];
  matchedClasses.sort((a, b) => b.classRank - a.classRank);

  const seeds = [];
  const seenFn = new Set();
  const byFunction = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;
  const topClasses = matchedClasses.slice(0, 12);

  for (let ci = 0; ci < topClasses.length; ci++) {
    const { cls, hit, classRank, isLambda } = topClasses[ci];
    const methods = cls.methods;
    const scoredMethods = [];

    for (let mi = 0; mi < methods.length; mi++) {
      const m = methods[mi];
      const fnVa = toBigIntAddr(typeof m === 'object' ? (m.fnVa ?? m.addr ?? m.va) : m);
      if (fnVa == null) continue;
      if (tinyByAddr && tinyByAddr.has(fnVa)) continue;

      const rmwCount = rmwByFunc.get(fnVa) || 0;
      const fnSize = getFunctionByteSize(program, fnVa);
      if (rmwCount === 0 && fnSize != null && fnSize <= trivialMaxBytesFor(program)) continue;

      // Skip inherited framework/base-class virtual methods whose primaryOwner
      // is an unrelated class that does not match the query.
      const ownerInfo = byFunction ? byFunction.get(fnVa) : null;
      if (ownerInfo?.primaryOwner && ownerInfo.primaryOwner !== cls.className) {
        const ownerHit = matchText(goal, ownerInfo.primaryOwner);
        if (!ownerHit || !(ownerHit.score > 0)) continue;
      }
      const fnStrings = stringsByFunc ? (stringsByFunc.get(fnVa) || []) : [];
      const leafInfo = classifyDisplayOrLogLeaf(fnStrings, rmwCount);

      let methodScore = classRank;
      if (leafInfo.isDisplayLeaf) {
        methodScore *= 0.30;
      } else if (fnStrings.length === 0) {
        // Non-asset sibling method in a matched class often holds core state logic
        methodScore *= 1.15;
      }
      if (rmwCount > 0) {
        methodScore *= (1 + Math.min(0.65, rmwCount * 0.15));
      }
      if (fnSize != null && fnSize >= 128 && !leafInfo.isDisplayLeaf) {
        methodScore *= 1.12;
      }

      scoredMethods.push({
        addr: fnVa,
        className: cls.className,
        baseClassNames: Array.isArray(cls.baseClassNames) ? cls.baseClassNames : [],
        slotIndex: typeof m === 'object' && Number.isInteger(m.slotIndex) ? m.slotIndex : mi,
        matchScore: hit.score,
        rankScore: methodScore,
        isLambda,
        isDisplayLeaf: leafInfo.isDisplayLeaf,
        rmwCount,
        fnSize,
        via: 'cxx-rtti',
      });
    }

    scoredMethods.sort((a, b) => b.rankScore - a.rankScore);
    let added = 0;
    for (let mi = 0; mi < scoredMethods.length && added < maxMethodsPerClass; mi++) {
      const sm = scoredMethods[mi];
      const key = sm.addr.toString();
      if (seenFn.has(key)) continue;
      seenFn.add(key);
      seeds.push(sm);
      added++;
      if (seeds.length >= maxSeeds) break;
    }
    if (seeds.length >= maxSeeds) break;
  }

  seeds.sort((a, b) => b.rankScore - a.rankScore);
  return seeds.slice(0, maxSeeds);
}

/**
 * Correlate struct field offsets accessed by Reader functions in a class with
 * RMW Writer functions touching the same `(className, offset)` in `classFields`.
 */
export function collectReaderToWriterSeeds(seedClasses, opts = {}) {
  const classFields = opts.classFields || opts.wasmAnalysis?.classFields || null;
  if (!classFields || !seedClasses || seedClasses.size === 0) return [];

  const byClass = classFields.byClass instanceof Map
    ? classFields.byClass
    : null;
  if (!byClass || byClass.size === 0) return [];

  const maxSeeds = Number.isSafeInteger(opts.maxSeeds) && opts.maxSeeds > 0 ? opts.maxSeeds : 16;
  const out = [];
  const seen = new Set();

  for (const className of seedClasses) {
    const entry = byClass.get(className);
    if (!entry || !Array.isArray(entry.fields)) continue;
    for (let i = 0; i < entry.fields.length; i++) {
      const f = entry.fields[i];
      if (!f || !f.hasRmw) continue;
      const writers = Array.isArray(f.writerFunctions)
        ? f.writerFunctions
        : (Array.isArray(f.functions) ? f.functions : []);
      for (let wi = 0; wi < writers.length; wi++) {
        const va = toBigIntAddr(writers[wi]);
        if (va == null) continue;
        const key = va.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          addr: va,
          className,
          offset: f.offset ?? null,
          rmwCount: f.rmwCount || 1,
          via: 'reader-writer-field',
        });
        if (out.length >= maxSeeds) return out;
      }
    }
  }
  return out;
}

/**
 * CiRCLE / LOHRE-inspired cross-function shared-data correlation:
 * Given Reader anchor functions (e.g. UI/display functions with strings), find
 * non-string, non-code global/singleton data addresses they reference and surface
 * low-fanout co-referring functions that perform RMW updates (Writers).
 */
export function collectSharedDataWriterSeeds(readerAnchors, opts = {}) {
  const program = opts.program || null;
  if (!program || typeof program.refsFrom !== 'function' || typeof program.functionsReferencing !== 'function') {
    return [];
  }
  if (!Array.isArray(readerAnchors) || readerAnchors.length === 0) return [];

  const maxSeeds = Number.isSafeInteger(opts.maxSeeds) && opts.maxSeeds > 0 ? opts.maxSeeds : 12;
  const rmwByFunc = opts.rmwByFunc instanceof Map ? opts.rmwByFunc : buildRmwCountByFunction(opts.wasmAnalysis, { program, textVa: opts.textVa });
  const stringsByFunc = opts.stringsByFunc instanceof Map ? opts.stringsByFunc : null;
  const excludeSet = opts.excludeKeys instanceof Set ? opts.excludeKeys : new Set();

  const stringAddrs = getCachedStringAddrSet(opts.strings);

  const candidateMap = new Map();
  const checkedDataAddrs = new Set();

  for (let ai = 0; ai < Math.min(readerAnchors.length, 6); ai++) {
    const anchor = readerAnchors[ai];
    const anchorAddr = toBigIntAddr(anchor?.addr);
    if (anchorAddr == null) continue;
    const range = getFunctionRange(program, anchorAddr);
    if (!range || range.start == null || range.end == null || range.end <= range.start) continue;

    const refs = program.refsFrom(range.start, range.end, 64) || [];
    for (let ri = 0; ri < refs.length; ri++) {
      const target = toBigIntAddr(refs[ri]?.target ?? refs[ri]?.to);
      if (target == null || checkedDataAddrs.has(target) || (stringAddrs && stringAddrs.has(target))) continue;
      // Skip references into code/function entries (handled by call-graph propagation)
      if (typeof program.functionStartOf === 'function' && program.functionStartOf(target) != null) continue;
      checkedDataAddrs.add(target);

      const users = program.functionsReferencing(target, 1n, SHARED_DATA_MAX_USERS + 1) || [];
      if (users.length < SHARED_DATA_MIN_USERS || users.length > SHARED_DATA_MAX_USERS) continue;

      for (let ui = 0; ui < users.length; ui++) {
        const fnVa = toBigIntAddr(users[ui]?.addr);
        if (fnVa == null || fnVa === anchorAddr) continue;
        const key = fnVa.toString();
        if (excludeSet.has(key)) continue;

        const rmwCount = rmwByFunc.get(fnVa) || 0;
        if (rmwCount <= 0) continue;

        const fnStrings = stringsByFunc ? (stringsByFunc.get(fnVa) || []) : [];
        const leaf = classifyDisplayOrLogLeaf(fnStrings, rmwCount);
        if (leaf.isDisplayLeaf) continue;

        const prev = candidateMap.get(key);
        const exclusivity = 1 / Math.sqrt(users.length);
        const score = exclusivity * (1 + Math.min(0.6, rmwCount * 0.15));
        if (!prev || score > prev.score) {
          candidateMap.set(key, {
            addr: fnVa,
            dataAddr: target,
            anchorAddr,
            anchorName: anchor?.name || null,
            sharedUsers: users.length,
            rmwCount,
            score,
            via: 'shared-data-writer',
          });
        }
      }
    }
  }

  return Array.from(candidateMap.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSeeds);
}

/**
 * GenNm-inspired bounded multi-hop call-graph context propagation.
 * Traverses both upstream (direct callers + ADRP+ADD function-pointer refs)
 * and downstream (direct callees) from semantic anchors, decaying strength per hop
 * and prioritizing non-UI logic/RMW targets.
 */
export function propagateCallGraphContext(anchors, opts = {}) {
  const program = opts.program || null;
  if (!program || !Array.isArray(anchors) || anchors.length === 0) return [];

  const maxHops = Number.isSafeInteger(opts.maxHops) && opts.maxHops > 0 ? Math.min(opts.maxHops, 3) : 2;
  const maxOut = Number.isSafeInteger(opts.maxOut) && opts.maxOut > 0 ? opts.maxOut : 16;
  const maxPerNode = Number.isSafeInteger(opts.maxPerNode) && opts.maxPerNode > 0 ? opts.maxPerNode : 6;
  const decay = typeof opts.decay === 'number' && opts.decay > 0 && opts.decay < 1 ? opts.decay : 0.65;
  const rmwByFunc = opts.rmwByFunc instanceof Map ? opts.rmwByFunc : buildRmwCountByFunction(opts.wasmAnalysis, { program, textVa: opts.textVa });
  const stringsByFunc = opts.stringsByFunc instanceof Map ? opts.stringsByFunc : null;
  const excludeSet = opts.excludeKeys instanceof Set ? opts.excludeKeys : new Set();

  const queue = [];
  const bestByKey = new Map();
  const anchorKeys = new Set();

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const addr = toBigIntAddr(a?.addr);
    if (addr == null) continue;
    const key = addr.toString();
    anchorKeys.add(key);
    queue.push({
      addr,
      score: typeof a.score === 'number' && a.score > 0 ? a.score : 0.7,
      hops: 0,
      anchorAddr: addr,
      anchorName: a.name || a.className || null,
      via: 'anchor',
    });
  }

  let visitedNodes = 0;
  const MAX_VISITED = 240;

  while (queue.length > 0 && visitedNodes < MAX_VISITED) {
    const cur = queue.shift();
    visitedNodes++;
    if (cur.hops >= maxHops) continue;

    // 1. Upstream: direct calls + ADRP+ADD function-pointer refs
    const up = collectIndirectCallers(cur.addr, { program, limit: maxPerNode });
    for (let i = 0; i < up.length; i++) {
      const edge = up[i];
      const nextScore = cur.score * (edge.via === 'func-ptr' ? decay * 0.95 : decay);
      const key = edge.addr.toString();
      const prev = bestByKey.get(key);
      if (!prev || nextScore > prev.score) {
        const entry = {
          addr: edge.addr,
          score: nextScore,
          hops: cur.hops + 1,
          anchorAddr: cur.anchorAddr,
          anchorName: cur.anchorName,
          fromAddr: cur.addr,
          site: edge.site,
          via: edge.via === 'func-ptr' ? 'func-ptr-up' : 'cg-propagate-up',
        };
        bestByKey.set(key, entry);
        if (cur.hops + 1 < maxHops) queue.push(entry);
      }
    }

    // 2. Downstream: direct callees
    if (typeof program.calleesOf === 'function') {
      const range = getFunctionRange(program, cur.addr);
      if (range && range.start != null && range.end != null && range.end > range.start) {
        const down = program.calleesOf(range.start, range.end, maxPerNode) || [];
        for (let i = 0; i < down.length; i++) {
          const edge = down[i];
          const toAddr = toBigIntAddr(edge?.addr);
          if (toAddr == null || toAddr === cur.addr) continue;
          const nextScore = cur.score * decay;
          const key = toAddr.toString();
          const prev = bestByKey.get(key);
          if (!prev || nextScore > prev.score) {
            const entry = {
              addr: toAddr,
              score: nextScore,
              hops: cur.hops + 1,
              anchorAddr: cur.anchorAddr,
              anchorName: cur.anchorName,
              fromAddr: cur.addr,
              site: toBigIntAddr(edge?.site),
              via: 'cg-propagate-down',
            };
            bestByKey.set(key, entry);
            if (cur.hops + 1 < maxHops) queue.push(entry);
          }
        }
      }
    }
  }

  const results = [];
  for (const [key, entry] of bestByKey.entries()) {
    if (anchorKeys.has(key) || excludeSet.has(key)) continue;
    const rmwCount = rmwByFunc.get(entry.addr) || 0;
    const fnSize = getFunctionByteSize(program, entry.addr);
    if (rmwCount === 0 && fnSize != null && fnSize <= trivialMaxBytesFor(program)) continue;
    const fnStrings = stringsByFunc ? (stringsByFunc.get(entry.addr) || []) : [];
    const leafInfo = classifyDisplayOrLogLeaf(fnStrings, rmwCount);
    let rankScore = entry.score;
    if (leafInfo.isDisplayLeaf) rankScore *= 0.30;
    if (rmwCount > 0) rankScore *= (1 + Math.min(0.6, rmwCount * 0.15));
    results.push({ ...entry, rmwCount, fnSize, isDisplayLeaf: leafInfo.isDisplayLeaf, rankScore });
  }

  results.sort((a, b) => b.rankScore - a.rankScore);
  return results.slice(0, maxOut);
}
