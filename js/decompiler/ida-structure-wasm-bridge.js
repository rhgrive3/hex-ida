// Phase 6: WASM bridge for `ida-structure.js` hot kernels.
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from '../core/hex-engine-bridge.js';

export const HEX_STRUCT_NEG_FORCE_FLOAT   = 1 << 0;
export const HEX_STRUCT_NEG_HAS_CUSTOM_CB = 1 << 1;

export const HEX_CFG_TERM_NONE = 0;
export const HEX_CFG_TERM_GOTO = 1;
export const HEX_CFG_TERM_IF   = 2;
export const HEX_CFG_TERM_END  = 3;

export const HEX_CFG_BLK_EMPTY_ITEMS      = 1 << 0;
export const HEX_CFG_BLK_COND_SIDE_EFFECT = 1 << 1;
export const HEX_CFG_BLK_THREADED_TO_GOTO = 1 << 2;
export const HEX_CFG_FLAG_THREAD_JUMPS    = 1 << 0;

const CMP_OP_STR = [null, '==', '!=', '<', '<=', '>', '>='];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWasmExports(opts = null, exportName = 'hex_struct_negate_cond') {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && getEngineMode() === 'js')) {
    recordFallback('ida_structure:wasm_disabled');
    return null;
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('ida_structure:wasm_unavailable');
    return null;
  }
  const ex = getHexEngineExports(opts);
  if (!ex || typeof ex[exportName] !== 'function' || !ex.memory) {
    recordFallback('ida_structure:wasm_unavailable');
    return null;
  }
  return ex;
}

export function findTopComparisonWasm(expr, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_find_top_cmp');
  if (!ex) return undefined;
  const s = String(expr ?? '');
  try {
    const bytes = textEncoder.encode(s);
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
    if (!ptr || !outPtr) {
      recordFallback('ida_structure:oom');
      return undefined;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const rc = ex.hex_struct_find_top_cmp(ptr, bytes.length >>> 0, outPtr);
    if (rc < 0) {
      recordFallback(`ida_structure:rc_${rc}`);
      return undefined;
    }
    recordWasmCall('ida_structure');
    if (rc === 0) return null;
    const dv = new DataView(ex.memory.buffer, outPtr, 8);
    const opOff = dv.getUint32(0, true);
    const opCode = dv.getUint8(5);
    const op = CMP_OP_STR[opCode] ?? null;
    if (!op) return null;
    // Only ASCII offsets match UTF-16 directly; if non-ASCII bytes precede opOff, decode prefix.
    const k = bytes.length === s.length
      ? opOff
      : textDecoder.decode(new Uint8Array(ex.memory.buffer, ptr, opOff)).length;
    return { k, op };
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function negateConditionWasm(cond, isFloat, customNegate = null, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_negate_cond');
  if (!ex) return null;
  const s = String(cond ?? '');
  try {
    // Pre-check JS custom `isFloat` predicate on identifiers in `cond` so custom float sets work 1:1.
    let forceFloat = false;
    if (typeof isFloat === 'function') {
      const re = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g;
      let m;
      while ((m = re.exec(s)) !== null) {
        if (isFloat(m[0])) {
          forceFloat = true;
          break;
        }
      }
    }
    const bytes = textEncoder.encode(s);
    const outCap = Math.max(bytes.length + 16, 128);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(Math.max(bytes.length, 1)) >>> 0;
    const outPtr = ex.hex_engine_scratch_alloc(outCap) >>> 0;
    const lenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!inPtr || !outPtr || !lenPtr) {
      recordFallback('ida_structure:oom');
      return null;
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const flags = (forceFloat ? HEX_STRUCT_NEG_FORCE_FLOAT : 0) |
                  (typeof customNegate === 'function' ? HEX_STRUCT_NEG_HAS_CUSTOM_CB : 0);
    const rc = ex.hex_struct_negate_cond(
      inPtr, bytes.length >>> 0,
      0, 0,
      flags >>> 0,
      outPtr, outCap >>> 0, lenPtr
    );
    if (rc < 0) {
      recordFallback(`ida_structure:rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_structure');
    if (rc === 0) return s;
    const outLen = new DataView(ex.memory.buffer, lenPtr, 4).getUint32(0, true);
    const outStr = textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
    if (rc !== 2 || typeof customNegate !== 'function') {
      return outStr;
    }
    var customInput = outStr;
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
  return customNegate(customInput);
}

export function analyseCfgWasm(blocks, entry, hasSideEffectCondFn, opts = null) {
  const ex = getWasmExports(opts, 'hex_struct_analyse_cfg');
  if (!ex || !Array.isArray(blocks) || blocks.length === 0) return null;
  const n = blocks.length;
  const sideEffects = hasSideEffectCondFn ? new Uint8Array(n) : null;
  if (sideEffects) {
    for (let i = 0; i < n; i++) {
      const term = blocks[i].term;
      if (term && term.t === 'if' && hasSideEffectCondFn(term.cond)) sideEffects[i] = 1;
    }
  }
  try {
    ex.hex_engine_scratch_reset();
    const blkPtr = ex.hex_engine_scratch_alloc(n * 12) >>> 0;
    const rpoPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const rpoIdxPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const idomPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const tinPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const toutPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
    const ioPtr = ex.hex_engine_scratch_alloc(44) >>> 0;
    if (!blkPtr || !rpoPtr || !rpoIdxPtr || !idomPtr || !tinPtr || !toutPtr || !ioPtr) {
      recordFallback('ida_structure:oom');
      return null;
    }
    const buf = ex.memory.buffer;
    const bdv = new DataView(buf, blkPtr, n * 12);
    for (let i = 0; i < n; i++) {
      const b = blocks[i];
      const base = i * 12;
      let tk = HEX_CFG_TERM_NONE;
      let s0 = -1;
      let s1 = -1;
      let fl = b.items.length === 0 ? HEX_CFG_BLK_EMPTY_ITEMS : 0;
      const term = b.term;
      if (term) {
        if (term.t === 'goto') {
          tk = HEX_CFG_TERM_GOTO;
          s0 = term.to;
        } else if (term.t === 'if') {
          tk = HEX_CFG_TERM_IF;
          s0 = term.a;
          s1 = term.b;
          if (sideEffects && sideEffects[i]) {
            fl |= HEX_CFG_BLK_COND_SIDE_EFFECT;
          }
        } else if (term.t === 'end') {
          tk = HEX_CFG_TERM_END;
        }
      }
      bdv.setInt32(base, s0, true);
      bdv.setInt32(base + 4, s1, true);
      bdv.setUint8(base + 8, tk);
      bdv.setUint8(base + 9, fl);
      bdv.setUint16(base + 10, 0, true);
    }
    const idv = new DataView(buf, ioPtr, 44);
    idv.setUint32(0, blkPtr, true);
    idv.setUint32(4, n >>> 0, true);
    idv.setInt32(8, entry | 0, true);
    idv.setUint32(12, HEX_CFG_FLAG_THREAD_JUMPS, true);
    idv.setUint32(16, rpoPtr, true);
    idv.setUint32(20, rpoIdxPtr, true);
    idv.setUint32(24, idomPtr, true);
    idv.setUint32(28, tinPtr, true);
    idv.setUint32(32, toutPtr, true);
    idv.setUint32(36, 0, true);
    idv.setUint32(40, 0, true);

    const rc = ex.hex_struct_analyse_cfg(ioPtr);
    if (rc !== 0) {
      recordFallback(`ida_structure:cfg_rc_${rc}`);
      return null;
    }
    recordWasmCall('ida_structure');

    const outBuf = ex.memory.buffer;
    const outIo = new DataView(outBuf, ioPtr, 44);
    const outEntry = outIo.getInt32(8, true);
    const rpoCount = outIo.getUint32(36, true);
    const reducible = outIo.getUint8(40) !== 0;

    // Apply threaded jumps back onto JS blocks (matching JS `threadJumps`)
    const outBdv = new DataView(outBuf, blkPtr, n * 12);
    for (let i = 0; i < n; i++) {
      const b = blocks[i];
      if (!b.term) continue;
      const base = i * 12;
      const s0 = outBdv.getInt32(base, true);
      const s1 = outBdv.getInt32(base + 4, true);
      const fl = outBdv.getUint8(base + 9);
      if (b.term.t === 'goto') {
        b.term.to = s0;
      } else if (b.term.t === 'if') {
        if (fl & HEX_CFG_BLK_THREADED_TO_GOTO) {
          b.term = { t: 'goto', to: s0 };
        } else {
          b.term.a = s0;
          b.term.b = s1;
        }
      }
    }

    // Copy typed arrays out of scratch memory before scratch_reset()
    const rpo = Array.from(new Int32Array(outBuf, rpoPtr, rpoCount));
    const index = new Int32Array(new Int32Array(outBuf, rpoIdxPtr, n));
    const idom = new Int32Array(new Int32Array(outBuf, idomPtr, n));
    const tin = new Int32Array(new Int32Array(outBuf, tinPtr, n));
    const tout = new Int32Array(new Int32Array(outBuf, toutPtr, n));

    const preds = new Array(n);
    const children = new Array(n);
    for (let i = 0; i < rpoCount; i++) {
      const id = rpo[i];
      preds[id] = [];
      children[id] = [];
    }
    for (let i = 0; i < rpoCount; i++) {
      const id = rpo[i];
      const t = blocks[id].term;
      if (t?.t === 'goto') preds[t.to].push(id);
      else if (t?.t === 'if') { preds[t.a].push(id); preds[t.b].push(id); }
      if (id !== outEntry) children[idom[id]].push(id);
    }
    const dominates = (a, b) => tin[a] <= tin[b] && tout[b] <= tout[a];
    const backEdge = (u, v) => index[v] <= index[u] && tin[v] <= tin[u] && tout[u] <= tout[v];
    return {
      entry: outEntry,
      graph: { rpo, index, preds, idom, children, dominates, reducible, backEdge },
    };
  } catch {
    recordFallback('ida_structure:wasm_exception');
    return null;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

// ============================================================================
// Phase 10: Full-Body `ida-structure.js` 1-Shot WASM Bridges
// ============================================================================
export const HEX_STD_SIMPLIFY_NEGATE = Symbol.for('hex.std_simplify_negate');

export function tagStdSimplifyNegate(fn) {
  if (typeof fn === 'function') fn[HEX_STD_SIMPLIFY_NEGATE] = true;
  return fn;
}

const IN_BLANK     = 1 << 0;
const IN_REMOVED   = 1 << 1;
const IN_HAS_LITS  = 1 << 2;
const IN_SYNTHETIC = 1 << 3;

const KIND_STMT     = 0;
const KIND_CTRL     = 1;
const KIND_LABEL    = 2;
const KIND_PRESERVE = 3;
const KIND_STR = ['stmt', 'ctrl', 'label', null];

const OF_PASSTHROUGH   = 1 << 0;
const OF_CLONE_ORIG    = 1 << 1;
const OF_MODIFIED_CODE = 1 << 2;
const OF_SYNTHETIC     = 1 << 3;
const OF_SYNTH_PROP    = 1 << 4;
const OF_CLEAR_CMT     = 1 << 5;
const OF_DROP_BLK_CMT  = 1 << 6;
const OF_SET_BLANK     = 1 << 7;

const FN_IS_VOID           = 1 << 0;
const FN_SKIP_FLATTEN_ELSE = 1 << 1;
const FN_USE_SIMPLIFY_NEG  = 1 << 2;

const SCRATCH_BUDGET = 1300000; // safe headroom inside 1.5 MiB g_scratch_arena

function kindToCode(kind) {
  if (kind === 'stmt') return KIND_STMT;
  if (kind === 'ctrl') return KIND_CTRL;
  if (kind === 'label') return KIND_LABEL;
  return KIND_PRESERVE;
}

function defaultMakeRecBridge(src, indent, code, lits = [], cmt = '', extra = {}) {
  return { src: src ?? null, indent, code, lits: [...lits], cmt, kind: 'stmt', blank: false, removed: false, ...extra };
}

function runStructFullWasm(exportName, recs, bodyIndent, opts = null) {
  const ex = getWasmExports(opts, exportName);
  if (!ex) return undefined;
  if (!Array.isArray(recs) || recs.length === 0) {
    recordWasmCall('ida_structure');
    recordWasmCall('ida_structure_full');
    return null;
  }
  const customNeg = typeof opts?.negate === 'function' ? opts.negate : null;
  let useSimplifyNeg = false;
  if (customNeg) {
    if (customNeg[HEX_STD_SIMPLIFY_NEGATE]) {
      useSimplifyNeg = true;
    } else {
      recordFallback('ida_structure_full:custom_negate');
      return undefined;
    }
  }

  const makeRec = typeof opts?.makeRec === 'function' ? opts.makeRec : defaultMakeRecBridge;
  const n = recs.length;

  try {
    // 1. Pack text_buf (code + cmt)
    const chunks = [];
    let textLen = 0;
    const packStr = (str) => {
      if (!str) return [0, 0];
      const b = textEncoder.encode(String(str));
      const off = textLen;
      chunks.push(b);
      textLen += b.length;
      return [off, b.length];
    };

    const meta = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = recs[i];
      if (!r) {
        meta[i] = [0, 0, 0, 0, 0, IN_REMOVED | (KIND_PRESERVE << 4)];
        continue;
      }
      const [cOff, cLen] = packStr(r.code ?? '');
      const [mOff, mLen] = r.cmt ? packStr(r.cmt) : [0, 0];
      if (mLen > 0xFFFF) {
        recordFallback('ida_structure_full:cmt_len');
        return undefined;
      }
      let flags = kindToCode(r.kind) << 4;
      if (r.blank) flags |= IN_BLANK;
      if (r.removed) flags |= IN_REMOVED;
      if (r.lits && r.lits.length > 0) flags |= IN_HAS_LITS;
      if (r.synthetic) flags |= IN_SYNTHETIC;
      const rawInd = r.indent ?? 0;
      if (!Number.isFinite(rawInd) || rawInd < 0 || rawInd > 240) {
        recordFallback('ida_structure_full:indent_limit');
        return undefined;
      }
      const ind = Math.floor(rawInd);
      meta[i] = [cOff, cLen, mOff, mLen, ind, flags];
    }

    // 2. Pack float_names_buf (NUL-separated)
    const floatSet = new Set();
    if (opts?.sig?.params instanceof Map) {
      for (const [k, v] of opts.sig.params) {
        if (v === 'float' || v === 'double') floatSet.add(k);
      }
    }
    if (opts?.floatNames) {
      for (const fn of opts.floatNames) floatSet.add(fn);
    }
    if (typeof opts?.isFloat === 'function') {
      const idRe = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g;
      for (let i = 0; i < n; i++) {
        const r = recs[i];
        if (!r || r.blank || r.removed || !r.code) continue;
        idRe.lastIndex = 0;
        let m;
        while ((m = idRe.exec(r.code)) !== null) {
          if (opts.isFloat(m[0])) floatSet.add(m[0]);
        }
      }
    }
    for (const fn of floatSet) {
      if (String(fn).includes('\0')) {
        recordFallback('ida_structure_full:embedded_nul');
        return undefined;
      }
    }
    const floatBytes = floatSet.size > 0
      ? textEncoder.encode([...floatSet].join('\0') + '\0')
      : new Uint8Array(0);

    // 3. Pack sig_params_buf (NUL-separated pairs "name\0type\0...")
    let sigBytes = new Uint8Array(0);
    if (opts?.sig?.params instanceof Map && opts.sig.params.size > 0) {
      const parts = [];
      for (const [k, v] of opts.sig.params) {
        const ks = String(k);
        const vs = String(v);
        if (ks.includes('\0') || vs.includes('\0')) {
          recordFallback('ida_structure_full:embedded_nul');
          return undefined;
        }
        parts.push(ks, vs);
      }
      sigBytes = textEncoder.encode(parts.join('\0') + '\0');
    }

    // 4. Compute scratch capacities safely within 1.5 MiB g_scratch_arena
    const inFixedBytes = textLen + n * 16 + floatBytes.length + sigBytes.length + 128;
    if (inFixedBytes >= SCRATCH_BUDGET - 16384) {
      recordFallback('ida_structure_full:scratch_input_limit');
      return undefined;
    }
    const avail = SCRATCH_BUDGET - inFixedBytes;
    const desiredRecCap = Math.max(n * 3 + 64, 512);
    const maxRecCap = Math.floor((avail * 0.45) / 20);
    const outRecCap = Math.min(desiredRecCap, maxRecCap);
    const outCodeCap = Math.min(Math.max(0, avail - outRecCap * 20 - 256), Math.max(textLen * 4 + 16384, 131072));
    if (outRecCap < n + 16 || outCodeCap < Math.max(textLen, 4096)) {
      recordFallback('ida_structure_full:scratch_out_limit');
      return undefined;
    }

    ex.hex_engine_scratch_reset();
    const textPtr = textLen > 0 ? (ex.hex_engine_scratch_alloc(textLen) >>> 0) : 0;
    const inRecsPtr = ex.hex_engine_scratch_alloc(n * 16) >>> 0;
    const floatPtr = floatBytes.length > 0 ? (ex.hex_engine_scratch_alloc(floatBytes.length) >>> 0) : 0;
    const sigPtr = sigBytes.length > 0 ? (ex.hex_engine_scratch_alloc(sigBytes.length) >>> 0) : 0;
    const outCodePtr = ex.hex_engine_scratch_alloc(outCodeCap) >>> 0;
    const outRecsPtr = ex.hex_engine_scratch_alloc(outRecCap * 20) >>> 0;
    const argsPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
    if ((textLen > 0 && !textPtr) || !inRecsPtr || (floatBytes.length > 0 && !floatPtr) || (sigBytes.length > 0 && !sigPtr) || !outCodePtr || !outRecsPtr || !argsPtr) {
      recordFallback('ida_structure_full:oom');
      return undefined;
    }

    const buf = ex.memory.buffer;
    if (textLen > 0) {
      const dst = new Uint8Array(buf, textPtr, textLen);
      let off = 0;
      for (let i = 0; i < chunks.length; i++) {
        dst.set(chunks[i], off);
        off += chunks[i].length;
      }
    }
    const rdv = new DataView(buf, inRecsPtr, n * 16);
    for (let i = 0; i < n; i++) {
      const [cOff, cLen, mOff, mLen, ind, flags] = meta[i];
      const base = i * 16;
      rdv.setUint32(base, cOff, true);
      rdv.setUint32(base + 4, cLen, true);
      rdv.setUint32(base + 8, mOff, true);
      rdv.setUint16(base + 12, mLen, true);
      rdv.setUint8(base + 14, ind);
      rdv.setUint8(base + 15, flags);
    }
    if (floatBytes.length > 0) new Uint8Array(buf, floatPtr, floatBytes.length).set(floatBytes);
    if (sigBytes.length > 0) new Uint8Array(buf, sigPtr, sigBytes.length).set(sigBytes);

    let fnFlags = 0;
    if (opts?.isVoid === true || opts?.sig?.ret === 'void') fnFlags |= FN_IS_VOID;
    if (opts?.skipFlattenElse) fnFlags |= FN_SKIP_FLATTEN_ELSE;
    if (useSimplifyNeg) fnFlags |= FN_USE_SIMPLIFY_NEG;

    const adv = new DataView(buf, argsPtr, 64);
    adv.setUint32(0, textPtr, true);
    adv.setUint32(4, textLen >>> 0, true);
    adv.setUint32(8, inRecsPtr, true);
    adv.setUint32(12, n >>> 0, true);
    adv.setUint32(16, floatPtr, true);
    adv.setUint32(20, floatBytes.length >>> 0, true);
    adv.setUint32(24, sigPtr, true);
    adv.setUint32(28, sigBytes.length >>> 0, true);
    adv.setUint32(32, (bodyIndent ?? 0) >>> 0, true);
    adv.setUint32(36, fnFlags >>> 0, true);
    adv.setUint32(40, outCodePtr, true);
    adv.setUint32(44, outCodeCap >>> 0, true);
    adv.setUint32(48, 0, true);
    adv.setUint32(52, outRecsPtr, true);
    adv.setUint32(56, outRecCap >>> 0, true);
    adv.setUint32(60, 0, true);

    const rc = ex[exportName](argsPtr);
    if (rc < 0) {
      recordFallback(`ida_structure_full:rc_${rc}`);
      return undefined;
    }
    recordWasmCall('ida_structure');
    recordWasmCall('ida_structure_full');
    if (rc === 0) return null;

    // Re-fetch memory buffer (VOLATILE_A may have called memory.grow)
    const outBuf = ex.memory.buffer;
    const outAdv = new DataView(outBuf, argsPtr, 64);
    const outRecCount = outAdv.getUint32(60, true);
    const outRdv = new DataView(outBuf, outRecsPtr, outRecCount * 20);
    const decoded = new Array(outRecCount);

    for (let i = 0; i < outRecCount; i++) {
      const base = i * 20;
      const origIdx = outRdv.getInt32(base, true);
      const litsIdx = outRdv.getInt32(base + 4, true);
      const codeOff = outRdv.getUint32(base + 8, true);
      const codeLen = outRdv.getUint32(base + 12, true);
      const indent = outRdv.getUint8(base + 16);
      const kindCode = outRdv.getUint8(base + 17);
      const flags = outRdv.getUint16(base + 18, true);
      const needsCode = (flags & OF_SYNTHETIC) || (flags & OF_MODIFIED_CODE);
      const code = (needsCode && codeLen > 0)
        ? textDecoder.decode(new Uint8Array(outBuf, outCodePtr + codeOff, codeLen))
        : '';
      decoded[i] = { origIdx, litsIdx, code, indent, kindCode, flags };
    }

    const out = new Array(outRecCount);
    for (let i = 0; i < outRecCount; i++) {
      const { origIdx, litsIdx, code, indent, kindCode, flags } = decoded[i];
      const orig = (origIdx >= 0 && origIdx < n) ? recs[origIdx] : null;
      const litsSrc = (litsIdx >= 0 && litsIdx < n) ? recs[litsIdx] : null;

      if (flags & OF_PASSTHROUGH) {
        out[i] = orig;
        continue;
      }
      if (flags & OF_SYNTHETIC) {
        const lits = litsSrc && litsSrc.lits ? [...litsSrc.lits] : [];
        const extra = {};
        const ks = KIND_STR[kindCode];
        if (ks) extra.kind = ks;
        if (flags & OF_SYNTH_PROP) extra.synthetic = true;
        if (flags & OF_SET_BLANK) extra.blank = true;
        let cmt = (flags & OF_CLEAR_CMT) ? '' : (orig?.cmt ?? '');
        if ((flags & OF_DROP_BLK_CMT) && typeof cmt === 'string' && cmt.startsWith('/*')) cmt = '';
        out[i] = makeRec(orig?.src ?? null, indent, code, lits, cmt, extra);
        continue;
      }
      const clone = orig ? { ...orig } : defaultMakeRecBridge(null, indent, '');
      clone.indent = indent;
      if (flags & OF_MODIFIED_CODE) {
        clone.code = code;
      }
      if (litsIdx >= 0 && litsSrc && litsSrc !== orig) {
        clone.lits = litsSrc.lits ? [...litsSrc.lits] : [];
      } else if (litsIdx < 0) {
        clone.lits = [];
      }
      if (flags & OF_CLEAR_CMT) {
        clone.cmt = '';
      } else if ((flags & OF_DROP_BLK_CMT) && typeof clone.cmt === 'string' && clone.cmt.startsWith('/*')) {
        clone.cmt = '';
      }
      if (flags & OF_SYNTH_PROP) clone.synthetic = true;
      if (flags & OF_SET_BLANK) clone.blank = true;
      const ks = KIND_STR[kindCode];
      if (ks && (!orig || orig.kind !== ks)) clone.kind = ks;
      out[i] = clone;
    }
    return out;
  } catch {
    recordFallback('ida_structure_full:wasm_exception');
    return undefined;
  } finally {
    try { ex.hex_engine_scratch_reset(); } catch {}
  }
}

export function structureStateMachineWasm(body, bodyIndent, helpers = null) {
  return runStructFullWasm('hex_struct_state_machine', body, bodyIndent, helpers);
}

export function structureLoopsWasm(recs, options = null) {
  return runStructFullWasm('hex_struct_loops', recs, 0, options);
}
