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
    recordWasmCall('ida_expr');
    const buf = ex.memory.buffer;
    const dv = new DataView(buf, metaPtr, 8);
    const kind = dv.getUint8(0);
    const width = dv.getUint8(1);
    const flags = dv.getUint8(2);
    const strLen = dv.getUint32(4, true);
    if (kind === TYPE_INT) {
      return Object.freeze({ k: 'int', w: width, s: (flags & TF_SIGNED) !== 0 });
    }
    if (kind === TYPE_FLOAT) {
      return width === 32 ? FROZEN_F32 : FROZEN_F64;
    }
    if (kind === TYPE_PTR) {
      if (flags & TF_PTR_FN) return FROZEN_PTR_FN;
      const to = strLen > 0 ? textDecoder.decode(new Uint8Array(buf, outPtr, strLen)) : '';
      return Object.freeze({ k: 'ptr', to });
    }
    if (kind === TYPE_OTHER) {
      const name = strLen > 0 ? textDecoder.decode(new Uint8Array(buf, outPtr, strLen)) : '';
      return Object.freeze({ k: 'other', name });
    }
    return FROZEN_LIT[0];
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
    recordWasmCall('ida_expr');
    const buf = ex.memory.buffer;
    const dv = new DataView(buf, tokPtr, rc * 12);
    const out = new Array(rc);
    for (let i = 0; i < rc; i++) {
      const base = i * 12;
      const off = dv.getUint32(base, true);
      const len = dv.getUint32(base + 4, true);
      const kind = dv.getUint32(base + 8, true);
      const v = isAscii
        ? s.slice(off, off + len)
        : textDecoder.decode(new Uint8Array(buf, inPtr + off, len));
      out[i] = { t: TOK_KIND_STR[kind], v };
    }
    return out;
  } catch {
    recordFallback('ida_expr:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}
