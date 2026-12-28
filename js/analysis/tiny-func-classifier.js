/**
 * General-purpose tiny/noise function classifier.
 *
 * Detects and categorizes tiny functions (<= 16 bytes by default) such as
 * empty returns, tail-jump thunks, simple getters/setters, and constant-return
 * stubs across ARM64, x86-64/x86, and generic size-based fallback.
 */

import { requireAutoBatch } from '../core/wasm-auto-batch.js';

export const TINY_FUNC_MAX_BYTES = 16;

const LABELS = Object.freeze({
  'ret-only': 'ret',
  thunk: 'thunk',
  getter: 'getter',
  setter: 'setter',
  'const-ret': 'const',
  tiny: 'tiny',
  'field-add': 'field += arg',
  'field-sub': 'field -= arg',
});

/**
 * @typedef {'ret-only' | 'thunk' | 'getter' | 'setter' | 'const-ret' | 'tiny' | 'field-add' | 'field-sub'} TinyFuncKind
 */

/**
 * @typedef {{ kind: TinyFuncKind, label: string, size: number }} TinyFuncClassification
 */

/**
 * @typedef {{
 *   total: number,
 *   retOnly: number,
 *   thunk: number,
 *   getter: number,
 *   setter: number,
 *   constRet: number,
 *   otherTiny: number,
 * }} TinyFuncCounts
 */

function nowMs() {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalize architecture name into a classifier family.
 * @param {string | null | undefined} arch
 * @returns {'arm64' | 'x86' | 'unknown'}
 */
function normalizeArch(arch) {
  if (arch == null || arch === '') return 'unknown';
  const norm = String(arch).trim().toLowerCase();
  if (norm === 'arm64' || norm === 'aarch64' || norm === 'arm64e') {
    return 'arm64';
  }
  if (
    norm === 'x86_64'
    || norm === 'x86-64'
    || norm === 'x64'
    || norm === 'x86'
    || norm === 'amd64'
    || norm === 'i386'
    || norm === 'ia32'
  ) {
    return 'x86';
  }
  return 'unknown';
}

function makeResult(kind, size) {
  return { kind, label: LABELS[kind], size };
}

// ---------------------------------------------------------------------------
// ARM64 bit-level helpers (all 32-bit bitwise ops normalized via `>>> 0`)
// ---------------------------------------------------------------------------

function readU32LE(u8, off) {
  return (
    u8[off]
    | (u8[off + 1] << 8)
    | (u8[off + 2] << 16)
    | (u8[off + 3] << 24)
  ) >>> 0;
}

function isArm64Ret(w) {
  w = w >>> 0;
  return (
    w === 0xd65f03c0
    || ((w & 0xfffffc1f) >>> 0) === 0xd65f0000
    || w === 0xd65f0bff
    || w === 0xd65f0fff
  );
}

function isArm64TailJump(w) {
  w = w >>> 0;
  if (((w & 0xfc000000) >>> 0) === 0x14000000) return true; // B <imm26>
  if (((w & 0xfffffc1f) >>> 0) === 0xd61f0000) return true; // BR <Xn>
  if (((w & 0xfffff81f) >>> 0) === 0xd61f081f) return true; // BRAAZ / BRABZ
  if (((w & 0xfffff800) >>> 0) === 0xd71f0800) return true; // BRAA / BRAB
  return false;
}

function isArm64Bti(w) {
  return (((w >>> 0) & 0xffffff3f) >>> 0) === 0xd503241f;
}

/**
 * Decode ARM64 immediate-offset load/store (unsigned scaled imm12 or unscaled imm9).
 * Returns null if `w` is not an immediate-offset load/store.
 */
function decodeArm64ImmMem(w) {
  w = w >>> 0;
  const isUnsignedOff = ((w & 0x3b000000) >>> 0) === 0x39000000;
  const isUnscaledOff = ((w & 0x3b200c00) >>> 0) === 0x38000000;
  if (!isUnsignedOff && !isUnscaledOff) return null;

  const size = (w >>> 30) & 3;
  const v = (w >>> 26) & 1;
  const opc = (w >>> 22) & 3;

  let isStore = false;
  if (v === 0) {
    if (opc === 0) {
      isStore = true;
    } else if (opc === 1) {
      isStore = false;
    } else if (opc === 2) {
      if (size === 3) return null;
      isStore = false;
    } else {
      if (size >= 2) return null;
      isStore = false;
    }
  } else {
    const scale = size | ((opc & 2) ? 4 : 0);
    if (scale > 4) return null;
    isStore = (opc & 1) === 0;
  }

  return {
    isStore,
    isFloat: v !== 0,
    rt: w & 31,
    rn: (w >>> 5) & 31,
  };
}

function isArm64ConstLoad(w, targetReg) {
  w = w >>> 0;
  const rd = w & 31;
  if (rd !== targetReg) return false;
  const op7 = (w & 0x7f800000) >>> 0;
  // MOVZ / MOVN (32-bit requires hw < 2)
  if ((op7 === 0x52800000 || op7 === 0x12800000) && (((w >>> 31) & 1) === 1 || ((w >>> 21) & 3) < 2)) return true;
  // ORR (immediate) with Rn == WZR/XZR (canonical `mov w0/x0, #bitmask`; 32-bit requires N == 0)
  if (op7 === 0x32000000 && (((w >>> 5) & 31) === 31) && (((w >>> 31) & 1) === 1 || ((w >>> 22) & 1) === 0)) return true;
  // ORR (shifted reg) `mov w0/x0, wzr/xzr`
  if (((w & 0x7fffffe0) >>> 0) === 0x2a1f03e0) return true;
  if (targetReg === 0) {
    // FMOV s0/d0, #imm
    if (((w & 0xffa01fff) >>> 0) === 0x1e201000) return true;
    // FMOV s0, wzr / FMOV d0, xzr / MOVI d0, #0
    if (w === 0x1e2703e0 || w === 0x9e6703e0 || w === 0x2f00e400) return true;
  }
  return false;
}

function isArm64Movk(w, targetReg) {
  w = w >>> 0;
  return (
    (w & 31) === targetReg
    && ((w & 0x7f800000) >>> 0) === 0x72800000
    && (((w >>> 31) & 1) === 1 || ((w >>> 21) & 3) < 2)
  );
}

/**
 * Classify an ARM64 tiny function directly from a byte buffer slice.
 * @param {Uint8Array} u8
 * @param {number} offset
 * @param {number} size
 * @returns {TinyFuncClassification}
 */
function classifyArm64(u8, offset, size) {
  if (size < 4 || (size & 3) !== 0) {
    return makeResult('tiny', size);
  }

  let insnCount = size >>> 2;
  let baseOff = offset;

  // Skip optional leading BTI landing pad when followed by additional instructions.
  if (insnCount >= 2 && isArm64Bti(readU32LE(u8, baseOff))) {
    baseOff += 4;
    insnCount -= 1;
  }

  const w0 = readU32LE(u8, baseOff);

  // 1. Empty return: single `ret` (4B, or `bti; ret`)
  if (insnCount === 1) {
    if (isArm64Ret(w0)) return makeResult('ret-only', size);
    if (isArm64TailJump(w0)) return makeResult('thunk', size);
    return makeResult('tiny', size);
  }

  const last = readU32LE(u8, baseOff + (insnCount - 1) * 4);

  // 2. Tail jump thunk: last instruction is B or BR
  if (isArm64TailJump(last)) {
    return makeResult('thunk', size);
  }

  // Remaining patterns terminate with `ret`
  if (!isArm64Ret(last)) {
    return makeResult('tiny', size);
  }

  // REG-BODY-ACTION (tests/tiny-func-classifier.test.mjs). Mirror auto_tiny.cpp
  // in explicit JS mode. A load and a store to different fields are not +=.
  if (insnCount === 4 && last === 0xd65f03c0 && ((w0 & 0xbfc003e0) >>> 0) === 0xb9400000 && (w0 & 0x003ffc00)) {
    const op = readU32LE(u8, baseOff + 4);
    const store = readU32LE(u8, baseOff + 8);
    const tmp = w0 & 31, dst = store & 31;
    if (tmp >= 8 && tmp <= 17 && dst >= 8 && dst <= 17 && (store & 0xffffffe0) === (w0 & 0xffbfffe0)) {
      const add = (w0 >>> 30 === 3 ? 0x8b000000 : 0x0b000000) + dst;
      const ordered = add + (1 << 16) + (tmp << 5);
      if (op === ordered || op === add + (tmp << 16) + (1 << 5)) return makeResult('field-add', size);
      if (op === ordered + 0x40000000) return makeResult('field-sub', size);
    }
  }

  // 3. 2-instruction `op; ret` patterns
  if (insnCount === 2) {
    const mem = decodeArm64ImmMem(w0);
    if (mem && mem.rn === 0) {
      if (!mem.isStore && mem.rt === 0) {
        return makeResult('getter', size);
      }
      if (mem.isStore) {
        return makeResult('setter', size);
      }
    }
    if (isArm64ConstLoad(w0, 0)) {
      return makeResult('const-ret', size);
    }
    return makeResult('tiny', size);
  }

  // 4. Multi-instruction constant return: `movz/movn r0, #imm; movk r0, ...; ret`
  if (isArm64ConstLoad(w0, 0)) {
    let allMovk = true;
    for (let i = 1; i < insnCount - 1; i++) {
      if (!isArm64Movk(readU32LE(u8, baseOff + i * 4), 0)) {
        allMovk = false;
        break;
      }
    }
    if (allMovk) return makeResult('const-ret', size);
  }

  // 5. 3-instruction pointer-chase getter or constant setter
  if (insnCount === 3) {
    const w1 = readU32LE(u8, baseOff + 4);
    const m0 = decodeArm64ImmMem(w0);
    const m1 = decodeArm64ImmMem(w1);
    if (m0 && !m0.isStore && !m0.isFloat && m0.rn === 0 && m0.rt !== 31 && m1 && !m1.isStore && m1.rn === m0.rt && m1.rt === 0) {
      return makeResult('getter', size);
    }
    if (m1 && m1.isStore && !m1.isFloat && m1.rn === 0 && isArm64ConstLoad(w0, m1.rt)) {
      return makeResult('setter', size);
    }
  }

  return makeResult('tiny', size);
}

// ---------------------------------------------------------------------------
// x86-64 / x86 byte-pattern helpers
// ---------------------------------------------------------------------------

/**
 * Classify an x86-64 / x86 tiny function directly from a byte buffer slice.
 * @param {Uint8Array} u8
 * @param {number} offset
 * @param {number} size
 * @returns {TinyFuncClassification}
 */
function classifyX86(u8, offset, size) {
  let start = offset;
  let end = offset + size;

  // Skip optional CET `endbr64` (f3 0f 1e fa) or `endbr32` (f3 0f 1e fb)
  if (
    end - start >= 5
    && u8[start] === 0xf3
    && u8[start + 1] === 0x0f
    && u8[start + 2] === 0x1e
    && (u8[start + 3] === 0xfa || u8[start + 3] === 0xfb)
  ) {
    start += 4;
  }

  const rawLen = end - start;
  if (rawLen <= 0) return makeResult('tiny', size);

  const b0 = u8[start];

  // Check exact un-trimmed thunk patterns before stripping trailing 0x90/0xcc padding,
  // because a jump's rel8/rel32/disp32 immediate may legitimately end in 0x90 or 0xcc.
  if (
    (rawLen === 2 && b0 === 0xeb)
    || (rawLen === 5 && b0 === 0xe9)
    || (rawLen === 6 && b0 === 0xff && u8[start + 1] === 0x25)
    || (rawLen === 7 && (b0 === 0x48 || b0 === 0xf2) && u8[start + 1] === 0xff && u8[start + 2] === 0x25)
  ) {
    return makeResult('thunk', size);
  }

  // Trim trailing single-byte padding (`nop` 0x90 or `int3` 0xcc) when preceded by code
  while (end - start > 1 && (u8[end - 1] === 0x90 || u8[end - 1] === 0xcc)) {
    end -= 1;
  }

  const len = end - start;
  if (len <= 0) return makeResult('tiny', size);

  // 1. Ret-only: `ret` (0xc3), `repz ret` (0xf3 0xc3), `ret imm16` (0xc2 xx xx)
  if (
    (len === 1 && b0 === 0xc3)
    || (len === 2 && b0 === 0xf3 && u8[start + 1] === 0xc3)
    || (len === 3 && b0 === 0xc2)
  ) {
    return makeResult('ret-only', size);
  }

  // 2. Ret-terminated patterns (`...; ret` or `...; repz ret`)
  // Try `len - 1` first so immediates/displacements ending in 0xf3 are not misparsed as `repz ret`.
  if (u8[end - 1] === 0xc3) {
    const kind = classifyX86RetBody(u8, start, len - 1)
      ?? (len >= 3 && u8[end - 2] === 0xf3 ? classifyX86RetBody(u8, start, len - 2) : null);
    return makeResult(kind ?? 'tiny', size);
  }

  // 3. Tail-jump thunks: jmp rel32 (0xe9), jmp rel8 (0xeb), jmp [rip+disp32] (0xff 0x25), jmp reg (0xff 0xe0..0xe7)
  if (
    (len === 5 && b0 === 0xe9)
    || (len === 2 && b0 === 0xeb)
    || (len === 6 && b0 === 0xff && u8[start + 1] === 0x25)
    || (len === 7 && (b0 === 0x48 || b0 === 0xf2) && u8[start + 1] === 0xff && u8[start + 2] === 0x25)
    || (len === 2 && b0 === 0xff && (u8[start + 1] & 0xf8) === 0xe0)
    || (len === 3 && b0 === 0x41 && u8[start + 1] === 0xff && (u8[start + 2] & 0xf8) === 0xe0)
    // Short prefix (e.g., `add rdi, imm`) followed by tail `jmp rel32` or `jmp [rip+disp32]`
    || (len > 5 && u8[end - 5] === 0xe9)
    || (len > 6 && u8[end - 6] === 0xff && u8[end - 5] === 0x25)
  ) {
    return makeResult('thunk', size);
  }

  return makeResult('tiny', size);
}

function classifyX86RetBody(u8, start, bodyLen) {
  if (bodyLen <= 0) return null;
  const b0 = u8[start];

  // 2a. Constant return stubs
  if (
    // xor eax, eax (31 c0 / 33 c0)
    (bodyLen === 2 && (b0 === 0x31 || b0 === 0x33) && u8[start + 1] === 0xc0)
    // xor rax, rax (48 31 c0 / 48 33 c0)
    || (bodyLen === 3 && b0 === 0x48 && (u8[start + 1] === 0x31 || u8[start + 1] === 0x33) && u8[start + 2] === 0xc0)
    // mov eax, imm32 (b8 xx xx xx xx)
    || (bodyLen === 5 && b0 === 0xb8)
    // mov al, imm8 (b0 xx)
    || (bodyLen === 2 && b0 === 0xb0)
    // mov rax, sign-ext imm32 (48 c7 c0 xx xx xx xx)
    || (bodyLen === 7 && b0 === 0x48 && u8[start + 1] === 0xc7 && u8[start + 2] === 0xc0)
    // mov rax, imm64 (48 b8 <8B>)
    || (bodyLen === 10 && b0 === 0x48 && u8[start + 1] === 0xb8)
    // push imm8; pop rax/eax (6a xx 58)
    || (bodyLen === 3 && b0 === 0x6a && u8[start + 2] === 0x58)
    // xorps xmm0, xmm0 (0f 57 c0)
    || (bodyLen === 3 && b0 === 0x0f && u8[start + 1] === 0x57 && u8[start + 2] === 0xc0)
    // pxor xmm0, xmm0 (66 0f ef c0)
    || (bodyLen === 4 && b0 === 0x66 && u8[start + 1] === 0x0f && u8[start + 2] === 0xef && u8[start + 3] === 0xc0)
  ) {
    return 'const-ret';
  }

  // 2b. Simple getter: mov eax/rax, [rdi/rcx (+ disp)]
  if (isX86SimpleGetterBody(u8, start, bodyLen)) {
    return 'getter';
  }

  // 2c. Simple setter: mov [rdi/rcx (+ disp)], esi/rsi/edx/rdx
  if (isX86SimpleSetterBody(u8, start, bodyLen)) {
    return 'setter';
  }

  return null;
}

function isX86SimpleGetterBody(u8, start, bodyLen) {
  let off = start;
  let rem = bodyLen;
  if (rem >= 3 && u8[off] === 0x48) {
    off += 1;
    rem -= 1;
  }
  if (rem < 2 || u8[off] !== 0x8b) return false;
  const modrm = u8[off + 1];
  // reg == 0 (eax/rax), rm == 7 (rdi, SysV) or rm == 1 (rcx, Win64)
  if ((modrm & 0x38) !== 0) return false;
  const rm = modrm & 0x07;
  if (rm !== 7 && rm !== 1) return false;
  const mod = (modrm >>> 6) & 3;
  if (mod === 0 && rem === 2) return true;
  if (mod === 1 && rem === 3) return true;
  if (mod === 2 && rem === 6) return true;
  return false;
}

function isX86SimpleSetterBody(u8, start, bodyLen) {
  let off = start;
  let rem = bodyLen;
  if (rem >= 3 && u8[off] === 0x48) {
    off += 1;
    rem -= 1;
  }
  if (rem < 2 || u8[off] !== 0x89) return false;
  const modrm = u8[off + 1];
  const reg = (modrm >>> 3) & 0x07;
  const rm = modrm & 0x07;
  // SysV: mov [rdi + disp], esi/rsi (rm=7, reg=6); Win64: mov [rcx + disp], edx/rdx (rm=1, reg=2)
  const validPair = (rm === 7 && reg === 6) || (rm === 1 && reg === 2);
  if (!validPair) return false;
  const mod = (modrm >>> 6) & 3;
  if (mod === 0 && rem === 2) return true;
  if (mod === 1 && rem === 3) return true;
  if (mod === 2 && rem === 6) return true;
  return false;
}

function classifyByFamily(u8, offset, size, archFamily) {
  if (!u8 || offset < 0 || offset + size > u8.length) {
    return makeResult('tiny', size);
  }
  if (archFamily === 'arm64') {
    return classifyArm64(u8, offset, size);
  }
  if (archFamily === 'x86') {
    return classifyX86(u8, offset, size);
  }
  return makeResult('tiny', size);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Classify a single tiny function.
 *
 * @param {{
 *   bytes?: Uint8Array | ArrayBufferView | ArrayBuffer | null,
 *   offset?: number,
 *   size: number | bigint,
 *   arch?: string,
 *   maxBytes?: number,
 *   autoWasm?: boolean,
 * }} [options]
 * @returns {TinyFuncClassification | null}
 */
export function classifyTinyFunction({
  bytes = null,
  offset = 0,
  size,
  arch = 'arm64',
  maxBytes = TINY_FUNC_MAX_BYTES,
  autoWasm = false,
} = {}) {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return null;
  }

  let fnSize;
  if (typeof size === 'bigint') {
    if (size <= 0n || size > BigInt(Math.trunc(maxBytes))) return null;
    fnSize = Number(size);
  } else if (typeof size === 'number' && Number.isFinite(size)) {
    if (size <= 0 || size > maxBytes || !Number.isInteger(size)) return null;
    fnSize = size;
  } else {
    return null;
  }

  const u8 = toU8(bytes);
  const off = typeof offset === 'number' && Number.isInteger(offset) ? offset : -1;
  if (autoWasm) {
    const result = classifyTinyFunctions({ functions:[{ addr:off, size:fnSize }], codeBytes:u8, arch, maxBytes, autoWasm });
    return result.byAddress.get(BigInt(off)) || null;
  }
  const archFamily = normalizeArch(arch);

  return classifyByFamily(u8, off, fnSize, archFamily);
}

/**
 * Extract `{ addr: bigint, size: number }` from a function descriptor entry.
 * Supports `{ addr, size }`, `{ address, size }`, `{ start, size }`, `{ va, size }`,
 * and `{ start, end }` / `{ addr, end }` shapes.
 *
 * @param {object} fn
 * @param {bigint | number | string | null} [fallbackAddr]
 * @returns {{ addr: bigint, size: number } | null}
 */
function extractFunctionBounds(fn, fallbackAddr = null) {
  if (!fn || typeof fn !== 'object') return null;

  const addr = toBigIntOrNull(fn.addr ?? fn.address ?? fn.start ?? fn.va ?? fallbackAddr);
  if (addr === null) return null;

  let size = fn.size;
  if (size == null) {
    const end = toBigIntOrNull(fn.end);
    if (end !== null && end > addr) {
      const diff = end - addr;
      if (diff > 0x7fffffffn) return null;
      size = Number(diff);
    }
  } else if (typeof size === 'bigint') {
    if (size <= 0n || size > 0x7fffffffn) return null;
    size = Number(size);
  }

  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || !Number.isInteger(size)) {
    return null;
  }

  return { addr, size };
}

// Descriptors and code may be far apart (e.g. sparse Mach-O ranges). Pass
// offsets first and copy only the spans selected by the native size check.
const TINY_KINDS = ['', 'ret-only', 'thunk', 'getter', 'setter', 'const-ret', 'tiny', 'field-add', 'field-sub'];
function batchTinyWasm(functions, code, base, arch, maxBytes, byAddress, counts) {
  if (typeof functions[Symbol.iterator] !== 'function') return;
  const name = String(arch ?? '');
  const planBytes = 40+4*Math.ceil(name.length/2);
  const plan = requireAutoBatch('auto_tiny.arch', 'hex_auto_tiny', planBytes,
    (scan, buffer, ptr) => {
      new Float64Array(buffer,ptr,1)[0] = maxBytes;
      const text = new Uint16Array(buffer,ptr+40,name.length);
      for (let i=0;i<name.length;++i) text[i] = name.charCodeAt(i);
      if (scan(ptr,planBytes,name.length,0,0,0n,2)) return null;
      return new Uint32Array(buffer,ptr,10).slice();
    });
  const [limit,batch] = plan;
  if (!limit) return;
  const input = new Uint32Array(16 + 6 * batch);
  const wide = new BigUint64Array(input.buffer);
  input.set(plan.subarray(2),8);
  const src = code?.buffer;
  const start = code?.byteOffset || 0, length = code?.byteLength || 0;
  const addresses = [];
  const flush = () => {
    const n = addresses.length;
    if (!n) return;
    const end = 16 + 6*n, data = 4*(end + 2*n);
    const bytes = data + 4*Math.ceil(n*limit/4);
    requireAutoBatch('auto_tiny', 'hex_auto_tiny', bytes, (scan, buffer, ptr) => {
      const view = new Uint32Array(buffer, ptr, end);
      view.set(input.subarray(0, end));
      if (scan(ptr, bytes, n, limit, length, base, 3) || view[7]>n) return null;
      // REG-TINY-SPANS. Only the native plan determines which bytes
      // to gather. Sparse descriptors need no full-code scratch mirror.
      if (view[7]) {
        const spans = new Uint32Array(buffer, ptr+4*end, 2*view[7]);
        const source = new Uint8Array(src, start, length);
        const dest = new Uint8Array(buffer, ptr+data, bytes-data);
        let used = 0;
        for (let i=0; i<spans.length; i+=2) {
          const off = spans[i], size = spans[i+1];
          if (!size || off+size>length || used+size>dest.length) return null;
          dest.set(source.subarray(off, off+size), used);
          used += size;
        }
      }
      if (scan(ptr, bytes, n, limit, length, base, 4) || view[7]>n) return null;
      input.set(view.subarray(0, 16 + 3*view[7]));
      return true;
    });
    for (let i=0; i<input[7]; ++i) {
      const p = 16 + i*3;
      byAddress.set(addresses[input[p]], makeResult(TINY_KINDS[input[p+2]], input[p+1]));
    }
    addresses.length = 0;
  };
  const push = (fn, key = null) => {
    if (!fn || typeof fn !== 'object') return;
    const addr = toBigIntOrNull(fn.addr ?? fn.address ?? fn.start ?? fn.va ?? key);
    const size = fn.size;
    const bound = size == null ? toBigIntOrNull(fn.end) :
      (typeof size === 'number' || typeof size === 'bigint' ? toBigIntOrNull(size) : null);
    if (addr == null || bound == null) return;
    const p = 16 + addresses.length * 6;
    wide[p/2] = addr;
    wide[p/2+1] = bound;
    input[p+4] = byAddress.has(addr) || (size != null && (bound < 0n || bound > 0xffffffffffffffffn))
      ? 2 : Number(size == null);
    addresses.push(addr);
    if (addresses.length === batch) flush();
  };
  if (functions instanceof Map) {
    for (const [addr, fn] of functions) push(fn, addr);
  } else {
    for (const fn of functions) push(fn);
  }
  flush();
  [counts.total, counts.retOnly, counts.thunk, counts.getter,
    counts.setter, counts.constRet, counts.otherTiny] = input;
}

/**
 * Batch-classify all tiny functions in a function collection.
 *
 * @param {{
 *   functions?: Iterable<object> | Map<bigint, object> | null,
 *   codeBytes?: Uint8Array | ArrayBufferView | ArrayBuffer | null,
 *   textVa?: bigint | number | string,
 *   arch?: string,
 *   maxBytes?: number,
 *   autoWasm?: boolean,
 * }} [options]
 * @returns {{
 *   byAddress: Map<bigint, TinyFuncClassification>,
 *   counts: TinyFuncCounts,
 *   elapsedMs: number,
 * }}
 */
export function classifyTinyFunctions({
  functions = null,
  codeBytes = null,
  textVa = 0n,
  arch = 'arm64',
  maxBytes = TINY_FUNC_MAX_BYTES,
  autoWasm = false,
} = {}) {
  const t0 = nowMs();

  /** @type {Map<bigint, TinyFuncClassification>} */
  const byAddress = new Map();
  /** @type {TinyFuncCounts} */
  const counts = {
    total: 0,
    retOnly: 0,
    thunk: 0,
    getter: 0,
    setter: 0,
    constRet: 0,
    otherTiny: 0,
  };

  if (
    !functions
    || typeof maxBytes !== 'number'
    || !Number.isFinite(maxBytes)
    || maxBytes <= 0
  ) {
    return { byAddress, counts, elapsedMs: nowMs() - t0 };
  }

  const u8 = toU8(codeBytes);
  const u8LenBig = u8 ? BigInt(u8.length) : 0n;
  const baseVa = toBigIntOrNull(textVa) ?? 0n;
  if (autoWasm) {
    batchTinyWasm(functions, u8, baseVa, arch, maxBytes, byAddress, counts);
    return { byAddress, counts, elapsedMs: nowMs() - t0 };
  }
  const archFamily = normalizeArch(arch);

  const record = (addr, size) => {
    if (size <= 0 || size > maxBytes) return;
    if (byAddress.has(addr)) return;

    let off = -1;
    if (u8 !== null && addr >= baseVa) {
      const rel = addr - baseVa;
      if (rel + BigInt(size) <= u8LenBig) {
        off = Number(rel);
      }
    }

    const res = classifyByFamily(u8, off, size, archFamily);
    byAddress.set(addr, res);
    counts.total += 1;

    switch (res.kind) {
      case 'ret-only':
        counts.retOnly += 1;
        break;
      case 'thunk':
        counts.thunk += 1;
        break;
      case 'getter':
        counts.getter += 1;
        break;
      case 'setter':
        counts.setter += 1;
        break;
      case 'const-ret':
        counts.constRet += 1;
        break;
      default:
        counts.otherTiny += 1;
        break;
    }
  };

  if (functions instanceof Map) {
    for (const [key, fn] of functions.entries()) {
      const bounds = extractFunctionBounds(fn, key);
      if (bounds) record(bounds.addr, bounds.size);
    }
  } else if (Array.isArray(functions)) {
    for (let i = 0; i < functions.length; i++) {
      const bounds = extractFunctionBounds(functions[i]);
      if (bounds) record(bounds.addr, bounds.size);
    }
  } else if (typeof functions[Symbol.iterator] === 'function') {
    for (const fn of functions) {
      const bounds = extractFunctionBounds(fn);
      if (bounds) record(bounds.addr, bounds.size);
    }
  }

  return {
    byAddress,
    counts,
    elapsedMs: nowMs() - t0,
  };
}
