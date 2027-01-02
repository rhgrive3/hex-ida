import { getCanonicalCounts } from './canonical-counts.js';
import { discoveryIncompleteReason } from '../symbols.js';
import { prettyName, readableName, isMangled } from '../rtti.js';
import { demangleSymbol } from '../analysis/types/core/symbol-demangler.js';
import { isMappedRegion } from '../binary/region-lookup.js';
import { isGlobalDataSection } from '../linkage.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { beginIndexPaint } from '../analysis/producer-wait.js';
import { prepareFunctionSearch, functionSearchCandidates } from './function-search-client.js';
import { nextTurn } from '../core/steps.js';
import { inferredNameAt, inferredSearchNames } from './inferred-name.js';
const stringCache = new WeakMap();
const functionSearchCache = new WeakMap();
// REG-REPEAT-FUNCTION-QUERY (tests/ux-search-xref-explorer-reliability.test.mjs):
// Keep unfiltered matches before ranking and pagination. Returning to a
// previous word should not require another scan. Bound both misses and rows.
const MAX_REUSED_MATCHES = 4096;
const YIELD_EVERY = 4096;

// REG-INDEX-PAINT (tests/question-first.test.mjs): setPosterImage and
// .cxx_destruct could sit in the DOM behind another long overview step.
// Reserve one paint only after publishing the rows. Never pause a producer
// while the query is waiting for data from it.
export function prioritizeIndexPaint(app, signal, doc) {
  const view = doc?.defaultView;
  if (!view?.requestAnimationFrame || !view.cancelAnimationFrame || signal.aborted || doc.hidden) return;
  beginIndexPaint(app, () => new Promise(resolve => {
    let frame;
    const release = () => {
      if (frame == null) return;
      view.cancelAnimationFrame(frame);
      frame = null;
      clearTimeout(timer);
      signal.removeEventListener('abort', release);
      doc.removeEventListener('visibilitychange', release);
      resolve(undefined);
    };
    // clock-ok: release scheduling priority if the browser suspends frames.
    const timer = setTimeout(release, 250);
    signal.addEventListener('abort', release, { once:true });
    doc.addEventListener('visibilitychange', release);
    frame = view.requestAnimationFrame(() => {
      // A frame callback runs before paint. Resume on the following turn
      // so the overview cannot consume the rendering opportunity itself.
      frame = view.requestAnimationFrame(() => { void nextTurn().then(release); });
    });
  }));
}

function abortError() {
  const error = new Error('Explorer query aborted');
  error.name = 'AbortError';
  return error;
}
// REG-COLD-FUNCTION-QUERY: keep the 4096-row cancellation boundary without
// stacking browser timer clamps on every chunk of a large function list.
async function yieldFunctionTurn(signal) {
  if (signal?.aborted) throw abortError();
  await nextTurn();
  if (signal?.aborted) throw abortError();
}
async function yieldControl(signal) {
  if (signal?.aborted) throw abortError();
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (signal?.aborted) throw abortError();
}
function attachQueryStatus(rows, result) {
  for (const [key, value] of Object.entries({
    completeness: result?.completeness ?? result?.status?.completeness ?? 'partial',
    queryStatus: result?.status ?? null,
    queryPage: result?.page ?? null,
  })) Object.defineProperty(rows, key, { value, enumerable:false, configurable:true });
  return rows;
}

function canonicalStart(row) {
  return toBigAddr(row?.address ?? row?.startAddress ?? row?.start ?? row?.id);
}

// REG-EXPLORER-SIZE (tests/ui/explorer-query-regressions.mjs): a one-row
// page at 0x1000 still needs 0x1008 as its bound. Look ahead on the same
// snapshot without changing the returned rows, continuation or totals.
async function nextPageStart(api, snapshot, result, signal) {
  const rows = result?.value;
  if (!Array.isArray(rows) || !rows.length) return null;
  const last = canonicalStart(rows[rows.length - 1]);
  if (last == null) return null;
  let i = rows.length - 1;
  while (i >= 0 && rows[i]?.size != null && canonicalStart(rows[i]) === last) i--;
  if (i < 0 || canonicalStart(rows[i]) !== last) return null;
  let offset = result.page?.next;
  let limit = 1;
  while (Number.isSafeInteger(offset) && offset > 0) {
    const page = await api.functions(snapshot, {}, { offset, limit }, { signal });
    if (signal?.aborted) throw abortError();
    if (!Array.isArray(page?.value) || !page.value.length) break;
    for (const row of page.value) {
      const start = canonicalStart(row);
      if (start !== last) return start;
    }
    if (page.page?.next !== offset + page.value.length) break;
    offset = page.page.next;
    limit = 64; // Batch any further aliases at the same address.
  }
  return null;
}

export async function queryFunctions(app, query, { signal, offset = 0, limit = 200 } = {}) {
  if (!app?.analysisQueries) return [];
  const q = String(query || '').trim().toLowerCase();
  if (signal?.aborted) throw abortError();
  const addressMatch = /^(?:0x([0-9a-f]+)|sub_(?=[0-9a-f]*[0-9])([0-9a-f]+))$/i.exec(q);
  const matchedHex = addressMatch ? (addressMatch[1] || addressMatch[2]) : null;
  const filter = matchedHex ? { address:BigInt('0x' + matchedHex) } : (q ? { text:q } : {});
  const ambiguousLabel = !matchedHex && /^sub_[a-f]+$/i.test(q) ? BigInt('0x' + q.slice(4)) : null;
  let result, followingStart = null;
  // Lazy function discovery can advance the canonical identity during the
  // first query. Re-snapshot once; never display or accept the stale result.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw abortError();
    const snapshot = await app.analysisQueries.snapshot({ signal });
    if (signal?.aborted) throw abortError();
    try {
      let resolvedFilter = filter;
      if (ambiguousLabel !== null) {
        const exact = { text:q, exactName:true };
        const first = await app.analysisQueries.functions(snapshot, exact, { offset:0, limit:1 }, { signal });
        if (signal?.aborted) throw abortError();
        if (Array.isArray(first?.value) && first.value.some(row => String(row?.name || '').toLowerCase() === q)) {
          resolvedFilter = exact;
        } else {
          const byAddress = await app.analysisQueries.functions(snapshot, { address:ambiguousLabel }, { offset:0, limit:1 }, { signal });
          if (signal?.aborted) throw abortError();
          if (byAddress?.value?.length) resolvedFilter = { address:ambiguousLabel };
        }
      }
      // Resolve the query before applying the requested page; the canonical
      // adapter produces matching page metadata, including off-end pages.
      result = await app.analysisQueries.functions(snapshot, resolvedFilter, { offset, limit }, { signal });
      if (signal?.aborted) throw abortError();
      if (!q && result?.page?.next != null) {
        followingStart = await nextPageStart(app.analysisQueries, snapshot, result, signal);
      }
      break;
    } catch (error) {
      if (signal?.aborted) throw abortError();
      const isStale = error?.code === 'ANALYSIS_SNAPSHOT_STALE' || error?.code === 'analysis-snapshot-stale' || error?.name === 'AnalysisSnapshotStaleError';
      if (attempt || !isStale) throw error;
    }
  }
  const rows = [];
  const rawRows = Array.isArray(result?.value) ? result.value : [];
  let invalidRows = result?.value != null && !Array.isArray(result.value);
  for (const row of rawRows) {
    const addr = canonicalStart(row);
    if (addr == null) { invalidRows = true; continue; }
    rows.push({ addr, name:row.name || `sub_${addr.toString(16).toUpperCase()}`, size:row.size ?? null });
  }
  // #9993: malformed rows must not crash the list or falsely attest a complete page.
  if (invalidRows) {
    const completeness = result?.completeness ?? result?.status?.completeness;
    result = {
      ...result,
      completeness: completeness === 'complete' || !completeness ? 'partial' : completeness,
      status: { ...result?.status, completeness: completeness === 'complete' || !completeness ? 'partial' : completeness,
        reason: result?.status?.reason || 'invalid-function-row' },
      page: result?.page ? { ...result.page, returned: rows.length, total: null } : null,
    };
  }
  let alreadySorted = true;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i - 1].addr > rows[i].addr) { alreadySorted = false; break; }
  }
  if (!alreadySorted) {
    rows.sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
  }
  // REG-EXPLORER-SIZE: a text filter (or a discarded malformed row)
  // can hide intervening starts. Only unfiltered neighbours bound a gap.
  const resolveSize = sizeResolver(rows, sizeRegions(app), app.symbols, followingStart, !q && !invalidRows);
  for (let i = 0; i < rows.length; i++) resolveSize(i);
  return attachQueryStatus(rows, result);
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function sizeNumOf(size) {
  if (size == null) return -1;
  if (typeof size === 'bigint') return size <= MAX_SAFE_BIG ? Number(size) : Number.MAX_SAFE_INTEGER;
  const n = Number(size);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : -1;
}

function toBigAddr(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(trimmed)) return null;
    const neg = trimmed.startsWith('-');
    const body = neg || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
    const mag = BigInt(body);
    return neg ? -mag : mag;
  }
  return null;
}

function isAddrList(value) {
  // #9993 batch 5: DataView has no indexed elements or length. Fall back to
  // the canonical query instead of returning a false empty, complete list.
  return Array.isArray(value) || (ArrayBuffer.isView(value) && typeof value.length === 'number');
}

// #9993: rows [3,5,9,12] may have labels [3,5,12,9]. Check the unswept
// suffix only on the first gap. A fully matched list needs no extra pass.
async function hasOutOfOrderLabel(addrs, from, signal) {
  let previous = toBigAddr(addrs[from]);
  for (let i = from + 1; i < addrs.length; i++) {
    if ((i & (YIELD_EVERY - 1)) === 0) await yieldFunctionTurn(signal);
    const current = toBigAddr(addrs[i]);
    if (current == null) continue;
    if (previous != null && current < previous) return true;
    previous = current;
  }
  return false;
}

// REG-EXPLORER-SIZE (tests/ui/explorer-query-regressions.mjs): bainary-test
// has starts but no recorded ends. The gap is a UI hint only. Never supply
// it to function ownership, or infer it from the filtered or sorted page.
// #10273 (explorer-query-regressions): a data section can share an
// executable segment. Its symbols stay searchable but cannot win a size rank.
function dataSectionAt(app) {
  const ranges = [];
  for (const r of app?.store?.get?.('regions') || []) {
    if (!isMappedRegion(r)) continue;
    const section = r.section ?? r.name;
    if (!isGlobalDataSection(section) && !/(?:^|,)__(?:cstring|got|objc_(?:classrefs|selrefs|superrefs))$/.test(section)
        && !(r.exec === false && r.section)) continue;
    const start = toBigAddr(r.vmAddr), size = toBigAddr(r.declaredSize ?? r.size);
    if (start != null && size > 0n) ranges.push({ start, end:start + size });
  }
  if (!ranges.length) return null;
  ranges.sort((a,b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  return regionEndLookup(ranges);
}

function sizeRegions(app) {
  const raw = app?.store?.get?.('regions');
  const stored = Array.isArray(raw) && raw.length > 0;
  const regions = stored ? raw : app?.symbols?.functionRegions;
  if (!regions?.length) return null;
  const bounds = [];
  for (const r of regions) {
    if (stored && (!isMappedRegion(r) || r.exec === false)) continue;
    const start = toBigAddr(stored ? r.vmAddr : r?.start);
    if (start == null) continue;
    const size = stored ? toBigAddr(r.size) : null;
    const end = stored ? (size == null ? null : start + size) : toBigAddr(r.end);
    if (end != null && end > start) bounds.push({ start, end });
  }
  // As in SymbolIndex, prefer the latest start and then the shortest band.
  return bounds.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1
    : a.end > b.end ? -1 : a.end < b.end ? 1 : 0);
}

function sameRegions(a, b) {
  return a === b || (a && b && a.length === b.length &&
    a.every((r, i) => r.start === b[i].start && r.end === b[i].end));
}

function regionEndLookup(regions) {
  // Sweep the address-ordered index once, including nested executable bands.
  const active = [];
  let cursor = 0, previous = null;
  return addr => {
    if (!regions) return null;
    if (previous != null && addr < previous) { cursor = 0; active.length = 0; }
    previous = addr;
    while (cursor < regions.length && regions[cursor].start <= addr) active.push(regions[cursor++].end);
    while (active.length && active[active.length - 1] <= addr) active.pop();
    return active[active.length - 1] ?? null;
  };
}

function gapEstimator(regions, regionEndAt = regionEndLookup(regions)) {
  return (addr, next) => {
    if (next == null || next <= addr) return null;
    if (regions) {
      const end = regionEndAt(addr);
      if (end == null) return null;
      if (next > end) next = end;
    }
    const gap = next - addr;
    return gap <= 1048576n ? gap : null;
  };
}

// REG-EXPLORER-CROSS-SECTION (tests/ui/explorer-query-regressions.mjs):
// A declared extent that exits its file-backed executable section is not
// a function size. Report it as unknown, not as the clipped section length.
function boundedFunctionSize(addr, size, regions, regionEndAt) {
  if (size == null || !regions) return size;
  const end = regionEndAt(addr);
  const bytes = toBigAddr(size);
  return end != null && bytes != null && bytes >= 0n && bytes <= end - addr ? size : null;
}

// #10247: SymbolIndex rejects 0x1010..0x1110 in a section ending at
// 0x1030. The next start at 0x1020 must not turn it into a 16-byte hint.
// Only missing/zero ends permit an estimate (explorer-query-regressions.mjs).
function hasDeclaredExtent(symbols, addr, index) {
  if (!symbols?.funcEnds || !symbols.funcs) return false;
  // Pages and sorted search rows need not line up with the full index.
  if (symbols.funcs[index] !== addr) index = symbols._floorFuncs?.(addr);
  if (index == null || symbols.funcs[index] !== addr) return false;
  const end = toBigAddr(symbols.funcEnds[index]);
  return end != null && end > addr;
}

// REG-COLD-FUNCTION-QUERY (tests/ux-search-xref-explorer-reliability.test.mjs):
// a miss on bainary-test used to fetch 153,492 effective ends. The indexed
// path leaves size undefined until needed. Null means no effective end.
// Preserve original slots for ends and full sorted positions for gaps.
function sizeResolver(entries, regions, symbols, followingStart = null, allowEstimate = true, sparseStarts = null) {
  const regionEndAt = regionEndLookup(regions);
  const estimate = gapEstimator(regions, regionEndAt);
  const hasFnEnd = typeof symbols?._functionEnd === 'function';
  const funcEnds = isAddrList(symbols?.funcEnds) ? symbols.funcEnds : null;
  let next = 1;
  return i => {
    const row = entries[i];
    const { addr, sourceIndex } = row;
    if (row.size === undefined) {
      const end = toBigAddr(hasFnEnd ? symbols._functionEnd(sourceIndex) : funcEnds?.[sourceIndex]);
      row.size = end != null && end > addr ? end - addr : null;
    }
    if (row.size != null) {
      row.size = boundedFunctionSize(addr, row.size, regions, regionEndAt);
    } else if (allowEstimate && !hasDeclaredExtent(symbols, addr, sparseStarts ? sourceIndex : i)) {
      // Addresses can restart at the next rank on a page of text results.
      let following;
      if (sparseStarts) {
        if (next <= sourceIndex || sparseStarts[next - 1] !== addr) next = sourceIndex + 1;
        while (next < sparseStarts.length && sparseStarts[next] === addr) next++;
        following = sparseStarts[next];
      } else {
        if (next <= i || entries[next - 1].addr !== addr) next = i + 1;
        while (next < entries.length && entries[next].addr === addr) next++;
        following = entries[next]?.addr ?? followingStart;
      }
      const gap = estimate(addr, following);
      if (gap != null) row.estimatedSize = gap;
    }
    if ('sortSizeNum' in row) row.sortSizeNum = sizeNumOf(row.size ?? row.estimatedSize);
  };
}

// Saved and edited lists can include non-function bookmarks. Look up each
// actual start in the full symbol table without building a search index.
export function functionSizeLookup(app) {
  const regions = sizeRegions(app);
  const regionEndAt = regionEndLookup(regions);
  const estimate = gapEstimator(regions, regionEndAt);
  return addr => {
    const symbols = app.symbols;
    const fn = symbols?.functionAt?.(addr);
    const start = toBigAddr(fn?.start);
    const end = toBigAddr(fn?.end);
    if (start != null && end != null && end > start) return { size:boundedFunctionSize(start, end - start, regions, regionEndAt) };
    if (start !== addr || hasDeclaredExtent(symbols, addr, fn.index)) return { size:null };
    // REG-EXPLORER-SIZE: functionAt may pick the first of several aliases.
    // Match the index's next distinct start, including in Saved and Edited.
    let next;
    if (Number.isSafeInteger(fn.index) && symbols.funcs) {
      let i = fn.index + 1;
      while (i < symbols.funcs.length && toBigAddr(symbols.funcs[i]) === addr) i++;
      next = symbols.funcs[i];
    } else {
      next = symbols.nextFunctionStart?.(addr);
    }
    return { size:null, estimatedSize:estimate(addr, toBigAddr(next)) };
  };
}

function sameStarts(index, app) {
  const symbols = app.symbols;
  return index.funcs === symbols.funcs && index.length === symbols.funcs.length &&
    index.ends === symbols.funcEnds && sameRegions(index.regions, sizeRegions(app));
}

// REG-DELTA-EXPLORER (tests/ux-search-xref-explorer-reliability.test.mjs):
// renaming slot 42 used to refold the other 4,999 names. Patch only the
// recorded slots if the function topology, ends and region bounds agree.
// Query results can depend on a name that did not match previously.
function refreshNames(index, symbols) {
  if (index.word || !(symbols.addrs instanceof BigUint64Array)) return false;
  const changes = symbols.nameChangesSince?.(index.gen);
  if (!changes || changes.length + (index.edits?.size ?? 0) > MAX_REUSED_MATCHES) return false;
  const { entries } = index;
  const updates = [];
  let slots;
  for (const addr of changes) {
    let lo = 0, hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid].addr < addr) lo = mid + 1;
      else hi = mid;
    }
    if (entries[lo]?.addr !== addr) continue;
    let name = symbols.renames.get(addr.toString());
    if (!name) {
      // indexOf preserves the first alias even for out-of-order tables.
      // Do not turn a burst of imported names into repeated linear scans.
      if (!slots && changes.length > 8) {
        if (symbols.addrs.length > 524288) return false;
        slots = new Map(changes.map(a => [a, -1]));
        for (let i = 0; i < symbols.addrs.length; i++) {
          const key = symbols.addrs[i];
          if (slots.get(key) === -1) slots.set(key, i);
        }
      }
      const slot = slots ? slots.get(addr) : symbols.addrs.indexOf(addr);
      name = slot < 0 ? null : symbols.names[slot] || null;
    }
    const nameLower = name ? name.toLowerCase() : null;
    const demangledLower = foldedAlias(name);
    for (let i = lo; entries[i]?.addr === addr; i++) {
      if (updates.length + (index.edits?.size ?? 0) >= MAX_REUSED_MATCHES) return false;
      updates.push({ i, name, nameLower, demangledLower });
    }
  }
  index.edits ??= new Set();
  for (const { i, name, nameLower, demangledLower } of updates) {
    Object.assign(entries[i], { name, nameLower, demangledLower, syntheticName:!name });
    index.edits.add(i);
  }
  index.gen = symbols.gen;
  index.matches = null;
  return true;
}

// REG-DEMANGLED-JUMP (issue-bainary-L3-omnibox): use all indexed aliases,
// including the full demangler spelling. Ignore spacing around punctuation,
// preserving distinct words like "unsigned int" and "unsignedint".
function displayKey(value) {
  return value.trim().toLowerCase().replace(/\s+/g, ' ').replace(/ ?(::|[(),<>*&]) ?/g, '$1');
}

export function matchesDisplayName(name, query) {
  const wanted = displayKey(query);
  if (!wanted || typeof name !== 'string') return false;
  return foldedAlias(name).split('\0').some(label => {
    const normalized = displayKey(label);
    if (normalized === wanted) return true;
    // REG-QUALIFIED-JUMP (issue-bainary-L3-omnibox): permit omitting
    // just the parameter list, never a partial method or template name.
    // Callers still require a unique address across all overloads.
    if (!wanted.includes('::') || !normalized.startsWith(wanted + '(')) return false;
    let depth = 0;
    for (let i = wanted.length; i < normalized.length; i++) {
      if (normalized[i] === '(') depth++;
      else if (normalized[i] === ')' && --depth === 0) {
        return /^(?:const|volatile|&| )*$/.test(normalized.slice(i + 1));
      }
    }
    return false;
  });
}

function foldedAlias(name) {
  if (!name || (!isMangled(name) && !/^_?_R/.test(name))) return '';
  // PR #10307 (tests/ui/issue-bainary-L3-omnibox.test.mjs): Widget<int>::tick
  // and Widget::tick have the same short name. Include both UI spellings
  // before filtering, including in the substring worker and sparse pages.
  const aliases = new Set();
  try {
    const dm = demangleSymbol(name);
    if (dm && dm !== name) aliases.add(dm.toLowerCase());
  } catch { recordFallback('explorer-index:demangle'); }
  for (const label of [readableName(name), prettyName(name)]) {
    if (label && label !== name) aliases.add(label.toLowerCase());
  }
  // PR #10313: index compact spellings before sparse/worker filtering.
  // Otherwise tick(int,int) never reaches the exact-name comparison.
  for (const label of aliases) if (label.includes(' ')) aliases.add(displayKey(label));
  return [...aliases].join('\0');
}

// REG-SPARSE-NAME-PAGE (tests/ux-search-xref-explorer-reliability.test.mjs):
// A first text miss on bainary-test built 153,492 rows. A single word that
// cannot occur in an address or generated label only needs the name table.
// Keep the original function slots for bounds, aliases and duplicate starts.
// Unsorted/custom transports and broad matches use the general index.
async function sparseNamePage(symbols, q, signal) {
  const { funcs, addrs, names } = symbols;
  if (!(funcs instanceof BigUint64Array) || !(addrs instanceof BigUint64Array) ||
      !Array.isArray(names) || names.length !== addrs.length || symbols.renames?.size) return null;
  // Only demangle actual function labels. The 1,604 mangled data labels
  // of bainary-test are expensive and cannot appear in this list. Merge
  // ordered starts with their first label before doing any text work.
  const entries = [];
  let j = 0;
  for (let i = 0; i < funcs.length; i++) {
    if (i && i % YIELD_EVERY === 0) await yieldFunctionTurn(signal);
    const addr = funcs[i];
    if (i && addr < funcs[i - 1]) return null;
    while (j < addrs.length && addrs[j] < addr) {
      j++;
      if (j % YIELD_EVERY === 0) await yieldFunctionTurn(signal);
      if (j < addrs.length && addrs[j] < addrs[j - 1]) return null;
    }
    if (j === addrs.length || addr !== addrs[j]) continue;
    const name = names[j];
    if (!name) continue;
    if (typeof name !== 'string') return null;
    const nameLower = name.toLowerCase();
    const demangledLower = foldedAlias(name);
    if (!nameLower.includes(q) && !demangledLower.includes(q)) continue;
    if (entries.length === MAX_REUSED_MATCHES) return null;
    entries.push({ addr, name, nameLower, demangledLower,
      syntheticName:false, hexLower:null, sourceIndex:i, position:entries.length,
      size:undefined, estimatedSize:null, sortSizeNum:-1 });
  }
  // An out-of-order label at the end may belong to an earlier function.
  if (j + 1 < addrs.length && await hasOutOfOrderLabel(addrs, j, signal)) return null;
  return entries;
}

async function getFunctionSearchIndex(app, signal, word) {
  const symbols = app.symbols;
  const gen = symbols.gen ?? 0;
  const cached = functionSearchCache.get(symbols);
  if (cached && (!cached.word || word === cached.word) && sameStarts(cached, app) &&
      (cached.gen === gen || refreshNames(cached, symbols))) return cached;

  const funcs = symbols.funcs;
  const n = funcs.length;
  const addrs = isAddrList(symbols.addrs) ? symbols.addrs : [];
  const symNames = Array.isArray(symbols.names) ? symbols.names : [];
  const m = addrs.length;
  const renames = symbols.renames instanceof Map ? symbols.renames : null;
  const hasRenames = Boolean(renames && renames.size > 0);
  const renameByBig = hasRenames ? normalizeAddrMap(renames) : null;
  const ends = symbols.funcEnds;
  const changed = () => (symbols.gen ?? 0) !== gen || symbols.funcs !== funcs || funcs.length !== n || symbols.funcEnds !== ends;

  if (word && !cached && n >= 32768) {
    const sparse = await sparseNamePage(symbols, word, signal);
    if (signal?.aborted || app.symbols !== symbols) throw abortError();
    if (changed()) return getFunctionSearchIndex(app, signal);
    if (sparse && !app.v6Workbench?.getSemanticNames?.()) {
      const index = { gen, entries:sparse, regions:sizeRegions(app), funcs, length:n, ends, word, matches:null };
      if (!functionSearchCache.has(symbols)) functionSearchCache.set(symbols, index);
      return index;
    }
  }
  const entries = [];
  let symIdx = 0;
  let previousAddr = null;
  let namesByAddr = null;
  let checkedLabelOrder = false;
  for (let i = 0; i < n; i++) {
    if ((i & (YIELD_EVERY - 1)) === 0 && i > 0) {
      await yieldFunctionTurn(signal);
      if (changed()) return getFunctionSearchIndex(app, signal);
    }
    const addr = toBigAddr(funcs[i]);
    if (addr == null) continue;
    let name = renameByBig ? (renameByBig.get(addr) || null) : null;
    // #9993: either list can invalidate a forward-only cursor. See the
    // independent order and repeated-name fixtures in the explorer UI tests.
    let needLookup = !namesByAddr && previousAddr != null && addr < previousAddr;
    previousAddr = addr;
    if (!name && !namesByAddr && !needLookup) {
      while (symIdx < m) {
        const symAddr = toBigAddr(addrs[symIdx]);
        if (symAddr == null || symAddr < addr) { symIdx++; continue; }
        if (symAddr === addr) name = symNames[symIdx] || null;
        else if (!checkedLabelOrder && symIdx + 1 < m) {
          checkedLabelOrder = true;
          needLookup = await hasOutOfOrderLabel(addrs, symIdx, signal);
          if (changed()) return getFunctionSearchIndex(app, signal);
        }
        break;
      }
    }
    if (needLookup) {
      namesByAddr = new Map();
      for (let j = 0; j < m; j++) {
        if ((j & (YIELD_EVERY - 1)) === 0 && j > 0) {
          await yieldFunctionTurn(signal);
          if (changed()) return getFunctionSearchIndex(app, signal);
        }
        const symAddr = toBigAddr(addrs[j]);
        if (symAddr != null && !namesByAddr.has(symAddr)) namesByAddr.set(symAddr, symNames[j] || null);
      }
    }
    if (!name && namesByAddr) name = namesByAddr.get(addr) || null;
    const syntheticName = !name;
    const demangledLower = foldedAlias(name);
    entries.push({
      addr,
      name,
      nameLower: name ? name.toLowerCase() : null,
      syntheticName,
      demangledLower,
      hexLower: null,
      sourceIndex: i,
      position: entries.length,
      size: undefined,
      estimatedSize: null,
      sortSizeNum: -1,
    });
  }
  if (namesByAddr) {
    entries.sort(compareAddrBig);
    for (let i = 0; i < entries.length; i++) entries[i].position = i;
  }
  const regions = sizeRegions(app);
  const index = { gen, entries, regions, funcs, length:n, ends, matches:null };
  functionSearchCache.set(symbols, index);
  prepareFunctionSearch(app, index);
  return index;
}

function ensureAddressLabel(entry) {
  entry.hexLower ??= entry.addr.toString(16);
  entry.nameLower ??= 'sub_' + entry.hexLower;
}

// REG-FUNCTION-SEARCH-WORKER (tests/ui/explorer-query-regressions.mjs):
// The worker sees a snapshot of displayed labels. Edits and engine-suggested
// names can add matches. Merge those rows in index order and recheck all
// candidates with the current ranking and filters. Never truncate a result.
function textCandidates(index, q, inferred, signal) {
  const rows = functionSearchCandidates(index, q, signal);
  if (!rows) return null;
  let positions = rows;
  if (inferred || index.edits?.size) {
    const extra = new Set(index.edits);
    if (inferred) {
      if (index.suggestions?.source !== inferred) {
        const ids = [];
        for (let i = 0; i < inferred.length && ids.length <= MAX_REUSED_MATCHES; i++) {
          if (inferred[i]) ids.push(i);
        }
        index.suggestions = { source:inferred, ids };
      }
      if (index.suggestions.ids.length > MAX_REUSED_MATCHES) return null;
      for (const i of index.suggestions.ids) extra.add(i);
    }
    if (extra.size) {
      for (const i of rows) extra.add(i);
      positions = Uint32Array.from(extra).sort();
    }
  }
  return Array.from(positions, i => index.entries[i]);
}

function normalizeAddrMap(map) {
  const out = new Map();
  for (const [k, v] of map) {
    if (v == null) continue;
    try { out.set(typeof k === 'bigint' ? k : BigInt(k), v); } catch { recordFallback('explorer-index:normalize_map'); }
  }
  return out;
}

function normalizeAddrSet(set) {
  if (!set || typeof set[Symbol.iterator] !== 'function') return null;
  const out = new Set();
  for (const k of set) {
    try { out.add(typeof k === 'bigint' ? k : BigInt(k)); } catch { recordFallback('explorer-index:normalize_set'); }
  }
  return out.size ? out : null;
}

function setHasAddr(set, addr) {
  if (!set || typeof set.has !== 'function') return false;
  return set.has(addr);
}

function matchRank(nameLower, hexLower, q, hexQuery) {
  if (!q) return 0;
  if (nameLower === q || (hexQuery != null && hexLower === hexQuery) || hexLower === q) return 0;
  if (nameLower.startsWith(q) || (hexQuery != null && hexLower.startsWith(hexQuery)) || hexLower.startsWith(q)) return 1;
  if (nameLower.includes(q) || hexLower.includes(hexQuery ?? q)) return 2;
  // REG-FILTER-WORDS: "AppController did" found nothing although
  // -[AppController application:didFinish…] holds both words. Whole-query
  // matches above keep their rank; words in any order come after them.
  if (/\s/.test(q)) {
    const words = q.split(/\s+/);
    if (words.every((word) => nameLower.includes(word))) return 3;
  }
  return -1;
}

function compareAddrBig(a, b) {
  return a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0;
}

function sortSizeOf(item) {
  return item.sortSizeNum ?? sizeNumOf(item.size ?? item.estimatedSize);
}

export function compareFunctionSize(a, b, ascending = false) {
  const sa = sortSizeOf(a), sb = sortSizeOf(b);
  // REG-EXPLORER-DIRECTION (tests/ui/explorer-query-regressions.mjs):
  // unknown (-1) follows both known and estimated sizes in either direction.
  if (sa !== sb) return ascending && sa >= 0 && sb >= 0 ? sa - sb : sb - sa;
  // REG-EXPLORER-SIZE: 2^60 and 2^60 + 1 share a numeric sort key.
  if (sa >= Number.MAX_SAFE_INTEGER) {
    const aa = toBigAddr(a.size), bb = toBigAddr(b.size);
    if (aa != null && bb != null && aa !== bb) return (aa < bb) === ascending ? -1 : 1;
  }
  return Number(b.size != null) - Number(a.size != null);
}

export function functionSizePriority(item) {
  const span = sortSizeOf(item);
  return span > 0 ? Math.min(200, Math.log2(1 + span) * 10) : 0;
}

function functionItem({ addr, name, size, estimatedSize, inferred }) {
  return { addr, name:name ?? `sub_${addr.toString(16).toUpperCase()}`, size, ...(estimatedSize != null && { estimatedSize }), ...(inferred && { inferred }) };
}

function sortMatchedEntries(matched, { sort, hasQuery, prioritySet, savedSet, editedSet }) {
  if (sort === 'name') {
    matched.sort((a, b) => {
      if (hasQuery && a.rank !== b.rank) return a.rank - b.rank;
      return (a.nameLower < b.nameLower ? -1 : a.nameLower > b.nameLower ? 1 : 0) || compareAddrBig(a, b);
    });
  } else if (sort === 'size' || sort === 'size-asc') {
    matched.sort((a, b) => {
      const diff = compareFunctionSize(a, b, sort === 'size-asc');
      if (diff) return diff;
      if (hasQuery && a.rank !== b.rank) return a.rank - b.rank;
      return compareAddrBig(a, b);
    });
  } else if (sort === 'priority') {
    const useSplitPriority = Boolean(savedSet || editedSet);
    const len = matched.length;
    const scores = new Float64Array(len);
    const wrapped = new Array(len);
    for (let i = 0; i < len; i++) {
      const entry = matched[i];
      const addr = entry.addr;
      scores[i] = useSplitPriority
        ? ((setHasAddr(savedSet, addr) ? 1000 : 0) + (setHasAddr(editedSet, addr) ? 500 : 0))
        : (setHasAddr(prioritySet, addr) ? 1000 : 0);
      scores[i] += functionSizePriority(entry);
      wrapped[i] = i;
    }
    wrapped.sort((ia, ib) => {
      const pa = scores[ia];
      const pb = scores[ib];
      if (pa !== pb) return pb - pa;
      const a = matched[ia];
      const b = matched[ib];
      if (hasQuery && a.rank !== b.rank) return a.rank - b.rank;
      return compareAddrBig(a, b);
    });
    const sorted = new Array(len);
    for (let i = 0; i < len; i++) sorted[i] = matched[wrapped[i]];
    for (let i = 0; i < len; i++) matched[i] = sorted[i];
  } else if (hasQuery) {
    matched.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : compareAddrBig(a, b)));
  }
}

// #9993: for e.g. sub_ABCD the two UI paths must agree BEFORE paging.
// Prefer a recorded exact name, then its numeric ID, then a text match.
// Generated labels are not recorded names and must not shadow a real one.
function resolveAmbiguousLabel(entries, query, hexQuery) {
  if (!/^sub_[a-f]+$/.test(query)) return entries;
  const exact = entries.filter(e => !e.syntheticName && e.nameLower === query);
  if (exact.length) return exact;
  const byId = entries.find(e => { ensureAddressLabel(e); return e.hexLower === hexQuery; });
  // If neither is exact, search the visible label, including generated prefixes.
  return byId ? [byId] : entries.filter(e => e.nameLower.includes(query));
}

export async function queryFunctionsFast(
  app,
  query,
  { signal, offset = 0, limit = 120, sort = 'address', filterSet = null, excludeSet = null, excludeMatch = null, foldedKeys = null, prioritySet = null, savedSet = null, editedSet = null } = {},
) {
  if (signal?.aborted) throw abortError();
  const q = String(query || '').trim().toLowerCase();
  const rawHexQuery = q.startsWith('0x') ? q.slice(2) : (q.startsWith('sub_') ? q.slice(4) : null);
  const hexQuery = rawHexQuery && /^[0-9a-f]+$/i.test(rawHexQuery)
    ? (rawHexQuery.replace(/^0+/, '') || '0')
    : (rawHexQuery || null);
  const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
  const count = Math.max(0, Number.isSafeInteger(limit) ? limit : 120);
  const normFilter = normalizeAddrSet(filterSet);
  const normExclude = normalizeAddrSet(excludeSet);
  // REG-FILTER-LIBRARY-MATCHES (ux-search-xref-explorer-reliability):
  // a library match still contributes to the hidden count, never to a page.
  const rankBySize = sort === 'size' || sort === 'size-asc' || sort === 'priority';
  const dataEnd = rankBySize ? dataSectionAt(app) : null;
  const excluded = normExclude || excludeMatch
    ? addr => normExclude?.has(addr) || excludeMatch?.(addr)
    : null;
  const normPriority = normalizeAddrSet(prioritySet);
  const normSaved = normalizeAddrSet(savedSet);
  const normEdited = normalizeAddrSet(editedSet);

  const symbols = app?.symbols;
  if (!symbols || !isAddrList(symbols.funcs)) {
    const needsPostProcess = Boolean(normFilter || excluded || foldedKeys || sort !== 'address' || q);
    const fetchOffset = needsPostProcess ? 0 : start;
    const fetchLimit = needsPostProcess ? Math.max(start + count, 2000) : count;
    const rows = await queryFunctions(app, query, { signal, offset: fetchOffset, limit: fetchLimit });
    if (signal?.aborted) throw abortError();
    const pageComplete = rows?.completeness === 'complete';
    const reason = rows?.queryStatus?.reason ?? null;
    const rawList = Array.isArray(rows) ? rows : [];
    const matched = [];
    let excludedCount = 0;
    for (let i = 0; i < rawList.length; i++) {
      const row = rawList[i];
      const addr = typeof row.addr === 'bigint' ? row.addr : BigInt(row.addr);
      if (normFilter && !normFilter.has(addr)) continue;
      const name = String(row.name || `sub_${addr.toString(16).toUpperCase()}`);
      const nameLower = name.toLowerCase();
      const hexLower = addr.toString(16);
      const rank = q ? matchRank(nameLower, hexLower, q, hexQuery) : 0;
      if (q && rank < 0) continue;
      if (dataEnd?.(addr) != null) continue;
      if (excluded?.(addr) || foldedKeys?.has(addr.toString())) { excludedCount++; continue; }
      matched.push({ ...row, addr, name, nameLower, hexLower, sortSizeNum: sortSizeOf(row), rank });
    }
    if (needsPostProcess) {
      sortMatchedEntries(matched, { sort, hasQuery: Boolean(q), prioritySet: normPriority, savedSet: normSaved, editedSet: normEdited });
      const items = matched.slice(start, start + count).map(functionItem);
      return {
        items,
        total: pageComplete || matched.length ? matched.length : null,
        excludedCount, reason,
        complete: pageComplete && rows?.queryPage?.next == null,
      };
    }
    const items = matched.map(functionItem);
    return {
      items,
      total: rows?.queryPage?.total ?? (pageComplete ? items.length : null),
      excludedCount, reason,
      complete: pageComplete,
    };
  }

  // A generated sub_ label or hexadecimal address cannot contain a dot
  // or other non-label character. Inferred names still need matching.
  const searchAddresses = hexQuery != null || !/[^0-9a-fsu_\s-]/.test(q);
  const word = q && !searchAddresses && q.length <= 256 && !/\s/.test(q) && !app.v6Workbench?.getSemanticNames?.() ? q : null;
  const index = await getFunctionSearchIndex(app, signal, word);
  if (signal?.aborted || app.symbols !== symbols) throw abortError();
  const generation = index.gen;
  const indexed = index.entries;
  const entries = resolveAmbiguousLabel(indexed, q, hexQuery);
  // REG-INFERRED-NAMES (tests/ui/inferred-names.test.mjs): "getCoinField"
  // found nothing although the engine had inferred that name. An address or a
  // sub_ label cannot match one, and a narrowed list is answered already.
  const searchInferred = q && hexQuery == null && entries === indexed;
  const source = searchInferred ? app.v6Workbench?.getSemanticNames?.() : null;
  if (index.word && source) throw abortError();
  const inferred = searchInferred ? await inferredSearchNames(app, entries, yieldFunctionTurn, signal) : null;
  // A warm lookup still crosses awaits. Do not return the old file's
  // matches or combine them with the new generation's discovery status.
  const checkCurrent = () => {
    if (signal?.aborted || app.symbols !== symbols || generation !== (symbols.gen ?? 0) || !sameStarts(index, app)
        || (searchInferred && source !== app.v6Workbench?.getSemanticNames?.())) throw abortError();
  };
  checkCurrent();
  const reusable = q && q.length <= 256 && entries === indexed;
  // REG-RETURN-TO-QUERY (tests/ux-search-xref-explorer-reliability.test.mjs).
  // An inference refresh changes membership even if no real label changed.
  if (reusable && index.matches?.inferred !== inferred) index.matches = null;
  const hits = reusable ? index.matches?.byWord.get(q) : null;
  let matched;
  let excludedCount = 0;
  if (!q && !normFilter && !excluded && !foldedKeys && !dataEnd) {
    matched = sort === 'address' ? entries : entries.slice();
  } else {
    // setPosterImage only matches three of 153,492 entries. Recheck the
    // current library predicate even on a hit, including hidden totals.
    const narrowed = !hits && reusable && !searchAddresses && !index.word
      ? textCandidates(index, q, inferred, signal) : null;
    const candidates = hits ?? narrowed ?? entries;
    let remember = reusable && !hits && !normFilter ? [] : null;
    matched = [];
    for (let i = 0; i < candidates.length; i++) {
      let entry = candidates[i];
      if (normFilter && !normFilter.has(entry.addr)) continue;
      if (q && !hits) {
        if (searchAddresses) ensureAddressLabel(entry);
        let rank = entry.nameLower == null ? -1 : matchRank(entry.nameLower, entry.hexLower ?? '', q, hexQuery);
        let byInferred = false;
        if (entry.demangledLower) for (const alias of entry.demangledLower.split('\0')) {
          const dmRank = matchRank(alias, entry.hexLower ?? '', q, hexQuery);
          if (dmRank >= 0 && (rank < 0 || dmRank < rank)) rank = dmRank;
        }
        if (rank < 0 && inferred?.[entry.position]) {
          const inferredRank = matchRank(inferred[entry.position], '', q, null);
          // After every match on a real name: 0-3 become 4-7.
          if (inferredRank >= 0) { rank = inferredRank + 4; byInferred = true; }
        }
        if (rank < 0) continue;
        entry = { ...entry, rank, byInferred, decimalKey:null };
        if (remember?.length === MAX_REUSED_MATCHES) remember = null;
        remember?.push(entry);
      }
      if (dataEnd?.(entry.addr) != null) continue;
      // REG-REPEAT-FOLDED-KEYS (tests/library-code.test.mjs): .cxx_destruct
      // has 1,876 matches. Only retain decimal keys on bounded text hits.
      if (excluded?.(entry.addr) || foldedKeys?.has(hits || remember
          ? (entry.decimalKey ??= entry.addr.toString()) : entry.addr.toString())) {
        excludedCount++;
        continue;
      }
      matched.push(entry);
    }
    if (signal?.aborted) throw abortError();
    checkCurrent();
    if (remember) {
      const memo = index.matches ??= { inferred, byWord:new Map(), retained:0 };
      while (memo.byWord.size >= 8 || memo.retained + remember.length > MAX_REUSED_MATCHES) {
        const first = memo.byWord.keys().next().value;
        memo.retained -= memo.byWord.get(first).length;
        memo.byWord.delete(first);
      }
      memo.byWord.set(q, remember);
      memo.retained += remember.length;
    }
  }

  // The default address sort only needs sizes for the returned page.
  // Other sorts consume names or sizes before the page is chosen.
  const ordering = { sort, hasQuery:Boolean(q), prioritySet:normPriority, savedSet:normSaved, editedSet:normEdited };
  const beforePage = rankBySize || sort === 'name';
  if (!beforePage) sortMatchedEntries(matched, ordering);
  const visible = beforePage ? matched : matched.slice(start, start + count);
  const resolveSize = sizeResolver(indexed, index.regions, symbols, null, true, index.word ? index.funcs : null);
  for (let i = 0; i < visible.length; i++) {
    if (i && i % YIELD_EVERY === 0) {
      await yieldFunctionTurn(signal);
      checkCurrent();
    }
    const row = visible[i];
    if (sort === 'name' && row.syntheticName) ensureAddressLabel(row);
    if (row.size !== undefined) continue;
    const original = indexed[row.position];
    if (original.size === undefined) resolveSize(row.position);
    row.size = original.size;
    row.estimatedSize = original.estimatedSize;
    row.sortSizeNum = original.sortSizeNum;
  }
  if (signal?.aborted) throw abortError();
  if (beforePage) sortMatchedEntries(matched, ordering);

  const total = matched.length;
  const page = beforePage ? matched.slice(start, start + count) : visible;
  const items = page.map(entry => functionItem(entry.byInferred
    ? { ...entry, inferred:inferredNameAt(app, entry.addr)?.name } : entry));
  // REG-X64-QUERY-REASONS (tests/x86-64-analysis-completion.test.mjs):
  // local matches support pagination, but a miss in a partial index cannot
  // establish a zero total.
  const complete = getCanonicalCounts(app).functions.countState === 'complete';
  return {
    items, total:complete || total > 0 ? total : null, excludedCount, complete,
    reason:complete ? null : discoveryIncompleteReason(symbols),
  };
}

// REG-EXPLORER-STRING-CACHE (tests/ui/explorer-query-regressions.mjs):
// keep the two strings per position, not a record retaining each source row.
// Preserve the existing conservative estimate including per-entry overhead.
function stringIndexState(rows, create) {
  let state = stringCache.get(rows);
  if (state && state.lower.length > rows.length) {
    // Count the shorter side so dropping one row or clearing a large list
    // does not require copying or rescanning the full cache.
    const n = rows.length;
    if (n < state.lower.length / 2) {
      state.heapBytes = 0;
      for (let i = 0; i < n; i++) state.heapBytes += state.lower[i].length * 2 + 64;
    } else {
      for (let i = n; i < state.lower.length; i++) state.heapBytes -= state.lower[i].length * 2 + 64;
    }
    state.lower.length = state.raw.length = n;
    state.trims++;
  } else if (!state && create) {
    state = { raw: [], lower: [], heapBytes: 0, revision: 0, trims: 0 };
    stringCache.set(rows, state);
  }
  return state;
}

function sameStringText(raw, row, text) {
  // Lazy text objects can be shared between rows. Recheck their identity
  // together with the row, as in the original cache.
  return typeof text === 'string' ? raw === text : typeof raw === 'object' && raw.row === row && raw.text === text;
}

function stringTextDescriptor(row) {
  for (let owner = row; owner != null; owner = Object.getPrototypeOf(owner)) {
    const label = Object.getOwnPropertyDescriptor(owner, 'text');
    if (label) return label;
  }
  return undefined;
}

function normalizedString(row, state, index, text) {
  if (sameStringText(state.raw[index], row, text)) return state.lower[index];
  const lower = String(text || '').toLowerCase();
  const old = state.lower[index];
  // A concurrent search can refresh the shared cache before we publish.
  if (old !== undefined && old !== lower) state.revision++;
  state.heapBytes += old === undefined ? lower.length * 2 + 64 : (lower.length - old.length) * 2;
  state.raw[index] = typeof text === 'string' ? text : { row, text };
  state.lower[index] = lower;
  return lower;
}

export function stringQueryIndexStats(rows) {
  const state = stringCache.get(rows || []);
  return { normalizedRows:state?.lower.length || 0, estimatedHeapBytes:state?.heapBytes || 0 };
}
export async function queryStrings(rows, query, options = {}) {
  const { signal, offset, limit } = options || {};
  if (signal?.aborted) throw abortError();
  const sourceRows = rows || [];
  const hasPaging = offset !== undefined || limit !== undefined;
  const rawOffset = offset === undefined ? 0 : Number(offset);
  const rawLimit = limit === undefined ? 200 : Number(limit);
  const safeOffset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const safeLimit = Number.isFinite(rawLimit) ? Math.max(0, Math.trunc(rawLimit)) : 200;
  const q = String(query || '').trim().toLowerCase();
  const state = stringIndexState(sourceRows, !!q);
  if (!q) {
    if (!hasPaging) return sourceRows;
    const out = safeLimit > 0 ? sourceRows.slice(safeOffset, safeOffset + safeLimit) : [];
    const hasMore = safeLimit > 0 && (safeOffset + out.length) < sourceRows.length;
    Object.defineProperty(out, 'queryPage', { value:{ offset:safeOffset, limit:safeLimit, returned:out.length,
      total:sourceRows.complete === false ? null : sourceRows.length,
      next:hasMore ? safeOffset + out.length : null }, configurable:true });
    for (const key of ['complete','truncated','truncationReason','scannedBytes','scannedRegions','totalRegions','unscannedRegions']) {
      if (key in sourceRows) Object.defineProperty(out, key, { value:sourceRows[key], enumerable:false, configurable:true });
    }
    return out;
  }
  const out = [];
  let matched = 0;
  let scanned = 0;
  let replayThrough = 0;
  let revision = state.revision;
  let trims = state.trims;
  while (safeLimit > 0) {
    // Let aborts and continueStrings promise chains settle before publishing.
    // Even the last lazy label can queue an append across several microtasks.
    if (scanned >= sourceRows.length || out.length >= safeLimit) await nextTurn();
    else if (scanned >= state.lower.length) await yieldControl(signal);
    else await Promise.resolve();
    if (signal?.aborted) throw abortError();
    if (state.lower.length > sourceRows.length) stringIndexState(sourceRows, false);
    if (trims === state.trims && (scanned >= sourceRows.length || out.length >= safeLimit)) {
      // PR #10291 (explorer-query-regressions.mjs): a hit can become a
      // miss while we yield. Inspect data properties without invoking lazy
      // getters twice: a getter can itself queue another append.
      for (let i = 0; i < scanned; i++) {
        if (i && !(i & (YIELD_EVERY - 1))) {
          // Allow input and painting during long validation passes.
          await nextTurn();
          if (signal?.aborted) throw abortError();
          if (state.lower.length > sourceRows.length) stringIndexState(sourceRows, false);
          if (trims !== state.trims) break;
        }
        const row = sourceRows[i];
        const label = stringTextDescriptor(row);
        if (label?.get) continue;
        const text = label?.value;
        if (!sameStringText(state.raw[i], row, text)) normalizedString(row, state, i, text);
      }
      if (trims === state.trims && revision === state.revision && (scanned >= sourceRows.length || out.length >= safeLimit)) break;
    }
    if (trims !== state.trims) {
      // A shorter list may also have changed its surviving lazy labels.
      // Restart from the source, even if another query observed the trim.
      trims = state.trims;
      replayThrough = out.length = matched = scanned = 0;
    } else if (revision !== state.revision) {
      // Replay cached labels in the same bounded batches after an edit.
      replayThrough = Math.min(Math.max(scanned, replayThrough), state.lower.length);
      out.length = matched = scanned = 0;
    }
    const end = Math.min(sourceRows.length, scanned + YIELD_EVERY);
    for (; scanned < end && out.length < safeLimit; scanned++) {
      if (signal?.aborted) throw abortError();
      const row = sourceRows[scanned];
      const lower = scanned < replayThrough ? state.lower[scanned] : normalizedString(row, state, scanned, row?.text);
      if (lower.includes(q) && matched++ >= safeOffset) out.push(scanned);
    }
    revision = state.revision;
  }
  if (signal?.aborted) throw abortError();
  // A replacement can have identical text but different metadata.
  for (let i = 0; i < out.length; i++) out[i] = sourceRows[out[i]];
  const hasMore = safeLimit > 0 && scanned < sourceRows.length;
  Object.defineProperty(out, 'queryPage', { value:{ offset:safeOffset, limit:safeLimit, returned:out.length,
    total:safeLimit === 0 || hasMore || sourceRows.complete === false ? null : matched,
    next:hasMore && out.length > 0 ? safeOffset + out.length : null }, configurable:true });
  for (const key of ['complete','truncated','truncationReason','scannedBytes','scannedRegions','totalRegions','unscannedRegions']) {
    if (key in sourceRows) Object.defineProperty(out, key, { value:sourceRows[key], enumerable:false, configurable:true });
  }
  out.queryIndexStats = { normalizedRows:state.lower.length, estimatedHeapBytes:state.heapBytes };
  return out;
}
