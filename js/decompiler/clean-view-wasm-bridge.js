/**
 * Thin WASM marshaling bridge for Phase 2 Clean View + Apple/ObjC/Swift/ARC/Demangle passes.
 * INV-005 compliant: ZERO imports from js/targets/architecture/.
 */

import { recordBridgeFailure, resetScratchSafe } from '../core/wasm-scratch.js';
import { getWasmExports as sharedGetWasmExports } from './ida-stages-wasm-bridge.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';

export const HEX_CV_FLAG_HIDE_TYPEDEF_PRELUDE = 1 << 0;
export const HEX_CV_FLAG_ELIDE_DEAD_SPILLS    = 1 << 1;
export const HEX_CV_FLAG_FOLD_CALLEE_SAVED    = 1 << 2;
export const HEX_CV_FLAG_REFINE_APPLE_SWIFT   = 1 << 3;
export const HEX_CV_FLAG_COLLAPSE_DUP_ASM     = 1 << 4;
export const HEX_CV_FLAG_USES_LINE_OBJECTS    = 1 << 5;
export const HEX_CV_FLAG_APPLE_FOLD_ARC       = 1 << 6;
export const HEX_CV_FLAG_APPLE_REWRITE_OBJC   = 1 << 7;
export const HEX_CV_FLAG_APPLE_DEMANGLE       = 1 << 8;
export const HEX_CV_FLAG_APPLE_ANNOTATE_SWIFT = 1 << 9;
export const HEX_CV_FLAG_APPLE_LINE_BY_LINE   = 1 << 10;
export const HEX_CV_FLAG_APPLE_NO_SUMMARY     = 1 << 11;

const KIND_TO_CODE = { stmt: 1, decl: 2, comment: 3 };
const CODE_TO_KIND = ['stmt', 'stmt', 'decl', 'comment'];

const HEX_CV_IN_HAS_INDENT = 1 << 0;
const HEX_CV_OUT_MODIFIED = 1 << 0;
const HEX_CV_OUT_SYNTHETIC = 1 << 1;
const HEX_CV_OUT_ORIG_IDX_NEG1 = 1 << 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getLineText(item) {
  return typeof item === 'string' ? item : String(item?.text ?? '');
}

const getWasmExports = (opts = null) => sharedGetWasmExports('clean_view', 'hex_clean_view_run', opts);

export function isTypedefPreludeLineWasm(text, opts = null) {
  const ex = getWasmExports(opts);
  if (!ex || typeof ex.hex_clean_view_is_typedef_prelude !== 'function') return null;
  const raw = String(text ?? '');
  if (!raw.includes('typedef')) return false;
  const bytes = textEncoder.encode(raw);
  try {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(bytes.length + 1) >>> 0;
    if (!ptr) {
      recordFallback('clean_view:typedef_oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const res = ex.hex_clean_view_is_typedef_prelude(ptr, bytes.length);
    recordWasmCall('clean_view');
    return res !== 0;
  } catch (err) {
    recordBridgeFailure(ex, 'clean_view:wasm_exception', err);
    return null;
  } finally {
    resetScratchSafe(ex, 'clean_view');
  }
}

export function runCleanViewWasm(lines, flags, appleState = null, opts = null) {
  const ex = getWasmExports(opts);
  if (!ex) return null;
  if (!Array.isArray(lines) || lines.length === 0) return null;

  const len = lines.length;
  const usesLineObjects = (flags & HEX_CV_FLAG_USES_LINE_OBJECTS) !== 0;

  // Encode all line texts
  const encoded = new Array(len);
  let totalBytes = 0;
  for (let i = 0; i < len; i++) {
    const b = textEncoder.encode(getLineText(lines[i]));
    encoded[i] = b;
    totalBytes += b.length;
  }

  // Reserve output buffers bounded by the fixed 8 MiB shared scratch arena,
  // leaving headroom for input buffers and internal C++ analysis arrays.
  const SCRATCH_ARENA_BYTES = 8 * 1024 * 1024;
  const outLineCap = Math.max(len * 2 + 16, 64);
  const fixedScratchBytes = Math.max(totalBytes, 1) + len * 12 + outLineCap * 16 + 256;
  const internalHeadroom = Math.max(512 * 1024, totalBytes + len * 64);
  const maxOutTextCap = Math.max(32768, SCRATCH_ARENA_BYTES - fixedScratchBytes - internalHeadroom);
  const outTextCap = Math.min(maxOutTextCap, Math.max(totalBytes * 3 + 4096, 32768));

  try {
  ex.hex_engine_scratch_reset();
  const inTextPtr = ex.hex_engine_scratch_alloc(Math.max(totalBytes, 1)) >>> 0;
  const inLinesPtr = ex.hex_engine_scratch_alloc(len * 12) >>> 0;
  const outTextPtr = ex.hex_engine_scratch_alloc(outTextCap) >>> 0;
  const outLinesPtr = ex.hex_engine_scratch_alloc(outLineCap * 16) >>> 0;
  const statsPtr = ex.hex_engine_scratch_alloc(48) >>> 0;
  const ioPtr = ex.hex_engine_scratch_alloc(52) >>> 0;

  if (!inTextPtr || !inLinesPtr || !outTextPtr || !outLinesPtr || !statsPtr || !ioPtr) {
    recordFallback('clean_view:scratch_oom');
    return null;
  }

  const memU8 = new Uint8Array(ex.memory.buffer);
  const dv = new DataView(ex.memory.buffer);

  let off = 0;
  for (let i = 0; i < len; i++) {
    const b = encoded[i];
    if (b.length > 0) {
      memU8.set(b, inTextPtr + off);
    }
    const item = lines[i];
    const isObj = item !== null && typeof item === 'object';
    const hasIndent = isObj && typeof item.indent === 'number';
    const indent = hasIndent ? Math.max(-32768, Math.min(32767, item.indent | 0)) : 0;
    const kindCode = isObj && item.kind ? (KIND_TO_CODE[item.kind] || 0) : 0;
    const base = inLinesPtr + i * 12;
    dv.setUint32(base + 0, off, true);
    dv.setUint32(base + 4, b.length, true);
    dv.setInt16(base + 8, indent, true);
    dv.setUint8(base + 10, kindCode);
    dv.setUint8(base + 11, hasIndent ? HEX_CV_IN_HAS_INDENT : 0);
    off += b.length;
  }

  // Populate HexCleanViewIo (52B)
  dv.setUint32(ioPtr + 0, inTextPtr, true);
  dv.setUint32(ioPtr + 4, totalBytes, true);
  dv.setUint32(ioPtr + 8, inLinesPtr, true);
  dv.setUint32(ioPtr + 12, len, true);
  dv.setUint32(ioPtr + 16, outTextPtr, true);
  dv.setUint32(ioPtr + 20, outTextCap, true);
  dv.setUint32(ioPtr + 24, 0, true);
  dv.setUint32(ioPtr + 28, outLinesPtr, true);
  dv.setUint32(ioPtr + 32, outLineCap, true);
  dv.setUint32(ioPtr + 36, 0, true);
  dv.setUint32(ioPtr + 40, flags >>> 0, true);
  dv.setUint8(ioPtr + 44, appleState?.inBlockComment ? 1 : 0);
  dv.setUint8(ioPtr + 45, appleState?.prevLineBracelessCtrl ? 1 : 0);
  dv.setUint8(ioPtr + 46, appleState?.prevLineLabel ? 1 : 0);
  dv.setUint8(ioPtr + 47, 0);
  dv.setUint32(ioPtr + 48, statsPtr, true);

  const rc = ex.hex_clean_view_run(ioPtr);
  if (rc !== 0) {
    recordFallback(`clean_view:rc_${rc}`);
    return null;
  }

  // Re-fetch views in case memory grew
  const outU8 = new Uint8Array(ex.memory.buffer);
  const outDv = new DataView(ex.memory.buffer);

  const outCount = outDv.getUint32(ioPtr + 36, true);
  const outLines = new Array(outCount);

  for (let i = 0; i < outCount; i++) {
    const base = outLinesPtr + i * 16;
    const origIdx = outDv.getInt32(base + 0, true);
    const textOff = outDv.getUint32(base + 4, true);
    const textLen = outDv.getUint32(base + 8, true);
    const indent = outDv.getInt16(base + 12, true);
    const kindCode = outDv.getUint8(base + 14);
    const oflags = outDv.getUint8(base + 15);

    if ((oflags & (HEX_CV_OUT_MODIFIED | HEX_CV_OUT_SYNTHETIC)) === 0) {
      if (origIdx < 0 || origIdx >= len) {
        recordFallback('clean_view:invalid_orig_idx');
        return null;
      }
      outLines[i] = lines[origIdx];
      continue;
    }

    const text = textDecoder.decode(outU8.subarray(outTextPtr + textOff, outTextPtr + textOff + textLen));
    if (oflags & HEX_CV_OUT_SYNTHETIC) {
      if (usesLineObjects) {
        const obj = {
          kind: CODE_TO_KIND[kindCode] || 'stmt',
          indent,
          text,
          row: null,
          addr: null,
          note: null,
        };
        if (oflags & (HEX_CV_OUT_ORIG_IDX_NEG1 | HEX_CV_OUT_SYNTHETIC)) {
          obj._origIdx = -1;
        }
        outLines[i] = obj;
      } else {
        outLines[i] = text;
      }
    } else {
      if (origIdx < 0 || origIdx >= len) {
        recordFallback('clean_view:invalid_orig_idx');
        return null;
      }
      const orig = lines[origIdx];
      if (typeof orig === 'string') {
        outLines[i] = text;
      } else {
        let outObj = orig.text === text ? orig : { ...orig, text };
        // A display suffix is not proof of a merge. The duplicate formatter
        // appends it to an unchanged placeholder only when folding is enabled.
        const mulM = (flags & HEX_CV_FLAG_COLLAPSE_DUP_ASM) ? / \/\* ×(\d+) \*\/$/.exec(text) : null;
        if (mulM && orig.text !== text) {
          const baseText = text.slice(0, mulM.index);
          const baseTrimmed = baseText.trim();
          const count = Number(mulM[1]);
          if (count > 1 && orig.text === baseText && /^__asm\("semantic-v2[^"]*"\);$/.test(baseTrimmed)) {
            // Generated captions do not delimit a group. A second output
            // carrying the very same source index does.
            let nextOrigIdx = len;
            for (let ni = i + 1; ni < outCount; ni++) {
              const nBase = outLinesPtr + ni * 16;
              const nFlags = outDv.getUint8(nBase + 15);
              if (nFlags & HEX_CV_OUT_SYNTHETIC) continue;
              const nOrig = outDv.getInt32(nBase + 0, true);
              if (nOrig >= origIdx && nOrig < len) { nextOrigIdx = nOrig; break; }
            }
            const addrList = [];
            const addrSeen = new Set();
            const rowList = [];
            const rowSeen = new Set();
            const addAddr = (a) => {
              if (a === null || a === undefined || a === '') return;
              const k = String(a);
              if (!addrSeen.has(k)) { addrSeen.add(k); addrList.push(a); }
            };
            const addRow = (r) => {
              if (r === null || r === undefined) return;
              const k = String(r);
              if (!rowSeen.has(k)) { rowSeen.add(k); rowList.push(r); }
            };
            const matchedIdxs = [];
            for (let k = origIdx; k < nextOrigIdx && matchedIdxs.length < count; k++) {
              const it = lines[k];
              if (!it || typeof it !== 'object') continue;
              if (getLineText(it).trim() !== baseTrimmed) continue;
              matchedIdxs.push(k);
              if (Array.isArray(it.source?.addresses)) { for (const a of it.source.addresses) addAddr(a); }
              addAddr(it.addr);
              if (Array.isArray(it.source?.rows)) { for (const r of it.source.rows) addRow(r); }
              addRow(it.row);
            }
            if (matchedIdxs.length > 1) {
              // #9993: prior display passes may already have grouped the
              // origins. Local positions are only a fallback for labelled
              // lines without explicit positions, not a replacement for them.
              const positions = new Set();
              const addPosition = (p) => {
                if (Number.isInteger(p) && p >= 0) positions.add(p);
              };
              for (const k of matchedIdxs) {
                const line = lines[k];
                if (Array.isArray(line._origIdxs)) line._origIdxs.forEach(addPosition);
                addPosition(line._origIdx);
              }
              if (addrList.length || rowList.length) {
                const prevSrc = (outObj.source && typeof outObj.source === 'object') ? outObj.source : {};
                outObj = {
                  ...outObj,
                  _origIdxs: positions.size ? [...positions] : matchedIdxs,
                  source: { ...prevSrc, addresses: addrList, rows: rowList },
                };
              } else if (positions.size) {
                outObj = { ...outObj, _origIdxs: [...positions] };
              }
            }
          }
        }
        outLines[i] = outObj;
      }
    }
  }

  const stats = {
    typedefsHidden: outDv.getUint32(statsPtr + 0, true),
    deadSpillsElided: outDv.getUint32(statsPtr + 4, true),
    deadDeclsElided: outDv.getUint32(statsPtr + 8, true),
    calleeSavedSpillsFolded: outDv.getUint32(statsPtr + 12, true),
    objcStubsRewritten: outDv.getUint32(statsPtr + 16, true),
    objcDirectRewritten: outDv.getUint32(statsPtr + 20, true),
    arcOpsFolded: outDv.getUint32(statsPtr + 24, true),
    arcLinesRemoved: outDv.getUint32(statsPtr + 28, true),
    symbolsDemangled: outDv.getUint32(statsPtr + 32, true),
    duplicateAsmCollapsed: outDv.getUint32(statsPtr + 36, true),
    swiftAbiSignaturesAnnotated: outDv.getUint32(statsPtr + 40, true),
  };

  const state = {
    inBlockComment: outDv.getUint8(ioPtr + 44) !== 0,
    prevLineBracelessCtrl: outDv.getUint8(ioPtr + 45) !== 0,
    prevLineLabel: outDv.getUint8(ioPtr + 46) !== 0,
  };

  recordWasmCall('clean_view');
  return { lines: outLines, stats, state };
  } catch (err) {
    recordBridgeFailure(ex, 'clean_view:wasm_exception', err);
    return null;
  } finally {
    resetScratchSafe(ex, 'clean_view');
  }
}
