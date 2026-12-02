/**
 * Generic Call-Graph Context Propagation, C++ RTTI Goal Seeding, and
 * Reader-to-Writer Field-Offset Correlation for Stripped Binaries.
 *
 * Implements three domain-independent static analysis techniques:
 * 1. Unified Indirect Caller Graph: combines direct calls (`BL`/`B`),
 *    code-to-function-pointer references (`ADRP+ADD` / `ADR` via `program.functionsReferencing`),
 *    and C++ vtable/constructor references (`cxxRtti` / `vtableRefOwners`).
 * 2. C++ RTTI Class/Vtable Seeding: surfaces methods of RTTI-recovered classes
 *    matching a query while separating core logic methods from pure UI/asset/log leaves.
 * 3. Bounded Multi-Hop Context Propagation & Reader->Writer Correlation:
 *    propagates semantic context from string/RTTI anchors across direct and
 *    function-pointer call edges into stringless non-virtual logic functions,
 *    and correlates struct field offsets between reader and RMW writer methods.
 */

const ASSET_PATH_RE = /(?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|html?|css)(?:$|\b|[\s"')\]:])/i;
const LOG_OR_FMT_RE = /^(?:\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[])|[^A-Za-z]*%[0-9.#+-]*[diouxXeEfFgGaAcspn%]+[^A-Za-z]*$)/i;
const UI_CLASS_SEGMENT_RE = /(?:^|::)(?:Layer|UI|View|Dialog|Window|Popup|Modal|Widget|HUD|Label|Button|Panel|Toast|Banner|Cell|Row|List|Shop|Buy|Menu|Screen|Overlay|Request|Response|Packet|Proto|Serialize|Log|Logger|Debug|Crash|Analytics|Tracker|Telemetry|Render|Renderer|Sprite|Effect|Particle|Anim|Animation)/i;
const CORE_CLASS_SEGMENT_RE = /(?:^|::)(?:System|Manager|Controller|Engine|Model|Service|Store|State|Logic|Calculator|Processor|Handler|Core|Data|Record|Profile|Session|Scene|Default|Impl|Abstruct|Abstract)/i;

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
export function buildRmwCountByFunction(wasmAnalysis) {
  const map = new Map();
  const hits = Array.isArray(wasmAnalysis?.rmw?.hits)
    ? wasmAnalysis.rmw.hits
    : (Array.isArray(wasmAnalysis?.rmw) ? wasmAnalysis.rmw : null);
  if (!hits) return map;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    if (!h || typeof h !== 'object') continue;
    const va = toBigIntAddr(h.fnVa ?? h.funcVa ?? h.funcAddr ?? h.functionStart);
    if (va == null) continue;
    map.set(va, (map.get(va) || 0) + 1);
  }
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

  if (program && typeof program.callersOf === 'function') {
    const direct = program.callersOf(target, limit) || [];
    for (let i = 0; i < direct.length; i++) {
      const c = direct[i];
      if (!c) continue;
      push(typeof c === 'object' ? c.addr : c, typeof c === 'object' ? c.site : null, 'call');
    }
  }

  if (out.length < limit && program && typeof program.functionsReferencing === 'function') {
    const refs = program.functionsReferencing(target, 1n, limit) || [];
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      if (!r) continue;
      push(typeof r === 'object' ? r.addr : r, typeof r === 'object' ? r.site : null, 'func-ptr');
    }
  }

  return out;
}

/**
 * Match C++ RTTI recovered classes and their virtual methods against a goal.
 * Purely generic: uses caller-supplied `matchText(goal, text)` and separates
 * core logic methods from UI/asset/log leaves.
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
  const rmwByFunc = opts.rmwByFunc instanceof Map ? opts.rmwByFunc : buildRmwCountByFunction(opts.wasmAnalysis);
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
    const isUiClass = UI_CLASS_SEGMENT_RE.test(cls.className);
    const isCoreClass = CORE_CLASS_SEGMENT_RE.test(cls.className);

    let classRank = hit.score;
    // Generic software architecture prior: core domain/system classes outrank
    // UI/dialog/layer/serialization wrappers even on free-text queries.
    if (isUiClass && !isCoreClass) classRank *= (prefersStore ? 0.40 : 0.55);
    else if (isCoreClass && !isUiClass) classRank *= (prefersStore ? 1.40 : 1.25);
    if (isLambda) classRank *= 0.65;

    matchedClasses.push({ cls, hit, classRank, isUiClass, isCoreClass, isLambda });
  }

  if (matchedClasses.length === 0) return [];
  matchedClasses.sort((a, b) => b.classRank - a.classRank);

  const seeds = [];
  const seenFn = new Set();
  const byFunction = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;
  const topClasses = matchedClasses.slice(0, 12);

  for (let ci = 0; ci < topClasses.length; ci++) {
    const { cls, hit, classRank, isUiClass, isCoreClass, isLambda } = topClasses[ci];
    const methods = cls.methods;
    const scoredMethods = [];

    for (let mi = 0; mi < methods.length; mi++) {
      const m = methods[mi];
      const fnVa = toBigIntAddr(typeof m === 'object' ? (m.fnVa ?? m.addr ?? m.va) : m);
      if (fnVa == null) continue;
      if (tinyByAddr && tinyByAddr.has(fnVa)) continue;

      // Skip inherited framework/base-class virtual methods (e.g. generic ref-counting
      // or base destructors) whose primaryOwner is an unrelated class that does not match the goal.
      const ownerInfo = byFunction ? byFunction.get(fnVa) : null;
      if (ownerInfo?.primaryOwner && ownerInfo.primaryOwner !== cls.className) {
        const ownerHit = matchText(goal, ownerInfo.primaryOwner);
        if (!ownerHit || !(ownerHit.score > 0)) continue;
      }

      const rmwCount = rmwByFunc.get(fnVa) || 0;
      const fnStrings = stringsByFunc ? (stringsByFunc.get(fnVa) || []) : [];
      const leafInfo = classifyDisplayOrLogLeaf(fnStrings, rmwCount);

      let methodScore = classRank;
      if (leafInfo.isDisplayLeaf) {
        methodScore *= 0.35;
      } else if (!leafInfo.isDisplayLeaf && fnStrings.length === 0) {
        // Non-asset sibling method in a matched class often holds state mutation logic
        methodScore *= 1.1;
      }
      if (rmwCount > 0) {
        methodScore *= (1 + Math.min(0.6, rmwCount * 0.15));
      }

      scoredMethods.push({
        addr: fnVa,
        className: cls.className,
        baseClassNames: Array.isArray(cls.baseClassNames) ? cls.baseClassNames : [],
        slotIndex: typeof m === 'object' && Number.isInteger(m.slotIndex) ? m.slotIndex : mi,
        matchScore: hit.score,
        rankScore: methodScore,
        isUiClass,
        isCoreClass,
        isLambda,
        isDisplayLeaf: leafInfo.isDisplayLeaf,
        rmwCount,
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
  const rmwByFunc = opts.rmwByFunc instanceof Map ? opts.rmwByFunc : buildRmwCountByFunction(opts.wasmAnalysis);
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
      direction: null,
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

    // 2. Downstream: direct callees (when function bounds are available)
    const getRange = typeof program.functionRange === 'function'
      ? (a) => program.functionRange(a)
      : (typeof program.functionRangeOf === 'function' ? (a) => program.functionRangeOf(a) : null);
    if (typeof program.calleesOf === 'function' && getRange) {
      const range = getRange(cur.addr);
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
    const fnStrings = stringsByFunc ? (stringsByFunc.get(entry.addr) || []) : [];
    const leafInfo = classifyDisplayOrLogLeaf(fnStrings, rmwCount);
    let rankScore = entry.score;
    if (leafInfo.isDisplayLeaf) rankScore *= 0.35;
    if (rmwCount > 0) rankScore *= (1 + Math.min(0.6, rmwCount * 0.15));
    results.push({ ...entry, rmwCount, isDisplayLeaf: leafInfo.isDisplayLeaf, rankScore });
  }

  results.sort((a, b) => b.rankScore - a.rankScore);
  return results.slice(0, maxOut);
}
