// Phase 7: WASM bridge for `ida-expr.js` hot kernels (parseType, literalType, tokenize).
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

export const HEX_EXPR_ERR_PARSE = -3;
export const HEX_EXPR_PARSE_ERROR_SENTINEL = Symbol('hex_expr_parse_error');

const TYPE_UNKNOWN = 0;
const TYPE_INT     = 1;
const TYPE_FLOAT   = 2;
const TYPE_PTR     = 3;
const TYPE_OTHER   = 4;
const TF_SIGNED    = 1 << 0;
const TF_PTR_FN    = 1 << 1;

const TOK_KIND_STR = ['num', 'fnum', 'str', 'id', 'op'];

const FROZEN_F32 = Object.freeze({ k: 'float', w: 32 });
const FROZEN_F64 = Object.freeze({ k: 'float', w: 64 });
const FROZEN_PTR_FN = Object.freeze({ k: 'ptr', to: 'fn' });
const FROZEN_LIT = [
  Object.freeze({ k: 'unknown' }),
  Object.freeze({ k: 'int', w: 32, s: true }),
  Object.freeze({ k: 'int', w: 32, s: false }),
  Object.freeze({ k: 'int', w: 64, s: true }),
  Object.freeze({ k: 'int', w: 64, s: false }),
];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts = null, exportName = 'hex_expr_tokenize') {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback('ida_expr:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_expr:wasm_unavailable');
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[exportName] !== 'function' || !ex.memory) {
    recordFallback('ida_expr:wasm_unavailable');
    return null;
  }
  return ex;
}

export function parseTypeWasm(text, opts = null) {
  const ex = getWasmExports(opts, 'hex_expr_parse_type');
  if (!ex) return null;
  const s = String(text ?? '');
  if (/[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/.test(s)) {
    recordFallback('ida_expr:unicode_ws');
    return null;
  }
  try {
    const bytes = textEncoder.encode(s);
    const outCap = Math.max(bytes.length, 1);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const metaPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
    if (!inPtr || !outPtr || !metaPtr) {
      recordFallback('ida_expr:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const rc = ex.hex_expr_parse_type(inPtr, bytes.length >>> 0, outPtr, outCap >>> 0, metaPtr);
    if (rc < 0) {
      recordFallback(`ida_expr:parse_type_rc_${rc}`);
      return null;
    }
    const buf = ex.memory.buffer;
    const dv = new DataView(buf, metaPtr, 8);
    const kind = dv.getUint8(0);
    const width = dv.getUint8(1);
    const flags = dv.getUint8(2);
    const strLen = dv.getUint32(4, true);
    if (strLen > outCap) {
      recordFallback('ida_expr:parse_type_bad_len');
      return null;
    }
    let res;
    if (kind === TYPE_INT) {
      res = Object.freeze({ k: 'int', w: width, s: (flags & TF_SIGNED) !== 0 });
    } else if (kind === TYPE_FLOAT) {
      res = width === 32 ? FROZEN_F32 : FROZEN_F64;
    } else if (kind === TYPE_PTR) {
      if (flags & TF_PTR_FN) res = FROZEN_PTR_FN;
      else {
        const to = strLen > 0 ? textDecoder.decode(new Uint8Array(buf, outPtr, strLen)) : '';
        res = Object.freeze({ k: 'ptr', to });
      }
    } else if (kind === TYPE_OTHER) {
      const name = strLen > 0 ? textDecoder.decode(new Uint8Array(buf, outPtr, strLen)) : '';
      res = Object.freeze({ k: 'other', name });
    } else {
      res = FROZEN_LIT[0];
    }
    recordWasmCall('ida_expr');
    return res;
  } catch {
    recordFallback('ida_expr:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function literalTypeWasm(text, opts = null) {
  const ex = getWasmExports(opts, 'hex_expr_literal_type');
  if (!ex) return null;
  const s = String(text ?? '');
  if (/[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/.test(s)) {
    recordFallback('ida_expr:unicode_ws');
    return null;
  }
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    if (!inPtr) {
      recordFallback('ida_expr:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const code = ex.hex_expr_literal_type(inPtr, bytes.length >>> 0) >>> 0;
    recordWasmCall('ida_expr');
    return FROZEN_LIT[code] ?? FROZEN_LIT[0];
  } catch {
    recordFallback('ida_expr:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function tokenizeWasm(expr, opts = null) {
  const ex = getWasmExports(opts, 'hex_expr_tokenize');
  if (!ex) return null;
  const s = String(expr ?? '');
  if (s.length === 0) {
    recordWasmCall('ida_expr');
    return [];
  }
  try {
    const bytes = textEncoder.encode(s);
    const isAscii = bytes.length === s.length;
    const tokCap = bytes.length + 1;
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(bytes.length) >>> 0;
    const tokPtr = ex.hex_engine_scratch_alloc(tokCap * 12) >>> 0;
    if (!inPtr || !tokPtr) {
      recordFallback('ida_expr:oom');
      return null;
    }
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const rc = ex.hex_expr_tokenize(inPtr, bytes.length >>> 0, tokPtr, tokCap >>> 0);
    if (rc === HEX_EXPR_ERR_PARSE) {
      recordWasmCall('ida_expr');
      return HEX_EXPR_PARSE_ERROR_SENTINEL;
    }
    if (rc < 0) {
      recordFallback(`ida_expr:tok_rc_${rc}`);
      return null;
    }
    if (rc > tokCap) {
      recordFallback('ida_expr:tok_bad_count');
      return null;
    }
    const buf = ex.memory.buffer;
    const dv = new DataView(buf, tokPtr, rc * 12);
    const out = new Array(rc);
    for (let i = 0; i < rc; i++) {
      const base = i * 12;
      const off = dv.getUint32(base, true);
      const len = dv.getUint32(base + 4, true);
      const kind = dv.getUint32(base + 8, true);
      if (off > bytes.length || len > bytes.length - off || kind >= TOK_KIND_STR.length) {
        recordFallback('ida_expr:tok_bad_span');
        return null;
      }
      const v = isAscii
        ? s.slice(off, off + len)
        : textDecoder.decode(new Uint8Array(buf, inPtr + off, len));
      out[i] = { t: TOK_KIND_STR[kind], v };
    }
    recordWasmCall('ida_expr');
    return out;
  } catch {
    recordFallback('ida_expr:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

const REC_BLANK   = 1 << 0;
const REC_REMOVED = 1 << 1;
const REC_IS_DECL = 1 << 2;
const EDIT_SIG    = 1;
const EF_CODE     = 1 << 0;
const EF_REMOVED  = 1 << 1;
const EF_CMT_X2W  = 1 << 2;
const OPT_REEXECUTABLE = 1 << 0;

export function tidyExpressionsWasm({ recs, declRecs, params, ret, sigRec, globalTypes = null, reexecutable = false }, opts = null) {
  const ex = getWasmExports(opts, 'hex_expr_tidy_function');
  if (!ex) return null;
  if (!Array.isArray(recs)) {
    recordFallback('ida_expr_full:invalid_recs');
    return null;
  }
  const recCount = recs.length;
  if (recCount === 0) {
    recordWasmCall('ida_expr');
    recordWasmCall('ida_expr_full');
    return 0;
  }
  // Verify every declRec is present in recs (standard contract; fallback otherwise)
  const declSet = new Set(declRecs ?? []);
  let matchedDecls = 0;
  for (let i = 0; i < recCount; i++) {
    if (declSet.has(recs[i])) matchedDecls++;
  }
  if (matchedDecls !== declSet.size) {
    recordFallback('ida_expr_full:decl_mismatch');
    return null;
  }

  try {
    // Pack all strings into a single UTF-8 buffer
    const chunks = [];
    let totalBytes = 0;
    const packStr = (str) => {
      if (!str) return [0, 0];
      const b = textEncoder.encode(String(str));
      const off = totalBytes;
      chunks.push(b);
      totalBytes += b.length;
      return [off, b.length];
    };

    const [sigOff, sigLen] = packStr(sigRec?.code ?? '');
    const [retOff, retLen] = packStr(ret ?? 'void');

    const litChunks = [];
    let litTotalBytes = 0;
    const litSpans = [];
    const recMeta = new Array(recCount);
    for (let i = 0; i < recCount; i++) {
      const r = recs[i];
      const [cOff, cLen] = packStr(r.code ?? '');
      const [mOff, mLen] = r.cmt ? packStr(r.cmt) : [0, 0];
      if (mLen > 0xFFFF) {
        recordFallback('ida_expr_full:cmt_len');
        return null;
      }
      let flags = 0;
      if (r.blank) flags |= REC_BLANK;
      if (r.removed) flags |= REC_REMOVED;
      if (declSet.has(r)) flags |= REC_IS_DECL;
      let litStart = 0;
      let litCount = 0;
      if (Array.isArray(r.lits) && r.lits.length > 0) {
        litStart = litSpans.length;
        const cnt = Math.min(r.lits.length, 0xFFFF);
        for (let li = 0; li < cnt; li++) {
          const lb = textEncoder.encode(String(r.lits[li] ?? ''));
          litSpans.push([litTotalBytes, lb.length]);
          litChunks.push(lb);
          litTotalBytes += lb.length;
        }
        litCount = cnt;
      }
      recMeta[i] = [cOff, cLen, mOff, mLen, Math.max(0, Math.min(r.indent ?? 0, 255)), flags, litStart, litCount];
    }

    const paramEntries = params ? [...params.entries()] : [];
    const paramMeta = new Array(paramEntries.length);
    for (let i = 0; i < paramEntries.length; i++) {
      const [kOff, kLen] = packStr(paramEntries[i][0]);
      const [vOff, vLen] = packStr(paramEntries[i][1]);
      paramMeta[i] = [kOff, kLen, vOff, vLen];
    }

    const globalEntries = globalTypes ? [...globalTypes.entries()] : [];
    const globalMeta = new Array(globalEntries.length);
    for (let i = 0; i < globalEntries.length; i++) {
      const [kOff, kLen] = packStr(globalEntries[i][0]);
      const [vOff, vLen] = packStr(globalEntries[i][1]);
      globalMeta[i] = [kOff, kLen, vOff, vLen];
    }

    const outEditsCap = recCount + 2;
    const fixedScratch = totalBytes + litTotalBytes + litSpans.length * 8 + recCount * 24 +
                         paramMeta.length * 16 + globalMeta.length * 16 + outEditsCap * 16 + 256;
    const outCodeCap = Math.min(
      Math.max(8192, 1500 * 1024 - fixedScratch),
      Math.max(totalBytes * 2 + 4096, 8192),
    );

    ex.hex_engine_scratch_reset();
    const textPtr = totalBytes > 0 ? (ex.hex_engine_scratch_alloc(totalBytes) >>> 0) : 0;
    const litTextPtr = litTotalBytes > 0 ? (ex.hex_engine_scratch_alloc(litTotalBytes) >>> 0) : 0;
    const litsPtr = litSpans.length > 0 ? (ex.hex_engine_scratch_alloc(litSpans.length * 8) >>> 0) : 0;
    const recsPtr = ex.hex_engine_scratch_alloc(recCount * 24) >>> 0;
    const paramsPtr = paramMeta.length > 0 ? (ex.hex_engine_scratch_alloc(paramMeta.length * 16) >>> 0) : 0;
    const globalsPtr = globalMeta.length > 0 ? (ex.hex_engine_scratch_alloc(globalMeta.length * 16) >>> 0) : 0;
    const outCodePtr = ex.hex_engine_scratch_alloc(outCodeCap) >>> 0;
    const outEditsPtr = ex.hex_engine_scratch_alloc(outEditsCap * 16) >>> 0;
    const outCountPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    const argsPtr = ex.hex_engine_scratch_alloc(88) >>> 0;

    if ((totalBytes > 0 && !textPtr) || (litTotalBytes > 0 && !litTextPtr) ||
        (litSpans.length > 0 && !litsPtr) || !recsPtr ||
        (paramMeta.length > 0 && !paramsPtr) || (globalMeta.length > 0 && !globalsPtr) ||
        !outCodePtr || !outEditsPtr || !outCountPtr || !argsPtr) {
      recordFallback('ida_expr_full:oom');
      return null;
    }

    const mem = new Uint8Array(ex.memory.buffer);
    let wp = textPtr;
    for (let i = 0; i < chunks.length; i++) {
      mem.set(chunks[i], wp);
      wp += chunks[i].length;
    }
    if (litTotalBytes > 0) {
      let lwp = litTextPtr;
      for (let i = 0; i < litChunks.length; i++) {
        mem.set(litChunks[i], lwp);
        lwp += litChunks[i].length;
      }
    }
    if (litSpans.length > 0) {
      const ldv = new DataView(ex.memory.buffer, litsPtr, litSpans.length * 8);
      for (let i = 0; i < litSpans.length; i++) {
        const b = i * 8;
        ldv.setUint32(b, litSpans[i][0] >>> 0, true);
        ldv.setUint32(b + 4, litSpans[i][1] >>> 0, true);
      }
    }

    const rdv = new DataView(ex.memory.buffer, recsPtr, recCount * 24);
    for (let i = 0; i < recCount; i++) {
      const b = i * 24;
      const m = recMeta[i];
      rdv.setUint32(b, m[0], true);
      rdv.setUint32(b + 4, m[1], true);
      rdv.setUint32(b + 8, m[2], true);
      rdv.setUint16(b + 12, m[3], true);
      rdv.setUint8(b + 14, m[4]);
      rdv.setUint8(b + 15, m[5]);
      rdv.setUint32(b + 16, m[6] >>> 0, true);
      rdv.setUint16(b + 20, m[7] & 0xFFFF, true);
      rdv.setUint16(b + 22, 0, true);
    }

    if (paramMeta.length > 0) {
      const pdv = new DataView(ex.memory.buffer, paramsPtr, paramMeta.length * 16);
      for (let i = 0; i < paramMeta.length; i++) {
        const b = i * 16;
        const m = paramMeta[i];
        pdv.setUint32(b, m[0], true);
        pdv.setUint32(b + 4, m[1], true);
        pdv.setUint32(b + 8, m[2], true);
        pdv.setUint32(b + 12, m[3], true);
      }
    }

    if (globalMeta.length > 0) {
      const gdv = new DataView(ex.memory.buffer, globalsPtr, globalMeta.length * 16);
      for (let i = 0; i < globalMeta.length; i++) {
        const b = i * 16;
        const m = globalMeta[i];
        gdv.setUint32(b, m[0], true);
        gdv.setUint32(b + 4, m[1], true);
        gdv.setUint32(b + 8, m[2], true);
        gdv.setUint32(b + 12, m[3], true);
      }
    }

    const adv = new DataView(ex.memory.buffer, argsPtr, 88);
    adv.setUint32(0, textPtr, true);
    adv.setUint32(4, totalBytes >>> 0, true);
    adv.setUint32(8, sigOff >>> 0, true);
    adv.setUint32(12, sigLen >>> 0, true);
    adv.setUint32(16, retOff >>> 0, true);
    adv.setUint32(20, retLen >>> 0, true);
    adv.setUint32(24, recsPtr, true);
    adv.setUint32(28, recCount >>> 0, true);
    adv.setUint32(32, paramsPtr, true);
    adv.setUint32(36, paramMeta.length >>> 0, true);
    adv.setUint32(40, globalsPtr, true);
    adv.setUint32(44, globalMeta.length >>> 0, true);
    adv.setUint32(48, outCodePtr, true);
    adv.setUint32(52, outCodeCap >>> 0, true);
    adv.setUint32(56, outEditsPtr, true);
    adv.setUint32(60, outEditsCap >>> 0, true);
    adv.setUint32(64, outCountPtr, true);
    adv.setUint32(68, reexecutable ? OPT_REEXECUTABLE : 0, true);
    adv.setUint32(72, litTextPtr, true);
    adv.setUint32(76, litTotalBytes >>> 0, true);
    adv.setUint32(80, litsPtr, true);
    adv.setUint32(84, litSpans.length >>> 0, true);

    const rc = ex.hex_expr_tidy_function(argsPtr);
    if (rc < 0) {
      recordFallback(`ida_expr_full:rc_${rc}`);
      return null;
    }

    // Re-fetch memory.buffer after WASM call (VOLATILE_A may have grown linear memory!)
    const outBuf = ex.memory.buffer;
    const editCount = new DataView(outBuf, outCountPtr, 4).getUint32(0, true);
    if (editCount > outEditsCap) {
      recordFallback('ida_expr_full:bad_edit_count');
      return null;
    }
    const decoded = new Array(editCount);
    if (editCount > 0) {
      const edv = new DataView(outBuf, outEditsPtr, editCount * 16);
      for (let i = 0; i < editCount; i++) {
        const b = i * 16;
        const tidx = edv.getUint32(b, true);
        const off = edv.getUint32(b + 4, true);
        const len = edv.getUint32(b + 8, true);
        const tkind = edv.getUint8(b + 12);
        const eflags = edv.getUint8(b + 13);
        if ((eflags & EF_CODE) !== 0 && (off > outCodeCap || len > outCodeCap - off)) {
          recordFallback('ida_expr_full:bad_code_span');
          return null;
        }
        const codeStr = (eflags & EF_CODE) !== 0
          ? textDecoder.decode(new Uint8Array(outBuf, outCodePtr + off, len))
          : null;
        decoded[i] = { tidx, tkind, eflags, codeStr };
      }
      for (let i = 0; i < editCount; i++) {
        const { tidx, tkind, eflags, codeStr } = decoded[i];
        if (tkind === EDIT_SIG) {
          if (sigRec && codeStr !== null) sigRec.code = codeStr;
        } else if (tidx < recCount) {
          const r = recs[tidx];
          if (eflags & EF_REMOVED) r.removed = true;
          if (codeStr !== null) r.code = codeStr;
          if ((eflags & EF_CMT_X2W) && r.cmt) {
            r.cmt = r.cmt.replace('// x', '// w');
          }
        }
      }
    }
    recordWasmCall('ida_expr');
    recordWasmCall('ida_expr_full');
    return rc;
  } catch {
    recordFallback('ida_expr_full:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}
