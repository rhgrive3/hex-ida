import { capturePanelBinary } from './binary-snapshot.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { Sheet, el, button, list, tapRow, toast, alertDialog, userError } from '../../ui.js';
import { addrText, addrHex, parseAddress, parseHexPattern, instructionLabelQuery } from '../../format.js';
import { numberQuery } from '../numeric-pattern.js';
import { t, pick } from '../../i18n.js';
import { showCandidates } from './investigation.js';
import { showField } from './field-access.js';
import { cxxVirtualCount } from '../../class-methods.js';
import { showClassTree } from './class-tree.js';
import { asmQueryShape, looksLikeHexBytes } from '../query-shape.js';
import {
  scoreSearchMatch,
  compareSearchResults,
  rankSearchResults,
  matchGoalForQuery,
  buildOmniboxSearchItems,
  SEARCH_CATEGORIES,
} from '../../ai/interaction/omnibox.js';

export {
  scoreSearchMatch,
  compareSearchResults,
  rankSearchResults,
  matchGoalForQuery,
  buildOmniboxSearchItems,
  SEARCH_CATEGORIES,
};

const SEARCH_PAGE_LIMIT = 1000;
const UNIFIED_COLLECT_LIMIT = 50000;

// Search can be opened from any screen (the omnibox "> 検索"); a hit is
// only visible in the code view, so bring that view forward first.
function showCodeRoute() {
  const router = typeof window !== 'undefined' ? window.__hexUi?.router : null;
  if (router && router.current?.route?.id !== 'code') router.navigate('/code');
}
function isAbort(error) { return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'; }

function toBigIntStrict(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s || !/^[+-]?(?:0x[0-9a-f]+|\d+)$/i.test(s)) return null;
    try {
      const neg = s[0] === '-';
      const body = neg || s[0] === '+' ? s.slice(1) : s;
      return BigInt(body) * (neg ? -1n : 1n);
    } catch { return null; }
  }
  return null;
}

// REG-ASM-COPY (audit-9993-search-continuation): keep shift counts and
// floating-point operands as printed. A MOVK operand is not the whole value.
export function numericInstructionText(item) {
  if (!item?.instruction) return item?.text || '';
  return item.instruction.replace(/#(0x[0-9a-f]{1,16})\b/gi,
    (literal, hex) => literal + ' (' + BigInt(hex).toString() + ')');
}

// #10273: show the indexed owner only for an exact start or a proven
// half-open extent. The previous label can belong to another function.
export function numericResultOwner(app, item) {
  const at = toBigIntStrict(item?.addr);
  if (at == null || at < 0n || item?.region?.exec === false) return '';
  const index = app?.symbols;
  const owner = index?.functionAt?.(at);
  const start = toBigIntStrict(owner?.start), end = toBigIntStrict(owner?.end);
  if (!owner && item?.instruction) {
    // #10273: the bounded next-start window is an estimate, never a
    // proven range. Do not assign a raw data hit to its preceding label.
    const candidate = toBigIntStrict(index?.functionStartAt?.(at));
    if (candidate != null && candidate >= 0n && candidate <= at) {
      return pick('所属関数（推定） ', 'Likely function ') + (index.nameAt?.(candidate) || 'sub_' + addrText(candidate, 1));
    }
  }
  if (start == null || start < 0n || (at !== start && !(start < at && end != null && at < end))) return '';
  return pick('所属関数 ', 'Function ') + (index.nameAt?.(start) || 'sub_' + addrText(start, 1));
}

function formatAddrSub(addr) {
  const big = toBigIntStrict(addr);
  return big != null ? addrText(big) : String(addr);
}

function formatOffsetSub(offset) {
  // #9993: 3.7 and '1e3' are not exact integer offset representations.
  // Use the same strict conversion as addresses; never round or coerce.
  const big = toBigIntStrict(offset);
  if (big == null) return null;
  return big < 0n ? `-0x${(-big).toString(16)}` : `+0x${big.toString(16)}`;
}

function collectFunctions(app, seenClasses) {
  const out = [];
  const seen = new Map();
  const pushName = (name, addr, isFunction = true) => {
    if (!name || typeof name !== 'string') return;
    const key = `${name}@${addr != null ? String(addr) : ''}`;
    const existing = seen.get(key);
    if (existing) {
      // REG-SEARCH-ROW-KIND: a later function record can confirm an untyped
      // name without inserting a duplicate or moving the original result.
      if (isFunction && existing.category !== 'function') {
        existing.kind = existing.category = 'function';
        existing.badge = SEARCH_CATEGORIES.function;
      }
      return;
    }
    const category = isFunction ? 'function' : 'symbol';
    const row = {
      kind: category,
      category,
      badge: isFunction ? SEARCH_CATEGORIES.function : pick('シンボル', 'Symbol'),
      name,
      addr: addr ?? null,
      sub: addr != null ? formatAddrSub(addr) : '',
    };
    seen.set(key, row);
    out.push(row);
    // Also surface C++ class/namespace prefixes (e.g. Player::getHP -> Player)
    const sep = name.indexOf('::');
    if (sep > 0) {
      const clsName = name.slice(0, sep).replace(/^_+/, '');
      if (clsName && !seenClasses.has(clsName)) {
        seenClasses.set(clsName, { name: clsName, addr: addr ?? null, sub: 'C++' });
      }
    }
  };

  try {
    if (typeof app?.symbols?.functionList === 'function') {
      const fns = app.symbols.functionList(null, UNIFIED_COLLECT_LIMIT) || [];
      for (const fn of fns) {
        if (!fn) continue;
        const name = fn.name || (fn.addr != null ? app.symbols?.nameAt?.(fn.addr) : null);
        if (name) pushName(name, fn.addr);
      }
    }
  } catch { recordFallback('search:catch_L72'); }

  try {
    if (typeof app?.symbols?.symbolList === 'function') {
      const syms = app.symbols.symbolList({ max: UNIFIED_COLLECT_LIMIT }) || [];
      for (const sym of syms) {
        if (sym?.name) pushName(sym.name, sym.addr, false);
      }
    }
  } catch { recordFallback('search:catch_L81'); }

  if (Array.isArray(app?.functions)) {
    for (const fn of app.functions) {
      if (fn?.name) pushName(fn.name, fn.addr);
    }
  }

  return out;
}

function collectStrings(app) {
  const out = [];
  const seen = new Set();
  const sources = [];
  if (Array.isArray(app?.stringIndex)) sources.push(app.stringIndex);
  if (Array.isArray(app?.strings)) sources.push(app.strings);
  const storeStrings = app?.store?.get?.('strings');
  if (Array.isArray(storeStrings)) sources.push(storeStrings);

  for (const listSource of sources) {
    for (const s of listSource) {
      const text = typeof s === 'string' ? s : (s?.text ?? s?.value ?? '');
      if (!text) continue;
      const addr = typeof s === 'object' ? (s?.addr ?? null) : null;
      const key = `${text}@${addr != null ? String(addr) : ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: 'string',
        category: 'string',
        badge: SEARCH_CATEGORIES.string,
        name: text,
        addr,
        sub: addr != null ? formatAddrSub(addr) : '',
      });
    }
  }
  return out;
}

function syncAutoReportWasm(app) {
  const report = app?.autoReport?.report;
  if (!report) return;
  try {
    if (typeof app._syncAutoReportWasmAnalysis === 'function') {
      app._syncAutoReportWasmAnalysis(report);
    } else if (report.wasmAnalysis && !app.v6Workbench?._wasmAnalysis && typeof app.v6Workbench?.ingestWasmAnalysis === 'function') {
      app.v6Workbench.ingestWasmAnalysis(report.wasmAnalysis);
    }
  } catch { recordFallback('search:catch_L131'); }
}

function collectClassesAndFields(app, inferredClasses) {
  syncAutoReportWasm(app);
  const classes = [];
  const fields = [];
  const seenClassNames = new Set();
  const seenFieldKeys = new Set();

  const pushClass = (name, addr = null, sub = '') => {
    if (!name || typeof name !== 'string' || seenClassNames.has(name)) return;
    seenClassNames.add(name);
    classes.push({
      kind: 'class',
      category: 'class',
      badge: SEARCH_CATEGORIES.class,
      name,
      addr,
      className: name,
      sub: sub || (addr != null ? formatAddrSub(addr) : ''),
    });
  };

  const pushField = (className, fieldName, { offset = null, addr = null, altName = null, field = null } = {}) => {
    if (!fieldName || typeof fieldName !== 'string') return;
    const displayName = className ? `${className}.${fieldName}` : fieldName;
    const key = `${displayName}@${offset ?? ''}`;
    if (seenFieldKeys.has(key)) return;
    seenFieldKeys.add(key);
    const subParts = [];
    const offSub = formatOffsetSub(offset);
    if (offSub) subParts.push(offSub);
    if (addr != null) subParts.push(formatAddrSub(addr));
    fields.push({
      kind: 'field',
      category: 'field',
      badge: SEARCH_CATEGORIES.field,
      name: displayName,
      altName: altName || fieldName,
      fieldName,
      className: className || null,
      offset,
      addr,
      field: field || (offset != null ? { name: fieldName, offset } : null),
      sub: subParts.join(' · '),
    });
  };

  // FieldIndex (Map of className -> { name, ivars })
  if (app?.fields?.classes instanceof Map) {
    for (const cls of app.fields.classes.values()) {
      if (!cls?.name) continue;
      pushClass(cls.name, cls.addr ?? null, cls.ivars?.length ? `${cls.ivars.length} fields` : '');
      for (const iv of cls.ivars || []) {
        if (iv?.name) {
          pushField(cls.name, iv.name, {
            offset: iv.offset ?? null,
            addr: iv.offsetVar ?? iv.addr ?? null,
            altName: iv.property?.name || iv.name,
            field: iv,
          });
        }
      }
    }
  }

  // Raw objcModel.classes array fallback
  if (Array.isArray(app?.objcModel?.classes)) {
    for (const cls of app.objcModel.classes) {
      if (!cls?.name) continue;
      pushClass(cls.name, cls.addr ?? null);
      for (const iv of cls.ivars || []) {
        if (iv?.name) {
          pushField(cls.name, iv.name, {
            offset: iv.offset ?? null,
            addr: iv.offsetVar ?? iv.addr ?? null,
            altName: iv.property?.name || iv.name,
            field: iv,
          });
        }
      }
    }
  }

  // Direct array/Map stores for classes and fields (graceful support for lightweight apps/tests)
  if (app?.classes instanceof Map) {
    for (const cls of app.classes.values()) {
      const name = typeof cls === 'string' ? cls : cls?.name;
      if (name) pushClass(name, cls?.addr ?? null);
    }
  } else if (Array.isArray(app?.classes)) {
    for (const cls of app.classes) {
      const name = typeof cls === 'string' ? cls : cls?.name;
      if (name) pushClass(name, cls?.addr ?? null);
    }
  }

  if (Array.isArray(app?.fields)) {
    for (const f of app.fields) {
      if (f?.name) {
        pushField(f.className || null, f.name, {
          offset: f.offset ?? null,
          addr: f.addr ?? f.offsetVar ?? null,
          altName: f.plain || f.name,
          field: f,
        });
      }
    }
  }

  // Restored C++ RTTI classes from V6Workbench
  try {
    const cxxRtti = typeof app?.v6Workbench?.getCxxRtti === 'function'
      ? app.v6Workbench.getCxxRtti()
      : null;
    if (Array.isArray(cxxRtti?.classes)) {
      for (const cls of cxxRtti.classes) {
        if (!cls || typeof cls !== 'object') continue;
        const name = typeof cls.className === 'string' && cls.className
          ? cls.className
          : (typeof cls.name === 'string' && cls.name ? cls.name : null);
        if (!name) continue;
        const repAddr = cls.vtableVas?.[0]?.va ?? cls.rttiVa ?? cls.methods?.[0]?.fnVa ?? null;
        const methodCount = cxxVirtualCount(cls);
        const sub = methodCount > 0
          ? pick(`C++ RTTI · 仮想関数 ${methodCount.toLocaleString()}`, `C++ RTTI · ${methodCount.toLocaleString()} virtual functions`)
          : 'C++ RTTI';
        pushClass(name, repAddr, sub);
      }
    }
  } catch { recordFallback('search:catch_L261'); }

  // C++ classes inferred from qualified symbol names
  for (const [name, info] of inferredClasses.entries()) {
    pushClass(name, info.addr, info.sub);
  }

  return { classes, fields };
}

/**
 * Unified multi-entity search across functions, strings, ObjC/C++ classes, and fields,
 * ranked by relevance (word-boundary first) and bridged to matching goals.
 *
 * @param {object} app
 * @param {string} query
 * @returns {{ query: string, goalAction: object | null, items: Array<object>, results: Array<object> }}
 */
export function unifiedSearch(app, query) {
  const raw = String(query ?? '').trim();
  if (!raw) return { query: '', goalAction: null, items: [], results: [] };

  const inferredClasses = new Map();
  const functions = collectFunctions(app, inferredClasses);
  const strings = collectStrings(app);
  const { classes, fields } = collectClassesAndFields(app, inferredClasses);

  const combined = buildOmniboxSearchItems(raw, [...functions, ...strings, ...classes, ...fields]);
  const goalAction = combined.length > 0 && combined[0].kind === 'goal' ? combined[0] : null;
  const items = goalAction ? combined.slice(1) : combined;

  return {
    query: raw,
    goalAction,
    items,
    results: combined,
  };
}

/**
 * Which code search a 「すべて」 query belongs to, if any.
 * @param {string} query
 * @returns {'hex' | 'asm-strong' | 'asm-weak' | null}
 */
export function unifiedCodeSearchKind(query) {
  if (looksLikeHexBytes(query)) return 'hex';
  const shape = asmQueryShape(query);
  return shape === 'strong' ? 'asm-strong' : shape === 'weak' ? 'asm-weak' : null;
}

export function createSearchPager(queries, snapshot, query) {
  let offset = 0;
  let done = false;
  let completeness = 'complete';
  let resultCapped = false;
  let inflight = null;
  const runNext = async (options = {}) => {
    if (done) return { value:[], completeness, done:true };
    const currentOffset = offset;
    const response = await queries.search(snapshot, query, { offset:currentOffset, limit:SEARCH_PAGE_LIMIT }, options);
    // A provider may resolve after Stop. Do not consume an undisplayed page.
    if (options.signal?.aborted) throw Object.assign(new Error('Search stopped'), { name:'AbortError' });
    const value = Array.isArray(response?.value) ? response.value : [];
    if (response?.completeness === 'unsupported') {
      completeness = 'unsupported';
      done = true;
      return { value, completeness, done };
    }
    if (!Array.isArray(response?.value) || response?.completeness !== 'complete') completeness = 'partial';
    const page = response?.page;
    if (!page || !Object.hasOwn(page, 'next')) {
      completeness = 'partial'; done = true;
    } else if (page.next === null) {
      done = true;
      // Partial responses also cover cancellation and missing page metadata.
      // Only a confirmed terminal result cap justifies "the first N".
      resultCapped = (response?.status?.reason ?? response?.reason) === 'search-result-cap';
    } else {
      const expectedNext = currentOffset + value.length;
      if (!Number.isSafeInteger(page.next) || page.next <= currentOffset || page.next !== expectedNext) {
        completeness = 'partial'; done = true;
      } else offset = page.next;
    }
    return { value, completeness, done };
  };
  return {
    get hasMore() { return !done; },
    get completeness() { return completeness; },
    get resultCapped() { return resultCapped; },
    next(options = {}) {
      const prev = inflight;
      const task = prev ? prev.then(() => runNext(options), () => runNext(options)) : runNext(options);
      const settled = task.then(() => { if (inflight === settled) inflight = null; }, () => { if (inflight === settled) inflight = null; });
      inflight = settled;
      return task;
    },
  };
}

export function createMultiRegionSearchPager(queries, snapshot, regions, baseQuery) {
  const listRegions = Array.isArray(regions) ? regions.filter((r) => r && r.id != null) : [];
  let idx = 0;
  let currentPager = null;
  let completeness = 'complete';
  let done = listRegions.length === 0;
  let unsupportedRegions = 0;
  let hasPartialRegions = false;
  let hasCappedRegions = false;
  // #9993: after 1000 rows in A, B's first hit is 1001, not 1.
  // Track completed regions, not page lengths: a region can span pages.
  // See audit-9993-search-continuation.test.mjs (region progress).
  let accepted = 0, regionBase = 0;
  // A display page can span lists. Preserve any already-consumed prefix if
  // a later list is interrupted, and carry overflow into the next page.
  let pendingRows = [];
  return {
    get hasMore() { return !done; },
    get completeness() { return completeness; },
    get hasUnsupportedRegions() { return unsupportedRegions > 0; },
    get hasPartialRegions() { return hasPartialRegions; },
    get hasCappedRegions() { return hasCappedRegions; },
    async next(options = {}) {
      if (done) return { value: [], completeness, done: true };
      if (options.signal?.aborted) throw Object.assign(new Error('Search stopped'), { name:'AbortError' });
      const value = pendingRows.splice(0, SEARCH_PAGE_LIMIT);
      while (idx < listRegions.length && value.length < SEARCH_PAGE_LIMIT) {
        const reg = listRegions[idx];
        if (!currentPager) {
          regionBase = accepted;
          currentPager = createSearchPager(queries, snapshot, { ...baseQuery, regionId: reg.id });
        }
        const regLabel = reg.section || reg.name || '';
        const startIndex = idx, startCount = accepted;
        const res = await currentPager.next({
          ...options,
          onProgress: options.onProgress
            ? (p) => {
                if (idx !== startIndex || accepted !== startCount) return;
                const frac = p?.all ? Math.min(1, (p.done || 0) / p.all) : 0;
                const hits = Number.isSafeInteger(p?.hits) ? p.hits : 0;
                options.onProgress({ done: idx + frac, all: listRegions.length, hits: Math.max(accepted, regionBase + hits) });
              }
            : undefined,
        }).catch(error => {
          pendingRows = value.concat(pendingRows);
          throw error;
        });
        accepted += res.value.length;
        if (currentPager.completeness === 'unsupported') {
          // An unsupported list is terminal; count it only once, even on resume.
          unsupportedRegions++;
          completeness = unsupportedRegions === listRegions.length ? 'unsupported' : 'partial';
        } else if (currentPager.completeness !== 'complete') {
          completeness = 'partial';
          hasPartialRegions = true;
          if (currentPager.resultCapped) hasCappedRegions = true;
        }
        for (const item of res.value || []) {
          const row = item && typeof item === 'object' ? { ...item, regionName: item.regionName || regLabel, region: item.region || reg } : item;
          (value.length < SEARCH_PAGE_LIMIT ? value : pendingRows).push(row);
        }
        if (!currentPager.hasMore) {
          idx += 1;
          currentPager = null;
        } else if (value.length >= SEARCH_PAGE_LIMIT) {
          break;
        }
      }
      if (idx >= listRegions.length && !currentPager && pendingRows.length === 0) done = true;
      return { value, completeness, done };
    },
  };
}

export function createSearchRunLifecycle() {
  let active = null;
  const owns = (controller) => active === controller && !controller.signal.aborted;
  return {
    get active() { return active; },
    replace(reason = 'search-replaced') {
      const previous = active;
      const controller = new AbortController();
      active = controller;
      previous?.abort(reason);
      return controller;
    },
    start() {
      if (active) return null;
      active = new AbortController();
      return active;
    },
    runIfActive(controller, effect) {
      if (!owns(controller)) return false;
      effect();
      return true;
    },
    cancel(reason) {
      const controller = active;
      active = null;
      controller?.abort(reason);
      return controller;
    },
    finish(controller, effect) {
      if (active !== controller) return false;
      active = null;
      effect?.();
      return true;
    },
  };
}

/**
 * @param {any} app
 * @param {{ kind?: string, query?: string, autorun?: boolean }} [opts]
 *   kind/query preset the mode and text (the omnibox sends byte patterns and
 *   instruction text here); autorun runs the search at once.
 */
export function showSearch(app, opts = {}) {
  syncAutoReportWasm(app);
  const region = app.store?.get?.('currentRegion');
  const virtualTree = typeof app?.v6Workbench?.getVirtualTree === 'function'
    ? app.v6Workbench.getVirtualTree()
    : null;
  if (!region && !app.symbols && !app.fields && !app.stringIndex && !virtualTree) return;
  const { isCurrentBinary } = capturePanelBinary(app);
  const runs = createSearchRunLifecycle();
  // #9993: stopping a later page must report the results already retained.
  let currentMatchCount = 0;
  // REG-SEARCH-FOCUS (audit-9993-search-continuation.test.mjs): Sheet
  // focuses the input on its first frame. A second focus after 50 ms
  // can steal keyboard control from an already active Load more row.
  const sheet = new Sheet(t('search.title'), {
    onClose:() => {
      runs.cancel('search-sheet-closed');
    },
  });
  const savedKind = app.store?.get?.('searchKind') || 'unified';
  let kind = (typeof opts?.kind === 'string' && opts.kind) || savedKind;
  // REG-NARROW-SEARCH: a hexadecimal byte pattern is not a numeric literal.
  // Keep drafts within this sheet; never feed another mode's draft to its parser.
  // The existing text/assembly/all-sources workflow intentionally reuses a
  // phrase between searches. Typed byte, address and number grammars do not.
  const draftKey = mode => ['unified', 'asm', 'text'].includes(mode) ? 'phrase' : mode;
  const modeDrafts = new Map([[draftKey(savedKind), app.store?.get?.('searchQuery') || '']]);
  // #9993: with no current region, the existing search falls back to all
  // regions. Show that selection instead of an empty region caption.
  const validScope = value => !region || value === 'all' ? 'all' : 'current';
  let searchScope = validScope(app.store?.get?.('searchScope'));
  const chips = el('div', 'search-kind-controls');
  const defs = [
    ['unified', pick('すべて', 'All')],
    ['asm', t('search.kind.asm')],
    ['text', t('search.kind.text')],
    ['hex', t('search.kind.hex')],
    ['num', t('search.kind.num')],
    ['addr', t('search.kind.addr')],
  ];
  const kinds = el('div', 'chips');
  chips.append(kinds);
  const chipEls = new Map();
  for (const [key,label] of defs) { const chip = button(label, 'chip', () => setKind(key)); chip.setAttribute('aria-pressed', String(key === kind)); chipEls.set(key, chip); kinds.append(chip); }
  if (virtualTree) {
    const classTreeBtn = button(pick('クラスツリー', 'Class Tree'), 'chip', () => {
      sheet.close();
      showClassTree(app, { tree: virtualTree });
    });
    classTreeBtn.dataset.action = 'open-class-tree';
    chips.append(classTreeBtn);
  } else if (typeof app?.openOverview === 'function') {
    const analyzeTreeBtn = button(pick('クラスツリー（要解析）', 'Class Tree (Analyze)'), 'chip', () => {
      sheet.close();
      app.openOverview();
    });
    analyzeTreeBtn.dataset.action = 'analyze-class-tree';
    chips.append(analyzeTreeBtn);
  }
  const scopeRow = el('div', 'chips');
  scopeRow.dataset.role = 'search-scope';
  const scopeChips = new Map();
  const currentLabel = pick('現在セクション', 'Current section');
  const allLabel = pick('全コード・全データ領域', 'All code & data');
  const scopeDefs = [['current', currentLabel], ['all', allLabel]];
  const regionLabel = r => r?.name || r?.section || currentLabel;
  // Rows, continuations and late callbacks belong to one scope and kind.
  function retireResults(reason) {
    runs.cancel(reason);
    currentMatchCount = 0;
    results.replaceChildren();
    fill.style.width = '0%';
    goBtn.textContent = t('btn.find');
  }
  const setScope = (nextScope) => {
    const safe = validScope(nextScope);
    if (searchScope === safe) return;
    retireResults('search-scope-changed');
    searchScope = safe;
    app.store?.set?.({ searchScope: safe });
    for (const [k, chip] of scopeChips) chip.setAttribute('aria-pressed', String(k === safe));
    if (kind !== 'unified' && kind !== 'addr') {
      const scopeLabel = safe === 'all' ? allLabel : regionLabel(region);
      status.textContent = t('search.help.' + kind, { region: scopeLabel });
    }
  };
  for (const [key, label] of scopeDefs) {
    const chip = button(label, 'chip', () => setScope(key));
    chip.dataset.scope = key;
    if (key === 'current' && !region) chip.disabled = true;
    chip.setAttribute('aria-pressed', String(key === searchScope));
    scopeChips.set(key, chip);
    scopeRow.append(chip);
  }
  const field = el('div', 'field'); const input = el('input'); input.type='search'; input.autocapitalize='off'; input.autocomplete='off'; input.spellcheck=false; input.value=(typeof opts?.query === 'string' && opts.query.trim()) ? opts.query.trim() : (modeDrafts.get(draftKey(kind)) || '');
  const goBtn = button(t('btn.find'), 'chip strong', () => (runs.active ? stop() : run())); field.append(input, goBtn);
  const bar = el('div','progress'); const fill = el('i'); bar.append(fill); const status = el('div','hint',''); const results=list();
  const resultArea = el('div', 'search-results-area');
  resultArea.append(results);
  sheet.body.append(chips, scopeRow, field, bar, status, resultArea); setKind(kind, {initial:true});
  input.addEventListener('input', () => {
    // #10214 (audit-9993-search-continuation.test.mjs): clearing "bl"
    // left six tappable hits, and a pending page could repopulate them.
    retireResults('query-edited');
    showQueryHelp();
  });
  input.addEventListener('keydown', (event) => { if (event.isComposing || event.keyCode === 229) return; if (event.key === 'Enter') run(); });

  function setKind(next, {initial = false, carryInput = false} = {}) {
    const safeKind = chipEls.has(next) ? next : 'unified';
    if (!initial) {
      if (safeKind === kind) return;
      retireResults('search-kind-changed');
      modeDrafts.set(draftKey(kind), input.value);
      // REG-SEARCH-SUBMIT-DRAFT: only an explicit submit carries text across modes.
      if (!carryInput) input.value = modeDrafts.get(draftKey(safeKind)) || '';
    }
    kind = safeKind; app.store?.set?.({ searchKind: safeKind, searchQuery:input.value });
    for (const [key, chip] of chipEls) chip.setAttribute('aria-pressed', String(key === safeKind));
    scopeRow.hidden = safeKind === 'unified' || safeKind === 'addr';
    showQueryHelp();
  }
  function showQueryHelp() {
    if (kind === 'unified') {
      input.placeholder = pick('例: HP, 攻撃, Player, _hp', 'e.g. HP, attack, Player, _hp');
      status.textContent = pick('関数・文字列・クラス・フィールドを関連度順で検索します。', 'Search functions, strings, classes, and fields ranked by relevance.');
    } else {
      const scopeLabel = searchScope === 'all' ? allLabel : regionLabel(region);
      input.placeholder = t('search.ph.' + kind); status.textContent = t('search.help.' + kind, { region: scopeLabel });
    }
  }
  function createGoalBridgeRow(goalAction) {
    const row = tapRow(goalAction.label, {
      sub: pick('自動解析・候補の絞り込みを開きます。', 'Investigate candidates for this goal'),
      tag: pick('目的', 'Goal'),
      tagClass: 'search-goal-badge',
      onTap: () => {
        sheet.close();
        if (typeof app.showCandidates === 'function') app.showCandidates(goalAction.goal);
        else showCandidates(app, goalAction.goal);
      },
    });
    row.classList.add('search-goal-bridge');
    return row;
  }
  function navigateToAddress(item) {
    sheet.close();
    showCodeRoute();
    const isVariable=Boolean(app.viewer?.isVariableAsm?.());
    if(item.addr!=null&&(typeof app.goToAddress==='function'||typeof app.viewer?.goToAddress==='function')){
      const navigated=typeof app.goToAddress==='function'
        ?app.goToAddress(item.addr,{announce:true})
        :app.viewer.goToAddress(item.addr);
      if(navigated){
        const row=app.viewer?.rowOfAddress?.(item.addr)??(isVariable?null:item.row);
        if(row!=null){
          app.viewer?.mark?.(row);
          app.viewer?.select?.(row,false);
          app.store?.set?.({selectedRow:row});
        }
      }
      return;
    }
    if(!isVariable&&item.row!=null){
      app.viewer.goToRow(item.row,'third');
      app.viewer.mark(item.row);
      app.viewer.select(item.row,false);
      app.store?.set?.({selectedRow:item.row});
    }
  }
  function openUnifiedItem(item) {
    if (!item) return;
    const router = typeof window !== 'undefined' ? window.__hexUi?.router : null;
    if (item.category === 'class') {
      sheet.close();
      if (typeof router?.navigate === 'function') {
        router.navigate('/explorer/classes?q=' + encodeURIComponent(item.name));
        return;
      }
      if (item.addr != null) {
        navigateToAddress(item);
        return;
      }
      if (typeof app.showClass === 'function') {
        app.showClass(item.className || item.name);
      }
      return;
    }
    if (item.category === 'field' && item.addr == null) {
      sheet.close();
      if (typeof app.showField === 'function') {
        app.showField(item.className, item.field || item.fieldName || item.name);
        return;
      }
      if (item.className && item.field && Number.isFinite(Number(item.field.offset))) {
        showField(app, item.className, item.field);
        return;
      }
      if (typeof router?.navigate === 'function') {
        router.navigate('/explorer/classes?q=' + encodeURIComponent(item.className || item.fieldName || item.name));
      }
      return;
    }
    navigateToAddress(item);
  }
  const progressFor = (controller) => (progress) => {
    if (!progress?.all || !isCurrentBinary()) return;
    runs.runIfActive(controller, () => {
      fill.style.width=Math.min(100,Math.round(progress.done/progress.all*100))+'%';
      const hits = Number.isSafeInteger(progress.hits) ? progress.hits : 0;
      status.textContent=t('search.searchingN',{n:Math.max(currentMatchCount, hits)});
    });
  };
  const updateStatus = (items, pager, scopeLabel) => {
    const n = items.length;
    if (pager.completeness === 'unsupported') {
      status.textContent = n
        ? t('search.count', {n}) + pick('（続きの検索は非対応）', '. Further search is not supported.')
        : pick('この領域または形式は検索に対応していません。', 'Search is not supported for this region or format');
      return;
    }
    const mixed = pager.hasUnsupportedRegions;
    const partial = mixed ? pager.hasPartialRegions : pager.completeness === 'partial';
    if (!n && partial) {
      status.textContent = pick('検索は未完了です。確認できた範囲では一致なし。', 'Search incomplete. No matches in the results checked.')
        + (mixed ? pick('一部の領域は検索非対応です。', ' Some regions do not support search.') : '');
      return;
    }
    let message = n ? t('search.count', {n}) : mixed
      ? pick('検索できた範囲では一致なし', 'No matches in the regions searched')
      : t('search.none', {region:scopeLabel});
    if (partial) {
      if (pager.hasMore) message += pick('（検索は未完了・続行できます）', ' (search incomplete; you can continue)');
      else if (pager.resultCapped) message += t('search.capped', {n});
      else if (pager.hasCappedRegions) message += pick('（一部の領域で件数上限に到達）', ' (result limit reached in some regions)');
      else message += pick('（検索は未完了）', ' (search incomplete)');
    }
    if (mixed) message += pick('（一部の領域は検索非対応）', '. Some regions do not support search.');
    status.textContent = message;
  };
  function renderUnified(searchResult) {
    results.replaceChildren();
    fill.style.width = '100%';
    const { goalAction, items } = searchResult;
    if (goalAction) results.append(createGoalBridgeRow(goalAction));
    if (!items.length && !goalAction) {
      status.textContent = pick('見つかりませんでした。', 'No matches found.');
      return;
    }
    status.textContent = items.length
      ? t('search.count', { n: items.length })
      : pick('目的に一致しました。上のボタンから自動解析できます。', 'Matched a goal. Click above to investigate.');
    let shown = 0;
    const more = tapRow(t('search.more'), { onTap: () => appendUnifiedPage() });
    const appendUnifiedPage = () => {
      more.remove();
      const frag = document.createDocumentFragment();
      const end = Math.min(items.length, shown + PAGE);
      for (; shown < end; shown++) {
        const item = items[shown];
        frag.append(tapRow(item.name, {
          sub: item.sub || (item.addr != null ? addrText(item.addr) : ''),
          tag: item.badge,
          tagClass: `search-cat-${item.category}`,
          mono: item.category === 'function' || item.category === 'field',
          onTap: () => openUnifiedItem(item),
        }));
      }
      results.append(frag);
      if (shown < items.length) {
        more.replaceChildren(el('div', null, t('search.showMore', { n: Math.min(PAGE, items.length - shown) })));
        results.append(more);
      }
    };
    if (items.length) appendUnifiedPage();
  }
  // REG-NUMERIC-SEARCH (tests/audit-9993-search-continuation.test.mjs):
  // a rejected query must retire the old results, including in-flight pages.
  function invalid(key) {
    retireResults('invalid-query');
    // T5-05 (tests/fe-sweep-r1-track-05.test.mjs): after invalid hex
    // such as ZZZ, keep wildcard help visible and discard stale counts.
    if (kind === 'hex') {
      const label = searchScope === 'all' ? allLabel : regionLabel(region);
      status.textContent = t('search.help.hex', { region: label });
      toast(t(key));
      return;
    }
    status.textContent = t(key);
  }
  async function run() {
    const text=input.value.trim(); app.store?.set?.({searchQuery:text}); if (!text) return invalid('search.needQuery');
    if(kind==='addr') { const address=parseAddress(text); if (address == null) return invalid('search.badAddr'); sheet.close(); app.goToAddress(address,{announce:true}); return; }
    if(kind==='unified') {
      runs.cancel('search-replaced');
      goBtn.textContent=t('btn.find');
      // 「すべて」 also covers bytes and instructions: names and strings never
      // contain `C0 03 5F D6`, and a bare mnemonic (`ret`) that names nothing
      // is an instruction search.
      const codeKind = unifiedCodeSearchKind(text);
      if (codeKind === 'hex' || codeKind === 'asm-strong') { setKind(codeKind === 'hex' ? 'hex' : 'asm', {carryInput:true}); return run(); }
      const unified = unifiedSearch(app, text);
      if (codeKind === 'asm-weak' && !unified.items.length && !unified.goalAction) { setKind('asm', {carryInput:true}); return run(); }
      renderUnified(unified);
      return;
    }
    const allRegions = (app.store?.get?.('regions') || []).filter((r) => r && r.size > 0n && !r.zerofill && (kind !== 'asm' || r.exec));
    const targetRegions = searchScope === 'all' && allRegions.length ? allRegions : (region ? [region] : allRegions);
    if (!targetRegions.length) return;
    const scopeLabel = targetRegions === allRegions ? allLabel : regionLabel(targetRegions[0]);
    const query={regionId:targetRegions[0].id,kind,from:0};
    if (kind === 'num') {
      query.number = numberQuery(text, app.store?.get?.('architecture'));
      if (!query.number) return invalid('search.badNum');
    } else if (kind === 'hex') {
      query.hex = parseHexPattern(text);
      if (!query.hex) return invalid('search.badHex');
    } else query.query=text;
    const controller=runs.replace();
    currentMatchCount = 0;
    results.replaceChildren(); fill.style.width='0%'; status.textContent=t('search.searching'); goBtn.textContent=t('btn.stop');
    try {
      // #10273: building the program index can advance the analysis epoch.
      // Take the search snapshot after that work, including on the first run.
      if (kind === 'num' && targetRegions.some(r => r.exec) && !app.symbols?.funcs?.length && app.ensureFunctions) {
        const code = app.codeRegion?.() || targetRegions.find(r => r.exec);
        try {
          await app.ensureFunctions(code, {signal:controller.signal});
        } catch {
          // Raw byte search remains available without a function index.
          if (!controller.signal.aborted) recordFallback('search:numeric-owner-index');
        }
        if (controller.signal.aborted || !isCurrentBinary() || !sheet.root.isConnected) return;
      }
      if (kind === 'asm' && instructionLabelQuery(text) && targetRegions.some(r => r.exec)
          && /^arm64(?:e|_32)?$/i.test(app.store.get('architecture')) && app.ensureProgram) {
        await app.ensureProgram({ signal:controller.signal, priority:'user-visible' });
        if (controller.signal.aborted || !isCurrentBinary() || !sheet.root.isConnected) return;
      }
      const snapshot=await app.analysisQueries.snapshot({signal:controller.signal});
      if (controller.signal.aborted) return;
      const pager=targetRegions.length > 1
        ? createMultiRegionSearchPager(app.analysisQueries,snapshot,targetRegions,query)
        : createSearchPager(app.analysisQueries,snapshot,query);
      const response=await pager.next({ signal:controller.signal, onProgress:progressFor(controller) });
      if (!isCurrentBinary() || !sheet.root.isConnected) return;
      runs.runIfActive(controller, () => {
        const rawItems=response.value;
        const items=(kind==='text'||kind==='asm')
          ? [...rawItems].map((it) => ({ ...it, score: scoreSearchMatch(String(it?.text ?? ''), text) })).sort(compareSearchResults)
          : rawItems;
        currentMatchCount = items.length;
        fill.style.width='100%';
        updateStatus(items,pager,scopeLabel);
        render(items,pager,text,scopeLabel);
      });
    } catch(error) {
      if (!isCurrentBinary() || !sheet.root.isConnected) return;
      runs.runIfActive(controller, () => {
        if(!isAbort(error)){status.textContent='';alertDialog(t('search.failed'),userError(error));}
        else status.textContent=t('search.stopped',{n:currentMatchCount});
      });
    } finally { runs.finish(controller,()=>{goBtn.textContent=t('btn.find');}); }
  }
  function stop(){
    if(!runs.cancel('search-stopped'))return;
    goBtn.textContent=t('btn.find');status.textContent=t('search.stopped',{n:currentMatchCount});
  }
  const PAGE=150;
  function render(initialItems,pager,queryText,scopeLabel){
    const items=[...initialItems];
    results.replaceChildren(); let shown=0; let loading=false;
    const goalMatch = (kind === 'text' || kind === 'asm') ? matchGoalForQuery(queryText) : null;
    if (goalMatch) {
      results.append(createGoalBridgeRow({
        kind: 'goal',
        category: 'goal',
        badge: pick('目的', 'Goal'),
        name: goalMatch.actionLabel,
        label: goalMatch.actionLabel,
        goal: goalMatch.goal,
        goalLabel: goalMatch.label,
      }));
    }
    const more=tapRow(t('search.more'),{onTap:()=>{if(more.isConnected)void page();}});
    // Keep Stop beside a pending page without nesting it inside the disabled
    // "more" control or scrolling a long list back to the search field.
    const mountPageStop = controller => {
      const local = button(t('btn.stop'), 'chip search-page-stop', () => {
        if (runs.active === controller && local.isConnected) stop();
      });
      resultArea.append(local);
      const remove = () => {
        controller.signal.removeEventListener('abort', remove);
        const restore = document.activeElement === local && more.isConnected;
        local.remove();
        if (restore) more.focus({preventScroll:true});
      };
      controller.signal.addEventListener('abort', remove, {once:true});
      return remove;
    };
    const setMoreLoading=(isLoading)=>{
      more.classList.toggle('disabled',isLoading);
      more.setAttribute('aria-disabled',isLoading?'true':'false');
      more.setAttribute('aria-busy',isLoading?'true':'false');
      if(isLoading){
        more.replaceChildren(el('div',null,t('status.loading')));
        if(!more.isConnected)results.append(more);
      }
    };
    const addMore=()=>{
      more.classList.remove('disabled');
      more.setAttribute('aria-disabled','false');
      more.setAttribute('aria-busy','false');
      if(shown>=items.length&&!pager.hasMore){more.remove();return;}
      const remaining=items.length-shown;
      const label = remaining > 0 ? t('search.showMore', {n: Math.min(PAGE, remaining)}) : t('search.more');
      more.replaceChildren(el('div', null, label));
      if (!more.isConnected) results.append(more);
    };
    const page=async()=>{
      if(loading)return;
      let followPage = false;
      if(shown>=items.length&&pager.hasMore){
        const controller=runs.start();
        if(!controller){addMore();return;}
        loading=true; goBtn.textContent=t('btn.stop');
        setMoreLoading(true);
        const removePageStop = mountPageStop(controller);
        try {
          const response=await pager.next({ signal:controller.signal, onProgress:progressFor(controller) });
          if(!isCurrentBinary() || !sheet.root.isConnected) return;
          if(!runs.runIfActive(controller, () => {
            items.push(...response.value); currentMatchCount = items.length; fill.style.width='100%'; updateStatus(items,pager,scopeLabel);
          })){
            if(controller.signal.aborted&&controller.signal.reason==='search-stopped'&&sheet.root.isConnected&&more.isConnected)addMore();
            return;
          }
        } catch(error) {
          if(!isCurrentBinary() || !sheet.root.isConnected) return;
          const wasActive=runs.runIfActive(controller, () => {
            if(!isAbort(error))alertDialog(t('search.failed'),userError(error));
            else status.textContent=t('search.stopped',{n:currentMatchCount});
            addMore();
          });
          if(!wasActive&&controller.signal.aborted&&controller.signal.reason==='search-stopped'&&sheet.root.isConnected&&more.isConnected){
            addMore();
          }
          return;
        } finally {
          removePageStop();
          followPage = document.activeElement === more;
          loading=false;
          runs.finish(controller,()=>{goBtn.textContent=t('btn.find');});
        }
      }
      more.remove();
      const firstNew = results.children.length;
      const frag=document.createDocumentFragment();const end=Math.min(items.length,shown+PAGE);
      for (; shown < end; shown++) {
        const item = items[shown];
        const owner = kind === 'num' ? numericResultOwner(app, item) : '';
        const sub = [owner, item?.regionName, kind === 'num' ? numericInstructionText(item) : item?.instruction || item?.text].filter(Boolean).join(' · ');
        const formatAddress = kind === 'num' ? addrHex : addrText;
        frag.append(tapRow(item?.addr != null ? formatAddress(item.addr) : '—', { sub, onTap:() => navigateToAddress(item) }));
      }
      results.append(frag);addMore();
      if (followPage) (results.children[firstNew] || results.lastElementChild || sheet.root).focus({preventScroll:true});
    };
    if(items.length)void page();
    else addMore();
  }

  // REG-SEARCH-AUTORUN: unified name matches render synchronously. Start
  // only once pagination and progress callbacks are ready for every kind.
  if (opts?.autorun && input.value.trim()) void run();
}
