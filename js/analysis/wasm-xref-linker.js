/**
 * Architecture-independent Vtable and ARM64 ConstTable cross-reference linker.
 * Maps structural scanner outputs (vtables, constTables) back onto normalized
 * function ranges as non-destructive metadata hints.
 *
 * Dependency boundary: imports ONLY from `./arm64-insn-bits.js`.
 */
import {
  readU32LE,
  isCallOrRet,
  isUncondBranch,
  decodeAdrp,
  decodeAdr,
  decodeAddImm,
  decodeImmMem,
  decodeRegUsage,
} from './arm64-insn-bits.js';

const DEFAULT_MAX_INSNS = 4_000_000;
const ADRP_MAX_WINDOW = 8;
const MAX_SAFE_BIGINT = 0x1fffffffffffffn;
const ADRP_MAX_SAFE_TEXT_END = 0x1fffefffffffffn; // MAX_SAFE_INTEGER - 4GiB

const NORMALIZED_FNS_META = Symbol.for('hex.normalizedFunctions');

const CONST_KIND_TAG = Object.freeze({
  1: 'const_f32_ref',
  2: 'const_f64_ref',
  3: 'const_strided_id_ref',
});

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    try {
      return BigInt(s);
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeName(name) {
  return typeof name === 'string' && name.length > 0 ? name : null;
}

function attachNormalizedMeta(out, hi) {
  const len = out.length;
  let safe53 = false;
  let startsNum = null;
  let endsNum = null;
  if (len > 0 && out[0].start >= 0n && out[len - 1].end <= MAX_SAFE_BIGINT) {
    safe53 = true;
    startsNum = new Float64Array(len);
    endsNum = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const fn = out[i];
      startsNum[i] = Number(fn.start);
      endsNum[i] = Number(fn.end);
    }
  }
  Object.defineProperty(out, NORMALIZED_FNS_META, {
    value: {
      textHi: hi,
      length: len,
      safe53,
      startsNum,
      endsNum,
    },
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return out;
}

function addRawFunctionCandidate(map, rawStart, rawEnd, rawSize, rawName) {
  const start = toBigIntOrNull(rawStart);
  if (start == null || start < 0n) return;

  let end = toBigIntOrNull(rawEnd);
  if (end == null || end <= start) {
    const size = toBigIntOrNull(rawSize);
    if (size != null && size > 0n) {
      end = start + size;
    } else {
      end = null;
    }
  }

  const name = normalizeName(rawName);
  const existing = map.get(start);
  if (!existing) {
    map.set(start, { start, end, name });
    return;
  }
  if (existing.end == null && end != null) {
    existing.end = end;
  }
  if (existing.name == null && name != null) {
    existing.name = name;
  }
}

function ingestArrayLikeFunctions(map, list) {
  if (!list || typeof list.length !== 'number') return;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item == null) continue;
    if (typeof item === 'bigint' || typeof item === 'number' || typeof item === 'string') {
      addRawFunctionCandidate(map, item, null, null, null);
      continue;
    }
    if (typeof item === 'object') {
      const start = item.start ?? item.va ?? item.addr ?? item.address;
      addRawFunctionCandidate(map, start, item.end, item.size, item.name);
    }
  }
}

function ingestSymbolIndex(map, sym) {
  if (!sym || typeof sym !== 'object') return;

  const hasFuncs = sym.funcs && typeof sym.funcs.length === 'number';
  const funcsLen = hasFuncs ? sym.funcs.length : 0;

  if (typeof sym.functionList === 'function') {
    try {
      const limit = Math.max(funcsLen, 500000);
      const list = sym.functionList(null, limit);
      if (Array.isArray(list)) ingestArrayLikeFunctions(map, list);
    } catch {
      // Ignore failing mock/custom functionList and fall back to funcs array.
    }
  } else if (Array.isArray(sym.functionList)) {
    ingestArrayLikeFunctions(map, sym.functionList);
  }

  if (hasFuncs) {
    const funcEnds = sym.funcEnds && typeof sym.funcEnds.length === 'number' && sym.funcEnds.length === funcsLen
      ? sym.funcEnds
      : null;
    const hasNameAt = typeof sym.nameAt === 'function';
    for (let i = 0; i < funcsLen; i++) {
      const start = toBigIntOrNull(sym.funcs[i]);
      if (start == null || start < 0n) continue;
      const end = funcEnds ? funcEnds[i] : null;
      let name = null;
      if (hasNameAt) {
        try {
          name = sym.nameAt(start);
        } catch {
          name = null;
        }
      }
      addRawFunctionCandidate(map, start, end, null, name);
    }
  }

  if (Array.isArray(sym.functions)) {
    ingestArrayLikeFunctions(map, sym.functions);
  } else if (typeof sym.functions === 'function') {
    try {
      const iter = sym.functions();
      if (iter && typeof iter[Symbol.iterator] === 'function') {
        for (const item of iter) {
          if (item == null) continue;
          if (typeof item === 'bigint' || typeof item === 'number' || typeof item === 'string') {
            addRawFunctionCandidate(map, item, null, null, null);
          } else if (typeof item === 'object') {
            const start = item.start ?? item.va ?? item.addr ?? item.address;
            addRawFunctionCandidate(map, start, item.end, item.size, item.name);
          }
        }
      }
    } catch {
      // Ignore failing iterator.
    }
  }
}

/**
 * Fast 1-pass normalization directly from a production `SymbolIndex`
 * (`funcs: BigUint64Array`, `addrs: BigUint64Array`, `names: string[]`, `renames: Map`),
 * avoiding `functionList()` materialization and 153k `nameAt()` calls.
 * Returns `null` if inputs are not strictly ascending or do not match `SymbolIndex` shape.
 */
function tryNormalizeFromSymbolIndexFast(sym, hi, programRangeFn) {
  if (
    !sym
    || typeof sym !== 'object'
    || !(sym.funcs instanceof BigUint64Array)
    || !(sym.addrs instanceof BigUint64Array)
    || !Array.isArray(sym.names)
    || !(sym.renames instanceof Map)
    || Array.isArray(sym.functions)
    || typeof sym.functions === 'function'
  ) {
    return null;
  }

  const funcs = sym.funcs;
  const len = funcs.length;
  if (len === 0) return null;

  const hasMethodFunctionEnd = typeof sym._functionEnd === 'function';
  const funcEnds = sym.funcEnds && typeof sym.funcEnds.length === 'number' && sym.funcEnds.length === len
    ? sym.funcEnds
    : null;
  const addrs = sym.addrs;
  const names = sym.names;
  const addrsLen = addrs.length === names.length ? addrs.length : 0;
  const renames = sym.renames;
  const hasRenames = renames.size > 0;

  // Check if addrs is sorted ascending so we can merge-join in O(N + M); otherwise build a Map.
  let addrMap = null;
  let addrIdx = 0;
  if (addrsLen > 0) {
    let addrsSorted = true;
    for (let i = 1; i < addrsLen; i++) {
      if (addrs[i] < addrs[i - 1]) {
        addrsSorted = false;
        break;
      }
    }
    if (!addrsSorted) {
      addrMap = new Map();
      for (let i = 0; i < addrsLen; i++) {
        const a = addrs[i];
        const nm = normalizeName(names[i]);
        if (nm != null && !addrMap.has(a)) addrMap.set(a, nm);
      }
    }
  }

  const out = new Array(len);
  let prevStart = -1n;

  for (let i = 0; i < len; i++) {
    const start = funcs[i];
    if (i > 0 && start <= prevStart) {
      // Unsorted or duplicate starts: fall back to Map + sort path.
      return null;
    }
    prevStart = start;

    let end = null;
    if (hasMethodFunctionEnd) {
      const rawEnd = sym._functionEnd(i);
      if (typeof rawEnd === 'bigint') {
        if (rawEnd > start) end = rawEnd;
      } else {
        const parsedEnd = toBigIntOrNull(rawEnd);
        if (parsedEnd != null && parsedEnd > start) end = parsedEnd;
      }
    } else if (funcEnds) {
      const rawEnd = funcEnds[i];
      if (typeof rawEnd === 'bigint') {
        if (rawEnd > start) end = rawEnd;
      } else {
        const parsedEnd = toBigIntOrNull(rawEnd);
        if (parsedEnd != null && parsedEnd > start) end = parsedEnd;
      }
    }

    let name = null;
    if (hasRenames) {
      const renamed = renames.get(start.toString());
      if (renamed) name = normalizeName(renamed);
    }
    if (name == null && addrsLen > 0) {
      if (addrMap !== null) {
        name = addrMap.get(start) ?? null;
      } else {
        while (addrIdx < addrsLen && addrs[addrIdx] < start) addrIdx++;
        if (addrIdx < addrsLen && addrs[addrIdx] === start) {
          name = normalizeName(names[addrIdx]);
        }
      }
    }

    out[i] = { start, end, name };
  }

  if (programRangeFn) {
    for (let i = 0; i < len; i++) {
      const fn = out[i];
      if (fn.end != null && fn.end > fn.start && fn.name != null) continue;
      try {
        const range = programRangeFn(fn.start);
        if (range && typeof range === 'object') {
          if (fn.end == null || fn.end <= fn.start) {
            const rangeEnd = toBigIntOrNull(range.end);
            if (rangeEnd != null && rangeEnd > fn.start) {
              fn.end = rangeEnd;
            } else {
              const rangeSize = toBigIntOrNull(range.size);
              if (rangeSize != null && rangeSize > 0n) {
                fn.end = fn.start + rangeSize;
              }
            }
          }
          if (fn.name == null) {
            fn.name = normalizeName(range.name);
          }
        }
      } catch {
        // Ignore failing functionRange lookup and fall back to neighbor boundary.
      }
    }
  }

  for (let i = 0; i < len; i++) {
    const fn = out[i];
    if (fn.end == null || fn.end <= fn.start) {
      if (i + 1 < len) {
        fn.end = out[i + 1].start;
      } else if (hi != null && hi > fn.start) {
        fn.end = hi;
      } else {
        fn.end = fn.start + 4n;
      }
    }
  }

  return attachNormalizedMeta(out, hi);
}

/**
 * Normalize diverse function list / index inputs into a sorted, deduplicated
 * array of `{ start: bigint, end: bigint, name: string | null }`.
 *
 * Supported inputs:
 * - `Array<{ start, end, name? }>` / `Array<{ va, size?, name? }>` / `Array<{ addr, size?, name? }>`
 * - `Array<bigint | number>` / `BigUint64Array`
 * - `SymbolIndex`-like object (`funcs` array/BigUint64Array, optional `functionList`)
 * - `ProgramIndex`-like object (`functionRange(va)` method, optional `symbols`)
 *
 * @param {unknown} functions
 * @param {bigint | number | null} [textHi=null]
 * @returns {Array<{ start: bigint, end: bigint, name: string | null }>}
 */
export function normalizeFunctions(functions, textHi = null) {
  if (!functions) return [];

  const hi = toBigIntOrNull(textHi);

  // Zero-cost skip when already normalized and tagged with NORMALIZED_FNS_META.
  if (Array.isArray(functions)) {
    const meta = functions[NORMALIZED_FNS_META];
    if (meta && meta.length === functions.length) {
      if (
        hi == null
        || meta.textHi === hi
        || functions.length === 0
        || functions[functions.length - 1].end > functions[functions.length - 1].start + 4n
      ) {
        return functions;
      }
    }
  }

  let programRangeFn = null;
  if (typeof functions === 'object' && !Array.isArray(functions) && !(functions instanceof BigUint64Array)) {
    if (typeof functions.functionRange === 'function') {
      programRangeFn = (va) => functions.functionRange(va);
      if (
        functions.symbols
        && typeof functions.symbols === 'object'
        && !functions.funcs
        && !functions.functionList
        && !functions.functions
      ) {
        const fastFromProgram = tryNormalizeFromSymbolIndexFast(functions.symbols, hi, programRangeFn);
        if (fastFromProgram !== null) return fastFromProgram;
      }
    } else {
      const fastDirect = tryNormalizeFromSymbolIndexFast(functions, hi, null);
      if (fastDirect !== null) return fastDirect;
    }
  }

  const byStart = new Map();

  if (Array.isArray(functions) || functions instanceof BigUint64Array) {
    ingestArrayLikeFunctions(byStart, functions);
  } else if (typeof functions === 'object') {
    if (programRangeFn && functions.symbols && typeof functions.symbols === 'object') {
      ingestSymbolIndex(byStart, functions.symbols);
    }
    ingestSymbolIndex(byStart, functions);
  }

  if (byStart.size === 0) return [];

  const out = Array.from(byStart.values());
  let alreadySorted = true;
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].start) {
      alreadySorted = false;
      break;
    }
  }
  if (!alreadySorted) {
    out.sort((a, b) => (a.start < b.start ? -1 : (a.start > b.start ? 1 : 0)));
  }

  if (programRangeFn) {
    for (let i = 0; i < out.length; i++) {
      const fn = out[i];
      if (fn.end != null && fn.end > fn.start && fn.name != null) continue;
      try {
        const range = programRangeFn(fn.start);
        if (range && typeof range === 'object') {
          if (fn.end == null || fn.end <= fn.start) {
            const rangeEnd = toBigIntOrNull(range.end);
            if (rangeEnd != null && rangeEnd > fn.start) {
              fn.end = rangeEnd;
            } else {
              const rangeSize = toBigIntOrNull(range.size);
              if (rangeSize != null && rangeSize > 0n) {
                fn.end = fn.start + rangeSize;
              }
            }
          }
          if (fn.name == null) {
            fn.name = normalizeName(range.name);
          }
        }
      } catch {
        // Ignore failing functionRange lookup and fall back to neighbor boundary.
      }
    }
  }

  for (let i = 0; i < out.length; i++) {
    const fn = out[i];
    if (fn.end == null || fn.end <= fn.start) {
      if (i + 1 < out.length) {
        fn.end = out[i + 1].start;
      } else if (hi != null && hi > fn.start) {
        fn.end = hi;
      } else {
        fn.end = fn.start + 4n;
      }
    }
  }

  return attachNormalizedMeta(out, hi);
}

function findContainingFunctionNum(functions, startsNum, endsNum, vaNum) {
  let lo = 0;
  let hi = functions.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = startsNum[mid];
    if (start === vaNum) {
      return vaNum < endsNum[mid] ? functions[mid] : null;
    }
    if (start < vaNum) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return null;
  return vaNum < endsNum[candidate] ? functions[candidate] : null;
}

function findContainingFunction(functions, va, meta = null) {
  if (meta && meta.safe53 && va >= 0n && va <= MAX_SAFE_BIGINT) {
    return findContainingFunctionNum(functions, meta.startsNum, meta.endsNum, Number(va));
  }
  let lo = 0;
  let hi = functions.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = functions[mid].start;
    if (start === va) {
      const fn = functions[mid];
      return va < fn.end ? fn : null;
    }
    if (start < va) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return null;
  const fn = functions[candidate];
  return va < fn.end ? fn : null;
}

function normalizeConstTables(constTables, dataVaBig) {
  const rawList = Array.isArray(constTables)
    ? constTables
    : (Array.isArray(constTables?.tables) ? constTables.tables : []);
  if (rawList.length === 0) return [];

  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const t = rawList[i];
    if (!t || typeof t !== 'object') continue;
    const byteLenBig = toBigIntOrNull(t.byteLen);
    if (byteLenBig == null || byteLenBig <= 0n) continue;

    let va = null;
    if (t.va != null) {
      va = toBigIntOrNull(t.va);
    } else if (dataVaBig != null && t.startOff != null) {
      const off = toBigIntOrNull(t.startOff);
      if (off != null) va = dataVaBig + off;
    }
    if (va == null) continue;

    const endVa = va + byteLenBig;
    normalized.push({
      va,
      endVa,
      vaNum: va >= 0n && va <= MAX_SAFE_BIGINT ? Number(va) : -1,
      endVaNum: endVa >= 0n && endVa <= MAX_SAFE_BIGINT ? Number(endVa) : -1,
      prefixMaxEndNum: -1,
      byteLen: Number(byteLenBig),
      kind: Number(t.kind ?? 0),
      elementCount: t.elementCount ?? null,
      elemSize: t.elemSize ?? null,
      stride: t.stride ?? null,
      startOff: t.startOff ?? null,
    });
  }

  normalized.sort((a, b) => {
    if (a.va < b.va) return -1;
    if (a.va > b.va) return 1;
    if (a.endVa > b.endVa) return -1;
    if (a.endVa < b.endVa) return 1;
    return 0;
  });

  // Track running max endVa so interval lookup remains accurate even if tables overlap.
  let maxEnd = 0n;
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i].endVa > maxEnd) maxEnd = normalized[i].endVa;
    normalized[i].prefixMaxEnd = maxEnd;
    normalized[i].prefixMaxEndNum = maxEnd >= 0n && maxEnd <= MAX_SAFE_BIGINT ? Number(maxEnd) : -1;
  }

  return normalized;
}

function findContainingConstTable(tables, targetVa) {
  let lo = 0;
  let hi = tables.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (tables[mid].va <= targetVa) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return null;
  if (targetVa < tables[candidate].endVa) return tables[candidate];
  if (targetVa >= tables[candidate].prefixMaxEnd) return null;
  for (let i = candidate - 1; i >= 0; i--) {
    if (targetVa < tables[i].endVa) return tables[i];
    if (targetVa >= tables[i].prefixMaxEnd) break;
  }
  return null;
}

function findContainingConstTableNum(tables, targetVaNum) {
  let lo = 0;
  let hi = tables.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (tables[mid].vaNum <= targetVaNum) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return null;
  if (targetVaNum < tables[candidate].endVaNum) return tables[candidate];
  if (targetVaNum >= tables[candidate].prefixMaxEndNum) return null;
  for (let i = candidate - 1; i >= 0; i--) {
    if (targetVaNum < tables[i].endVaNum) return tables[i];
    if (targetVaNum >= tables[i].prefixMaxEndNum) break;
  }
  return null;
}

/**
 * Zero-allocation ARM64 GP register write bitmask matching `decodeRegUsage(w).gpWrite`
 * from `./arm64-insn-bits.js`.
 */
function gpWriteMaskArm64(w) {
  // Ret / BL / BLR / B / BR / B.cond / CBZ / CBNZ / TBZ / TBNZ
  if (
    ((w & 0xFC000000) >>> 0) === 0x94000000
    || ((w & 0xFC000000) >>> 0) === 0x14000000
    || ((w & 0xFF000010) >>> 0) === 0x54000000
    || ((w & 0x7E000000) >>> 0) === 0x34000000
    || ((w & 0x7E000000) >>> 0) === 0x36000000
    || ((w & 0xFFFFFC1F) >>> 0) === 0xD65F0000
    || w === 0xD65F0BFF
    || w === 0xD65F0FFF
    || ((w & 0xFFFFFC1F) >>> 0) === 0xD63F0000
    || ((w & 0xFEFFF800) >>> 0) === 0xD63F0800
    || ((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000
  ) {
    return 0;
  }

  // ImmMem (unsigned offset / unscaled offset)
  if (((w & 0x3B000000) >>> 0) === 0x39000000 || ((w & 0x3B200C00) >>> 0) === 0x38000000) {
    if (((w >>> 26) & 1) !== 0) return 0; // FP/SIMD
    const opc = (w >>> 22) & 3;
    if (opc === 0) return 0; // store
    const size = (w >>> 30) & 3;
    if ((opc === 2 && size === 3) || (opc === 3 && size >= 2)) return 0;
    const rt = w & 31;
    return rt < 31 ? (1 << rt) : 0;
  }

  // Reg-offset load
  if (((w & 0x3B200C00) >>> 0) === 0x38200800 && ((w >>> 14) & 1) !== 0 && (w & 0x04000000) === 0) {
    const opc = (w >>> 22) & 3;
    const size = (w >>> 30) & 3;
    if (opc === 0 || (opc === 2 && size === 3) || (opc === 3 && size >= 2)) return 0;
    const rt = w & 31;
    return rt < 31 ? (1 << rt) : 0;
  }

  // LDP / STP
  if (((w & 0x3A000000) >>> 0) === 0x28000000) {
    if (((w >>> 22) & 1) === 0 || ((w >>> 26) & 1) !== 0) return 0;
    const rt = w & 31;
    const rt2 = (w >>> 10) & 31;
    return (rt < 31 ? (1 << rt) : 0) | (rt2 < 31 ? (1 << rt2) : 0);
  }

  // MOVZ / MOVN / MOVK, ADR / ADRP, ADD/SUB imm, ADD/SUB/Logic reg, Logic/Bitfield imm, MADD/DIV/CSEL
  const top1F8 = (w & 0x1F800000) >>> 0;
  const top1F0 = (w & 0x1F000000) >>> 0;
  if (
    top1F8 === 0x12800000
    || top1F0 === 0x10000000
    || top1F8 === 0x11000000
    || top1F0 === 0x0B000000
    || top1F0 === 0x0A000000
    || top1F8 === 0x12000000
    || top1F8 === 0x13000000
    || top1F0 === 0x1B000000
    || ((w & 0x7FE0F800) >>> 0) === 0x1AC00800
    || ((w & 0x1FE00800) >>> 0) === 0x1A800000
  ) {
    const rd = w & 31;
    return rd < 31 ? (1 << rd) : 0;
  }

  return 0;
}

/**
 * Link Vtable and ConstTable scan results back to normalized functions as
 * non-destructive structural hints.
 *
 * @param {object} [opts]
 * @returns {{
 *   byFunction: Record<string, {
 *     start: bigint,
 *     end: bigint,
 *     name: string | null,
 *     vtableRefs: Array<object>,
 *     constTableRefs: Array<object>,
 *     tags: Array<string>,
 *   }>,
 *   stats: {
 *     functionsInput: number,
 *     functionsLinked: number,
 *     vtableLinks: number,
 *     constTableLinks: number,
 *     scannedInsns: number,
 *   },
 *   skippedCodeScan: boolean,
 * }}
 */
export function linkWasmStructuralHints(opts = {}) {
  const {
    codeBytes = null,
    textVa = null,
    functions = null,
    vtables = null,
    constTables = null,
    cxxRtti = null,
    dataVa = null,
    arch = 'arm64',
    maxInsns = DEFAULT_MAX_INSNS,
  } = opts || {};

  const textVaBig = toBigIntOrNull(textVa);
  const dataVaBig = toBigIntOrNull(dataVa);
  const hasCodeBytes = codeBytes instanceof Uint8Array;
  const derivedTextHi = textVaBig != null && hasCodeBytes && codeBytes.length > 0
    ? textVaBig + BigInt(codeBytes.length)
    : null;

  const normalizedFunctions = normalizeFunctions(functions, derivedTextHi);
  const fnMeta = normalizedFunctions[NORMALIZED_FNS_META] || null;
  const byFnMap = new Map();
  const constDedupeByFn = new Map();

  let functionsLinked = 0;
  let vtableLinks = 0;
  let constTableLinks = 0;
  let cxxMethodLinks = 0;
  let scannedInsns = 0;

  const getOrCreateFnEntry = (fn) => {
    let entry = byFnMap.get(fn.start);
    if (!entry) {
      entry = {
        start: fn.start,
        end: fn.end,
        name: fn.name,
        vtableRefs: [],
        constTableRefs: [],
        tags: [],
      };
      byFnMap.set(fn.start, entry);
      functionsLinked++;
    }
    return entry;
  };

  const addTag = (entry, tag) => {
    if (tag && !entry.tags.includes(tag)) {
      entry.tags.push(tag);
    }
  };

  // 1. Architecture-independent Vtable linking (runs on non-ARM64 as well).
  const vtableList = Array.isArray(vtables)
    ? vtables
    : (Array.isArray(vtables?.vtables) ? vtables.vtables : []);

  if (normalizedFunctions.length > 0 && vtableList.length > 0) {
    for (let i = 0; i < vtableList.length; i++) {
      const v = vtableList[i];
      if (!v || typeof v !== 'object') continue;
      const firstFnVa = toBigIntOrNull(v.firstFnVa);
      if (firstFnVa == null) continue;
      const fn = findContainingFunction(normalizedFunctions, firstFnVa, fnMeta);
      if (!fn) continue;

      const entry = getOrCreateFnEntry(fn);
      entry.vtableRefs.push({
        vtableOff: v.vtableOff,
        vtableVa: v.va ?? null,
        entryCount: v.entryCount,
        hasRtti: Boolean(v.hasRtti),
        encoding: v.encoding || 'absolute',
        section: v.section || null,
      });
      addTag(entry, 'vtable_member');
      vtableLinks++;
    }
  }

  // 1b. Optional C++ RTTI full-slot linking (injected pure data, zero extra imports).
  if (cxxRtti && typeof cxxRtti === 'object' && normalizedFunctions.length > 0) {
    const rawRttiByFn = cxxRtti.byFunction;
    let baseNamesByRtti = null;
    let baseNamesByClass = null;

    const ensureBaseMaps = () => {
      if (baseNamesByRtti !== null) return;
      baseNamesByRtti = new Map();
      baseNamesByClass = new Map();
      if (cxxRtti.byRttiVa instanceof Map) {
        for (const [rttiVa, cls] of cxxRtti.byRttiVa.entries()) {
          if (cls && Array.isArray(cls.baseClassNames)) {
            const key = toBigIntOrNull(rttiVa);
            if (key != null) baseNamesByRtti.set(key, cls.baseClassNames);
          }
        }
      }
      if (Array.isArray(cxxRtti.classes)) {
        for (let i = 0; i < cxxRtti.classes.length; i++) {
          const cls = cxxRtti.classes[i];
          if (!cls || typeof cls !== 'object' || !Array.isArray(cls.baseClassNames)) continue;
          const key = toBigIntOrNull(cls.rttiVa);
          if (key != null && !baseNamesByRtti.has(key)) {
            baseNamesByRtti.set(key, cls.baseClassNames);
          }
          if (typeof cls.className === 'string' && cls.className && !baseNamesByClass.has(cls.className)) {
            baseNamesByClass.set(cls.className, cls.baseClassNames);
          }
        }
      }
    };

    const linkCxxSlot = (
      fnVa,
      rawPrimaryOwner,
      rawPrimaryRttiVa,
      slotIndex,
      isShared,
      rawSharedOwners,
      isVtableRef,
      rawBaseClassNames,
    ) => {
      const fn = findContainingFunction(normalizedFunctions, fnVa, fnMeta);
      if (!fn) return;

      const entry = getOrCreateFnEntry(fn);
      const primaryOwner = typeof rawPrimaryOwner === 'string' && rawPrimaryOwner ? rawPrimaryOwner : null;
      let baseClassNames = [];
      if (Array.isArray(rawBaseClassNames)) {
        baseClassNames = rawBaseClassNames.length > 0 ? [...rawBaseClassNames] : [];
      } else if (rawPrimaryRttiVa != null || primaryOwner) {
        ensureBaseMaps();
        const primaryRttiVa = toBigIntOrNull(rawPrimaryRttiVa);
        if (primaryRttiVa != null && baseNamesByRtti.has(primaryRttiVa)) {
          const b = baseNamesByRtti.get(primaryRttiVa);
          baseClassNames = b.length > 0 ? [...b] : [];
        } else if (primaryOwner && baseNamesByClass.has(primaryOwner)) {
          const b = baseNamesByClass.get(primaryOwner);
          baseClassNames = b.length > 0 ? [...b] : [];
        }
      }

      entry.cxxClass = {
        primaryOwner,
        slotIndex: Number.isInteger(slotIndex) ? slotIndex : null,
        isShared: Boolean(isShared),
        sharedOwners: Array.isArray(rawSharedOwners) && rawSharedOwners.length > 0 ? [...rawSharedOwners] : [],
        baseClassNames,
      };
      addTag(entry, isVtableRef ? 'vtable_ref' : 'vtable_member');
      addTag(entry, 'cxx_method');
      cxxMethodLinks++;
    };

    if (rawRttiByFn && typeof rawRttiByFn._forEachPrimaryDetailed === 'function') {
      rawRttiByFn._forEachPrimaryDetailed(linkCxxSlot);
    } else if (rawRttiByFn instanceof Map) {
      if (rawRttiByFn.size > 0) {
        for (const [rawKey, link] of rawRttiByFn.entries()) {
          if (!link || typeof link !== 'object') continue;
          const fnVa = toBigIntOrNull(link.fnVa ?? rawKey);
          if (fnVa == null) continue;
          linkCxxSlot(
            fnVa,
            link.primaryOwner,
            link.primaryRttiVa,
            link.slotIndex,
            link.isShared,
            link.sharedOwners,
            Boolean(link.isVtableRef),
            link.baseClassNames,
          );
        }
      }
    } else if (rawRttiByFn && typeof rawRttiByFn === 'object') {
      const rttiEntries = Object.entries(rawRttiByFn);
      for (let i = 0; i < rttiEntries.length; i++) {
        const [rawKey, link] = rttiEntries[i];
        if (!link || typeof link !== 'object') continue;
        const fnVa = toBigIntOrNull(link.fnVa ?? rawKey);
        if (fnVa == null) continue;
        linkCxxSlot(
          fnVa,
          link.primaryOwner,
          link.primaryRttiVa,
          link.slotIndex,
          link.isShared,
          link.sharedOwners,
          Boolean(link.isVtableRef),
          link.baseClassNames,
        );
      }
    }
  }

  // 2. ConstTable VA normalization.
  const normConstTables = normalizeConstTables(constTables, dataVaBig);

  // 3. ARM64 constant reference scan (explicitly skipped on non-ARM64).
  const archNorm = typeof arch === 'string' ? arch.trim().toLowerCase() : '';
  const isArm64 = archNorm === 'arm64' || archNorm === 'aarch64' || archNorm === 'arm64e' || archNorm === 'arm64_32';
  const canScanCode = isArm64 && hasCodeBytes && textVaBig != null && normConstTables.length > 0;
  const skippedCodeScan = !canScanCode;

  if (canScanCode) {
    const safeMaxInsns = (typeof maxInsns === 'number' && Number.isFinite(maxInsns) && maxInsns >= 0)
      ? Math.floor(maxInsns)
      : DEFAULT_MAX_INSNS;
    const totalInsns = Math.min(codeBytes.length >>> 2, safeMaxInsns);
    const hasNormalizedFns = normalizedFunctions.length > 0;

    const recordConstTableHit = (tbl, insnVa, fn) => {
      const entry = getOrCreateFnEntry(fn);
      let seen = constDedupeByFn.get(fn.start);
      if (!seen) {
        seen = new Set();
        constDedupeByFn.set(fn.start, seen);
      }
      const refKey = `${tbl.va.toString(16)}:${tbl.kind}`;
      if (!seen.has(refKey)) {
        seen.add(refKey);
        entry.constTableRefs.push({
          tableVa: tbl.va,
          byteLen: tbl.byteLen,
          kind: tbl.kind,
          elementCount: tbl.elementCount,
          elemSize: tbl.elemSize,
          stride: tbl.stride,
          insnVa,
        });
        const tag = CONST_KIND_TAG[tbl.kind] || null;
        if (tag) addTag(entry, tag);
        constTableLinks++;
      }
    };

    const textEndBig = textVaBig + BigInt(totalInsns * 4);
    const lastTbl = normConstTables[normConstTables.length - 1];
    const tablesSafe53 = normConstTables[0].vaNum >= 0 && lastTbl.prefixMaxEndNum >= 0;
    const scanSafe53 = tablesSafe53 && textVaBig >= 0n && textEndBig <= ADRP_MAX_SAFE_TEXT_END;

    if (scanSafe53) {
      const textVaNum = Number(textVaBig);
      const textVaLow12 = Number(textVaBig & 0xfffn);
      const minVaNum = normConstTables[0].vaNum;
      const maxVaNum = lastTbl.prefixMaxEndNum;
      const fnSafe53 = Boolean(fnMeta && fnMeta.safe53);
      const startsNum = fnSafe53 ? fnMeta.startsNum : null;
      const endsNum = fnSafe53 ? fnMeta.endsNum : null;

      const regPageVa = new Float64Array(31);
      const regPageInsn = new Int32Array(31);
      let activeMask = 0;

      for (let insnIdx = 0; insnIdx < totalInsns; insnIdx++) {
        const off = insnIdx * 4;
        const w = readU32LE(codeBytes, off);

        if (isCallOrRet(w) || isUncondBranch(w)) {
          activeMask = 0;
          continue;
        }

        // ADRP: (w & 0x9F000000) === 0x90000000
        if (((w & 0x9F000000) >>> 0) === 0x90000000) {
          const rd = w & 31;
          if (rd !== 31) {
            const immhi = (w >>> 5) & 0x7FFFF;
            const immlo = (w >>> 29) & 3;
            let imm = (immhi << 2) | immlo;
            if (imm & 0x100000) imm -= 0x200000;
            const insnVaNum = textVaNum + off;
            const pageBase = insnVaNum - ((textVaLow12 + off) & 0xfff);
            regPageVa[rd] = pageBase + (imm * 4096);
            regPageInsn[rd] = insnIdx;
            activeMask |= (1 << rd);
          }
          continue;
        }

        let targetVaNum = -1;
        // 64-bit ADD Xd, Xn, #imm: sf === 1 && (w & 0x7F800000) === 0x11000000 -> (w & 0xFF800000) === 0x91000000
        if (((w & 0xFF800000) >>> 0) === 0x91000000) {
          const rd = w & 31;
          if (rd !== 31 && activeMask !== 0) {
            const rn = (w >>> 5) & 31;
            if (rn < 31 && (activeMask & (1 << rn)) !== 0 && (insnIdx - regPageInsn[rn]) <= ADRP_MAX_WINDOW) {
              const imm12 = (w >>> 10) & 0xFFF;
              const imm = ((w >>> 22) & 1) ? (imm12 << 12) : imm12;
              targetVaNum = regPageVa[rn] + imm;
            }
          }
        } else if (((w & 0x7F800000) >>> 0) !== 0x11000000) {
          // ImmMem load (unsigned offset or unscaled offset)
          const isUnsignedOff = ((w & 0x3B000000) >>> 0) === 0x39000000;
          const isUnscaledOff = !isUnsignedOff && (((w & 0x3B200C00) >>> 0) === 0x38000000);
          if (isUnsignedOff || isUnscaledOff) {
            if (activeMask !== 0) {
              const rn = (w >>> 5) & 31;
              if (rn < 31 && (activeMask & (1 << rn)) !== 0 && (insnIdx - regPageInsn[rn]) <= ADRP_MAX_WINDOW) {
                const size = (w >>> 30) & 3;
                const v = (w >>> 26) & 1;
                const opc = (w >>> 22) & 3;
                let validLoad = false;
                let width = 0;
                if (v === 0) {
                  if (opc === 1) {
                    validLoad = true;
                    width = 1 << size;
                  } else if (opc === 2 && size !== 3) {
                    validLoad = true;
                    width = 1 << size;
                  } else if (opc === 3 && size < 2) {
                    validLoad = true;
                    width = 1 << size;
                  }
                } else {
                  const scale = size | ((opc & 2) ? 4 : 0);
                  if (scale <= 4 && (opc & 1) !== 0) {
                    validLoad = true;
                    width = 1 << scale;
                  }
                }
                if (validLoad) {
                  let disp;
                  if (isUnsignedOff) {
                    disp = (((w >>> 10) & 0xFFF) * width) | 0;
                  } else {
                    let imm9 = (w >>> 12) & 0x1FF;
                    if (imm9 & 0x100) imm9 |= ~0x1FF;
                    disp = imm9 | 0;
                  }
                  if (disp >= 0) {
                    targetVaNum = regPageVa[rn] + disp;
                  }
                }
              }
            }
          } else if (((w & 0x9F000000) >>> 0) === 0x10000000) {
            // ADR
            const rd = w & 31;
            if (rd !== 31) {
              const immhi = (w >>> 5) & 0x7FFFF;
              const immlo = (w >>> 29) & 3;
              let imm = (immhi << 2) | immlo;
              if (imm & 0x100000) imm -= 0x200000;
              targetVaNum = (textVaNum + off) + imm;
            }
          }
        }

        if (targetVaNum >= minVaNum && targetVaNum < maxVaNum && hasNormalizedFns) {
          const tbl = findContainingConstTableNum(normConstTables, targetVaNum);
          if (tbl) {
            const insnVa = textVaBig + BigInt(off);
            const fn = fnSafe53
              ? findContainingFunctionNum(normalizedFunctions, startsNum, endsNum, textVaNum + off)
              : findContainingFunction(normalizedFunctions, insnVa, fnMeta);
            if (fn) {
              recordConstTableHit(tbl, insnVa, fn);
            }
          }
        }

        if (activeMask !== 0) {
          const gpWrite = gpWriteMaskArm64(w);
          if (gpWrite !== 0) {
            activeMask &= ~gpWrite;
          }
        }
      }
    } else {
      const regPages = new Map();

      for (let insnIdx = 0; insnIdx < totalInsns; insnIdx++) {
        const off = insnIdx * 4;
        const w = readU32LE(codeBytes, off);
        const insnVa = textVaBig + BigInt(off);

        if (isCallOrRet(w) || isUncondBranch(w)) {
          regPages.clear();
          continue;
        }

        const adrp = decodeAdrp(w);
        if (adrp) {
          if (adrp.rd !== 31) {
            const pageVa = (insnVa & ~0xFFFn) + BigInt(adrp.pageDelta);
            regPages.set(adrp.rd, { pageVa, insnIdx });
          }
          continue;
        }

        let targetVa = null;
        const add = decodeAddImm(w);
        if (add) {
          // 64-bit ADD Xd, Xn, #imm only (sf === 1, rd !== 31).
          if (((w >>> 31) & 1) === 1 && add.rd !== 31) {
            const entry = regPages.get(add.rn);
            if (entry && (insnIdx - entry.insnIdx) <= ADRP_MAX_WINDOW) {
              targetVa = entry.pageVa + BigInt(add.imm);
            }
          }
        } else {
          const mem = decodeImmMem(w);
          if (mem) {
            if (!mem.isStore && mem.disp >= 0) {
              const entry = regPages.get(mem.rn);
              if (entry && (insnIdx - entry.insnIdx) <= ADRP_MAX_WINDOW) {
                targetVa = entry.pageVa + BigInt(mem.disp);
              }
            }
          } else {
            const adr = decodeAdr(w);
            if (adr && adr.rd !== 31) {
              targetVa = insnVa + BigInt(adr.delta);
            }
          }
        }

        if (targetVa != null && hasNormalizedFns) {
          const tbl = findContainingConstTable(normConstTables, targetVa);
          if (tbl) {
            const fn = findContainingFunction(normalizedFunctions, insnVa, fnMeta);
            if (fn) {
              recordConstTableHit(tbl, insnVa, fn);
            }
          }
        }

        if (regPages.size > 0) {
          const ru = decodeRegUsage(w);
          const gpWrite = ru.gpWrite >>> 0;
          if (gpWrite !== 0) {
            for (const reg of regPages.keys()) {
              if (((gpWrite >>> reg) & 1) !== 0) {
                regPages.delete(reg);
              }
            }
          }
        }
      }
    }

    scannedInsns = totalInsns;
  }

  const byFunction = {};
  for (const [start, entry] of byFnMap.entries()) {
    byFunction[`0x${start.toString(16)}`] = entry;
  }

  const stats = {
    functionsInput: normalizedFunctions.length,
    functionsLinked,
    vtableLinks,
    constTableLinks,
    scannedInsns,
  };
  if (cxxRtti != null) {
    stats.cxxMethodLinks = cxxMethodLinks;
  }

  return {
    byFunction,
    stats,
    skippedCodeScan,
  };
}
