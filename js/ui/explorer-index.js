import { demangleSymbol } from '../analysis/types/core/symbol-demangler.js';
import { recordFallback } from '../core/wasm-telemetry.js';
const stringCache = new WeakMap();
const functionSearchCache = new WeakMap();
const YIELD_EVERY = 4096;

function abortError() {
  const error = new Error('Explorer query aborted');
  error.name = 'AbortError';
  return error;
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

export async function queryFunctions(app, query, { signal, offset = 0, limit = 200 } = {}) {
  if (!app?.analysisQueries) return [];
  const q = String(query || '').trim().toLowerCase();
  if (signal?.aborted) throw abortError();
  const addressMatch = /^(?:0x([0-9a-f]+)|sub_(?=[0-9a-f]*[0-9])([0-9a-f]+))$/i.exec(q);
  const matchedHex = addressMatch ? (addressMatch[1] || addressMatch[2]) : null;
  const filter = matchedHex ? { address:BigInt('0x' + matchedHex) } : (q ? { text:q } : {});
  const ambiguousLabel = !matchedHex && /^sub_[a-f]+$/i.test(q) ? BigInt('0x' + q.slice(4)) : null;
  let result;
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
    const addr = toBigAddr(row?.address ?? row?.startAddress ?? row?.start ?? row?.id);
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
  return attachQueryStatus(rows, result);
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function sizeNumOf(size) {
  if (size == null) return -1;
  if (typeof size === 'bigint') return size <= MAX_SAFE_BIG ? Number(size) : Number.MAX_SAFE_INTEGER;
  const n = Number(size);
  return Number.isFinite(n) && n >= 0 ? n : -1;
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
    if ((i & (YIELD_EVERY - 1)) === 0) await yieldControl(signal);
    const current = toBigAddr(addrs[i]);
    if (current == null) continue;
    if (previous != null && current < previous) return true;
    previous = current;
  }
  return false;
}

async function getFunctionSearchIndex(symbols, signal) {
  const gen = symbols.gen ?? 0;
  const cached = functionSearchCache.get(symbols);
  if (cached && cached.gen === gen) return cached.entries;

  const funcs = isAddrList(symbols.funcs) ? symbols.funcs : [];
  const n = funcs.length;
  const addrs = isAddrList(symbols.addrs) ? symbols.addrs : [];
  const symNames = Array.isArray(symbols.names) ? symbols.names : [];
  const m = addrs.length;
  const renames = symbols.renames instanceof Map ? symbols.renames : null;
  const hasRenames = Boolean(renames && renames.size > 0);
  const renameByBig = hasRenames ? normalizeAddrMap(renames) : null;
  const hasFnEnd = typeof symbols._functionEnd === 'function';
  const funcEnds = isAddrList(symbols.funcEnds) ? symbols.funcEnds : null;

  const entries = [];
  let symIdx = 0;
  let previousAddr = null;
  let namesByAddr = null;
  let checkedLabelOrder = false;
  for (let i = 0; i < n; i++) {
    if ((i & (YIELD_EVERY - 1)) === 0 && i > 0) {
      await yieldControl(signal);
      if ((symbols.gen ?? 0) !== gen) return getFunctionSearchIndex(symbols, signal);
    }
    const addr = toBigAddr(funcs[i]);
    if (addr == null) continue;
    const hexLower = addr.toString(16);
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
          if ((symbols.gen ?? 0) !== gen) return getFunctionSearchIndex(symbols, signal);
        }
        break;
      }
    }
    if (needLookup) {
      namesByAddr = new Map();
      for (let j = 0; j < m; j++) {
        if ((j & (YIELD_EVERY - 1)) === 0 && j > 0) {
          await yieldControl(signal);
          if ((symbols.gen ?? 0) !== gen) return getFunctionSearchIndex(symbols, signal);
        }
        const symAddr = toBigAddr(addrs[j]);
        if (symAddr != null && !namesByAddr.has(symAddr)) namesByAddr.set(symAddr, symNames[j] || null);
      }
    }
    if (!name && namesByAddr) name = namesByAddr.get(addr) || null;
    const syntheticName = !name;
    if (syntheticName) name = `sub_${hexLower.toUpperCase()}`;
    let end = null;
    if (hasFnEnd) {
      end = toBigAddr(symbols._functionEnd(i));
    } else if (funcEnds && i < funcEnds.length) {
      const candidateEnd = toBigAddr(funcEnds[i]);
      if (candidateEnd != null && candidateEnd > addr) end = candidateEnd;
    }
    const size = end != null && end > addr ? end - addr : null;
    let demangledLower = '';
    if (name.startsWith('_Z') || name.startsWith('__Z') || name.startsWith('_$s') || name.startsWith('$s') || name.startsWith('_R')) {
      try {
        const dm = demangleSymbol(name);
        if (dm && dm !== name) demangledLower = String(dm).toLowerCase();
      } catch {}
    }
    entries.push({
      addr,
      name,
      nameLower: name.toLowerCase(),
      syntheticName,
      demangledLower,
      hexLower,
      size,
      sizeNum: sizeNumOf(size),
    });
  }
  if (namesByAddr) entries.sort(compareAddrBig);
  functionSearchCache.set(symbols, { gen, entries });
  return entries;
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

function sortMatchedEntries(matched, { sort, hasQuery, prioritySet, savedSet, editedSet }) {
  if (sort === 'name') {
    matched.sort((a, b) => {
      if (hasQuery && a.rank !== b.rank) return a.rank - b.rank;
      return (a.nameLower < b.nameLower ? -1 : a.nameLower > b.nameLower ? 1 : 0) || compareAddrBig(a, b);
    });
  } else if (sort === 'size') {
    matched.sort((a, b) => {
      const sa = a.sizeNum ?? sizeNumOf(a.size);
      const sb = b.sizeNum ?? sizeNumOf(b.size);
      if (sa !== sb) return sb - sa;
      if (hasQuery && a.rank !== b.rank) return a.rank - b.rank;
      return compareAddrBig(a, b);
    });
  } else if (sort === 'priority') {
    const useSplitPriority = Boolean(savedSet || editedSet);
    const len = matched.length;
    const scores = new Int16Array(len);
    const wrapped = new Array(len);
    for (let i = 0; i < len; i++) {
      const entry = matched[i];
      const addr = entry.addr;
      scores[i] = useSplitPriority
        ? ((setHasAddr(savedSet, addr) ? 1000 : 0) + (setHasAddr(editedSet, addr) ? 500 : 0))
        : (setHasAddr(prioritySet, addr) ? 1000 : 0);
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
  const byId = entries.find(e => e.hexLower === hexQuery);
  // If neither is exact, search the visible label, including generated prefixes.
  return byId ? [byId] : entries.filter(e => e.nameLower.includes(query));
}

export async function queryFunctionsFast(
  app,
  query,
  { signal, offset = 0, limit = 120, sort = 'address', filterSet = null, excludeSet = null, prioritySet = null, savedSet = null, editedSet = null } = {},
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
  const normPriority = normalizeAddrSet(prioritySet);
  const normSaved = normalizeAddrSet(savedSet);
  const normEdited = normalizeAddrSet(editedSet);

  const symbols = app?.symbols;
  if (!symbols || !isAddrList(symbols.funcs)) {
    const needsPostProcess = Boolean(normFilter || normExclude || sort !== 'address' || q);
    const fetchOffset = needsPostProcess ? 0 : start;
    const fetchLimit = needsPostProcess ? Math.max(start + count, 2000) : count;
    const rows = await queryFunctions(app, query, { signal, offset: fetchOffset, limit: fetchLimit });
    if (signal?.aborted) throw abortError();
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
      if (normExclude && normExclude.has(addr)) { excludedCount++; continue; }
      matched.push({ addr, name, nameLower, hexLower, size: row.size ?? null, sizeNum: sizeNumOf(row.size), rank });
    }
    if (needsPostProcess) {
      sortMatchedEntries(matched, { sort, hasQuery: Boolean(q), prioritySet: normPriority, savedSet: normSaved, editedSet: normEdited });
      const items = matched.slice(start, start + count).map(({ addr, name, size }) => ({ addr, name, size }));
      return {
        items,
        total: matched.length,
        excludedCount,
        complete: (rows?.completeness ? rows.completeness === 'complete' : true) && rows?.queryPage?.next == null,
      };
    }
    const items = matched.map(({ addr, name, size }) => ({ addr, name, size }));
    return {
      items,
      total: rows?.queryPage?.total ?? items.length,
      excludedCount,
      complete: rows?.completeness ? rows.completeness === 'complete' : true,
    };
  }

  const indexed = await getFunctionSearchIndex(symbols, signal);
  if (signal?.aborted) throw abortError();
  const entries = resolveAmbiguousLabel(indexed, q, hexQuery);
  let matched;
  let excludedCount = 0;
  if (!q && !normFilter && !normExclude) {
    matched = sort === 'address' ? entries : entries.slice();
  } else {
    matched = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (normFilter && !normFilter.has(entry.addr)) continue;
      let rank = 0;
      if (q) {
        rank = matchRank(entry.nameLower, entry.hexLower, q, hexQuery);
        if (entry.demangledLower) {
          const dmRank = matchRank(entry.demangledLower, entry.hexLower, q, hexQuery);
          if (dmRank >= 0 && (rank < 0 || dmRank < rank)) rank = dmRank;
        }
        if (rank < 0) continue;
      }
      if (normExclude && normExclude.has(entry.addr)) { excludedCount++; continue; }
      matched.push(q ? { ...entry, rank } : entry);
    }
  }

  sortMatchedEntries(matched, { sort, hasQuery: Boolean(q), prioritySet: normPriority, savedSet: normSaved, editedSet: normEdited });

  const total = matched.length;
  const items = matched.slice(start, start + count).map(({ addr, name, size }) => ({ addr, name, size }));
  return { items, total, excludedCount, complete: true };
}

function stringIndexState(rows) {
  let state = stringCache.get(rows);
  if (!state) { state = { records:[], normalized:0, heapBytes:0 }; stringCache.set(rows, state); }
  return state;
}
async function normalizedStringRecord(rows, state, index, signal) {
  if (index < state.normalized) {
    const cached = state.records[index];
    const row = rows[index];
    const rawTextRef = row?.text;
    if (cached && cached.row === row && cached.rawTextRef === rawTextRef) return cached;
    const lower = String(rawTextRef || '').toLowerCase();
    const priorBytes = cached ? (cached.lower.length * 2) + 64 : 0;
    state.records[index] = { row, rawTextRef, lower };
    state.heapBytes += (lower.length * 2) + 64 - priorBytes;
    return state.records[index];
  }
  for (let i = state.normalized; i <= index; i++) {
    if (i < state.normalized) { i = state.normalized - 1; continue; }
    if (signal?.aborted) throw abortError();
    if ((i & (YIELD_EVERY - 1)) === 0) {
      await yieldControl(signal);
      if (i < state.normalized) { i = state.normalized - 1; continue; }
    }
    if (signal?.aborted) throw abortError();
    const rawTextRef = rows[i]?.text;
    const text = String(rawTextRef || '');
    const lower = text.toLowerCase();
    state.records[i] = { row:rows[i], rawTextRef, lower };
    state.heapBytes += (lower.length * 2) + 64;
    state.normalized = i + 1;
  }
  return state.records[index];
}
export function stringQueryIndexStats(rows) {
  const state = stringCache.get(rows || []);
  return { normalizedRows:state?.normalized || 0, estimatedHeapBytes:state?.heapBytes || 0 };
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
  const state = stringIndexState(sourceRows);
  const out = [];
  let matched = 0;
  let scanned = 0;
  for (let i = 0; i < sourceRows.length && out.length < safeLimit; i++) {
    if (signal?.aborted) throw abortError();
    const record = await normalizedStringRecord(sourceRows, state, i, signal);
    scanned = i + 1;
    if (!record.lower.includes(q)) continue;
    if (matched++ < safeOffset) continue;
    out.push(record.row);
  }
  const hasMore = safeLimit > 0 && scanned < sourceRows.length;
  Object.defineProperty(out, 'queryPage', { value:{ offset:safeOffset, limit:safeLimit, returned:out.length,
    total:safeLimit === 0 || hasMore || sourceRows.complete === false ? null : matched,
    next:hasMore && out.length > 0 ? safeOffset + out.length : null }, configurable:true });
  for (const key of ['complete','truncated','truncationReason','scannedBytes','scannedRegions','totalRegions','unscannedRegions']) {
    if (key in sourceRows) Object.defineProperty(out, key, { value:sourceRows[key], enumerable:false, configurable:true });
  }
  out.queryIndexStats = { normalizedRows:state.normalized, estimatedHeapBytes:state.heapBytes };
  return out;
}
