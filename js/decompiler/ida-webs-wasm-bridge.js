// Phase 11: 1-shot WASM bridge for full `ida-webs.js` (`splitWebs`).
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

const HEX_WEBS_IN_BLANK   = 1 << 0;
const HEX_WEBS_IN_REMOVED = 1 << 1;
const HEX_WEBS_IN_IS_DECL = 1 << 2;
const HEX_WEBS_IN_HAS_CMT = 1 << 3;

const HEX_WEBS_EF_CODE    = 1 << 0;
const HEX_WEBS_EF_REMOVED = 1 << 1;
const HEX_WEBS_EF_SET_CMT = 1 << 2;

const IN_REC_SIZE  = 12;
const EDIT_SIZE    = 16;
const ADDED_SIZE   = 16;
const NOENTRY_SIZE = 8;
const ARGS_SIZE    = 84;
const SCRATCH_BUDGET = 1_300_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts = null) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback('ida_webs_full:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_webs_full:wasm_unavailable');
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex.hex_webs_split !== 'function' || !ex.memory ||
      typeof ex.hex_engine_scratch_alloc !== 'function' ||
      typeof ex.hex_engine_scratch_reset !== 'function') {
    recordFallback('ida_webs_full:wasm_unavailable');
    return null;
  }
  return ex;
}

function encodeNulList(items) {
  if (!items || items.length === 0) return new Uint8Array(0);
  const chunks = [];
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const str = String(items[i]);
    if (str.includes('\0')) return null;
    const b = textEncoder.encode(str);
    chunks.push(b);
    total += b.length + 1;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
    out[off++] = 0;
  }
  return out;
}

/**
 * 1-shot WASM execution of `splitWebs`.
 * Returns:
 *   - `{ added, noEntry }` on success (after applying in-place edits to `recs`)
 *   - `null` on clean bail / empty / no tracked vars (zero mutations to `recs`)
 *   - `undefined` when WASM is disabled/unavailable/OOM/collision -> caller falls back to JS
 */
export function splitWebsWasm(recs, opts = null) {
  const ex = getWasmExports(opts);
  if (!ex) return undefined;
  if (!Array.isArray(recs) || recs.length === 0) return null;

  const { candidates, bodyIndent = 0, nameTaken = null, isDecl = null } = opts || {};
  const n = recs.length;

  // Encode all record codes into a single UTF-8 buffer
  const codeBytes = new Array(n);
  let textLen = 0;
  for (let i = 0; i < n; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed) {
      codeBytes[i] = null;
      continue;
    }
    const ind = r.indent ?? 0;
    if (ind < 0 || ind > 0xFFFF) {
      recordFallback('ida_webs_full:indent_range');
      return undefined;
    }
    const b = textEncoder.encode(String(r.code ?? ''));
    codeBytes[i] = b;
    textLen += b.length;
  }

  // Encode candidates & pre-checked taken names (k = 2..32 for each candidate)
  const candList = candidates ? [...candidates] : [];
  const candBytes = encodeNulList(candList);
  if (!candBytes) {
    recordFallback('ida_webs_full:embedded_nul');
    return undefined;
  }

  const takenList = [];
  if (typeof nameTaken === 'function') {
    for (let i = 0; i < candList.length; i++) {
      const base = candList[i];
      for (let k = 2; k <= 32; k++) {
        const nm = `${base}_${k}`;
        if (nameTaken(nm)) takenList.push(nm);
      }
    }
  }
  const takenBytes = encodeNulList(takenList);
  if (!takenBytes) {
    recordFallback('ida_webs_full:embedded_nul');
    return undefined;
  }

  const outEditsCap = Math.max(n + 32, 64);
  const outAddedCap = Math.max(n + 16, 64);
  const outNoEntryCap = Math.max(n + 16, 64);
  const fixedNeed = ARGS_SIZE + 16 + textLen + n * IN_REC_SIZE + candBytes.length + takenBytes.length +
                    outEditsCap * EDIT_SIZE + outAddedCap * ADDED_SIZE + outNoEntryCap * NOENTRY_SIZE + 512;
  if (fixedNeed >= SCRATCH_BUDGET) {
    recordFallback('ida_webs_full:scratch_cap');
    return undefined;
  }
  const outStrCap = Math.min(SCRATCH_BUDGET - fixedNeed, Math.max(textLen * 3 + 16384, 65536));

  const isDeclFlags = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = recs[i];
    if (r && !r.blank && !r.removed && (isDecl ? isDecl(r) : r.kind === 'decl')) {
      isDeclFlags[i] = 1;
    }
  }
  try {
    ex.hex_engine_scratch_reset();
    const argsPtr       = ex.hex_engine_scratch_alloc(ARGS_SIZE) >>> 0;
    const countsPtr     = ex.hex_engine_scratch_alloc(16) >>> 0;
    const textPtr       = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const inRecsPtr     = ex.hex_engine_scratch_alloc(n * IN_REC_SIZE) >>> 0;
    const candPtr       = candBytes.length > 0 ? (ex.hex_engine_scratch_alloc(candBytes.length) >>> 0) : 0;
    const takenPtr      = takenBytes.length > 0 ? (ex.hex_engine_scratch_alloc(takenBytes.length) >>> 0) : 0;
    const outEditsPtr   = ex.hex_engine_scratch_alloc(outEditsCap * EDIT_SIZE) >>> 0;
    const outAddedPtr   = ex.hex_engine_scratch_alloc(outAddedCap * ADDED_SIZE) >>> 0;
    const outNoEntryPtr = ex.hex_engine_scratch_alloc(outNoEntryCap * NOENTRY_SIZE) >>> 0;
    const outStrPtr     = ex.hex_engine_scratch_alloc(outStrCap) >>> 0;

    if (!argsPtr || !countsPtr || !inRecsPtr || !outEditsPtr || !outAddedPtr ||
        !outNoEntryPtr || !outStrPtr ||
        (textLen > 0 && !textPtr) ||
        (candBytes.length > 0 && !candPtr) ||
        (takenBytes.length > 0 && !takenPtr)) {
      recordFallback('ida_webs_full:scratch_oom');
      return undefined;
    }

    const memU8 = new Uint8Array(ex.memory.buffer);
    const dv = new DataView(ex.memory.buffer);

    let textOff = 0;
    for (let i = 0; i < n; i++) {
      const r = recs[i];
      const base = inRecsPtr + i * IN_REC_SIZE;
      let fl = 0;
      if (!r || r.blank) fl |= HEX_WEBS_IN_BLANK;
      if (!r || r.removed) fl |= HEX_WEBS_IN_REMOVED;
      if (r && !r.blank && !r.removed) {
        if (isDeclFlags[i]) fl |= HEX_WEBS_IN_IS_DECL;
        if (r.cmt) fl |= HEX_WEBS_IN_HAS_CMT;
      }
      const b = codeBytes[i];
      if (b && b.length > 0) {
        memU8.set(b, textPtr + textOff);
        dv.setUint32(base + 0, textOff, true);
        dv.setUint32(base + 4, b.length, true);
        textOff += b.length;
      } else {
        dv.setUint32(base + 0, 0, true);
        dv.setUint32(base + 4, 0, true);
      }
      dv.setUint16(base + 8, r ? ((r.indent ?? 0) & 0xFFFF) : 0, true);
      dv.setUint8(base + 10, fl);
      dv.setUint8(base + 11, 0);
    }

    if (candBytes.length > 0) memU8.set(candBytes, candPtr);
    if (takenBytes.length > 0) memU8.set(takenBytes, takenPtr);

    dv.setUint32(argsPtr + 0x00, textPtr, true);
    dv.setUint32(argsPtr + 0x04, textLen, true);
    dv.setUint32(argsPtr + 0x08, inRecsPtr, true);
    dv.setUint32(argsPtr + 0x0C, n, true);
    dv.setUint32(argsPtr + 0x10, candPtr, true);
    dv.setUint32(argsPtr + 0x14, candBytes.length, true);
    dv.setUint32(argsPtr + 0x18, takenPtr, true);
    dv.setUint32(argsPtr + 0x1C, takenBytes.length, true);
    dv.setUint32(argsPtr + 0x20, bodyIndent >>> 0, true);
    dv.setUint32(argsPtr + 0x24, outEditsPtr, true);
    dv.setUint32(argsPtr + 0x28, outEditsCap, true);
    dv.setUint32(argsPtr + 0x2C, outAddedPtr, true);
    dv.setUint32(argsPtr + 0x30, outAddedCap, true);
    dv.setUint32(argsPtr + 0x34, outNoEntryPtr, true);
    dv.setUint32(argsPtr + 0x38, outNoEntryCap, true);
    dv.setUint32(argsPtr + 0x3C, outStrPtr, true);
    dv.setUint32(argsPtr + 0x40, outStrCap, true);
    dv.setUint32(argsPtr + 0x44, countsPtr + 0, true);
    dv.setUint32(argsPtr + 0x48, countsPtr + 4, true);
    dv.setUint32(argsPtr + 0x4C, countsPtr + 8, true);
    dv.setUint32(argsPtr + 0x50, countsPtr + 12, true);

    const rc = ex.hex_webs_split(argsPtr);
    if (rc < 0) {
      recordFallback(`ida_webs_full:rc_${rc}`);
      return undefined;
    }

    if (rc === 0) {
      recordWasmCall('ida_webs');
      recordWasmCall('ida_webs_full');
      return null;
    }

    // Re-fetch memory buffer after WASM call (VOLATILE_A may have grown memory)
    const outU8 = new Uint8Array(ex.memory.buffer);
    const outDv = new DataView(ex.memory.buffer);
    const editCount    = outDv.getUint32(countsPtr + 0, true);
    const addedCount   = outDv.getUint32(countsPtr + 4, true);
    const noEntryCount = outDv.getUint32(countsPtr + 8, true);
    const outStrLen    = outDv.getUint32(countsPtr + 12, true);

    if (editCount > outEditsCap || addedCount > outAddedCap ||
        noEntryCount > outNoEntryCap || outStrLen > outStrCap) {
      recordFallback('ida_webs_full:bad_counts');
      return undefined;
    }

    const readOutStr = (off, len) => {
      if (len === 0) return '';
      return textDecoder.decode(outU8.subarray(outStrPtr + off, outStrPtr + off + len));
    };

    // Decode all WASM output buffers before invoking user callback `nameTaken`
    // so re-entrant WASM calls cannot clobber scratch memory.
    const added = new Array(addedCount);
    for (let i = 0; i < addedCount; i++) {
      const p = outAddedPtr + i * ADDED_SIZE;
      const base = readOutStr(outDv.getUint32(p + 0, true), outDv.getUint32(p + 4, true));
      const name = readOutStr(outDv.getUint32(p + 8, true), outDv.getUint32(p + 12, true));
      added[i] = { base, name };
    }

    const noEntry = new Set();
    for (let i = 0; i < noEntryCount; i++) {
      const p = outNoEntryPtr + i * NOENTRY_SIZE;
      noEntry.add(readOutStr(outDv.getUint32(p + 0, true), outDv.getUint32(p + 4, true)));
    }

    const decodedEdits = new Array(editCount);
    for (let i = 0; i < editCount; i++) {
      const p = outEditsPtr + i * EDIT_SIZE;
      const idx = outDv.getUint32(p + 0, true);
      const off = outDv.getUint32(p + 4, true);
      const len = outDv.getUint32(p + 8, true);
      const ef  = outDv.getUint8(p + 12);
      const text = (ef & (HEX_WEBS_EF_CODE | HEX_WEBS_EF_SET_CMT)) ? readOutStr(off, len) : '';
      decodedEdits[i] = { idx, ef, text };
    }

    if (typeof nameTaken === 'function') {
      for (let i = 0; i < addedCount; i++) {
        if (nameTaken(added[i].name)) {
          recordFallback('ida_webs_full:name_collision');
          return undefined;
        }
      }
    }

    recordWasmCall('ida_webs');
    recordWasmCall('ida_webs_full');

    // Apply in-place edits to `recs`
    for (let i = 0; i < editCount; i++) {
      const { idx, ef, text } = decodedEdits[i];
      const r = recs[idx];
      if (!r) continue;
      if (ef & HEX_WEBS_EF_CODE) r.code = text;
      if (ef & HEX_WEBS_EF_SET_CMT) r.cmt = text;
      if (ef & HEX_WEBS_EF_REMOVED) r.removed = true;
    }

    return { added, noEntry };
  } catch (_err) {
    recordFallback('ida_webs_full:wasm_throw');
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch { /* ignore */ }
  }
}
