/**
 * C++ Non-Virtual Constructor / Destructor Resolver via Direct Vtable Reference Scan
 *
 * Scans ARM64 machine code (`ADRP+ADD` / `ADR`) inside normalized function ranges for
 * direct references to known C++ vtable addresses recovered by `stripped-rtti-resolver.js`.
 *
 * Strict anti-fabrication policy:
 * - Never overwrites existing `cxxRtti.byFunction` entries.
 * - Assigns `primaryOwner` ONLY when all referenced vtable classes in a function either
 *   belong to a single class OR form a single inheritance chain (where the most-derived class
 *   initializes/tears down its base vptrs before/after setting its own vptr).
 * - Unrelated multi-class factories are marked `{ primaryOwner: null, isShared: true, sharedOwners }`.
 *
 * WASM-accelerated via `hex_scan_arm64_vtable_refs` with 1:1 JS fallback parity.
 */
import { automaticReferences } from './auto-rtti-wasm.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../../core/hex-engine-bridge.js';

const SCRATCH_BUDGET_BYTES = 1472 * 1024; // stay safely under 1536 KiB scratch arena
const BLOOM_WORDS = 512; // 16,384-bit 4 KiB-page Bloom filter
const BLOOM_MASK = (BLOOM_WORDS * 32) - 1;
const TWO_POW_32 = 4294967296;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function toBigIntSafe(v) {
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

function toSafeVaNumber(v) {
  if (typeof v === 'bigint') {
    return (v >= 0n && v <= MAX_SAFE_BIGINT) ? Number(v) : -1;
  }
  if (typeof v === 'number') {
    return (Number.isSafeInteger(v) && v >= 0) ? v : -1;
  }
  if (typeof v === 'string') {
    const b = toBigIntSafe(v);
    return (b != null && b <= MAX_SAFE_BIGINT) ? Number(b) : -1;
  }
  return -1;
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function findTextSection(image) {
  if (!image || !Array.isArray(image.sections) || !(image.bytes instanceof Uint8Array)) return null;
  for (let i = 0; i < image.sections.length; i++) {
    const s = image.sections[i];
    if (!s || typeof s !== 'object') continue;
    const name = String(s.name || s.sectname || '');
    const seg = String(s.segment || s.segname || '');
    if (name === '__text' || name === '.text' || (seg === '__TEXT' && name === '__text')) {
      const va = toBigIntSafe(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
      const foffRaw = s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff;
      const foff = typeof foffRaw === 'bigint' ? Number(foffRaw) : Number(foffRaw);
      const sizeRaw = s.size ?? s.byteLength ?? s.fileSize ?? 0;
      const size = typeof sizeRaw === 'bigint' ? Number(sizeRaw) : Number(sizeRaw);
      if (va != null && Number.isFinite(foff) && foff >= 0 && Number.isFinite(size) && size > 0) {
        const clamped = Math.min(size, Math.max(0, image.bytes.length - foff));
        if (clamped > 0) {
          return {
            bytes: image.bytes.subarray(foff, foff + clamped),
            textVa: va,
          };
        }
      }
    }
  }
  return null;
}

/**
 * Single-pass candidate function collector (53-bit safe Number arithmetic, zero intermediate
 * `{ start, end }` object allocations, single BigInt->Number conversion per function on the
 * sorted BigInt[] fast path).
 *
 * Returns `{ candFnVas, candStarts, candEnds, count }`.
 */
function collectCandidateRanges(functions, textVa, textEnd, textVaNum, codeLen, existingByFn) {
  const emptyResult = { candFnVas: null, candStarts: null, candEnds: null, count: 0 };
  if (!Array.isArray(functions) || functions.length === 0) return emptyResult;

  const n = functions.length;
  const textEndNum = textVaNum + codeLen;

  // Fast path: sorted array of BigInt function starts (e.g. LC_FUNCTION_STARTS with 100k+ entries).
  // Converts each BigInt once to a 53-bit Number and resolves the previous entry's end offset
  // on the next distinct address (zero lookahead loops, zero BigInt subtraction).
  if (typeof functions[0] === 'bigint') {
    const candFnVas = new Array(n);
    const candStarts = new Uint32Array(n);
    const candEnds = new Uint32Array(n);
    let count = 0;
    let sortedOk = true;
    let prevRawNum = -1;
    let prevValidNum = -1;
    let openCandIdx = -1; // index in cand* whose end offset awaits the next distinct start

    for (let i = 0; i < n; i++) {
      const curS = functions[i];
      if (typeof curS !== 'bigint') {
        sortedOk = false;
        break;
      }
      if (curS > MAX_SAFE_BIGINT) {
        if (i > 0 && curS < functions[i - 1]) {
          sortedOk = false;
          break;
        }
        // Above textEndNum: closes any open candidate at codeLen
        if (openCandIdx >= 0) {
          if (candStarts[openCandIdx] + 4 <= codeLen) {
            candEnds[openCandIdx] = codeLen;
            count++;
          }
          openCandIdx = -1;
        }
        prevRawNum = Number.MAX_SAFE_INTEGER;
        continue;
      }
      const curNum = Number(curS);
      if (i > 0 && curNum < prevRawNum) {
        sortedOk = false;
        break;
      }
      prevRawNum = curNum;

      if (curNum < textVaNum) continue;

      if (curNum >= textEndNum) {
        if (openCandIdx >= 0) {
          if (candStarts[openCandIdx] + 4 <= codeLen) {
            candEnds[openCandIdx] = codeLen;
            count++;
          }
          openCandIdx = -1;
        }
        continue;
      }

      if (curNum === prevValidNum) continue;
      prevValidNum = curNum;

      const curOff = curNum - textVaNum;
      if (openCandIdx >= 0) {
        if (candStarts[openCandIdx] + 4 <= curOff) {
          candEnds[openCandIdx] = curOff;
          count++;
        }
        openCandIdx = -1;
      }

      if (existingByFn && existingByFn.has(curS)) continue;

      candFnVas[count] = curS;
      candStarts[count] = curOff;
      openCandIdx = count;
    }

    if (sortedOk) {
      if (openCandIdx >= 0 && candStarts[openCandIdx] + 4 <= codeLen) {
        candEnds[openCandIdx] = codeLen;
        count++;
      }
      return { candFnVas, candStarts, candEnds, count };
    }
  }

  // General path: unsorted or object-shaped function descriptors
  const starts = [];
  let isSorted = true;
  let prevS = null;
  for (let i = 0; i < n; i++) {
    const f = functions[i];
    let s = null;
    let e = null;
    if (typeof f === 'bigint') {
      s = f;
    } else if (f && typeof f === 'object') {
      s = toBigIntSafe(f.start ?? f.va ?? f.addr ?? f.address);
      e = toBigIntSafe(f.end);
      if (e == null && f.size != null) {
        const sz = toBigIntSafe(f.size);
        if (s != null && sz != null && sz > 0n) e = s + sz;
      }
    }
    if (s == null || s < textVa || s >= textEnd) continue;
    if (prevS !== null && s < prevS) isSorted = false;
    prevS = s;
    starts.push({ s, e });
  }
  if (starts.length === 0) return emptyResult;
  if (!isSorted) {
    starts.sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : 0));
  }

  const m = starts.length;
  const candFnVas = new Array(m);
  const candStarts = new Uint32Array(m);
  const candEnds = new Uint32Array(m);
  let count = 0;
  let lastStart = -1n;

  for (let i = 0; i < m; i++) {
    const curS = starts[i].s;
    if (curS === lastStart) continue;
    lastStart = curS;
    if (existingByFn && existingByFn.has(curS)) continue;

    let curE = starts[i].e;
    if (curE == null || curE <= curS) {
      let nextS = textEnd;
      for (let j = i + 1; j < m; j++) {
        if (starts[j].s > curS) {
          nextS = starts[j].s;
          break;
        }
      }
      curE = nextS;
    }
    const fStart = Number(curS) - textVaNum;
    const fEnd = curE >= textEnd ? codeLen : Math.min(codeLen, Number(curE) - textVaNum);
    if (fStart >= 0 && fStart + 4 <= fEnd && (textVaNum + fEnd) <= textEndNum) {
      candFnVas[count] = curS;
      candStarts[count] = fStart;
      candEnds[count] = fEnd;
      count++;
    }
  }
  return { candFnVas, candStarts, candEnds, count };
}

function resolveWasmExports(opts) {
  const reqEngine = opts?.engine != null ? opts.engine : (opts?._engine != null ? opts._engine : null);
  const modeOpts = reqEngine != null ? { _engine: reqEngine } : null;
  if (getEngineMode(modeOpts) === 'js') {
    recordFallback('vtable_ref_scanner:wasm_disabled');
    return null;
  }
  if (opts?.wasmExports) {
    const ex = opts.wasmExports;
    if (
      ex.memory
      && typeof ex.hex_scan_arm64_vtable_refs === 'function'
      && typeof ex.hex_engine_scratch_alloc === 'function'
      && typeof ex.hex_engine_scratch_reset === 'function'
    ) {
      return ex;
    }
    recordFallback('vtable_ref_scanner:injected_exports_missing');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('vtable_ref_scanner:no_bulk_memory');
    return null;
  }
  try {
    const ex = getHexEngineExports(modeOpts);
    if (
      !ex
      || !ex.memory
      || typeof ex.hex_scan_arm64_vtable_refs !== 'function'
      || typeof ex.hex_engine_scratch_alloc !== 'function'
      || typeof ex.hex_engine_scratch_reset !== 'function'
    ) {
      recordFallback('vtable_ref_scanner:exports_missing');
      return null;
    }
    return ex;
  } catch {
    recordFallback('vtable_ref_scanner:init_error');
    return null;
  }
}

// Hoisted hit accumulator helpers (zero per-function closure allocation)
function recordClassHitSingle(state, cid) {
  if (state.firstCid < 0) {
    state.firstCid = cid;
  } else if (cid !== state.firstCid) {
    if (!state.hitCids) {
      state.hitCids = [state.firstCid, cid];
    } else if (!state.hitCids.includes(cid)) {
      state.hitCids.push(cid);
    }
  }
}

function recordClassHitEntry(state, entry) {
  if (typeof entry === 'number') {
    recordClassHitSingle(state, entry);
  } else {
    for (let k = 0; k < entry.length; k++) {
      recordClassHitSingle(state, entry[k]);
    }
  }
}

function scanSingleFunctionJs(
  u32Aligned,
  dv,
  textVaNum,
  fStart,
  fEnd,
  adrpPage,
  minVt,
  maxVt,
  bloom,
  vtableNumToClassIds,
  hitState,
) {
  let activeMask = 0;
  for (let o = fStart; o + 4 <= fEnd; o += 4) {
    const insn = u32Aligned ? u32Aligned[o >>> 2] : dv.getUint32(o, true);
    const pcVa = textVaNum + o;

    // ADRP Xd, #imm (bits [31,28..24] == 1001_0000 -> mask 0x9f000000 == 0x90000000)
    if (((insn & 0x9f000000) >>> 0) === 0x90000000) {
      const rd = insn & 31;
      if (rd < 31) {
        const immlo = (insn >>> 29) & 3;
        const immhi = (insn >>> 5) & 0x7ffff;
        let imm = (immhi << 2) | immlo;
        if (imm & 0x100000) imm -= 0x200000;
        adrpPage[rd] = (pcVa - (pcVa & 0xfff)) + imm * 4096;
        activeMask |= (1 << rd);
      }
      continue;
    }

    // ADR Xd, #imm (bits [31,28..24] == 0001_0000 -> mask 0x9f000000 == 0x10000000)
    if (((insn & 0x9f000000) >>> 0) === 0x10000000) {
      const rd = insn & 31;
      if (rd < 31) {
        const immlo = (insn >>> 29) & 3;
        const immhi = (insn >>> 5) & 0x7ffff;
        let imm = (immhi << 2) | immlo;
        if (imm & 0x100000) imm -= 0x200000;
        const target = pcVa + imm;
        if (target >= minVt && target <= maxVt) {
          const page = Math.floor(target / 4096);
          const h = (page ^ (page >>> 14)) & BLOOM_MASK;
          if ((bloom[h >>> 5] & (1 << (h & 31))) !== 0) {
            const hit = vtableNumToClassIds.get(target);
            if (hit !== undefined) recordClassHitEntry(hitState, hit);
          }
        }
        activeMask &= ~(1 << rd);
      }
      continue;
    }

    if (activeMask === 0) continue;

    // ADD Xd, Xn, #imm12{, LSL #12} (bits [31..23] == 1001_0001_0 -> mask 0xff800000 == 0x91000000)
    if (((insn & 0xff800000) >>> 0) === 0x91000000) {
      const rd = insn & 31;
      const rn = (insn >>> 5) & 31;
      if (rn < 31 && (activeMask & (1 << rn)) !== 0) {
        const sh = (insn >>> 22) & 1;
        const imm12 = ((insn >>> 10) & 0xfff) << (sh ? 12 : 0);
        const target = adrpPage[rn] + imm12;
        if (target >= minVt && target <= maxVt) {
          const page = Math.floor(target / 4096);
          const h = (page ^ (page >>> 14)) & BLOOM_MASK;
          if ((bloom[h >>> 5] & (1 << (h & 31))) !== 0) {
            const hit = vtableNumToClassIds.get(target);
            if (hit !== undefined) recordClassHitEntry(hitState, hit);
          }
        }
      }
      if (rd < 31) activeMask &= ~(1 << rd);
      continue;
    }

    // Invalidate caller-saved registers (X0-X18) on BL / B / BLR / BR
    const op6 = (insn & 0xfc000000) >>> 0;
    const brMask = (insn & 0xfffffc1f) >>> 0;
    if (op6 === 0x94000000 || op6 === 0x14000000 || brMask === 0xd63f0000 || brMask === 0xd61f0000) {
      activeMask &= ~0x7ffff;
      continue;
    }
    // Clear both destinations for LDP (load pair)
    if (((insn & 0x3e400000) >>> 0) === 0x28400000) {
      const rt = insn & 31;
      const rt2 = (insn >>> 10) & 31;
      if (rt < 31) activeMask &= ~(1 << rt);
      if (rt2 < 31) activeMask &= ~(1 << rt2);
      continue;
    }
    // Clear rd for common GPR writes
    if (
      (insn & 0x1f000000) === 0x18000000
      || (insn & 0x3f000000) === 0x39000000
      || ((insn & 0x3f400000) >>> 0) === 0x38400000
      || (insn & 0x7f000000) === 0x52000000
      || (insn & 0x7f000000) === 0x2a000000
      || ((insn & 0x1f800000) >>> 0) === 0x11000000
      || ((insn & 0x1f000000) >>> 0) === 0x0b000000
      || ((insn & 0x1fe00000) >>> 0) === 0x1a800000
    ) {
      const rd = insn & 31;
      if (rd < 31) activeMask &= ~(1 << rd);
    }
  }
}

/**
 * Resolve non-virtual C++ constructors/destructors and direct vtable-referencing functions.
 *
 * @param {object} opts
 * @returns {{
 *   addedByFunction: Map<bigint, { fnVa: bigint, primaryOwner: string|null, primaryRttiVa: bigint|null, slotIndex: null, isShared: boolean, sharedOwners: string[], isVtableRef: true }>,
 *   stats: { scannedFunctions: number, resolvedUnique: number, resolvedShared: number, elapsedMs: number }
 * }}
 */
/** @param {any} opts */
export function resolveVtableRefOwners(opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const empty = () => ({
    addedByFunction: new Map(),
    stats: {
      scannedFunctions: 0,
      resolvedUnique: 0,
      resolvedShared: 0,
      elapsedMs: 0,
    },
  });

  if (!opts || typeof opts !== 'object') return empty();
  const arch = String(opts.arch || 'arm64').toLowerCase();
  if (arch !== 'arm64' && arch !== 'arm64e' && arch !== 'aarch64') return empty();

  const cxxRtti = opts.cxxRtti && typeof opts.cxxRtti === 'object' ? opts.cxxRtti : null;
  if (!cxxRtti || !Array.isArray(cxxRtti.classes) || cxxRtti.classes.length === 0) return empty();

  let codeBytes = opts.codeBytes instanceof Uint8Array ? opts.codeBytes : null;
  let textVa = toBigIntSafe(opts.textVa ?? opts.textLo);
  if (!codeBytes || textVa == null) {
    const sec = findTextSection(opts.image);
    if (!sec) return empty();
    if (!codeBytes) codeBytes = sec.bytes;
    if (textVa == null) textVa = sec.textVa;
  }
  if (!codeBytes || codeBytes.length < 4 || textVa == null) return empty();

  const codeLen = codeBytes.length;
  const textEnd = textVa + BigInt(codeLen);

  // Safe integer fast-path guard (ARM64 VAs fit in 48-bit < MAX_SAFE_INTEGER)
  if (textEnd > MAX_SAFE_BIGINT) return empty();

  const textVaNum = Number(textVa);
  const existingByFn = cxxRtti.byFunction instanceof Map ? cxxRtti.byFunction : null;

  // Collect & filter candidate function ranges in a single pass using 53-bit safe Number arithmetic
  const { candFnVas, candStarts, candEnds, count: scannedFunctions } =
    opts.autoWasm ? { candFnVas:null, candStarts:null, candEnds:null, count:opts.functions?.length || 0 } :
    collectCandidateRanges(opts.functions, textVa, textEnd, textVaNum, codeLen, existingByFn);
  if (scannedFunctions === 0) return empty();

  // Single-pass class registry & vtable VA lookup map (lazy classNameToId only when multi-class hit occurs)
  const classes = cxxRtti.classes;
  const numClasses = classes.length;
  const classRecords = new Array(numClasses);
  const vtableNumToClassIds = new Map();

  for (let i = 0; i < numClasses; i++) {
    const cls = classes[i];
    if (!cls || typeof cls !== 'object' || typeof cls.className !== 'string' || !cls.className) continue;
    classRecords[i] = cls;
    const vts = cls.vtableVas;
    if (!Array.isArray(vts)) continue;
    for (let j = 0; j < vts.length; j++) {
      const vt = vts[j];
      const vtNum = toSafeVaNumber(vt?.va ?? vt);
      if (vtNum < 0) continue;
      // Clang/Itanium ARM64 sets vptr to vtable's first slot (`vt.va`) via ADRP+ADD.
      const bucket = vtableNumToClassIds.get(vtNum);
      if (bucket === undefined) {
        vtableNumToClassIds.set(vtNum, i);
      } else if (typeof bucket === 'number') {
        if (bucket !== i) vtableNumToClassIds.set(vtNum, [bucket, i]);
      } else if (!bucket.includes(i)) {
        bucket.push(i);
      }
    }
  }

  if (vtableNumToClassIds.size === 0) return empty();
  if (opts.autoWasm) {
    const result = automaticReferences(opts,classRecords,vtableNumToClassIds,codeBytes,textVa,toBigIntSafe);
    // clock-ok: elapsed time for the inspector only, after WASM has returned all results.
    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    result.stats.elapsedMs = Number((t1-t0).toFixed(2));
    return result;
  }

  // Lazily build classNameToId and ancestor sets ONLY if a function references multiple vtable classes
  let classNameToId = null;
  const ensureClassNameToId = () => {
    if (classNameToId) return classNameToId;
    classNameToId = new Map();
    for (let i = 0; i < numClasses; i++) {
      const cls = classRecords[i];
      if (cls) classNameToId.set(cls.className, i);
    }
    return classNameToId;
  };

  const ancSetCache = new Array(numClasses);
  const getAncSet = (cid) => {
    const cached = ancSetCache[cid];
    if (cached !== undefined) return cached;
    const cls = classRecords[cid];
    const baseNames = cls && Array.isArray(cls.baseClassNames) ? cls.baseClassNames : null;
    if (!baseNames || baseNames.length === 0) {
      ancSetCache[cid] = null;
      return null;
    }
    const nameMap = ensureClassNameToId();
    const stack = [];
    for (let j = 0; j < baseNames.length; j++) {
      const bId = nameMap.get(baseNames[j]);
      if (bId !== undefined && bId !== cid) stack.push(bId);
    }
    if (stack.length === 0) {
      ancSetCache[cid] = null;
      return null;
    }
    const set = new Set();
    while (stack.length > 0 && set.size < 128) {
      const cur = stack.pop();
      if (set.has(cur)) continue;
      set.add(cur);
      const curCls = classRecords[cur];
      const nextNames = curCls && Array.isArray(curCls.baseClassNames) ? curCls.baseClassNames : null;
      if (nextNames) {
        for (let k = 0; k < nextNames.length; k++) {
          const nbId = nameMap.get(nextNames[k]);
          if (nbId !== undefined && nbId !== cur && !set.has(nbId)) stack.push(nbId);
        }
      }
    }
    ancSetCache[cid] = set;
    return set;
  };

  const addedByFunction = new Map();
  let resolvedUnique = 0;
  let resolvedShared = 0;

  const commitFunctionHits = (fnVa, firstCid, hitCids) => {
    if (firstCid < 0) return;
    if (!hitCids) {
      const cls = classRecords[firstCid];
      resolvedUnique++;
      addedByFunction.set(fnVa, {
        fnVa,
        primaryOwner: cls.className,
        primaryRttiVa: cls.rttiVa ?? null,
        slotIndex: null,
        isShared: false,
        sharedOwners: [],
        isVtableRef: true,
      });
      return;
    }

    // Multiple vtable classes referenced: check if one most-derived class inherits all others
    let bestDerived = -1;
    for (let a = 0; a < hitCids.length; a++) {
      const candId = hitCids[a];
      const anc = getAncSet(candId);
      if (!anc) continue;
      let coversAll = true;
      for (let b = 0; b < hitCids.length; b++) {
        if (a !== b && !anc.has(hitCids[b])) {
          coversAll = false;
          break;
        }
      }
      if (coversAll) {
        bestDerived = candId;
        break;
      }
    }

    if (bestDerived >= 0) {
      const cls = classRecords[bestDerived];
      resolvedUnique++;
      addedByFunction.set(fnVa, {
        fnVa,
        primaryOwner: cls.className,
        primaryRttiVa: cls.rttiVa ?? null,
        slotIndex: null,
        isShared: false,
        sharedOwners: [],
        isVtableRef: true,
      });
    } else {
      const names = [];
      for (let k = 0; k < hitCids.length; k++) names.push(classRecords[hitCids[k]].className);
      names.sort(compareLex);
      resolvedShared++;
      addedByFunction.set(fnVa, {
        fnVa,
        primaryOwner: null,
        primaryRttiVa: null,
        slotIndex: null,
        isShared: true,
        sharedOwners: names,
        isVtableRef: true,
      });
    }
  };

  const ex = resolveWasmExports(opts);
  const vtCount = vtableNumToClassIds.size;
  const vtBytes = vtCount * 8;
  const maxOutPairs = 16384;
  const outPairsBytes = maxOutPairs * 8; // 128 KiB
  const maxBatchFns = 16384;
  const maxFnRangeBytes = maxBatchFns * 8; // 128 KiB
  const maxCodeChunkBytes = (SCRATCH_BUDGET_BYTES - vtBytes - outPairsBytes - maxFnRangeBytes) & ~7;

  let wasmSucceeded = false;

  if (ex && maxCodeChunkBytes >= 65536) {
    try {
      // Build sorted vtable VA array as little-endian Uint32 pairs (zero BigInt allocations)
      const vtNums = new Float64Array(vtCount);
      let vi = 0;
      for (const vn of vtableNumToClassIds.keys()) vtNums[vi++] = vn;
      vtNums.sort();
      const sortedVtU32 = new Uint32Array(vtCount * 2);
      const vtIdxToClassIds = new Array(vtCount);
      for (let i = 0; i < vtCount; i++) {
        const vn = vtNums[i];
        sortedVtU32[i * 2] = vn >>> 0;
        sortedVtU32[i * 2 + 1] = Math.floor(vn / TWO_POW_32) >>> 0;
        vtIdxToClassIds[i] = vtableNumToClassIds.get(vn);
      }

      // Lazy JS fallback helpers only if a single gigantic function exceeds maxCodeChunkBytes
      let jsFallbackCtx = null;
      const getJsFallbackCtx = () => {
        if (jsFallbackCtx) return jsFallbackCtx;
        const u32Aligned = (codeBytes.byteOffset & 3) === 0
          ? new Uint32Array(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength >>> 2)
          : null;
        const dv = u32Aligned ? null : new DataView(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength);
        const bloom = new Uint32Array(BLOOM_WORDS);
        for (let i = 0; i < vtCount; i++) {
          const page = Math.floor(vtNums[i] / 4096);
          const h = (page ^ (page >>> 14)) & BLOOM_MASK;
          bloom[h >>> 5] |= (1 << (h & 31));
        }
        jsFallbackCtx = {
          u32Aligned,
          dv,
          adrpPage: new Float64Array(32),
          minVt: vtNums[0],
          maxVt: vtNums[vtCount - 1],
          bloom,
        };
        return jsFallbackCtx;
      };

      const hitState = { firstCid: -1, hitCids: null };
      let idx = 0;

      while (idx < scannedFunctions) {
        const batchStartByte = candStarts[idx];
        const firstEndByte = candEnds[idx];

        // Handle rare giant single function > maxCodeChunkBytes via JS fallback
        if (firstEndByte - batchStartByte > maxCodeChunkBytes) {
          const ctx = getJsFallbackCtx();
          hitState.firstCid = -1;
          hitState.hitCids = null;
          scanSingleFunctionJs(
            ctx.u32Aligned, ctx.dv, textVaNum,
            batchStartByte, firstEndByte,
            ctx.adrpPage, ctx.minVt, ctx.maxVt, ctx.bloom,
            vtableNumToClassIds, hitState,
          );
          commitFunctionHits(candFnVas[idx], hitState.firstCid, hitState.hitCids);
          idx++;
          continue;
        }

        // Pack contiguous functions fitting within maxCodeChunkBytes and maxBatchFns
        let batchEndIdx = idx + 1;
        let batchEndByte = firstEndByte;
        const maxEndIdx = Math.min(scannedFunctions, idx + maxBatchFns);
        while (batchEndIdx < maxEndIdx) {
          const nextEnd = candEnds[batchEndIdx];
          const candidateEnd = Math.max(batchEndByte, nextEnd);
          if (candidateEnd - batchStartByte > maxCodeChunkBytes) break;
          batchEndByte = candidateEnd;
          batchEndIdx++;
        }

        const batchFnCount = batchEndIdx - idx;
        const chunkLen = batchEndByte - batchStartByte;

        ex.hex_engine_scratch_reset();
        try {
          const vtPtr = ex.hex_engine_scratch_alloc(vtBytes) >>> 0;
          const fnPtr = ex.hex_engine_scratch_alloc(batchFnCount * 8) >>> 0;
          const outPtr = ex.hex_engine_scratch_alloc(outPairsBytes) >>> 0;
          const codePtr = ex.hex_engine_scratch_alloc(chunkLen) >>> 0;
          if (!vtPtr || !fnPtr || !outPtr || !codePtr) {
            throw new Error('vtable_ref_scanner:scratch_alloc_failed');
          }

          const memBuf = ex.memory.buffer;
          new Uint32Array(memBuf, vtPtr, vtCount * 2).set(sortedVtU32);
          const fnView = new Uint32Array(memBuf, fnPtr, batchFnCount * 2);
          for (let k = 0; k < batchFnCount; k++) {
            const ci = idx + k;
            fnView[k * 2] = candStarts[ci] - batchStartByte;
            fnView[k * 2 + 1] = candEnds[ci] - batchStartByte;
          }
          new Uint8Array(memBuf, codePtr, chunkLen).set(
            codeBytes.subarray(batchStartByte, batchEndByte),
          );

          const chunkTextVaNum = textVaNum + batchStartByte;
          const vaLo = chunkTextVaNum >>> 0;
          const vaHi = Math.floor(chunkTextVaNum / TWO_POW_32) >>> 0;

          const pairCount = ex.hex_scan_arm64_vtable_refs(
            codePtr,
            chunkLen,
            vaLo,
            vaHi,
            fnPtr,
            batchFnCount,
            vtPtr,
            vtCount,
            outPtr,
            maxOutPairs,
          ) >>> 0;

          if (pairCount === 0xffffffff) {
            // Rare output overflow: fall back to JS for this batch
            const ctx = getJsFallbackCtx();
            for (let k = 0; k < batchFnCount; k++) {
              hitState.firstCid = -1;
              hitState.hitCids = null;
              scanSingleFunctionJs(
                ctx.u32Aligned, ctx.dv, textVaNum,
                candStarts[idx + k], candEnds[idx + k],
                ctx.adrpPage, ctx.minVt, ctx.maxVt, ctx.bloom,
                vtableNumToClassIds, hitState,
              );
              commitFunctionHits(candFnVas[idx + k], hitState.firstCid, hitState.hitCids);
            }
          } else if (pairCount > 0) {
            const outView = new Uint32Array(ex.memory.buffer, outPtr, pairCount * 2);
            let curRelFn = outView[0];
            hitState.firstCid = -1;
            hitState.hitCids = null;
            for (let p = 0; p < pairCount; p++) {
              const relFn = outView[p * 2];
              const vtIdx = outView[p * 2 + 1];
              if (relFn !== curRelFn) {
                commitFunctionHits(candFnVas[idx + curRelFn], hitState.firstCid, hitState.hitCids);
                curRelFn = relFn;
                hitState.firstCid = -1;
                hitState.hitCids = null;
              }
              recordClassHitEntry(hitState, vtIdxToClassIds[vtIdx]);
            }
            commitFunctionHits(candFnVas[idx + curRelFn], hitState.firstCid, hitState.hitCids);
          }
        } finally {
          ex.hex_engine_scratch_reset();
        }

        idx = batchEndIdx;
      }

      recordWasmCall('vtable_ref_scanner');
      wasmSucceeded = true;
    } catch (err) {
      // Clear any partial results before clean JS fallback
      addedByFunction.clear();
      resolvedUnique = 0;
      resolvedShared = 0;
      recordFallback('vtable_ref_scanner:wasm_exception', err);
    }
  }

  if (!wasmSucceeded) {
    const u32Aligned = (codeBytes.byteOffset & 3) === 0
      ? new Uint32Array(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength >>> 2)
      : null;
    const dv = u32Aligned ? null : new DataView(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength);
    const adrpPage = new Float64Array(32);

    // Build 4 KiB-page Bloom filter + [minVt, maxVt] bounds
    const bloom = new Uint32Array(BLOOM_WORDS);
    let minVt = Infinity;
    let maxVt = -Infinity;
    for (const vn of vtableNumToClassIds.keys()) {
      if (vn < minVt) minVt = vn;
      if (vn > maxVt) maxVt = vn;
      const page = Math.floor(vn / 4096);
      const h = (page ^ (page >>> 14)) & BLOOM_MASK;
      bloom[h >>> 5] |= (1 << (h & 31));
    }

    const hitState = { firstCid: -1, hitCids: null };
    for (let i = 0; i < scannedFunctions; i++) {
      hitState.firstCid = -1;
      hitState.hitCids = null;
      scanSingleFunctionJs(
        u32Aligned, dv, textVaNum,
        candStarts[i], candEnds[i],
        adrpPage, minVt, maxVt, bloom,
        vtableNumToClassIds, hitState,
      );
      commitFunctionHits(candFnVas[i], hitState.firstCid, hitState.hitCids);
    }
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    addedByFunction,
    stats: {
      scannedFunctions,
      resolvedUnique,
      resolvedShared,
      elapsedMs: Number((t1 - t0).toFixed(2)),
    },
  };
}
