/*
 * 実行してみる（エミュレータ / デバッガ）。
 *
 * 読むだけでは分からないことがあります。「この関数に 100 を渡したら何が返るのか」
 * 「この分岐はどちらへ行くのか」——それは動かしてみるのが早い。
 *
 * ここは ARM64 の命令を **このブラウザの中だけで** 1 命令ずつ実行する仕組みです。
 * 実機に接続するデバッガではありません（アプリを起動したりはしません）。
 * その代わり、危険なことは何も起きず、どこでも止められて、
 * レジスタもメモリも自由に覗けます。IDA でいうトレース実行に近いものです。
 *
 * できること:
 *   - 1 命令ずつ進む（ステップ実行）
 *   - ブレークポイントを置いて、そこまで一気に走らせる
 *   - レジスタ x0〜x30 / sp / pc / フラグ を見る・書き換える
 *   - メモリを読む（ファイルの中身がそのまま見える）・書き換える
 *   - 呼び出しの積み重なり（コールスタック）を見る
 *
 * できないこと（正直に）:
 *   - システムコール（svc）と、実機の OS が用意する値
 *   - 小数・SIMD 命令のほとんど
 *   - 外部ライブラリの中身（_malloc などは「それらしい値」を返す真似だけ）
 * 対応していない命令に出会ったら、黙って進まずにそこで止まります。
 */

import { parseOperands } from './arm64.js';
import { pick } from './i18n.js';

const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xFFFFFFFFn;
const PAGE = 4096;
const PAGE_BIG = 4096n;
const PAGE_MASK = ~4095n;
const TRACE_MAX = 4000;

function pageFloor(address) {
  return address >= 0n ? (address & PAGE_MASK) : (address / PAGE_BIG) * PAGE_BIG;
}

function inRanges(ranges, off) {
  if (!ranges) return false;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (off >= r.lo && off < r.hi) return true;
  }
  return false;
}

// Kind codes for REG_LUT: 0=gp, 1=sp, 2=wsp, 3=pc, 4=zr
const REG_LUT = Object.create(null);
for (let i = 0; i <= 30; i++) {
  REG_LUT['x' + i] = Object.freeze({ kind: 0, idx: i, mask32: false });
  REG_LUT['w' + i] = Object.freeze({ kind: 0, idx: i, mask32: true });
}
REG_LUT.fp = REG_LUT.x29;
REG_LUT.lr = REG_LUT.x30;
REG_LUT.sp = Object.freeze({ kind: 1, idx: -1, mask32: false });
REG_LUT.wsp = Object.freeze({ kind: 2, idx: -1, mask32: true });
REG_LUT.pc = Object.freeze({ kind: 3, idx: -1, mask32: false });
REG_LUT.xzr = Object.freeze({ kind: 4, idx: -1, mask32: false });
REG_LUT.wzr = Object.freeze({ kind: 4, idx: -1, mask32: true });

const PAUTH_HINT_IMMS = new Set([7n, 8n, 10n, 12n, 14n, 24n, 25n, 26n, 27n, 28n, 29n, 30n, 31n]);
const NOP_LIKE_MNEMONICS = new Set(['nop', 'hint', 'bti', 'dmb', 'dsb', 'isb', 'prfm']);
const PAUTH_UNSUPPORTED_RE = /^(?:(?:pac|aut)(?:ia|ib)(?:z|sp)?|ldraa|ldrab|xpaclri|retaa|retab)$/;
const B_COND_RE = /^b\.(\w+)$/;
const ARITH_OPS = Object.assign(Object.create(null), {
  add: (a, b) => a + b, adds: (a, b) => a + b,
  sub: (a, b) => a - b, subs: (a, b) => a - b,
  and: (a, b) => a & b, ands: (a, b) => a & b,
  orr: (a, b) => a | b, orn: (a, b) => a | ~b,
  eor: (a, b) => a ^ b, eon: (a, b) => a ^ ~b,
  bic: (a, b) => a & ~b, bics: (a, b) => a & ~b,
  mul: (a, b) => a * b,
  lsl: null, lsr: null, asr: null, ror: null,
  udiv: null, sdiv: null,
  smull: null, umull: null,
});
const EXTEND_MNEMONIC_BITS = Object.assign(Object.create(null), {
  sxtb: 8, sxth: 16, sxtw: 32, uxtb: 8, uxth: 16, uxtw: 32,
});
const CSEL_MNEMONICS = new Set(['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg']);
const MADDL_MNEMONICS = new Set(['smaddl', 'umaddl', 'smsubl', 'umsubl']);
const BITFIELD_4OP_MNEMONICS = new Set(['ubfx', 'sbfx', 'ubfiz', 'sbfiz', 'bfi', 'bfxil']);
const LOAD_MNEMONICS = new Set([
  'ldr', 'ldrb', 'ldrh', 'ldrsb', 'ldrsh', 'ldrsw',
  'ldur', 'ldurb', 'ldurh', 'ldursb', 'ldursh', 'ldursw',
  'ldp', 'ldnp', 'ldpsw',
  'ldxr', 'ldxrb', 'ldxrh', 'ldaxr', 'ldaxrb', 'ldaxrh',
  'ldar', 'ldarb', 'ldarh',
]);
const STORE_MNEMONICS = new Set([
  'str', 'strb', 'strh',
  'stur', 'sturb', 'sturh',
  'stp', 'stnp',
  'stxr', 'stxrb', 'stxrh', 'stlxr', 'stlxrb', 'stlxrh',
  'stlr', 'stlrb', 'stlrh',
]);

export const STACK_TOP = 0x0000700000000000n;

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? 'Emulator run cancelled' : String(reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}


async function awaitAbortable(operation, signal) {
  if (!signal) return operation;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      try { operation?.cancel?.(); } catch { /* consumer cancellation is authoritative */ }
      finish(reject, abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once:true });
    Promise.resolve(operation).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}
const STACK_SIZE = 1 << 20;
const HEAP_BASE = 0x0000600000000000n;
const HEAP_SIZE = 0x100000n;
const MAX_SYNTHETIC_HEAP_SIZE = 16n * 1024n * 1024n;

export class EmulatorFault extends Error {
  constructor(code, message, details = null) {
    super(message || code);
    this.name = 'EmulatorFault';
    this.code = code;
    this.details = details;
  }
}

// REG-EMU-ACCESS-START (tests/issue-8695-emu-fault-byte-address.mjs):
// LDR at 0x102924708 checks 0x10292470f first. Keep #8695's exact byte
// and page for inspection, but display the address used by the instruction.
function accessFault(error, addr, size, access) {
  if (error instanceof EmulatorFault && ['unmapped-memory', 'memory-read-failed', 'unresolved-fixup'].includes(error.code)) {
    const accessStart = BigInt(addr);
    const reason = error.code === 'unresolved-fixup' ? 'unresolved chained fixup'
      : error.code === 'memory-read-failed' ? 'backing read failed' : `unmapped ${access}`;
    return new EmulatorFault(error.code, `${reason} at 0x${accessStart.toString(16)}`,
      { ...error.details, accessStart, size: Number(size), access });
  }
  return error;
}

function normalizeMemorySize(size) {
  if (typeof size === 'bigint') {
    if (size < 1n || size > 1048576n) throw new EmulatorFault('invalid-memory-size', 'memory size must be an integer in 1..1048576', { size });
    return Number(size);
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > 1024 * 1024) throw new EmulatorFault('invalid-memory-size', 'memory size must be an integer in 1..1048576', { size });
  return size;
}

const REGISTER_EXTEND_WIDTH = {
  sxtb: 8, sxth: 16, sxtw: 32, sxtx: 64,
  uxtb: 8, uxth: 16, uxtw: 32, uxtx: 64,
};

function applyRegisterModifier(v, op) {
  const name = String(op.shift.op).toLowerCase();
  const amount = op.shift.amount == null ? null : Number(op.shift.amount);
  const extendWidth = Object.prototype.hasOwnProperty.call(REGISTER_EXTEND_WIDTH, name)
    ? REGISTER_EXTEND_WIDTH[name] : null;
  if (extendWidth != null) {
    const shift = amount == null ? 0 : amount;
    if (!Number.isSafeInteger(shift) || shift < 0 || shift > 4) {
      throw new EmulatorFault('illegal-shift-amount', `${name} requires an immediate shift in 0..4`, { operand: op, amount: op.shift.amount });
    }
    const masked = BigInt.asUintN(extendWidth, v);
    const extended = name[0] === 's' ? BigInt.asIntN(extendWidth, masked) : masked;
    return extended << BigInt(shift);
  }
  if (amount == null) return v;
  const width = op.bits === 32 ? 32 : 64;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > width) {
    throw new EmulatorFault('illegal-shift-amount', `register modifier ${name} requires an immediate shift in 0..${width}`, { operand: op, amount: op.shift.amount });
  }
  const s = BigInt(amount);
  if (name === 'lsl') return v << s;
  if (name === 'lsr') return v >> s;
  if (name === 'asr') return BigInt.asIntN(width, v) >> s;
  throw new EmulatorFault('unsupported-shift', `unsupported register modifier: ${name}`, { operand: op });
}

function isConditionalBranchMnemonic(mn) { return /^(b\.\w+|cbz|cbnz|tbz|tbnz)$/i.test(mn || ''); }

export class Emulator {
  constructor(io) {
    this.io = io || {};
    this.reset();
  }

  reset() {
    this.x = new Array(31).fill(0n);
    this.sp = STACK_TOP;
    this.pc = 0n;
    this.nzcv = { n: false, z: false, c: false, v: false };
    this.v = new Array(32).fill(0);
    this.vRaw = new Array(32).fill(null);
    this.vRawNumber = new Array(32).fill(undefined);
    this.exclusive = null;
    this.mem = new Map();
    this.loaded = new Map();
    this.loadedValid = new Map();
    this.imageMasks = new Map();
    this.syntheticPages = new Set();
    this.syntheticRanges = new Map();
    this.syntheticRangeGated = new Set();
    this.steps = 0;
    this._argumentOrigins = null;
    this._slotOrigins = null;
    this._callOrigins = null;
    // Call site -> the value a call out of the file returns there. Empty: 0.
    this.externalResults = new Map();
    this.faultBase = null;
    this.stopped = null;
    this.faultCode = null;
    this.faultDetails = null;
    this.stopCode = null;
    this.callStack = [];
    this.trace = [];
    this.traceTruncated = false;
    this.traceDropped = 0;
    this.heapBase = this.io.heapBase != null ? BigInt(this.io.heapBase) : HEAP_BASE;
    this.heapSize = this._heapConfig ? this._heapConfig.size : HEAP_SIZE;
    if (this._heapConfig) this.heapBase = this._heapConfig.base;
    this.heap = this.heapBase;
    this.heapAllocations = 0;
    this.log = [];
    this.breakpoints = new Set();
    this._runSignal = null;
    this._branchTraceEvent = null;
  }

  _normalizeReg(reg) {
    if (typeof reg !== 'string') throw new EmulatorFault('invalid-register', 'register selector must be a string', { register: reg });
    const name = reg.toLowerCase();
    if (name === 'fp') return 'x29';
    if (name === 'lr') return 'x30';
    return name;
  }

  get(reg) {
    if (typeof reg !== 'string') throw new EmulatorFault('invalid-register', 'register selector must be a string', { register: reg });
    const entry = REG_LUT[reg] || REG_LUT[reg.toLowerCase()];
    if (entry) {
      if (entry.kind === 0) return entry.mask32 ? (this.x[entry.idx] & MASK32) : this.x[entry.idx];
      if (entry.kind === 1) return this.sp;
      if (entry.kind === 2) return this.sp & MASK32;
      if (entry.kind === 3) return this.pc;
      return 0n;
    }
    const name = this._normalizeReg(reg);
    const m = /^([xw])(\d+)$/.exec(name);
    if (!m) throw new EmulatorFault('invalid-register', `unknown register: ${reg}`, { register: reg });
    const n = Number(m[2]);
    if (!Number.isInteger(n) || n < 0 || n > 30) throw new EmulatorFault('invalid-register', `unknown register: ${reg}`, { register: reg });
    const v = this.x[n];
    return m[1] === 'w' ? v & MASK32 : v;
  }

  set(reg, value) {
    if (typeof reg !== 'string') throw new EmulatorFault('invalid-register', 'register selector must be a string', { register: reg });
    const entry = REG_LUT[reg] || REG_LUT[reg.toLowerCase()];
    if (entry) {
      const v = BigInt.asUintN(64, BigInt(value));
      if (entry.kind === 0) {
        if (this._argumentOrigins) this._argumentOrigins[entry.idx] = null;
        this.x[entry.idx] = entry.mask32 ? (v & MASK32) : v;
        return;
      }
      if (entry.kind === 1) { this.sp = v; return; }
      if (entry.kind === 2) { this.sp = BigInt.asUintN(32, v); return; }
      if (entry.kind === 3) { this.pc = v; return; }
      return;
    }
    const name = this._normalizeReg(reg);
    const v = BigInt.asUintN(64, BigInt(value));
    const m = /^([xw])(\d+)$/.exec(name);
    if (!m) throw new EmulatorFault('invalid-register', `unknown register: ${reg}`, { register: reg });
    const n = Number(m[2]);
    if (!Number.isInteger(n) || n < 0 || n > 30) throw new EmulatorFault('invalid-register', `unknown register: ${reg}`, { register: reg });
    if (this._argumentOrigins) this._argumentOrigins[n] = null;
    this.x[n] = m[1] === 'w' ? (v & MASK32) : v;
  }

  configureHeap(range = {}) {
    const reject = (reason) => {
      throw new EmulatorFault('invalid-heap-range', `synthetic heap range rejected: ${reason}`, { base: range?.base, size: range?.size });
    };
    if (!range || typeof range !== 'object' || Array.isArray(range)) reject('an object with base and size is required');
    const toWord = (value, name) => {
      if (typeof value === 'bigint') { if (value < 0n) reject(`${name} must be non-negative`); return value; }
      if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
      reject(`${name} must be a non-negative bigint or safe integer`);
      return null;
    };
    const base = toWord(range.base, 'base');
    const size = toWord(range.size, 'size');
    if (size < 1n || size > MAX_SYNTHETIC_HEAP_SIZE) reject(`size must be within 1..${MAX_SYNTHETIC_HEAP_SIZE} bytes`);
    if (base + size > (1n << 64n)) reject('heap range must stay inside 64-bit address space');
    if (this.heapAllocations > 0) reject('allocations were already made from the synthetic heap');
    this._heapConfig = { base, size };
    this.heapBase = base;
    this.heap = base;
    this.heapSize = size;
    return { base, size };
  }

  _syncHeapBase() {
    if (this.heapAllocations === 0 && this.heap !== this.heapBase) this.heapBase = BigInt(this.heap);
  }

  mapZero(start, size, kind = 'synthetic') {
    const base = BigInt(start);
    const len = normalizeMemorySize(size);
    const end = base + BigInt(len);
    let page = (base / BigInt(PAGE)) * BigInt(PAGE);
    while (page < end) {
      const key = page.toString();
      /* #5685: the synthetic mapping's validity must stay exactly
         [base, end). A page-level prefix length cannot express an
         unaligned lower bound, so each mapZero() call records its
         per-page [lo, hi) window; a page may carry several windows when
         multiple synthetic mappings share it. */
      const lo = page < base ? Number(base - page) : 0;
      const hi = end - page >= BigInt(PAGE) ? PAGE : Number(end - page);
      let ranges = this.syntheticRanges.get(key);
      if (!ranges) { ranges = []; this.syntheticRanges.set(key, ranges); }
      if (!ranges.some((r) => r.lo === lo && r.hi === hi)) ranges.push({ lo, hi });
      if (!this.loaded.has(key)) {
        /* A page created by mapZero has no other backing: its validity is
           exactly the union of declared windows (#5685). Pages that already
           carry real file/stack/heap backing keep their own prefix and
           gain the window on top. */
        this.loaded.set(key, new Uint8Array(PAGE));
        this.loadedValid.set(key, PAGE);
        this.syntheticPages.add(key);
        this.syntheticRangeGated.add(key);
      }
      page += BigInt(PAGE);
    }
    return { start: base, size: len, kind };
  }

  async ensure(addr, faultAddress = addr) {
    const address = BigInt(addr);
    const fault = BigInt(faultAddress);
    const page = (address / BigInt(PAGE)) * BigInt(PAGE);
    const key = page.toString();
    if (this.mem.has(key) || this.loaded.has(key)) return;
    if (page >= STACK_TOP - BigInt(STACK_SIZE) && page < STACK_TOP) {
      this.loaded.set(key, new Uint8Array(PAGE));
      this.loadedValid.set(key, PAGE);
      this.syntheticPages.add(key);
      return;
    }
    this._syncHeapBase();
    const heapEnd = this.heapBase + this.heapSize;
    if (page < heapEnd && page + BigInt(PAGE) > this.heapBase) {
      /* #8755: configureHeap() accepts an arbitrary byte range, but backing is
         page-granular. Back exactly the intersection [heapBase, heapEnd) of this
         page. A page wholly inside the declared range keeps the existing
         whole-page fast path (loadedValid = PAGE, ungated) so aligned heaps stay
         byte-for-byte identical (#4137); a head or tail boundary page is gated to
         its [lo, hi) window through the same #5685 syntheticRanges /
         syntheticRangeGated machinery that byteAt() and _assertWriteAuthority()
         already honour. Previously the floor-page test `page >= heapBase` lost
         the first declared bytes of an unaligned heap (its floor page < heapBase
         was never admitted) and the partial tail page was activated for its whole
         PAGE bytes, exposing backing past the declared end. */
      const lo = this.heapBase > page ? Number(this.heapBase - page) : 0;
      const hi = heapEnd - page >= BigInt(PAGE) ? PAGE : Number(heapEnd - page);
      this.loaded.set(key, new Uint8Array(PAGE));
      this.loadedValid.set(key, PAGE);
      this.syntheticPages.add(key);
      if (lo === 0 && hi === PAGE) return;
      let ranges = this.syntheticRanges.get(key);
      if (!ranges) { ranges = []; this.syntheticRanges.set(key, ranges); }
      if (!ranges.some((r) => r.lo === lo && r.hi === hi)) ranges.push({ lo, hi });
      this.syntheticRangeGated.add(key);
      return;
    }
    if (typeof this.io.read !== 'function') {
      throw new EmulatorFault('unmapped-memory', `no backing memory for 0x${fault.toString(16)}`, { address: fault, page });
    }
    let bytes;
    const runSignal = this._runSignal;
    try {
      // Do not start backing I/O after cancellation has already won. Keep the
      // read invocation itself inside this boundary so synchronous backend
      // throws retain the legacy memory-read-failed taxonomy (#5594).
      throwIfAborted(runSignal);
      const image = this.io.image?.readPage(page, PAGE, runSignal);
      const operation = image ?? this.io.read(page, PAGE);
      const result = runSignal ? await awaitAbortable(operation, runSignal) : await operation;
      bytes = image ? result?.bytes : result;
      if (image && bytes) {
        if (!(bytes instanceof Uint8Array) || bytes.length !== PAGE || !(result.mask instanceof Uint8Array) || result.mask.length !== PAGE) {
          throw new Error('invalid emulator image page');
        }
        this.imageMasks.set(key, result.mask);
      }
    } catch (error) {
      if (runSignal?.aborted) throw abortError(runSignal);
      throw new EmulatorFault('memory-read-failed', `backing read failed at 0x${page.toString(16)}`, { address: fault, page, cause:String(error && error.message || error) });
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new EmulatorFault('unmapped-memory', `backing memory is unavailable at 0x${page.toString(16)}`, { address: fault, page });
    }
    const valid = Math.min(PAGE, bytes.length);
    this.loaded.set(key, padTo(bytes, PAGE));
    this.loadedValid.set(key, this.imageMasks.has(key) ? 0 : valid);
  }

  async _ensurePageRange(start, end) {
    await this.ensure(start);
    const startPage = (start / BigInt(PAGE)) * BigInt(PAGE);
    const endPage = (end / BigInt(PAGE)) * BigInt(PAGE);
    for (let page = startPage + BigInt(PAGE); page < endPage; page += BigInt(PAGE)) {
      await this.ensure(page);
    }
    if (endPage !== startPage) await this.ensure(end);
  }

  byteAt(addr) {
    const address = BigInt(addr);
    const page = pageFloor(address);
    const key = page.toString();
    const off = Number(address - page);
    const w = this.mem.get(key);
    if (w && w.mask[off]) return w.data[off];
    const l = this.loaded.get(key);
    if (!l) throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${address.toString(16)}`, { address });
    const ranges = this.syntheticRanges.get(key);
    // REG-EMU-IMAGE-PAGE / REG-EMU-FIXUP: the explicit guest write above
    // wins, but neither a page gap nor an unresolved slot supplies a byte.
    const backing = this.imageMasks.get(key)?.[off];
    if (backing === 2) throw new EmulatorFault('unresolved-fixup', `unresolved chained fixup at 0x${address.toString(16)}`, { address });
    const inWindow = backing === 1 || inRanges(ranges, off);
    /* #5685: a mapZero-created page backs only its declared windows;
       pages with other backing treat a window as additive backing. */
    if (this.syntheticRangeGated.has(key)) {
      if (!inWindow) throw new EmulatorFault('unmapped-memory', `byte is outside synthetic mapping at 0x${address.toString(16)}`, { address });
      return l[off];
    }
    const valid = this.loadedValid.get(key) || 0;
    if (off < 0 || (off >= valid && !inWindow)) throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${address.toString(16)}`, { address });
    return l[off];
  }

  /* #5685/#7968 write-admission authority for one byte of a backed page.
     A mapZero-created page backs exactly its declared windows; a page with
     pre-existing backing (IO/file/stack/heap) admits its backing prefix plus
     the additive windows; an existing explicit write keeps its authority
     (mem-mask precedence mirrors byteAt()). Throws EmulatorFault when the
     byte has no write authority. */
  /* Every byte can be written, checked before the first one changes. */
  async _assertWritable(start, len) {
    if (len <= 0n) return;
    await this._ensurePageRange(start, start + len - 1n);
    for (let i = 0n; i < len; i++) {
      const a = BigInt.asUintN(64, start + i), p = (a / BigInt(PAGE)) * BigInt(PAGE);
      this._assertWriteAuthority(p.toString(), Number(a - p), a);
    }
  }

  _assertWriteAuthority(key, off, address) {
    if (this.syntheticRangeGated.has(key)) {
      const w = this.mem.get(key);
      if (w && w.mask[off]) return;
      if (!inRanges(this.syntheticRanges.get(key), off)) {
        throw new EmulatorFault('unmapped-memory', `write is outside synthetic mapping at 0x${address.toString(16)}`, { address });
      }
      return;
    }
    if (this.loaded.has(key)) {
      const w = this.mem.get(key);
      if (w && w.mask[off]) return;
      const valid = this.loadedValid.get(key) || 0;
      if (off >= valid && !this.imageMasks.get(key)?.[off] && !inRanges(this.syntheticRanges.get(key), off)) {
        throw new EmulatorFault('unmapped-memory', `write is outside backed memory at 0x${address.toString(16)}`, { address });
      }
    }
  }

  writeByte(addr, value) {
    const address = BigInt(addr);
    // memset and memcpy write here: what lay in the slot is gone.
    if (this._slotOrigins?.size) for (let a = BigInt(addr) - 7n; a <= BigInt(addr); a++) this._slotOrigins.delete(a);
    const page = pageFloor(address);
    const key = page.toString();
    const off = Number(address - page);
    if (off < 0 || off >= PAGE) throw new EmulatorFault('unmapped-memory', 'write offset is outside page', { address });
    this._assertWriteAuthority(key, off, address);
    let w = this.mem.get(key);
    if (!w) { w = { data: new Uint8Array(PAGE), mask: new Uint8Array(PAGE) }; this.mem.set(key, w); }
    w.data[off] = Number(value) & 0xff;
    w.mask[off] = 1;
  }

  load(addr, size) {
    return this._load(addr, size).catch(error => { throw accessFault(error, addr, size, 'read'); });
  }

  async _load(addr, size) {
    const n = normalizeMemorySize(size);
    const start = BigInt(addr);
    const end = start + BigInt(n - 1);
    await this._ensurePageRange(start, end);
    const startPage = pageFloor(start);
    const endPage = pageFloor(end);
    let v = 0n;
    if (startPage === endPage && start >= 0n && !this.imageMasks.has(startPage.toString())) {
      const key = startPage.toString();
      const baseOff = Number(start - startPage);
      const w = this.mem.get(key);
      const l = this.loaded.get(key);
      const gated = this.syntheticRangeGated.has(key);
      const valid = gated ? 0 : (this.loadedValid.get(key) || 0);
      const ranges = this.syntheticRanges.get(key);
      // #8695: scan descending (high byte -> low byte) to preserve exact fault byte address
      for (let i = n - 1; i >= 0; i--) {
        const off = baseOff + i;
        let byte;
        if (w && w.mask[off]) {
          byte = w.data[off];
        } else {
          if (!l) {
            const bad = start + BigInt(i);
            throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${bad.toString(16)}`, { address: bad });
          }
          if (gated) {
            if (!inRanges(ranges, off)) {
              const bad = start + BigInt(i);
              throw new EmulatorFault('unmapped-memory', `byte is outside synthetic mapping at 0x${bad.toString(16)}`, { address: bad });
            }
            byte = l[off];
          } else {
            if (off < 0 || (off >= valid && !inRanges(ranges, off))) {
              const bad = start + BigInt(i);
              throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${bad.toString(16)}`, { address: bad });
            }
            byte = l[off];
          }
        }
        v = (v << 8n) | BigInt(byte);
      }
      return v;
    }
    for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(this.byteAt(start + BigInt(i)));
    return v;
  }

  store(addr, size, value) {
    return this._store(addr, size, value).catch(error => { throw accessFault(error, addr, size, 'write'); });
  }

  async _store(addr, size, value) {
    const n = normalizeMemorySize(size);
    const start = BigInt(addr);
    if (this._slotOrigins?.size) for (let a = start - 7n; a < start + BigInt(n); a++) this._slotOrigins.delete(a);
    if (this.exclusive) {
      const endExclusive = start + BigInt(n), monitorEnd = this.exclusive.addr + BigInt(this.exclusive.size);
      if (!(endExclusive <= this.exclusive.addr || monitorEnd <= start)) this.exclusive = null;
    }
    /* #7968: materialize every page the store touches — ensuring only the
       start/end pages left interior pages unbacked, where the pre-admission
       below would fail open and writeByte() would mint undeclared mem
       backing. An interior page without backing fails closed here. */
    const end = start + BigInt(n - 1);
    await this._ensurePageRange(start, end);
    const startPage = pageFloor(start);
    const endPage = pageFloor(end);
    if (startPage === endPage && start >= 0n && !this.imageMasks.has(startPage.toString())) {
      const key = startPage.toString();
      const baseOff = Number(start - startPage);
      if (baseOff >= 0 && baseOff + n <= PAGE) {
        const wExisting = this.mem.get(key);
        const gated = this.syntheticRangeGated.has(key);
        const hasLoaded = this.loaded.has(key);
        const ranges = this.syntheticRanges.get(key);
        // #7968: admit every byte BEFORE minting any mem page or committing any byte
        if (gated) {
          for (let i = 0; i < n; i++) {
            const off = baseOff + i;
            if (wExisting && wExisting.mask[off]) continue;
            if (!inRanges(ranges, off)) {
              const bad = start + BigInt(i);
              throw new EmulatorFault('unmapped-memory', `write is outside synthetic mapping at 0x${bad.toString(16)}`, { address: bad });
            }
          }
        } else if (hasLoaded) {
          const valid = this.loadedValid.get(key) || 0;
          for (let i = 0; i < n; i++) {
            const off = baseOff + i;
            if (wExisting && wExisting.mask[off]) continue;
            if (off >= valid && !inRanges(ranges, off)) {
              const bad = start + BigInt(i);
              throw new EmulatorFault('unmapped-memory', `write is outside backed memory at 0x${bad.toString(16)}`, { address: bad });
            }
          }
        }
        if (value instanceof Uint8Array) {
          if (value.length < n) throw new EmulatorFault('short-write-value', `byte vector has ${value.length} bytes but store needs ${n}`, { size:n, length:value.length });
          let w = wExisting;
          if (!w) { w = { data: new Uint8Array(PAGE), mask: new Uint8Array(PAGE) }; this.mem.set(key, w); }
          for (let i = 0; i < n; i++) {
            const off = baseOff + i;
            w.data[off] = value[i] & 0xff;
            w.mask[off] = 1;
          }
          return;
        }
        let v = BigInt(value);
        let w = wExisting;
        if (!w) { w = { data: new Uint8Array(PAGE), mask: new Uint8Array(PAGE) }; this.mem.set(key, w); }
        for (let i = 0; i < n; i++) {
          const off = baseOff + i;
          w.data[off] = Number(v & 0xffn);
          w.mask[off] = 1;
          v >>= 8n;
        }
        return;
      }
    }
    /* #7968: admit every byte of the store before committing any of it — a
       range that straddles the write-authority boundary fails closed without
       partially writing the bytes inside the prefix. */
    for (let i = 0n; i < BigInt(n); i++) {
      const a = start + i;
      const p = pageFloor(a);
      this._assertWriteAuthority(p.toString(), Number(a - p), a);
    }
    if (value instanceof Uint8Array) {
      if (value.length < n) throw new EmulatorFault('short-write-value', `byte vector has ${value.length} bytes but store needs ${n}`, { size:n, length:value.length });
      for (let i = 0; i < n; i++) this.writeByte(start + BigInt(i), value[i]);
      return;
    }
    let v = BigInt(value);
    for (let i = 0; i < n; i++) { this.writeByte(start + BigInt(i), Number(v & 0xffn)); v >>= 8n; }
  }

  dump(addr, len) {
    return this._dump(addr, len).catch(error => { throw accessFault(error, addr, len, 'read'); });
  }

  async _dump(addr, len) {
    const n = len === 0 ? 0 : normalizeMemorySize(len);
    const start = BigInt(addr);
    const out = new Uint8Array(n);
    if (!n) return out;
    const end = start + BigInt(n - 1);
    await this._ensurePageRange(start, end);
    const startPage = pageFloor(start);
    const endPage = pageFloor(end);
    if (startPage === endPage && start >= 0n && !this.imageMasks.has(startPage.toString())) {
      const key = startPage.toString();
      const baseOff = Number(start - startPage);
      const w = this.mem.get(key);
      const l = this.loaded.get(key);
      const gated = this.syntheticRangeGated.has(key);
      const valid = gated ? 0 : (this.loadedValid.get(key) || 0);
      const ranges = this.syntheticRanges.get(key);
      for (let i = 0; i < n; i++) {
        const off = baseOff + i;
        if (w && w.mask[off]) { out[i] = w.data[off]; continue; }
        if (!l) {
          const bad = start + BigInt(i);
          throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${bad.toString(16)}`, { address: bad });
        }
        if (gated) {
          if (!inRanges(ranges, off)) {
            const bad = start + BigInt(i);
            throw new EmulatorFault('unmapped-memory', `byte is outside synthetic mapping at 0x${bad.toString(16)}`, { address: bad });
          }
          out[i] = l[off];
        } else {
          if (off < 0 || (off >= valid && !inRanges(ranges, off))) {
            const bad = start + BigInt(i);
            throw new EmulatorFault('unmapped-memory', `byte is outside backed memory at 0x${bad.toString(16)}`, { address: bad });
          }
          out[i] = l[off];
        }
      }
      return out;
    }
    for (let i = 0; i < n; i++) out[i] = this.byteAt(start + BigInt(i));
    return out;
  }

  setup(addr, args, { trackArguments = false } = {}) {
    const values = args || [];
    /* #8748: stack args beyond x0..x7 live at sp + (i-8)*8. Placing them must
       stay inside the declared stack backing [STACK_TOP-STACK_SIZE, STACK_TOP),
       the same window ensure() will materialise. writeByte() mints a page before
       the authority check and only rejects bytes on an already-loaded page, so a
       stack-arg write past STACK_TOP would silently create readable backing that
       later byteAt()/load paths expose as data. Admit every stack byte before any
       register or memory is mutated, then commit — mirroring the #7968 store()
       "no partial commit" rule at the synchronous setup boundary. */
    const stackBase = STACK_TOP - BigInt(STACK_SIZE);
    const stackTopForArgs = STACK_TOP - 0x400n;
    for (let i = 8; i < values.length; i++) {
      const start = stackTopForArgs + BigInt((i - 8) * 8);
      const end = start + 8n;
      if (start < stackBase || end > STACK_TOP) {
        throw new EmulatorFault('unmapped-memory',
          `setup places ${values.length - 8} stack argument(s) outside the declared stack backing`,
          { stackBase, stackTop: STACK_TOP, overflowAt: start });
      }
    }
    // REG-DEBUG-NULL-BASE (tests/patch-emulate-ux.test.mjs): a fault on
    // [x19,#24] after mov x19,x2 needs x2. Equal register values alone
    // cannot establish this. Only the debugger requests copy provenance.
    this.faultBase = null;
    // Every register holds what the caller left there. x20 is `self` in Swift.
    this._argumentOrigins = trackArguments ? Array.from({ length:31 }, (_, index) => ({ kind:'argument', index, offset:0n })) : null;
    this._slotOrigins = trackArguments ? new Map() : null;
    this.pc = BigInt(addr);
    this.sp = stackTopForArgs;
    this.x[30] = 0n;
    for (let i = 0; i < values.length; i++) {
      const value = BigInt.asUintN(64, BigInt(values[i]));
      if (i <= 7) this.x[i] = value;
      else {
        const stackAddress = this.sp + BigInt((i - 8) * 8);
        let v = value;
        for (let j = 0; j < 8; j++) { this.writeByte(stackAddress + BigInt(j), Number(v & 0xffn)); v >>= 8n; }
      }
    }
    this.stopped = null;
    this.faultCode = null;
    this.faultDetails = null;
    this.stopCode = null;
    this.callStack = [{ addr: BigInt(addr), ret: 0n }];
  }

  async step(options = {}) {
    const signal = options?.signal ?? null;
    throwIfAborted(signal);
    if (this.stopped) return { ok: false, text: '', reason: this.stopped, code: this.faultCode || null,
      ...(this.faultDetails && { details: this.faultDetails }) };
    const at = this.pc;
    const insn = this.io.fetch ? await awaitAbortable(this.io.fetch(at, { signal }), signal) : null;
    throwIfAborted(signal);
    if (!insn || !insn.mn) {
      this.stopped = pick('0x' + at.toString(16).toUpperCase() + ' の命令が読めませんでした。', 'Could not read instruction at 0x' + at.toString(16).toUpperCase() + '.');
      this.stopCode = 'instruction-fetch-failed';
      return { ok: false, text: '', reason: this.stopped };
    }
    const text = (insn.mn + ' ' + (insn.ops || '')).trim();
    let traceEvent = null;
    if (this.trace.length < TRACE_MAX) { traceEvent = { addr: at, text }; this.trace.push(traceEvent); }
    else { this.traceTruncated = true; this.traceDropped++; }
    this.steps++;

    let next = at + 4n;
    this._runSignal = signal;
    this._branchTraceEvent = isConditionalBranchMnemonic(insn.mn) ? traceEvent : null;
    try {
      const jumped = await this.execute(insn.mn.toLowerCase(), insn.ops || '', at);
      if (jumped != null) next = jumped;
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      this.stopped = (err && err.message) || String(err);
      this.stopCode = (err && err.code) || 'execution-fault';
      // Keep the structured EmulatorFault.code resident on the emulator so a
      // later step()/stepInto() after this fault still classifies by code
      // instead of re-deriving the taxonomy from the message wording (#5838).
      this.faultCode = (err && err.code) || null;
      // REG-EMU-ACCESS-START: the instruction stop must retain the byte
      // behind the displayed access, even when step() is called again.
      this.faultDetails = err instanceof EmulatorFault && err.details?.accessStart != null
        ? Object.freeze({ ...err.details }) : null;
      if (this._argumentOrigins && this.faultDetails) {
        this.faultBase = this._faultBaseOf(parseOperands(insn.ops || '').find(op => op.k === 'mem'));
        this._callOrigins = null;
      }
      return { ok: false, text, reason: this.stopped, code: this.faultCode,
        ...(this.faultDetails && { details: this.faultDetails }) };
    } finally {
      this._runSignal = null;
      this._branchTraceEvent = null;
    }
    this.pc = next;
    return { ok: !this.stopped, text, reason: this.stopped };
  }

  async run(maxSteps = 20000, onProgress, options = {}) {
    if (onProgress && typeof onProgress === 'object') {
      options = onProgress;
      onProgress = options.onProgress;
    }
    const signal = options?.signal ?? null;
    const limit = Number(maxSteps);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000000) throw new EmulatorFault('invalid-step-budget', 'maxSteps must be an integer in 1..1000000');
    let n = 0;
    while (n < limit && !this.stopped) {
      throwIfAborted(signal);
      if (this.breakpoints.size > 0 && this.breakpoints.has(this.pc.toString())) {
        return { hitBreakpoint: true, steps: n, finalPc:this.pc, traceTruncated:this.traceTruncated, traceDropped:this.traceDropped };
      }
      const r = await this.step({ signal });
      n++;
      if (!r.ok) { if (r.code) this.faultCode = r.code; break; }
      if (onProgress && (n % 500) === 0) {
        onProgress(n);
        await new Promise((res) => setTimeout(res, 0));
        throwIfAborted(signal);
      }
    }
    throwIfAborted(signal);
    if (n >= limit && !this.stopped) {
      this.stopped = pick(limit.toLocaleString() + ' 命令ぶん進んだので、いったん止めました。', 'Paused after ' + limit.toLocaleString() + ' instructions.');
      this.stopCode = 'max-steps';
    }
    return { hitBreakpoint: false, steps: n, finalPc:this.pc, traceTruncated:this.traceTruncated, traceDropped:this.traceDropped,
      ...(this.faultDetails && { details: this.faultDetails }) };
  }

  traceSnapshot() {
    return { events:this.trace.slice(), truncated:this.traceTruncated, dropped:this.traceDropped, limit:TRACE_MAX };
  }

  async execute(mn, opsStr, at) {
    const ops = parseOperands(opsStr);
    const R = (op) => this.valueOf(op);

    // Pointer-authentication aliases occupy part of the HINT encoding space.
    // Treating those immediates as no-ops would fabricate an unsupported
    // authenticated state transition (#4099).
    if (mn === 'hint') {
      const hint = ops.length === 1 && ops[0]?.k === 'imm' ? ops[0].value : null;
      if (hint != null && PAUTH_HINT_IMMS.has(hint)) {
        throw new EmulatorFault('pointer-authentication-unsupported', pick(`ポインタ認証 HINT 命令はまだ実行できません: #${hint}`, `Pointer authentication HINT cannot be emulated yet: #${hint}`), { instruction: mn, hint });
      }
      return null;
    }
    if (NOP_LIKE_MNEMONICS.has(mn)) return null;
    if (PAUTH_UNSUPPORTED_RE.test(mn)) {
      throw new EmulatorFault('pointer-authentication-unsupported', pick(`ポインタ認証命令はまだ実行できません: ${mn}`, `Pointer authentication instruction cannot be emulated yet: ${mn}`), { instruction: mn });
    }

    if (mn === 'b') {
      const target = this.branchTarget(ops, 0);
      if (target == null) throw new EmulatorFault('unknown-branch-target', pick('分岐先が分かりませんでした。', 'Unknown branch target.'));
      return target;
    }
    if (mn.length >= 3 && mn.charCodeAt(0) === 98 && mn.charCodeAt(1) === 46) {
      const bm = B_COND_RE.exec(mn);
      if (bm) {
        const taken = this.cond(bm[1]);
        const target = this.branchTarget(ops, 0);
        if (taken && target == null) throw new EmulatorFault('unknown-branch-target', pick('分岐先が分かりませんでした。', 'Unknown branch target.'));
        this._recordConditionalBranch(ops, taken, 0);
        return taken ? target : null;
      }
    }
    if (mn === 'cbz' || mn === 'cbnz') {
      const v = R(ops[0]);
      const zero = v === 0n;
      const taken = mn === 'cbz' ? zero : !zero;
      const target = this.branchTarget(ops, 1);
      if (taken && target == null) throw new EmulatorFault('unknown-branch-target', pick('分岐先が分かりませんでした。', 'Unknown branch target.'));
      this._recordConditionalBranch(ops, taken, 1);
      return taken ? target : null;
    }
    if (mn === 'tbz' || mn === 'tbnz') {
      const v = R(ops[0]);
      const bit = ops[1] && ops[1].value != null ? BigInt(ops[1].value) : 0n;
      if (bit < 0n || bit >= 64n) throw new EmulatorFault('illegal-bit-index', `${mn} bit index out of range 0..63`, { bit });
      const set = ((v >> bit) & 1n) === 1n;
      const taken = mn === 'tbnz' ? set : !set;
      const target = this.branchTarget(ops, 2);
      if (taken && target == null) throw new EmulatorFault('unknown-branch-target', pick('分岐先が分かりませんでした。', 'Unknown branch target.'));
      this._recordConditionalBranch(ops, taken, 2);
      return taken ? target : null;
    }
    if (mn === 'bl' || mn === 'blr') {
      const target = mn === 'bl' ? this.branchTarget(ops, 0) : R(ops[0]);
      if (target == null) throw new EmulatorFault('unknown-call-target', pick('呼び出し先が分かりませんでした。', 'Unknown call target.'));
      if (this.trace.length < TRACE_MAX) {
        this.trace.push({ type:'call', addr:at, address:at, target, indirect:mn === 'blr', text:(mn + ' ' + opsStr).trim() });
      } else {
        this.traceTruncated = true;
        this.traceDropped++;
      }
      // REG-DEBUG-NULL-BASE: hooks can return NULL in x0 without set(), so a
      // call that leaves the file drops the volatile copies, including LR.
      const passed = this._argumentOrigins?.slice(0, 19);
      const forget = () => { if (this._argumentOrigins) this._argumentOrigins.fill(null, 0, 19); };
      if (this._argumentOrigins) this._argumentOrigins[30] = null;
      this._callOrigins = passed ?? null;
      this.x[30] = at + 4n;
      const hooked = await this.hookedCall(target);
      this._callOrigins = null;
      if (hooked) {
        forget();
        // objc_retain and its kind return their argument: still that pointer.
        if (hooked === 'same' && passed) this._argumentOrigins[0] = passed[0];
        return at + 4n;
      }
      const executable = this.mapped(target);
      if (executable === false) { forget(); return this.externalReturn(at, target); }
      // A function of this file starts with the registers as they are.
      if (executable == null) throw new EmulatorFault('unknown-executable', pick(`0x${target.toString(16)} が実行可能か確認できません`, `Cannot verify whether 0x${target.toString(16)} is executable`), { target });
      this.callStack.push({ addr: target, ret: at + 4n });
      if (this.callStack.length > 256) throw new Error(pick('呼び出しのネストが上限に達しました（無限再帰の可能性があります）。', 'Call stack too deep (possible infinite recursion).'));
      return target;
    }
    if (mn === 'br') {
      const target = R(ops[0]);
      const executable = this.mapped(target);
      if (executable !== true) {
        throw new EmulatorFault(executable === false ? 'unmapped-tail-branch' : 'unknown-executable', pick(`間接分岐先 0x${target.toString(16)} を安全に実行できません`, `Cannot safely execute indirect branch target 0x${target.toString(16)}`), { target, branch:'br' });
      }
      return target;
    }
    if (mn === 'ret') {
      const target = ops.length ? R(ops[0]) : this.x[30];
      const frame = this.callStack[this.callStack.length - 1];
      const returnedToTopLevel = this.callStack.length === 1 && frame != null && frame.ret === target;
      this.callStack.pop();
      if (returnedToTopLevel) {
        this.stopped = pick('最初の呼び出し元まで戻ってきました（実行完了）。', 'Returned to initial caller (execution finished).');
        this.stopCode = 'program-return';
      }
      return target;
    }

    if (mn === 'adrp' || mn === 'adr') {
      const t = ops[1] && ops[1].value != null ? ops[1].value : 0n;
      this.set(ops[0].text, t);
      return null;
    }

    if (mn === 'mov' || mn === 'movz') {
      const origins = this._argumentOrigins;
      const src = origins && mn === 'mov' && !ops[1]?.shift && REG_LUT[ops[1]?.text];
      const dest = origins && REG_LUT[ops[0].text];
      const origin = src?.kind === 0 && !src.mask32 ? origins[src.idx] : null;
      this.set(ops[0].text, R(ops[1]));
      if (origin != null && dest?.kind === 0 && !dest.mask32) origins[dest.idx] = origin;
      return null;
    }
    if (mn === 'movn') { this.set(ops[0].text, ~R(ops[1])); return null; }
    if (mn === 'movk') {
      const cur = this.get(ops[0].text);
      const sh = BigInt(ops[1] && ops[1].shift && ops[1].shift.amount ? ops[1].shift.amount : 0);
      const imm = (ops[1].value || 0n) & 0xffffn;
      this.set(ops[0].text, (cur & ~(0xffffn << sh)) | (imm << sh));
      return null;
    }

    if (mn in ARITH_OPS) {
      const wide = isWide(ops[0]);
      const a = R(ops[1]);
      const b = R(ops[2]);
      const variableShift = b & (wide ? 63n : 31n);
      let r;
      if (mn === 'lsl') r = a << variableShift;
      else if (mn === 'lsr') r = (wide ? a : a & MASK32) >> variableShift;
      else if (mn === 'asr') r = BigInt.asIntN(wide ? 64 : 32, a) >> variableShift;
      else if (mn === 'ror') { const w = wide ? 64n : 32n; const s = b % w; r = (a >> s) | (a << (w - s)); }
      else if (mn === 'udiv') r = b === 0n ? 0n : a / b;
      else if (mn === 'sdiv') {
        const sa = BigInt.asIntN(wide ? 64 : 32, a), sb = BigInt.asIntN(wide ? 64 : 32, b);
        r = sb === 0n ? 0n : sa / sb;
      } else if (mn === 'smull') r = BigInt.asIntN(32, a) * BigInt.asIntN(32, b);
      else if (mn === 'umull') r = (a & MASK32) * (b & MASK32);
      else r = ARITH_OPS[mn](a, b);
      const out = wide ? BigInt.asUintN(64, r) : BigInt.asUintN(32, r);
      // Pointer + number is still that pointer. With two pointers, neither is.
      const moved = (mn === 'add' || mn === 'sub') && wide && (ops[2]?.k === 'imm' || this._isDistance(ops[2])) ? this._originOf(ops[1]) : null;
      this.set(ops[0].text, out);
      if (moved) this._setOrigin(ops[0], { ...moved, offset:BigInt.asUintN(64, mn === 'add' ? moved.offset + b : moved.offset - b) });
      if (mn.charCodeAt(mn.length - 1) === 115 && mn !== 'bics') this.setFlags(mn, a, b, out, wide);
      if (mn === 'bics' || mn === 'ands') this.setLogicFlags(out, wide);
      return null;
    }
    if (mn === 'cmp' || mn === 'cmn' || mn === 'tst') {
      const wide = isWide(ops[0]);
      const a = R(ops[0]);
      const b = R(ops[1]);
      if (mn === 'tst') this.setLogicFlags(BigInt.asUintN(wide ? 64 : 32, a & b), wide);
      else this.setFlags(mn === 'cmp' ? 'subs' : 'adds', a, b,
        BigInt.asUintN(wide ? 64 : 32, mn === 'cmp' ? a - b : a + b), wide);
      return null;
    }
    if (mn === 'neg' || mn === 'negs') {
      const wide = isWide(ops[0]);
      const source = R(ops[1]);
      const result = BigInt.asUintN(wide ? 64 : 32, -source);
      this.set(ops[0].text, result);
      if (mn === 'negs') this.setFlags('subs', 0n, source, result, wide);
      return null;
    }
    if (mn === 'mvn') { this.set(ops[0].text, ~R(ops[1])); return null; }
    if (mn === 'madd' || mn === 'msub') {
      const a = R(ops[1]), b = R(ops[2]), c = R(ops[3]);
      this.set(ops[0].text, mn === 'madd' ? c + a * b : c - a * b);
      return null;
    }
    const extBits = EXTEND_MNEMONIC_BITS[mn];
    if (extBits !== undefined) {
      const v = R(ops[1]);
      this.set(ops[0].text, mn.charCodeAt(0) === 115 ? BigInt.asUintN(64, BigInt.asIntN(extBits, v)) : BigInt.asUintN(64, v & ((1n << BigInt(extBits)) - 1n)));
      return null;
    }
    if (CSEL_MNEMONICS.has(mn)) return this.conditionalSelect(mn, ops);

    if (mn === 'ccmp' || mn === 'ccmn') {
      const ccOp = ops[ops.length - 1];
      const cc = ccOp && ccOp.k === 'cond' ? ccOp.text : 'al';
      if (this.cond(cc)) {
        const wide = isWide(ops[0]);
        const a = R(ops[0]), b = R(ops[1]);
        this.setFlags(mn === 'ccmp' ? 'subs' : 'adds', a, b,
          BigInt.asUintN(wide ? 64 : 32, mn === 'ccmp' ? a - b : a + b), wide);
      } else {
        const f = ops[2] && ops[2].value != null ? Number(ops[2].value) : 0;
        this.nzcv = { n: !!(f & 8), z: !!(f & 4), c: !!(f & 2), v: !!(f & 1) };
      }
      return null;
    }

    if (MADDL_MNEMONICS.has(mn)) {
      const a = mn[0] === 's' ? BigInt.asIntN(32, R(ops[1])) : (R(ops[1]) & MASK32);
      const b = mn[0] === 's' ? BigInt.asIntN(32, R(ops[2])) : (R(ops[2]) & MASK32);
      const c = R(ops[3]);
      this.set(ops[0].text, /sub/.test(mn) ? c - a * b : c + a * b);
      return null;
    }
    if (mn === 'smulh' || mn === 'umulh') {
      const a = mn === 'smulh' ? BigInt.asIntN(64, R(ops[1])) : R(ops[1]);
      const b = mn === 'smulh' ? BigInt.asIntN(64, R(ops[2])) : R(ops[2]);
      this.set(ops[0].text, (a * b) >> 64n);
      return null;
    }

    if (ops.length >= 4 && BITFIELD_4OP_MNEMONICS.has(mn)) {
      const src = R(ops[1]);
      const wide = isWide(ops[0]);
      const bits = wide ? 64n : 32n;
      if (ops[2]?.value == null || ops[3]?.value == null) throw new EmulatorFault('illegal-bitfield', `${mn} requires immediate lsb and width`);
      const lsb = BigInt(ops[2].value);
      const width = BigInt(ops[3].value);
      if (lsb < 0n || lsb >= bits || width < 1n || lsb + width > bits) {
        throw new EmulatorFault('illegal-bitfield', `${mn} bitfield bounds out of range`, { lsb, width, bits });
      }
      const mask = (1n << width) - 1n;
      let r;
      if (mn === 'ubfx') r = (src >> lsb) & mask;
      else if (mn === 'sbfx') r = BigInt.asUintN(64, BigInt.asIntN(Number(width), (src >> lsb) & mask));
      else if (mn === 'ubfiz') r = (src & mask) << lsb;
      else if (mn === 'sbfiz') r = BigInt.asUintN(wide ? 64 : 32, BigInt.asIntN(Number(lsb + width), (src & mask) << lsb));
      else if (mn === 'bfi') r = (this.get(ops[0].text) & ~(mask << lsb)) | ((src & mask) << lsb);
      else r = (this.get(ops[0].text) & ~mask) | ((src >> lsb) & mask);
      this.set(ops[0].text, wide ? r : r & MASK32);
      return null;
    }

    if (mn === 'clz' || mn === 'rbit' || /^rev/.test(mn)) {
      const wide = isWide(ops[0]);
      const bits = wide ? 64 : 32;
      const v = BigInt.asUintN(bits, R(ops[1]));
      let r = 0n;
      if (mn === 'clz') { let n = 0n; for (let i = BigInt(bits) - 1n; i >= 0n; i--) { if ((v >> i) & 1n) break; n++; } r = n; }
      else if (mn === 'rbit') { for (let i = 0n; i < BigInt(bits); i++) if ((v >> i) & 1n) r |= 1n << (BigInt(bits) - 1n - i); }
      else {
        const n = bits / 8;
        const elementBytes = mn === 'rev16' ? 2 : mn === 'rev32' ? 4 : n;
        for (let base = 0; base < n; base += elementBytes) for (let i = 0; i < elementBytes; i++) r |= ((v >> BigInt((base + i) * 8)) & 0xffn) << BigInt((base + elementBytes - 1 - i) * 8);
      }
      this.set(ops[0].text, r);
      return null;
    }

    if (mn.charCodeAt(0) === 102 || mn === 'scvtf' || mn === 'ucvtf') return this.floatInsn(mn, ops);

    if (LOAD_MNEMONICS.has(mn)) {
      return this.loadInsn(mn, ops);
    }
    if (STORE_MNEMONICS.has(mn)) {
      return this.storeInsn(mn, ops);
    }

    throw new Error(pick('この命令はまだ実行できません: ' + mn + ' ' + opsStr, 'Unsupported instruction in emulator: ' + mn + ' ' + opsStr));
  }

  mapped(addr) {
    if (addr == null) return false;
    if (typeof this.io.isExecutable !== 'function') return null;
    try {
      const result = this.io.isExecutable(BigInt(addr));
      if (result && typeof result.then === 'function') return null;
      return result === true ? true : result === false ? false : null;
    } catch { return null; }
  }

  externalReturn(at, target) {
    const label = (target != null && this.io.labelFor && this.io.labelFor(target)) ||
      (target != null ? '0x' + target.toString(16).toUpperCase() : pick('不明', 'unknown'));
    this.log.push({
      call: label,
      note: pick('このファイルの外にある関数です。中身は動かせないので、戻り値 0 として先へ進みました。', 'External function outside this binary; stepped over with return value 0.'),
    });
    const chosen = this.externalResults.get(BigInt(at).toString());
    if (chosen != null) {
      this.log[this.log.length - 1].note = pick(`このファイルの外にある関数です。指定された仮の領域 0x${chosen.toString(16)} を戻り値にして進みました。`,
        `External function outside this binary; returned the chosen dummy buffer 0x${chosen.toString(16)}.`);
    }
    this.set('x0', chosen ?? 0n);
    this._setOrigin({ text:'x0' }, { kind:'external', at:BigInt(at), label, offset:0n });
    return this.x[30];
  }

  /* The register behind a failed access. Only a pointer that was zero where it
     came from is a source: with add x8,x0,#0x1000 the base is 0x1000 and x0 is
     still the cause. */
  _faultBaseOf(mem) {
    const describe = (register, value, origin) => {
      const source = origin && value === origin.offset ? origin : null;
      return { register, value, argument:source?.kind === 'argument' && source.index < 8 ? source.index : null, source };
    };
    if (mem?.base) {
      // Indexed addressing can depend on two pointers. Do not guess.
      const indexed = mem.index && !this._isDistance(mem.index);
      return describe(mem.base.text, this.get(mem.base.text), indexed ? null : this._originOf(mem.base));
    }
    // strlen, memcpy, objc_storeStrong: the pointer is one of the arguments.
    const access = this.faultDetails?.accessStart;
    for (let i = 0; this._callOrigins && i < 2; i++) {
      if (this.x[i] === access) return describe('x' + i, this.x[i], this._callOrigins[i]);
    }
    return null;
  }

  /* A register that can only be a distance: not a value that came in from
     outside, and too small for an address. `add x8,x0,x9` with a global's
     address in x9 and 0 in x0 must not blame x0. */
  _isDistance(op) {
    const value = BigInt.asIntN(64, this.valueOf(op));
    const origin = this._originOf(op);
    // A field offset is often read from memory; a small non-zero one is no pointer.
    if (origin && !(origin.kind === 'load' && value !== 0n)) return false;
    return value > -0x10000n && value < 0x10000n;
  }

  /* Where the pointer in a 64-bit register came from, when it is known. */
  _originOf(op) {
    const entry = this._argumentOrigins && REG_LUT[op?.text];
    return entry?.kind === 0 && !entry.mask32 ? this._argumentOrigins[entry.idx] : null;
  }

  _setOrigin(op, origin) {
    const entry = this._argumentOrigins && REG_LUT[op?.text];
    if (entry?.kind === 0 && !entry.mask32) this._argumentOrigins[entry.idx] = origin;
  }

  /* A pointer read back from memory is the value stored there: an argument
     kept on the stack is still the argument. Otherwise the slot is the source. */
  _loadedOrigin(op, address) {
    if (!this._slotOrigins || isFloatReg(op) || op?.bits === 32) return;
    const slot = BigInt.asUintN(64, BigInt(address));
    this._setOrigin(op, this._slotOrigins.get(slot) ?? { kind:'load', slot, offset:0n });
  }

  _storedOrigin(op, address, at) {
    if (!this._slotOrigins || isFloatReg(op) || op?.bits === 32) return;
    this._slotOrigins.set(BigInt.asUintN(64, BigInt(address)), this._originOf(op) ?? { kind:'stored', at, offset:0n });
  }

  /** Put a pointer into memory before the function starts, as its caller would. */
  async presetPointer(slot, value) {
    await this.store(slot, 8, value);
  }

  /** Give [start, end) of a zero-filled section its bytes. A page it shares
   * with file data is read first: mapped blind, that data would be hidden. */
  async presetZeros(start, end) {
    for (let page = pageFloor(BigInt(start)); page < end; page += BigInt(PAGE)) {
      try { await this.ensure(page); } catch (error) {
        if (error?.code !== 'unmapped-memory') throw error;
      }
    }
    this.mapZero(start, Number(end - start), 'zerofill');
  }

  branchTarget(ops, expectedIndex = null) {
    if (!Array.isArray(ops)) return null;
    if (expectedIndex != null) {
      if (!Number.isInteger(expectedIndex) || expectedIndex < 0 || expectedIndex >= ops.length) return null;
      const op = ops[expectedIndex];
      if (op && op.k === 'imm' && op.value != null) return BigInt.asUintN(64, op.value);
      return null;
    }
    for (let i = ops.length - 1; i >= 0; i--) {
      if (ops[i].k === 'imm' && ops[i].value != null) return BigInt.asUintN(64, ops[i].value);
      if (ops[i].k === 'reg') return this.get(ops[i].text);
    }
    return null;
  }

  _recordConditionalBranch(ops, taken, expectedIndex = null) {
    const event = this._branchTraceEvent;
    if (!event) return;
    event.branch = { conditional: true, taken, target: taken ? this.branchTarget(ops, expectedIndex) : null };
  }

  valueOf(op) {
    if (!op) throw new EmulatorFault('missing-operand', 'operand is missing');
    if (op.k === 'imm') {
      let v = op.value != null ? op.value : 0n;
      if (op.shift && op.shift.amount) {
        const amount = op.shift.amount;
        if (typeof amount === 'number' && !Number.isSafeInteger(amount)) {
          throw new EmulatorFault('illegal-shift-amount', 'immediate shift amount must be a safe integer', { operand: op, amount });
        }
        const s = BigInt(amount);
        if (s < 0n || s > 64n) {
          throw new EmulatorFault('illegal-shift-amount', 'immediate shift amount out of range 0..64', { operand: op, amount });
        }
        v = op.shift.op === 'lsr' ? v >> s : v << s;
      }
      return BigInt.asUintN(64, v);
    }
    if (op.k === 'reg') {
      const v = this.get(op.text);
      if (!op.shift || !op.shift.op) return BigInt.asUintN(64, v);
      return BigInt.asUintN(64, applyRegisterModifier(v, op));
    }
    throw new EmulatorFault('unsupported-operand', `unsupported operand kind: ${op.k || 'unknown'}`, { operand:op });
  }

  effectiveAddress(mem, after) {
    const base = mem.base ? this.get(mem.base.text) : 0n;
    // Post-indexed syntax keeps the writeback offset in `writebackDisp`, so a
    // plain `[x1], #-8` has no address displacement at all.
    const disp = mem.mode === 'post'
      ? 0n
      : (mem.disp && mem.disp.value != null ? mem.disp.value : 0n);
    let index = 0n;
    if (mem.index) index = this.valueOf(Object.assign({}, mem.index, { shift: mem.shift }));
    // 64-bit address arithmetic wraps modulo 2^64 like the architectural
    // register width. A negative or overflowing BigInt here would page the
    // access from the wrong (zero-side) page and disagree with every 64-bit
    // register writeback (#5227).
    const wrap64 = (value) => BigInt.asUintN(64, value);
    if (mem.mode === 'post') {
      if (after && mem.base) {
        const step = mem.writebackDisp && mem.writebackDisp.value != null ? mem.writebackDisp.value : disp;
        this.set(mem.base.text, wrap64(base + step));
      }
      return wrap64(base + index);
    }
    const addr = wrap64(base + disp + index);
    if (mem.mode === 'pre' && after && mem.base) this.set(mem.base.text, addr);
    return addr;
  }

  async loadInsn(mn, ops) {
    refuseScalarBinary16(mn, ops); // #8734: no 16-bit FP format is modelled
    const mem = ops.find((o) => o.k === 'mem');
    if (!mem) throw new Error(pick('読み出し先が分かりませんでした: ' + mn, 'Unknown memory read target: ' + mn));
    const addr = this.effectiveAddress(mem, false);
    const signedWordPair = mn === 'ldpsw';
    const pair = signedWordPair || /^(ldp|ldnp)/.test(mn);
    const size = loadSize(mn, ops[0]);
    const signed = /^ldrs|^ldurs/.test(mn);

    if (pair) {
      if (signedWordPair) {
        let a = await this.load(addr, 4);
        let b = await this.load(BigInt.asUintN(64, addr + 4n), 4);
        a = BigInt.asUintN(64, BigInt.asIntN(32, a));
        b = BigInt.asUintN(64, BigInt.asIntN(32, b));
        this.effectiveAddress(mem, true);
        this.set(ops[0].text, a);
        this.set(ops[1].text, b);
      } else {
        const eachA = pairElementSize(ops[0]);
        const eachB = pairElementSize(ops[1]);
        if (eachA == null || eachB == null) throw pairUnsupportedFault(mn, ops[0], ops[1]);
        const a = await this.load(addr, eachA);
        const b = await this.load(BigInt.asUintN(64, addr + BigInt(eachA)), eachB);
        this.effectiveAddress(mem, true);
        if (isFloatReg(ops[0])) this.setFpBits(ops[0], a); else this.set(ops[0].text, a);
        if (isFloatReg(ops[1])) this.setFpBits(ops[1], b); else this.set(ops[1].text, b);
        if (eachA === 8 && eachB === 8) { this._loadedOrigin(ops[0], addr); this._loadedOrigin(ops[1], addr + 8n); }
      }
    } else {
      let v = await this.load(addr, size);
      if (signed) v = BigInt.asUintN(64, BigInt.asIntN(size * 8, v));
      this.effectiveAddress(mem, true);
      if (isFloatReg(ops[0])) this.setFpBits(ops[0], v);
      else this.set(ops[0].text, v);
      if (size === 8 && !signed) this._loadedOrigin(ops[0], addr);
    }
    if (/^(ldxr|ldaxr)/.test(mn) && !pair) this.exclusive = { addr:BigInt(addr), size };
    return null;
  }

  async storeInsn(mn, ops) {
    refuseScalarBinary16(mn, ops); // #8734: no 16-bit FP format is modelled
    const mem = ops.find((o) => o.k === 'mem');
    if (!mem) throw new Error(pick('書き込み先が分かりませんでした: ' + mn, 'Unknown memory write target: ' + mn));
    const exclusive = /^(stxr|stlxr)/.test(mn);
    const first = exclusive ? 1 : 0;
    const addr = this.effectiveAddress(mem, false);
    const pair = /^(stp|stnp)/.test(mn);
    const size = storeSize(mn, ops[first]);
    if (exclusive) {
      const monitor = this.exclusive;
      const success = !!monitor && monitor.addr === BigInt(addr) && monitor.size === size;
      this.exclusive = null;
      if (success) {
        if (isFloatReg(ops[first])) await this.store(addr,size,this.fpBits(ops[first]));
        else await this.store(addr,size,this.get(ops[first].text));
      }
      this.set(ops[0].text, success ? 0n : 1n);
      this.effectiveAddress(mem,true);
      return null;
    }
    if (pair) {
      const eachA = pairElementSize(ops[0]);
      const eachB = pairElementSize(ops[1]);
      if (eachA == null || eachB == null) throw pairUnsupportedFault(mn, ops[0], ops[1]);
      const addrB = BigInt.asUintN(64, addr + BigInt(eachA));
      // Pre-validate both halves before committing either write (#7968 no-partial-commit).
      // REG-DEBUG-DUMMY-SOURCE: name the start of the pair. A plain error here hid
      // the null base of `stp x1,x2,[x0]`, and no dummy buffer was offered.
      try {
        await this._assertWritable(addr, BigInt(eachA));
        await this._assertWritable(addrB, BigInt(eachB));
      } catch (error) { throw accessFault(error, addr, eachA + eachB, 'write'); }
      await this.store(addr, eachA, elementBits(this, ops[0]));
      await this.store(addrB, eachB, elementBits(this, ops[1]));
      if (eachA === 8 && eachB === 8) { this._storedOrigin(ops[0], addr, this.pc); this._storedOrigin(ops[1], addrB, this.pc); }
    } else if (isFloatReg(ops[first])) await this.store(addr,size,this.fpBits(ops[first]));
    else await this.store(addr,size,this.get(ops[first].text));
    if (!pair && size === 8) this._storedOrigin(ops[first], addr, this.pc);
    this.effectiveAddress(mem,true);
    return null;
  }

  fpSize(op) {
    if (op?.bits === 128 || /^q\d+$/i.test(op?.text || '')) return 16;
    return op?.bits === 32 || /^s\d+$/i.test(op?.text || '') ? 4 : 8;
  }

  // The physical FP/SIMD register file holds 128 raw bits per register. Every
  // narrower view is a truncation or reinterpretation of that single state.
  // vRawNumber records which numeric produced the stored bits, so a caller that
  // replaces the numeric without replacing the bits is still honoured.
  fpRaw(op) {
    if (!op || op.k !== 'reg' || !isFloatReg(op)) return 0n;
    const current = this.v[op.num] === undefined ? 0 : Number(this.v[op.num]);
    const raw = this.vRaw[op.num];
    if (raw != null && Object.is(this.vRawNumber[op.num], current)) return BigInt.asUintN(128, raw);
    return BigInt.asUintN(128, floatToBits(current, 8));
  }

  fpBits(op) {
    if (!op || op.k !== 'reg' || !isFloatReg(op)) return 0n;
    const size = this.fpSize(op);
    const current = this.v[op.num] === undefined ? 0 : Number(this.v[op.num]);
    const raw = this.vRaw[op.num];
    if (raw != null && Object.is(this.vRawNumber[op.num], current)) return BigInt.asUintN(size * 8, raw);
    return floatToBits(size === 4 ? Math.fround(current) : current, size);
  }

  setFpBits(op,bits) {
    if (!op || op.k !== 'reg' || !isFloatReg(op)) return;
    const size = this.fpSize(op);
    const raw = BigInt.asUintN(size * 8, BigInt(bits));
    const value = bitsToFloat(raw, size);
    this.v[op.num] = value;
    this.vRaw[op.num] = raw;
    this.vRawNumber[op.num] = value;
  }

  // A vector result writes the whole 128-bit register; the bits above the named
  // elements are zero because the caller built them that way.
  setFpVectorBits(op, bits) {
    if (!op || op.k !== 'reg' || !isFloatReg(op)) return;
    const raw = BigInt.asUintN(128, BigInt(bits));
    const value = bitsToFloat(BigInt.asUintN(64, raw), 8);
    this.v[op.num] = value;
    this.vRaw[op.num] = raw;
    this.vRawNumber[op.num] = value;
  }

  fpElementBits(op) {
    if (!op || op.k !== 'elem') return 0n;
    const size = op.size === 's' ? 4 : op.size === 'd' ? 8 : null;
    if (size == null) {
      throw new EmulatorFault('unsupported-instruction', `scalar floating-point lane ${op.text || '?'} is not modelled`, { operand: op });
    }
    const raw = this.fpRaw({ k:'reg', cls:'vec', bits:128, num:op.num, text:`v${op.num}` });
    const shift = BigInt(op.index * size * 8);
    return (raw >> shift) & ((1n << BigInt(size * 8)) - 1n);
  }

  fpOperandBits(op) {
    return op?.k === 'elem' ? this.fpElementBits(op) : this.fpBits(op);
  }

  fget(op) {
    if (!op) return 0;
    if (op.k === 'elem') {
      const size = op.size === 's' ? 4 : op.size === 'd' ? 8 : null;
      if (size == null) throw new EmulatorFault('unsupported-instruction', `scalar floating-point lane ${op.text || '?'} is not modelled`, { operand: op });
      return bitsToFloat(this.fpElementBits(op), size);
    }
    if (op.k !== 'reg') return 0;
    if (op.cls === 'gp' || op.cls === 'sp') {
      const bits = op.bits === 32 ? 32 : 64;
      return Number(BigInt.asIntN(bits,this.get(op.text)));
    }
    // The physical register's raw bits are the single truth; every read must
    // reinterpret them at the operand's own width, otherwise a value written
    // through one view (D) leaks into another (S) as the previous numeric.
    return bitsToFloat(this.fpBits(op), this.fpSize(op));
  }

  fset(op,value) {
    if (!op || op.k !== 'reg') return;
    if (op.cls === 'gp') { this.set(op.text,BigInt(Math.trunc(value))); return; }
    const size = this.fpSize(op);
    const rounded = size === 4 ? Math.fround(value) : Number(value);
    this.v[op.num] = rounded;
    this.vRaw[op.num] = floatToBits(rounded, size);
    this.vRawNumber[op.num] = rounded;
  }

  floatInsn(mn,ops) {
    refuseScalarBinary16(mn, ops); // #8734: refuse scalar binary16 H before any state change
    if (mn === 'fcmp' || mn === 'fcmpe') {
      const lhs=this.fget(ops[0]);
      const rhs=ops[1]?.k === 'imm' ? (ops[1].float != null ? Number(ops[1].float) : Number(ops[1].value ?? 0n)) : this.fget(ops[1]);
      if (Number.isNaN(lhs) || Number.isNaN(rhs)) this.nzcv={n:false,z:false,c:true,v:true};
      else if (lhs < rhs) this.nzcv={n:true,z:false,c:false,v:false};
      else if (lhs === rhs) this.nzcv={n:false,z:true,c:true,v:false};
      else this.nzcv={n:false,z:false,c:true,v:false};
      return null;
    }
    // The mnemonic alone cannot separate the scalar form from the AdvSIMD
    // vector form; the operand shape does (#8732).
    if (FLOAT_ARITHMETIC[mn] !== undefined) {
      if (isFloatReg(ops[0]) && (ops[0].arr != null || ops[0].bits === 128)) return this.vectorFloatInsn(mn, ops);
      if (!isFloatReg(ops[0])) {
        throw new EmulatorFault('unsupported-instruction', `${mn} has a destination this emulator cannot interpret`, { mnemonic: mn, operands: ops.map((o) => (o && o.text) || null) });
      }
    }
    if (ops.some((op) => op?.k === 'elem')) {
      if (mn !== 'fmul' || ops[2]?.k !== 'elem' || !isFloatReg(ops[0]) || !isFloatReg(ops[1])) {
        throw new EmulatorFault('unsupported-instruction', `${mn} scalar-by-element form is not modelled`, { mnemonic: mn, operands: ops.map((op) => op?.text || null) });
      }
      const laneSize = ops[2].size === 's' ? 4 : ops[2].size === 'd' ? 8 : null;
      if (laneSize == null || this.fpSize(ops[0]) !== laneSize || this.fpSize(ops[1]) !== laneSize) {
        throw new EmulatorFault('unsupported-instruction', `${mn} scalar-by-element widths do not match`, { mnemonic: mn, operands: ops.map((op) => op?.text || null) });
      }
    }
    const a=this.fget(ops[1]), b=ops[2] ? this.fget(ops[2]) : 0;
    if (mn === 'fmov') {
      if (ops[1]?.k === 'imm') this.fset(ops[0], ops[1].float != null ? ops[1].float : Number(ops[1].value || 0n));
      else if (isFloatReg(ops[0]) && (ops[1]?.cls === 'gp' || ops[1]?.cls === 'sp' || ops[1]?.cls === 'zr')) this.setFpBits(ops[0], this.get(ops[1].text));
      else if ((ops[0]?.cls === 'gp' || ops[0]?.cls === 'sp' || ops[0]?.cls === 'zr') && isFloatReg(ops[1])) this.set(ops[0].text, this.fpBits(ops[1]));
      else if (isFloatReg(ops[0]) && isFloatReg(ops[1])) this.setFpBits(ops[0], this.fpBits(ops[1]));
      else throw new EmulatorFault('invalid-fmov-form', 'unsupported FMOV operand form');
      return null;
    }
    const arithmetic = FLOAT_ARITHMETIC[mn];
    if (arithmetic) {
      const size = this.fpSize(ops[0]);
      const raw = scalarFloatArithmeticBits(mn, this.fpOperandBits(ops[1]), ops[2] ? this.fpOperandBits(ops[2]) : 0n, size);
      this.setFpBits(ops[0], raw);
      return null;
    }
    if (mn === 'fmadd' || mn === 'fmsub' || mn === 'fnmadd' || mn === 'fnmsub') {
      const size = this.fpSize(ops[0]);
      const signBit = 1n << BigInt(size * 8 - 1);
      let aBits = this.fpBits(ops[1]);
      const bBits = this.fpBits(ops[2]);
      let cBits = this.fpBits(ops[3]);
      if (mn === 'fmsub' || mn === 'fnmadd') aBits ^= signBit;
      if (mn === 'fnmadd' || mn === 'fnmsub') cBits ^= signBit;
      this.setFpBits(ops[0], fusedMultiplyAddBits(aBits, bBits, cBits, size));
      return null;
    }
    if (mn === 'fcvt' || mn === 'fcvtd' || mn === 'fcvts') { this.fset(ops[0],a); return null; }
    if (/^(scvtf|ucvtf)$/.test(mn)) {
      const bits=ops[1]?.bits === 32 ? 32 : 64, raw=this.get(ops[1].text);
      const value=mn === 'scvtf' ? BigInt.asIntN(bits,raw) : BigInt.asUintN(bits,raw);
      const fractionBits = fixedPointFractionBits(mn, ops[2], bits);
      // The destination format must round once, directly from the integer.
      // Going through binary64 first would round twice and flip boundary
      // cases by one ULP (#5235). The fixed-point form only shifts that
      // single rounding's exponent; it is not a second conversion (#8731).
      this.setFpBits(ops[0], encodeExactFp(value, -fractionBits, this.fpSize(ops[0])));
      return null;
    }
    if (/^fcvtz[su]$/.test(mn)) {
      const bits=ops[0]?.bits === 32 || /^w/.test(ops[0]?.text || '') ? 32 : 64, unsigned=mn === 'fcvtzu'; let result=0n;
      const fractionBits = fixedPointFractionBits(mn, ops[2], bits);
      // Scaling by a power of two is exact in binary, so the truncated product
      // is the correctly rounded integer of value × 2^fbits; only the
      // saturating bounds are inexact and they are handled below.
      const source = fractionBits === 0 ? a : a * 2 ** fractionBits;
      if (!Number.isNaN(source)) {
        const t=Math.trunc(source);
        if (unsigned) { const max=(1n<<BigInt(bits))-1n; if (t<=0) result=0n; else if (!Number.isFinite(t)) result=max; else { const n=BigInt(t); result=n>max?max:n; } }
        else { const min=-(1n<<BigInt(bits-1)), max=(1n<<BigInt(bits-1))-1n; if (!Number.isFinite(t)) result=t<0?min:max; else { const n=BigInt(t); result=n<min?min:n>max?max:n; } }
      }
      this.set(ops[0].text,result); return null;
    }
    throw new Error(pick('この小数命令はまだ実行できません: ' + mn, 'Unsupported floating-point instruction: ' + mn));
  }

  // AdvSIMD element-wise floating-point arithmetic. The arrangement names the
  // elements that participate, each element is computed independently, and a
  // destination write leaves the bits above the named elements zero (#8732).
  vectorFloatInsn(mn, ops) {
    const shape = vectorElementShape(mn, ops[0]);
    const unary = mn === 'fneg' || mn === 'fabs' || mn === 'fsqrt';
    const operandCount = unary ? 2 : 3;
    if (ops.length < operandCount) {
      throw new EmulatorFault('unsupported-instruction', `${mn} needs ${operandCount} vector operands`, { mnemonic: mn, operands: ops.map((o) => (o && o.text) || null) });
    }
    for (const op of ops.slice(0, operandCount)) {
      if (!isFloatReg(op) || op.arr !== ops[0].arr) {
        throw new EmulatorFault('unsupported-arrangement', `${mn} requires every operand to use the ${ops[0].arr} arrangement`, { mnemonic: mn, operand: op });
      }
    }
    const lhs = this.fpRaw(ops[1]);
    const rhs = unary ? 0n : this.fpRaw(ops[2]);
    const elementMask = (1n << BigInt(shape.elementBytes * 8)) - 1n;
    let result = 0n;
    for (let index = 0; index < shape.count; index++) {
      const shift = BigInt(index * shape.elementBytes * 8);
      const aBits = (lhs >> shift) & elementMask;
      const bBits = unary ? 0n : (rhs >> shift) & elementMask;
      result |= scalarFloatArithmeticBits(mn, aBits, bBits, shape.elementBytes) << shift;
    }
    this.setFpVectorBits(ops[0], result);
    return null;
  }

  conditionalSelect(mn, ops) {
    const ccOp = ops[ops.length - 1];
    const cc = ccOp && ccOp.k === 'cond' ? ccOp.text : 'al';
    const taken = this.cond(cc);
    if (mn === 'cset' || mn === 'csetm') {
      this.set(ops[0].text, taken ? (mn === 'csetm' ? MASK64 : 1n) : 0n);
      return null;
    }
    const a = this.valueOf(ops[1]);
    const b = ops[2] && ops[2].k !== 'cond' ? this.valueOf(ops[2]) : a;
    let alt = b;
    if (mn === 'csinc' || mn === 'cinc') alt = b + 1n;
    if (mn === 'csinv' || mn === 'cinv') alt = ~b;
    if (mn === 'csneg' || mn === 'cneg') alt = -b;
    const inverted = /^c(inc|inv|neg)$/.test(mn);
    this.set(ops[0].text, (inverted ? !taken : taken) ? a : alt);
    return null;
  }

  setFlags(mn, a, b, result, wide) {
    const bits = wide ? 64 : 32;
    const sub = /^sub/.test(mn) || mn === 'cmp';
    const sa = BigInt.asIntN(bits, a), sb = BigInt.asIntN(bits, b), sr = BigInt.asIntN(bits, result);
    this.nzcv.n = sr < 0n;
    this.nzcv.z = BigInt.asUintN(bits, result) === 0n;
    const ua = BigInt.asUintN(bits, a), ub = BigInt.asUintN(bits, b);
    this.nzcv.c = sub ? ua >= ub : (ua + ub) > BigInt.asUintN(bits, -1n);
    this.nzcv.v = sub ? ((sa < 0n) !== (sb < 0n)) && ((sr < 0n) !== (sa < 0n))
                      : ((sa < 0n) === (sb < 0n)) && ((sr < 0n) !== (sa < 0n));
  }

  setLogicFlags(result, wide) {
    const bits = wide ? 64 : 32;
    this.nzcv.n = BigInt.asIntN(bits, result) < 0n;
    this.nzcv.z = BigInt.asUintN(bits, result) === 0n;
    this.nzcv.c = false;
    this.nzcv.v = false;
  }

  cond(cc) {
    const { n, z, c, v } = this.nzcv;
    switch (cc) {
      case 'eq': return z;
      case 'ne': return !z;
      case 'cs': case 'hs': return c;
      case 'cc': case 'lo': return !c;
      case 'mi': return n;
      case 'pl': return !n;
      case 'vs': return v;
      case 'vc': return !v;
      case 'hi': return c && !z;
      case 'ls': return !c || z;
      case 'ge': return n === v;
      case 'lt': return n !== v;
      case 'gt': return !z && n === v;
      case 'le': return z || n !== v;
      case 'al': case 'nv': return true;
      default: return false;
    }
  }

  async hookedCall(target) {
    const name=this.io.symbolFor ? this.io.symbolFor(target) : null;
    if (!name) return false;
    const plain=name.replace(/^_+/, '');
    const MAX_HOOK_BYTES=65536n;
    const invalidateExclusiveRange = (start, len) => {
      if (!this.exclusive || len <= 0n) return;
      const endExclusive = start + len, monitorEnd = this.exclusive.addr + BigInt(this.exclusive.size);
      if (!(endExclusive <= this.exclusive.addr || monitorEnd <= start)) this.exclusive = null;
    };
    // REG-DEBUG-DUMMY-SOURCE: the fault names the pointer that was passed.
    const prevalidateWriteRange = (start, len) =>
      this._assertWritable(start, len).catch(error => { throw accessFault(error, start, len, 'write'); });
    const readByte = async (start, i) => {
      const a = BigInt.asUintN(64, start + i);
      try { await this.ensure(a); return this.byteAt(a); }
      catch (error) { throw accessFault(error, start, i + 1n, 'read'); }
    };
    const allocate=async(size,zero=false)=>{
      this._syncHeapBase();
      if (size < 0n || size > this.heapSize) throw new EmulatorFault('heap-exhausted','synthetic allocation exceeds heap size',{size});
      const bump = size === 0n ? 16n : ((size + 15n) & ~15n);
      const addr=this.heap, next=addr+bump;
      if (next > this.heapBase + this.heapSize) throw new EmulatorFault('heap-exhausted','synthetic heap exceeded heap size',{heapBase:this.heapBase,heap:next});
      if (zero && size > 0n) {
        const pageBig = BigInt(PAGE);
        let cur = addr;
        const end = addr + size;
        while (cur < end) {
          const page = (cur / pageBig) * pageBig;
          const key = page.toString();
          const startOff = Number(cur - page);
          const chunkEnd = page + pageBig < end ? page + pageBig : end;
          const endOff = Number(chunkEnd - page);
          await this.ensure(cur);
          let w = this.mem.get(key);
          if (!w) { w = { data: new Uint8Array(PAGE), mask: new Uint8Array(PAGE) }; this.mem.set(key, w); }
          w.data.fill(0, startOff, endOff);
          w.mask.fill(1, startOff, endOff);
          cur = chunkEnd;
        }
        invalidateExclusiveRange(addr, size);
      }
      this.heap=next; this.heapAllocations++;
      return addr;
    };
    if (/^(malloc|operator new|Znwm|Znam)$/.test(plain)) {
      const size=this.x[0] || 16n, addr=await allocate(size,false); this.x[0]=addr;
      this.log.push({call:plain,note:pick('メモリを '+size+' バイト確保したとして続行しました → 0x'+addr.toString(16), 'Allocated '+size+' bytes (stub) → 0x'+addr.toString(16))}); return true;
    }
    if (plain === 'calloc') {
      const count=this.x[0], each=this.x[1]; if (count !== 0n && each > MASK64/count) throw new EmulatorFault('allocation-overflow','calloc size overflow');
      const size=count*each, addr=await allocate(size,true); this.x[0]=addr; this.log.push({call:'calloc',note:pick(size+' バイトをゼロ初期化して確保しました', 'Allocated and zero-initialized '+size+' bytes')}); return true;
    }
    if (/^(free|operator delete|ZdlPv|ZdaPv)$/.test(plain)) { this.log.push({call:plain,note:pick('解放は何もしません', 'No-op free')}); return true; }
    if (plain === 'strlen') {
      const p=this.x[0]; let n=0n; while (n<4096n) { if (await readByte(p,n)===0) { this.x[0]=n; this.log.push({call:'strlen',note:pick('長さ '+n+' を返しました', 'Returned length '+n)}); return true; } n++; }
      throw new EmulatorFault('unterminated-string',pick('strlen: 4096 バイト以内に終端 NUL が見つかりません', 'strlen: no NUL terminator within 4096 bytes'),{address:p});
    }
    if (/^(memcpy|memmove)$/.test(plain)) {
      const d=this.x[0],src=this.x[1],n=this.x[2]; if (n>MAX_HOOK_BYTES) throw new EmulatorFault('hook-copy-too-large',plain+pick(': コピー長が安全上限 65,536 バイトを超えました', ': copy length exceeds 65536-byte safety limit'),{size:n});
      const snapshot=new Uint8Array(Number(n));
      for(let i=0;i<snapshot.length;i++)snapshot[i]=await readByte(src,BigInt(i));
      await prevalidateWriteRange(d, n);
      for(let i=0n;i<n;i++){this.writeByte(BigInt.asUintN(64,d+i),snapshot[Number(i)]);}
      invalidateExclusiveRange(d, n);
      this.x[0]=d; this.log.push({call:plain,note:pick(n+' バイトをコピーしました', 'Copied '+n+' bytes')}); return true;
    }
    if (/^(memset|bzero)$/.test(plain)) {
      const d=this.x[0],c=plain==='bzero'?0n:this.x[1],n=plain==='bzero'?this.x[1]:this.x[2]; if(n>MAX_HOOK_BYTES) throw new EmulatorFault('hook-write-too-large',plain+pick(': 書込長が安全上限 65,536 バイトを超えました', ': write length exceeds 65536-byte safety limit'),{size:n});
      await prevalidateWriteRange(d, n);
      const byteVal=Number(c&0xffn);
      for(let i=0n;i<n;i++){this.writeByte(BigInt.asUintN(64,d+i),byteVal);}
      invalidateExclusiveRange(d, n);
      this.x[0]=d; this.log.push({call:plain,note:pick(n+' バイトを埋めました', 'Filled '+n+' bytes')}); return true;
    }
    if (/^(arc4random|rand|random)$/.test(plain)) { this.x[0]=4n; this.log.push({call:plain,note:pick('再現性を保つため、乱数は常に 4 を返します', 'Stub RNG always returns 4 (for reproducible comparison)')}); return true; }
    if (plain === 'objc_storeStrong') { await this.store(this.x[0],8,this.x[1]); this.log.push({call:plain,note:pick('strong 参照先へ新しいオブジェクトポインタを書き込みました', 'Wrote new object pointer to strong reference')}); return true; }
    if (/^objc_(retain|release|autorelease|retainAutoreleasedReturnValue)$/.test(plain)) { this.log.push({call:plain,note:pick('参照カウント操作はスキップします', 'Reference-count operation passed through')}); return 'same'; }
    return false;
  }

  registerList() {
    const out = [];
    for (let i = 0; i <= 30; i++) out.push({ name: 'x' + i, value: this.x[i] });
    out.push({ name: 'sp', value: this.sp });
    out.push({ name: 'pc', value: this.pc });
    return out;
  }

  flagText() {
    const f = this.nzcv;
    return (f.n ? 'N' : '-') + (f.z ? 'Z' : '-') + (f.c ? 'C' : '-') + (f.v ? 'V' : '-');
  }
}

function isWide(op) {
  if (!op || op.k !== 'reg') return true;
  return op.bits !== 32;
}

const REGISTER_ACCESS_BYTES = new Set([1, 2, 4, 8, 16]);

function registerAccessSize(op) {
  if (!op || op.k !== 'reg') return 8;
  const bytes = op.bits / 8;
  if (REGISTER_ACCESS_BYTES.has(bytes)) return bytes;
  throw new EmulatorFault('unsupported-access-width', `unsupported register access width: ${op.bits} bits`, { operand: op });
}

function loadSize(mn, dst) {
  if (/^(ldrb|ldrsb|ldurb|ldursb|ldxrb|ldaxrb|ldarb)$/.test(mn)) return 1;
  if (/^(ldrh|ldrsh|ldurh|ldursh|ldxrh|ldaxrh|ldarh)$/.test(mn)) return 2;
  if (/^(ldrsw|ldursw)$/.test(mn)) return 4;
  return registerAccessSize(dst);
}

function storeSize(mn, src) {
  if (/^(strb|sturb|stxrb|stlxrb|stlrb)$/.test(mn)) return 1;
  if (/^(strh|sturh|stxrh|stlxrh|stlrh)$/.test(mn)) return 2;
  return registerAccessSize(src);
}

function isFloatReg(op) { return !!op && op.k === 'reg' && (op.cls === 'fp' || op.cls === 'vec'); }

/* #8734: scalar binary16 (H) registers carry a 16-bit floating-point format the
   emulator does not model. fpSize() only distinguishes S (4 bytes) and Q
   (16 bytes) and otherwise falls through to the 8-byte double width, so
   `fmov h0, #1.0`, `fadd h1, h0, h0`, an H<->GPR fmov or an H load/store would
   silently execute as FP64 and report step.ok === true with fabricated bits
   (e.g. 1.0h + 1.0h surfacing as 0x0 through a W transfer instead of 0x4000).
   The vector path already refuses binary16 element formats through
   vectorElementShape (#8904); this applies the same "refused instead of silently
   widened to a supported format" rule to scalar H operands, before any register
   or memory state changes. S/D/Q scalar forms and vector arrangements are
   unaffected. */
function isScalarBinary16(op) {
  return !!op && op.k === 'reg' && op.cls === 'fp' && op.bits === 16;
}
function refuseScalarBinary16(mn, ops) {
  for (const op of ops || []) {
    if (isScalarBinary16(op)) {
      throw new EmulatorFault('unsupported-instruction',
        `${mn} ${op.text} uses the scalar binary16 (H) format, which this emulator does not model`,
        { mnemonic: mn, operands: (ops || []).map((o) => (o && o.text) || null) });
    }
  }
}

// Fixed-point SCVTF/UCVTF/FCVTZS/FCVTZU carry a third #fbits operand naming the
// number of fraction bits of the integer format. Absent it, the plain integer
// form applies. Anything else is an encoding this emulator must refuse to
// execute silently, and it is refused before any register state is touched.
function fixedPointFractionBits(mn, op, max) {
  if (op === undefined || op === null) return 0;
  const raw = op.k === 'imm' ? op.value : null;
  if (typeof raw !== 'bigint' || raw < 1n || raw > BigInt(max)) {
    throw new EmulatorFault('invalid-fp-immediate', `${mn} fixed-point #fbits must be in 1..${max}`, { operand: op });
  }
  return Number(raw);
}

// One semantic definition of each floating-point arithmetic operation, shared by
// the scalar form and by every element of the AdvSIMD vector form. A null
// prototype keeps a mnemonic from matching an inherited Object property.
const FLOAT_ARITHMETIC = Object.assign(Object.create(null), {
  fadd: (a, b) => a + b,
  fsub: (a, b) => a - b,
  fmul: (a, b) => a * b,
  fdiv: (a, b) => a / b,
  fneg: (a) => -a,
  fabs: (a) => Math.abs(a),
  fsqrt: (a) => Math.sqrt(a),
  fmin: (a, b) => Math.min(a, b),
  fmax: (a, b) => Math.max(a, b),
  fminnm: (a, b) => (Number.isNaN(a) !== Number.isNaN(b) ? (Number.isNaN(a) ? b : a) : Math.min(a, b)),
  fmaxnm: (a, b) => (Number.isNaN(a) !== Number.isNaN(b) ? (Number.isNaN(a) ? b : a) : Math.max(a, b)),
});

// The element-wise floating-point arrangements, exactly: 2S/4S/2D. .1D is a
// generally valid register arrangement spelling but is RESERVED for these
// AdvSIMD floating-point arithmetic encodings, and binary16/byte element
// formats need a 16-bit or byte element model this emulator does not have, so
// they are refused instead of being silently widened to a supported format.
const FLOAT_VECTOR_ARRANGEMENTS = new Map([
  ['2s', { elementBytes: 4, count: 2 }],
  ['4s', { elementBytes: 4, count: 4 }],
  ['2d', { elementBytes: 8, count: 2 }],
]);

// AdvSIMD element-wise floating-point arithmetic names the elements it operates
// on with an arrangement such as .2s. Scalar and vector forms are separated by
// that shape, and an arrangement outside the modelled set fails closed.
function vectorElementShape(mn, op) {
  const shape = typeof op?.arr === 'string' ? FLOAT_VECTOR_ARRANGEMENTS.get(op.arr) : undefined;
  if (!shape) {
    throw new EmulatorFault('unsupported-arrangement', `${mn} ${op?.arr ? op.arr + ': ' : ''}only 2S/4S/2D floating-point arrangements are modelled`, { operand: op });
  }
  return shape;
}

function pairElementSize(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls === 'fp' || op.cls === 'vec') {
    if (op.bits === 128 || /^q\d+$/i.test(op.text || '')) return null;
    if (op.bits === 32 || /^s\d+$/i.test(op.text || '')) return 4;
    return 8;
  }
  if (op.bits === 32) return 4;
  return 8;
}

function elementBits(emu, op) {
  if (isFloatReg(op)) return emu.fpBits(op);
  return emu.get(op.text);
}

function pairUnsupportedFault(mn, a, b) {
  return new EmulatorFault(
    'unsupported-instruction',
    `${mn} pair access of ${a?.text || '?'}${b ? ', ' + b.text : ''} needs 16-byte vector register state this emulator does not model`,
    { mnemonic: mn, registers: [a?.text, b?.text] },
  );
}

const FP_SCRATCH_DV = new DataView(new ArrayBuffer(8));
const FP32_FORMAT = Object.freeze({ bits:32, fracBits:23, expBits:8, bias:127, emin:-126, emax:127 });
const FP64_FORMAT = Object.freeze({ bits:64, fracBits:52, expBits:11, bias:1023, emin:-1022, emax:1023 });

function bitsToFloat(bits, size) {
  FP_SCRATCH_DV.setBigUint64(0, BigInt.asUintN(64, bits), true);
  return size === 4 ? FP_SCRATCH_DV.getFloat32(0, true) : FP_SCRATCH_DV.getFloat64(0, true);
}

function floatToBits(value, size) {
  if (size === 4) { FP_SCRATCH_DV.setFloat32(0, value, true); return BigInt(FP_SCRATCH_DV.getUint32(0, true)); }
  FP_SCRATCH_DV.setFloat64(0, value, true);
  return FP_SCRATCH_DV.getBigUint64(0, true);
}

function fpFormat(size) {
  return size === 4 ? FP32_FORMAT : FP64_FORMAT;
}
function decodeFp(bits, size) {
  const f=fpFormat(size), raw=BigInt.asUintN(f.bits,BigInt(bits));
  const sign=Number((raw>>BigInt(f.bits-1))&1n), expMask=(1n<<BigInt(f.expBits))-1n, fracMask=(1n<<BigInt(f.fracBits))-1n;
  const expField=Number((raw>>BigInt(f.fracBits))&expMask), frac=raw&fracMask;
  if (expField===Number(expMask)) return {kind:frac===0n?'inf':'nan',sign,raw,frac};
  if (expField===0) {
    if (frac===0n) return {kind:'zero',sign,raw,coefficient:0n,exponent:0};
    return {kind:'finite',sign,raw,coefficient:sign?-frac:frac,exponent:1-f.bias-f.fracBits};
  }
  const significand=(1n<<BigInt(f.fracBits))|frac;
  return {kind:'finite',sign,raw,coefficient:sign?-significand:significand,exponent:expField-f.bias-f.fracBits};
}
function defaultQuietNaN(size) { const f=fpFormat(size), expMask=(1n<<BigInt(f.expBits))-1n; return (expMask<<BigInt(f.fracBits))|(1n<<BigInt(f.fracBits-1)); }
function quietNaN(decoded,size) { const f=fpFormat(size); return decoded.raw|(1n<<BigInt(f.fracBits-1)); }
function roundShiftRightEven(value,shift) {
  if (shift<=0) return value<<BigInt(-shift);
  const s=BigInt(shift), q=value>>s, rem=value-(q<<s), half=1n<<(s-1n);
  return rem>half||(rem===half&&(q&1n))?q+1n:q;
}
function encodeExactFp(coefficient,exponent,size,zeroSign=0) {
  const f=fpFormat(size), signBit=1n<<BigInt(f.bits-1);
  if (coefficient===0n) return zeroSign?signBit:0n;
  const negative=coefficient<0n; let n=negative?-coefficient:coefficient;
  let top=n.toString(2).length-1, unbiased=top+exponent; const precision=f.fracBits+1; let significand;
  if (unbiased>=f.emin) {
    significand=roundShiftRightEven(n,top-(precision-1));
    if (significand>=(1n<<BigInt(precision))) { significand>>=1n; unbiased+=1; }
    if (unbiased>f.emax) { const all=(1n<<BigInt(f.expBits))-1n; return (negative?signBit:0n)|(all<<BigInt(f.fracBits)); }
    if (unbiased>=f.emin) {
      const expField=BigInt(unbiased+f.bias), fraction=significand-(1n<<BigInt(f.fracBits));
      return (negative?signBit:0n)|(expField<<BigInt(f.fracBits))|fraction;
    }
  }
  const subExp=f.emin-f.fracBits, delta=exponent-subExp;
  const fraction=delta>=0?n<<BigInt(delta):roundShiftRightEven(n,-delta);
  if (fraction===0n) return negative?signBit:0n;
  if (fraction>=(1n<<BigInt(f.fracBits))) return (negative?signBit:0n)|(1n<<BigInt(f.fracBits));
  return (negative?signBit:0n)|fraction;
}
function isSignalingNaN(decoded,size) {
  if (decoded?.kind !== 'nan') return false;
  const quietBit = 1n << BigInt(fpFormat(size).fracBits - 1);
  return (decoded.frac & quietBit) === 0n;
}
function processNaNs(values,size) {
  for (const value of values) if (isSignalingNaN(value,size)) return quietNaN(value,size);
  for (const value of values) if (value?.kind === 'nan') return quietNaN(value,size);
  return null;
}
function scalarFloatArithmeticBits(mn,aBits,bBits,size) {
  const width = BigInt(size * 8), signBit = 1n << (width - 1n), mask = (1n << width) - 1n;
  const aRaw = BigInt(aBits) & mask, bRaw = BigInt(bBits) & mask;
  if (mn === 'fneg') return aRaw ^ signBit;
  if (mn === 'fabs') return aRaw & ~signBit;
  const a = decodeFp(aRaw,size);
  if (mn === 'fsqrt') {
    if (a.kind === 'nan') return quietNaN(a,size);
    if (a.sign && a.kind !== 'zero') return defaultQuietNaN(size);
    return floatToBits(Math.sqrt(bitsToFloat(aRaw,size)),size);
  }
  const b = decodeFp(bRaw,size);
  if (mn === 'fmaxnm' || mn === 'fminnm') {
    if (isSignalingNaN(a,size)) return quietNaN(a,size);
    if (isSignalingNaN(b,size)) return quietNaN(b,size);
    if (a.kind === 'nan' && b.kind === 'nan') return quietNaN(a,size);
    if (a.kind === 'nan') return bRaw;
    if (b.kind === 'nan') return aRaw;
  } else {
    const nan = processNaNs([a,b],size);
    if (nan != null) return nan;
  }
  const arithmetic = FLOAT_ARITHMETIC[mn];
  return floatToBits(arithmetic(bitsToFloat(aRaw,size),bitsToFloat(bRaw,size)),size);
}
function fusedMultiplyAddBits(aBits,bBits,cBits,size) {
  const a=decodeFp(aBits,size), b=decodeFp(bBits,size), c=decodeFp(cBits,size);
  const nan = processNaNs([c,a,b],size);
  if (nan != null) return nan;
  const productSign=a.sign^b.sign;
  if ((a.kind==='inf'&&b.kind==='zero')||(a.kind==='zero'&&b.kind==='inf')) return defaultQuietNaN(size);
  if (a.kind==='inf'||b.kind==='inf') {
    if (c.kind==='inf'&&c.sign!==productSign) return defaultQuietNaN(size);
    const f=fpFormat(size), signBit=1n<<BigInt(f.bits-1), all=(1n<<BigInt(f.expBits))-1n;
    return (productSign?signBit:0n)|(all<<BigInt(f.fracBits));
  }
  if (c.kind==='inf') return c.raw;
  let product=(a.coefficient??0n)*(b.coefficient??0n);
  const productExp=(a.exponent??0)+(b.exponent??0), cc=c.coefficient??0n;
  if (product===0n&&cc===0n) return encodeExactFp(0n,0,size,productSign===c.sign?productSign:0);
  if (product===0n) return encodeExactFp(cc,c.exponent??0,size,c.sign);
  if (cc===0n) return encodeExactFp(product,productExp,size,productSign);
  const common=Math.min(productExp,c.exponent);
  const exact=(product<<BigInt(productExp-common))+(cc<<BigInt(c.exponent-common));
  return encodeExactFp(exact,common,size,0);
}

function padTo(bytes, len) {
  if (bytes.length >= len) return bytes.subarray(0, len);
  const out = new Uint8Array(len);
  out.set(bytes);
  return out;
}
