// @ts-check
/**
 * Generic VA-Locality Core Function Expander for Thin Wrapper Symbols.
 *
 * Statically linked libraries (C/C++/ObjC SDKs, codecs, engines) are placed
 * contiguously in `__text` / `.text`. When a query hits a dead end with only a
 * thin named wrapper symbol (small body, few direct callees, no strings) and the
 * library's internal functions are stripped, scanning outward in the surrounding
 * address window—stopping at unrelated named-symbol boundaries—and ranking by
 * ISA-agnostic structural complexity (`log2(size) * log2(callees)`) surfaces the
 * library's core engine functions without any SDK-specific rules.
 */

const DEFAULT_WINDOW_BYTES = 256n * 1024n; // +-256 KiB linked-object neighborhood
const THIN_WRAPPER_MAX_BYTES = 512;
const THIN_WRAPPER_MAX_CALLEES = 4;
const MIN_CORE_FUNC_BYTES = 512;
const MAX_NEIGHBORS_TO_SCAN = 1024;
const MAX_UNRELATED_NAMED_CROSSINGS = 2;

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

function ensureSortedBigInts(arr) {
  let sorted = true;
  for (let i = 1; i < arr.length; i++) {
    if (arr[i] < arr[i - 1]) { sorted = false; break; }
  }
  if (!sorted) {
    const copy = arr.slice();
    copy.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
    return copy;
  }
  return arr;
}

function getSortedFunctionStarts(symbols) {
  if (!symbols) return null;
  if (Array.isArray(symbols.functionStarts)) return ensureSortedBigInts(symbols.functionStarts);
  if (Array.isArray(symbols.funcs)) return ensureSortedBigInts(symbols.funcs.map((f) => toBigIntAddr(f?.start ?? f)).filter((x) => x != null));
  if (typeof symbols.listFunctions === 'function') {
    const list = symbols.listFunctions();
    if (Array.isArray(list)) return ensureSortedBigInts(list.map((f) => toBigIntAddr(f?.start ?? f)).filter((x) => x != null));
  }
  return null;
}

function lowerBoundBigInt(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function extractSymbolRoot(name) {
  if (typeof name !== 'string' || !name) return '';
  const trimmed = name.trim();
  // ObjC: +[ClassName sel] or -[ClassName(Cat) sel]
  const objc = /^[-+]\[([A-Za-z_]\w*)/.exec(trimmed);
  if (objc) return objc[1].toLowerCase();
  // Itanium C++ mangled: _ZN<len><ns>...
  const itanium = /^_?_ZN(?:[KVr]+)?(\d+)([A-Za-z_]\w*)/.exec(trimmed);
  if (itanium) {
    const len = Number(itanium[1]);
    if (len > 0 && itanium[2].length >= len) return itanium[2].slice(0, len).toLowerCase();
  }
  // MSVC C++ mangled: ?method@Class@Namespace@@...
  if (trimmed.startsWith('?')) {
    const parts = trimmed.slice(1).split('@@')[0].split('@').filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 1].toLowerCase();
  }
  // Swift mangled: $s<len><module>... or _$s<len><module>...
  const swift = /^_?\$s(\d+)([A-Za-z_]\w*)/.exec(trimmed);
  if (swift) {
    const len = Number(swift[1]);
    if (len > 0 && swift[2].length >= len) return swift[2].slice(0, len).toLowerCase();
  }
  // Demangled C++: Namespace::Class::method or C prefix
  const cleaned = trimmed.replace(/^_+/, '');
  const seg = cleaned.split('::')[0];
  return seg.split(/[^A-Za-z0-9]/)[0].toLowerCase();
}

function isSameLibrarySymbol(anchorRoot, symName) {
  if (!anchorRoot || typeof symName !== 'string' || !symName) return false;
  const otherRoot = extractSymbolRoot(symName);
  if (!otherRoot) return false;
  if (otherRoot === anchorRoot) return true;
  if (anchorRoot.length >= 4 && (otherRoot.startsWith(anchorRoot) || anchorRoot.startsWith(otherRoot))) {
    return true;
  }
  return false;
}

/**
 * Given thin wrapper anchor candidates (e.g. a matched ObjC/C wrapper symbol),
 * discover high-complexity stripped core functions in the same linked-library
 * VA neighborhood (`+-windowBytes`), stopping if unrelated named symbols mark
 * a neighboring library/class boundary.
 */
export function expandVaLocalityCoreFunctions(wrapperAnchors, opts = {}) {
  const program = opts.program || null;
  const symbols = opts.symbols || null;
  if (!program || !symbols || !Array.isArray(wrapperAnchors) || wrapperAnchors.length === 0) {
    return [];
  }

  const funcStarts = getSortedFunctionStarts(symbols);
  if (!funcStarts || funcStarts.length === 0) return [];

  const windowBytes = typeof opts.windowBytes === 'bigint' && opts.windowBytes > 0n
    ? opts.windowBytes
    : DEFAULT_WINDOW_BYTES;
  const maxOut = Number.isSafeInteger(opts.maxOut) && opts.maxOut > 0 ? opts.maxOut : 4;
  const excludeKeys = opts.excludeKeys instanceof Set ? opts.excludeKeys : new Set();
  const canCallees = typeof program.calleesOf === 'function';
  const nameAt = typeof symbols.nameAt === 'function' ? (a) => symbols.nameAt(a) : () => null;
  const getRange = typeof program.functionRange === 'function' ? (a) => program.functionRange(a) : null;

  const bestByKey = new Map();

  let acceptedAnchors = 0;
  for (let ai = 0; ai < wrapperAnchors.length && acceptedAnchors < 3; ai++) {
    const anchor = wrapperAnchors[ai];
    const anchorVa = toBigIntAddr(anchor?.addr);
    if (anchorVa == null) continue;

    // Guard 2: strict thin-wrapper check (small body, few callees, no strings)
    if (Array.isArray(anchor?.strings) && anchor.strings.length > 0) continue;
    const anchorRange = getRange ? getRange(anchorVa) : null;
    const anchorSize = (anchorRange && anchorRange.start != null && anchorRange.end != null && anchorRange.end > anchorRange.start)
      ? Number(anchorRange.end - anchorRange.start)
      : null;
    if (anchorSize != null && anchorSize > THIN_WRAPPER_MAX_BYTES) continue;
    if (canCallees && anchorRange && anchorRange.end > anchorRange.start) {
      const anchorCallees = (program.calleesOf(anchorRange.start, anchorRange.end, THIN_WRAPPER_MAX_CALLEES + 1) || []).length;
      if (anchorCallees > THIN_WRAPPER_MAX_CALLEES) continue;
    }

    acceptedAnchors++;
    const anchorRoot = extractSymbolRoot(anchor?.name || nameAt(anchorVa) || '');
    const loVa = anchorVa > windowBytes ? anchorVa - windowBytes : 0n;
    const hiVa = anchorVa + windowBytes;
    const anchorIdx = lowerBoundBigInt(funcStarts, anchorVa);
    const halfBudget = MAX_NEIGHBORS_TO_SCAN >>> 1;

    const visitIndex = (idx, dirState) => {
      if (idx < 0 || idx >= funcStarts.length) return false;
      const fnVa = funcStarts[idx];
      if (fnVa < loVa || fnVa > hiVa) return false;
      if (fnVa === anchorVa) return true;

      // Guard 3: stop scanning in this direction if we cross unrelated named symbols
      const symName = nameAt(fnVa);
      if (symName) {
        if (!isSameLibrarySymbol(anchorRoot, symName)) {
          dirState.unrelatedNamed++;
          if (dirState.unrelatedNamed >= MAX_UNRELATED_NAMED_CROSSINGS) return false;
        }
        return true;
      }

      const key = fnVa.toString();
      if (excludeKeys.has(key)) return true;

      const range = getRange ? getRange(fnVa) : null;
      const size = (range && range.start != null && range.end != null && range.end > range.start)
        ? Number(range.end - range.start)
        : (idx + 1 < funcStarts.length ? Number(funcStarts[idx + 1] - fnVa) : 0);
      if (!(size >= MIN_CORE_FUNC_BYTES)) return true;

      const callees = (canCallees && range && range.end > range.start)
        ? (program.calleesOf(range.start, range.end, 200) || []).length
        : 0;
      const distBytes = fnVa >= anchorVa ? Number(fnVa - anchorVa) : Number(anchorVa - fnVa);
      const distKb = distBytes / 1024;
      const proximity = 1 / (1 + distKb / 128);
      const score = Math.log2(size) * (1 + Math.log2(1 + callees)) * proximity;

      const prev = bestByKey.get(key);
      if (!prev || score > prev.score) {
        bestByKey.set(key, {
          addr: fnVa,
          anchorAddr: anchorVa,
          anchorName: anchor?.name || null,
          size,
          callees,
          distKb,
          score,
          via: 'va-locality-core',
        });
      }
      return true;
    };

    const upState = { unrelatedNamed: 0 };
    const downState = { unrelatedNamed: 0 };
    let upActive = true;
    let downActive = true;
    for (let d = 1; d <= halfBudget && (upActive || downActive); d++) {
      if (upActive) upActive = visitIndex(anchorIdx + d, upState);
      if (downActive) downActive = visitIndex(anchorIdx - d, downState);
    }
  }

  return Array.from(bestByKey.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxOut);
}
