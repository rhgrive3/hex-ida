// @ts-check
/*
 * ARM64 patch assembler — extended instruction set.
 *
 * js/patch.js keeps the historical core (nop / ret / brk / mov / movz / movn /
 * b / bl / b.cond / cbz / cbnz / tbz / tbnz). Everything else a patch author
 * usually needs lives here: arithmetic, logic, compares, conditional select,
 * shifts and bitfields, multiply / divide, loads and stores (all addressing
 * modes), pairs, adr / adrp, indirect branches, PAC hints, system hints and
 * the `mov` pseudo-instruction for any 32/64-bit constant.
 *
 * Every encoding is checked against llvm-mc vectors in
 * tests/patch-studio-assembler.test.mjs. Anything this module cannot
 * encode exactly fails closed with a message; it never guesses.
 *
 * Contract: encodeArm64Extended(mn, ops, at, ctx) returns
 *   null                         — mnemonic unknown here (caller decides)
 *   { error, errorEn }           — known mnemonic, invalid operands
 *   { words: number[], lines: string[] } — one 32-bit word per line
 */

import { moviImmediate } from './ui/explain/arm64-operands.js';

export const CONDS = Object.freeze(['eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al', 'nv']);
const COND_ALIASES = Object.freeze({ hs: 'cs', lo: 'cc' });

function fail(ja, en) { return { error: ja, errorEn: en || ja }; }
function one(word, line) { return { words: [word >>> 0], lines: [line] }; }

export function condIndex(name) {
  const key = String(name || '').toLowerCase();
  return CONDS.indexOf(COND_ALIASES[key] || key);
}

/* ── operand helpers ─────────────────────────────────────────── */

/** General-purpose register view: { num, bits, sp, zr } or null. */
function gpr(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls === 'gp') return { num: op.num, bits: op.bits === 32 ? 32 : 64, sp: false, zr: false };
  if (op.cls === 'zr') return { num: 31, bits: op.bits === 32 ? 32 : 64, sp: false, zr: true };
  if (op.cls === 'sp') return { num: 31, bits: op.bits === 32 ? 32 : 64, sp: true, zr: false };
  return null;
}
/** Register that may be ZR (but not SP). */
function regZ(op) { const r = gpr(op); return r && !r.sp ? r : null; }
/** Register that may be SP (but not ZR). */
function regS(op) { const r = gpr(op); return r && !r.zr ? r : null; }
function fpr(op) { return op && op.k === 'reg' && op.cls === 'fp' ? { num: op.num, bits: op.bits } : null; }

function immValue(op, ctx) {
  if (!op) return null;
  if (op.k === 'imm') return op.value;
  if (op.k === 'other') {
    const text = String(op.text || '').replace(/^#/, '');
    if (/^-?0x[0-9a-f]+$/i.test(text)) return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text);
    if (/^-?0b[01]+$/i.test(text)) return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text);
    if (/^-?\d+$/.test(text)) return BigInt(text);
    const resolved = resolveSymbol(text, ctx);
    if (resolved != null) return resolved;
  }
  return null;
}

/** Branch / literal target: absolute address, or a symbol the host resolves. */
function targetValue(op, ctx) {
  if (!op) return null;
  if (op.k === 'imm') return op.value;
  if (op.k === 'reg' || op.k === 'mem' || op.k === 'cond') return null;
  return immValue(op, ctx);
}

function resolveSymbol(text, ctx) {
  const resolve = ctx && typeof ctx.resolveSymbol === 'function' ? ctx.resolveSymbol : null;
  if (!resolve || !text) return null;
  const m = /^([A-Za-z_.$][\w.$@]*)(?:\s*([+-])\s*(0x[0-9a-f]+|\d+))?$/i.exec(text);
  if (!m) return null;
  let base;
  try { base = resolve(m[1]); } catch { base = null; }
  if (base == null) return null;
  try { base = BigInt(base); } catch { return null; }
  if (!m[2]) return base;
  const delta = BigInt(m[3]);
  return m[2] === '+' ? base + delta : base - delta;
}

function sameWidth(...regs) { return regs.every((r) => r && r.bits === regs[0].bits); }
function regText(r) { if (r.sp) return r.bits === 64 ? 'sp' : 'wsp'; if (r.zr) return r.bits === 64 ? 'xzr' : 'wzr'; return (r.bits === 64 ? 'x' : 'w') + r.num; }
function hex(v) { const b = BigInt(v); return b < 0n ? '-0x' + (-b).toString(16) : '0x' + b.toString(16); }
function sf(r) { return r.bits === 64 ? 1 : 0; }
function widthMismatch(mn) {
  return fail(`${mn} のレジスタは同じ幅（w 同士 / x 同士）にしてください。`, `${mn}: registers must all be the same width (all w or all x).`);
}

function signedFits(v, bits) { const lim = 1n << BigInt(bits - 1); return v >= -lim && v < lim; }
function field(v, bits) { return Number(BigInt.asUintN(bits, BigInt(v))); }

/* ── bitmask immediates (AND / ORR / EOR / ANDS / TST / MOV) ─── */

export function encodeBitmaskImmediate(value, regBits) {
  const v = BigInt(value);
  const min = -(1n << BigInt(regBits - 1));
  const max = (1n << BigInt(regBits)) - 1n;
  if (v < min || v > max) return null;
  let imm = BigInt.asUintN(regBits, v);
  if (regBits === 32) imm = imm | (imm << 32n);
  const all = (1n << 64n) - 1n;
  if (imm === 0n || imm === all) return null;
  let size = 64;
  while (size > 2) {
    const half = size / 2;
    const mask = (1n << BigInt(half)) - 1n;
    if (((imm >> BigInt(half)) & mask) !== (imm & mask)) break;
    size = half;
  }
  const emask = (1n << BigInt(size)) - 1n;
  const elt = imm & emask;
  let ones = 0;
  for (let i = 0; i < size; i++) if ((elt >> BigInt(i)) & 1n) ones++;
  const run = (1n << BigInt(ones)) - 1n;
  const ror = (x, r) => (r === 0 ? x : ((x >> BigInt(r)) | (x << BigInt(size - r))) & emask);
  for (let r = 0; r < size; r++) {
    if (ror(run, r) === elt) {
      const n = size === 64 ? 1 : 0;
      if (regBits === 32 && n) return null;
      const imms = ((-size << 1) | (ones - 1)) & 0x3f;
      return { n, immr: r, imms };
    }
  }
  return null;
}

/* ── mov #imm (pseudo) ───────────────────────────────────────── */

function chunks(value, regBits) {
  const v = BigInt.asUintN(regBits, value);
  const out = [];
  for (let i = 0; i < regBits / 16; i++) out.push(Number((v >> BigInt(i * 16)) & 0xffffn));
  return out;
}

/**
 * Materialize any constant into a register. Prefers one instruction
 * (MOVZ, MOVN, ORR bitmask) exactly like llvm-mc, otherwise MOVZ/MOVN + MOVK.
 */
export function encodeMovImmediate(dst, value) {
  const bits = dst.bits;
  const min = -(1n << BigInt(bits - 1));
  const max = (1n << BigInt(bits)) - 1n;
  if (value < min || value > max) {
    return fail(`${bits} ビットレジスタに入らない値です（${hex(value)}）。`, `Value ${hex(value)} does not fit a ${bits}-bit register.`);
  }
  const c = chunks(value, bits);
  const rd = dst.num;
  const s = sf(dst);
  const name = regText(dst);
  const nonZero = c.map((x, i) => [x, i]).filter(([x]) => x !== 0);
  const nonOnes = c.map((x, i) => [x, i]).filter(([x]) => x !== 0xffff);
  if (nonZero.length <= 1) {
    const [x, hw] = nonZero[0] || [0, 0];
    return one((s << 31) | (0xA5 << 23) | (hw << 21) | (x << 5) | rd, `movz ${name}, #${hex(x)}${hw ? ', lsl #' + hw * 16 : ''}`);
  }
  if (nonOnes.length <= 1) {
    const [x, hw] = nonOnes[0] || [0xffff, 0];
    const inv = (~x) & 0xffff;
    return one((s << 31) | (0x25 << 23) | (hw << 21) | (inv << 5) | rd, `movn ${name}, #${hex(inv)}${hw ? ', lsl #' + hw * 16 : ''}`);
  }
  if (!dst.zr) {
    const bm = encodeBitmaskImmediate(value, bits);
    if (bm) return one((s << 31) | 0x32000000 | (bm.n << 22) | (bm.immr << 16) | (bm.imms << 10) | (31 << 5) | rd, `orr ${name}, ${bits === 64 ? 'xzr' : 'wzr'}, #${hex(BigInt.asUintN(bits, value))}`);
  }
  const useNot = nonOnes.length < nonZero.length;
  const words = [];
  const lines = [];
  const first = useNot ? nonOnes[0] : nonZero[0];
  if (useNot) {
    const inv = (~first[0]) & 0xffff;
    words.push(((s << 31) | (0x25 << 23) | (first[1] << 21) | (inv << 5) | rd) >>> 0);
    lines.push(`movn ${name}, #${hex(inv)}${first[1] ? ', lsl #' + first[1] * 16 : ''}`);
  } else {
    words.push(((s << 31) | (0xA5 << 23) | (first[1] << 21) | (first[0] << 5) | rd) >>> 0);
    lines.push(`movz ${name}, #${hex(first[0])}${first[1] ? ', lsl #' + first[1] * 16 : ''}`);
  }
  const rest = (useNot ? nonOnes : nonZero).slice(1);
  for (const [x, hw] of rest) {
    words.push(((s << 31) | (0xE5 << 23) | (hw << 21) | (x << 5) | rd) >>> 0);
    lines.push(`movk ${name}, #${hex(x)}${hw ? ', lsl #' + hw * 16 : ''}`);
  }
  return { words, lines };
}

/* ── encoders by family ──────────────────────────────────────── */

const ADDSUB = Object.freeze({ add: [0, 0], adds: [0, 1], sub: [1, 0], subs: [1, 1] });
const EXTEND = Object.freeze({ uxtb: 0, uxth: 1, uxtw: 2, uxtx: 3, sxtb: 4, sxth: 5, sxtw: 6, sxtx: 7 });
const SHIFT = Object.freeze({ lsl: 0, lsr: 1, asr: 2, ror: 3 });

function rejectShift(mn, ...opsList) {
  for (const op of opsList) {
    if (op && op.shift) {
      return fail(`${mn} ではシフト・拡張指定（${op.shift.op}）は使えません。`, `${mn}: shift/extend (${op.shift.op}) is not allowed on this operand.`);
    }
  }
  return null;
}

function addSub(mn, rdOp, rnOp, rmOp) {
  const shErr = rejectShift(mn, rdOp, rnOp);
  if (shErr) return shErr;
  const [op, S] = ADDSUB[mn];
  const imm = rmOp && (rmOp.k === 'imm' || rmOp.k === 'other') ? immValue(rmOp) : null;
  if (imm != null) {
    const rd = S ? regZ(rdOp) : regS(rdOp);
    const rn = regS(rnOp);
    if (!rd || !rn) return fail(`${mn} の書き込み先 / 元のレジスタが読めません（即値形式では ${S ? 'Rd に SP は使えません' : 'ZR は使えません'}）。`, `${mn}: cannot read destination/source register (immediate form ${S ? 'does not allow SP as Rd' : 'does not allow ZR'}).`);
    if (!sameWidth(rd, rn)) return widthMismatch(mn);
    let value = imm;
    let opBit = op;
    let shift = 0;
    const explicit = rmOp.shift;
    if (explicit) {
      if (explicit.op !== 'lsl' || (explicit.amount !== 0 && explicit.amount !== 12)) return fail(`${mn} の即値シフトは lsl #0 か lsl #12 だけです。`, `${mn}: immediate shift must be lsl #0 or lsl #12.`);
      shift = explicit.amount === 12 ? 1 : 0;
    }
    if (value < 0n) { value = -value; opBit ^= 1; }
    if (!explicit && value > 0xfffn && (value & 0xfffn) === 0n && (value >> 12n) <= 0xfffn) { value >>= 12n; shift = 1; }
    if (value > 0xfffn) return fail(`${mn} の即値は 0〜4095（または 4096 の倍数で 0xFFF000 まで）です。大きな値は mov で別レジスタに入れてから使ってください。`, `${mn}: immediate must be 0–4095 (or a multiple of 4096 up to 0xFFF000). Load larger values with mov first.`);
    const word = (sf(rd) << 31) | (opBit << 30) | (S << 29) | 0x11000000 | (shift << 22) | (Number(value) << 10) | (rn.num << 5) | rd.num;
    return { word };
  }
  const rmReg = gpr(rmOp);
  if (!rmReg || rmReg.sp) return fail(`${mn} の 3 つ目は即値か汎用レジスタです。`, `${mn}: third operand must be an immediate or a general register.`);
  const rdAny = gpr(rdOp);
  const rnAny = gpr(rnOp);
  if (!rdAny || !rnAny) return fail(`${mn} のレジスタが読めません。`, `${mn}: cannot read registers.`);
  const sh = rmOp.shift;
  const wantsExtend = (sh && EXTEND[sh.op] != null) || rdAny.sp || rnAny.sp || (rmReg.bits !== rdAny.bits);
  if (wantsExtend) {
    const rd = S ? regZ(rdOp) : regS(rdOp);
    const rn = regS(rnOp);
    if (!rd || !rn || !sameWidth(rd, rn)) return fail(`${mn}（拡張レジスタ形式）のレジスタ指定が正しくありません。`, `${mn} (extended register): invalid registers.`);
    let option;
    let amount = 0;
    if (sh && EXTEND[sh.op] != null) { option = EXTEND[sh.op]; amount = sh.amount ?? 0; }
    else if (!sh || sh.op === 'lsl') { option = rd.bits === 64 ? 3 : 2; amount = sh ? sh.amount : 0; }
    else return fail(`${mn}: SP と一緒に使えるのは lsl / uxt* / sxt* だけです。`, `${mn}: only lsl / uxt* / sxt* may be combined with SP.`);
    if (!Number.isInteger(amount) || amount < 0 || amount > 4) return fail(`${mn}: 拡張のシフト量は 0〜4 です。`, `${mn}: extend shift amount must be 0–4.`);
    const needX = (option & 3) === 3;
    if (rd.bits === 64 && needX !== (rmReg.bits === 64)) return fail(`${mn}: uxtx / sxtx / lsl は x レジスタ、それ以外は w レジスタを 3 つ目に書いてください。`, `${mn}: use an x register with uxtx/sxtx/lsl and a w register with other extends.`);
    if (rd.bits === 32 && rmReg.bits !== 32) return widthMismatch(mn);
    const word = (sf(rd) << 31) | (op << 30) | (S << 29) | 0x0B200000 | (rmReg.num << 16) | (option << 13) | (amount << 10) | (rn.num << 5) | rd.num;
    return { word };
  }
  const rd = regZ(rdOp);
  const rn = regZ(rnOp);
  if (!sameWidth(rd, rn, rmReg)) return widthMismatch(mn);
  let shift = 0;
  let amount = 0;
  if (sh) {
    if (SHIFT[sh.op] == null || sh.op === 'ror') return fail(`${mn} のシフトは lsl / lsr / asr です。`, `${mn}: shift must be lsl / lsr / asr.`);
    shift = SHIFT[sh.op];
    amount = sh.amount;
    if (!Number.isInteger(amount) || amount < 0 || amount >= rd.bits) return fail(`${mn}: シフト量は 0〜${rd.bits - 1} です。`, `${mn}: shift amount must be 0–${rd.bits - 1}.`);
  }
  const word = (sf(rd) << 31) | (op << 30) | (S << 29) | 0x0B000000 | (shift << 22) | (rmReg.num << 16) | (amount << 10) | (rn.num << 5) | rd.num;
  return { word };
}

const LOGIC = Object.freeze({
  and: { opc: 0, n: 0, imm: true }, bic: { opc: 0, n: 1 }, orr: { opc: 1, n: 0, imm: true }, orn: { opc: 1, n: 1 },
  eor: { opc: 2, n: 0, imm: true }, eon: { opc: 2, n: 1 }, ands: { opc: 3, n: 0, imm: true }, bics: { opc: 3, n: 1 },
});

function logical(mn, rdOp, rnOp, rmOp) {
  const shErr = rejectShift(mn, rdOp, rnOp);
  if (shErr) return shErr;
  const spec = LOGIC[mn];
  const imm = rmOp && (rmOp.k === 'imm' || rmOp.k === 'other') ? immValue(rmOp) : null;
  if (imm != null) {
    if (rmOp.shift) return fail(`${mn} の即値形式ではシフト指定は使えません。`, `${mn}: shift is not allowed with an immediate operand.`);
    if (!spec.imm) return fail(`${mn} は即値を取れません。`, `${mn} does not take an immediate.`);
    const rd = spec.opc === 3 ? regZ(rdOp) : regS(rdOp);
    const rn = regZ(rnOp);
    if (!rd || !rn || !sameWidth(rd, rn)) return widthMismatch(mn);
    const min = -(1n << BigInt(rd.bits - 1));
    const max = (1n << BigInt(rd.bits)) - 1n;
    if (imm < min || imm > max) {
      return fail(`${mn}: ${rd.bits} ビットレジスタの範囲外の即値です（${hex(imm)}）。`, `${mn}: immediate ${hex(imm)} is out of range for ${rd.bits}-bit register.`);
    }
    const bm = encodeBitmaskImmediate(imm, rd.bits);
    if (!bm) return fail(`${hex(imm)} は ${mn} の即値（ビットマスク）として表せません。mov で別レジスタに入れてから使ってください。`, `${hex(imm)} is not encodable as a ${mn} bitmask immediate. Load it with mov first.`);
    return { word: (sf(rd) << 31) | (spec.opc << 29) | 0x12000000 | (bm.n << 22) | (bm.immr << 16) | (bm.imms << 10) | (rn.num << 5) | rd.num };
  }
  const rd = regZ(rdOp);
  const rn = regZ(rnOp);
  const rm = regZ(rmOp);
  if (!rd || !rn || !rm) return fail(`${mn} のレジスタが読めません（SP は使えません）。`, `${mn}: cannot read registers (SP not allowed).`);
  if (!sameWidth(rd, rn, rm)) return widthMismatch(mn);
  let shift = 0;
  let amount = 0;
  if (rmOp.shift) {
    if (SHIFT[rmOp.shift.op] == null) return fail(`${mn} のシフトは lsl / lsr / asr / ror です。`, `${mn}: shift must be lsl / lsr / asr / ror.`);
    shift = SHIFT[rmOp.shift.op];
    amount = rmOp.shift.amount;
    if (!Number.isInteger(amount) || amount < 0 || amount >= rd.bits) return fail(`${mn}: シフト量は 0〜${rd.bits - 1} です。`, `${mn}: shift amount must be 0–${rd.bits - 1}.`);
  }
  return { word: (sf(rd) << 31) | (spec.opc << 29) | 0x0A000000 | (shift << 22) | (spec.n << 21) | (rm.num << 16) | (amount << 10) | (rn.num << 5) | rd.num };
}

function bitfield(base, rd, rn, immr, imms) {
  const n = rd.bits === 64 ? 1 : 0;
  return ((sf(rd) << 31) | base | (n << 22) | (immr << 16) | (imms << 10) | (rn.num << 5) | rd.num) >>> 0;
}
const UBFM = 0x53000000;
const SBFM = 0x13000000;
const BFM = 0x33000000;

const CSEL = Object.freeze({ csel: [0, 0], csinc: [0, 1], csinv: [1, 0], csneg: [1, 1] });

/* ── loads / stores ──────────────────────────────────────────── */

// mnemonic -> function(rtOp) => { size, v, opc, scale } | error
function lsSpec(mn, rtOp) {
  const load = mn.startsWith('ld');
  const base = mn.replace(/^ld(u)?r|^st(u)?r/, '');
  const gp = regZ(rtOp);
  const fp = fpr(rtOp);
  if (base === '') {
    if (gp) return { size: gp.bits === 64 ? 3 : 2, v: 0, opc: load ? 1 : 0, scale: gp.bits === 64 ? 3 : 2 };
    if (fp) {
      const table = { 8: 0, 16: 1, 32: 2, 64: 3 };
      if (fp.bits === 128) return { size: 0, v: 1, opc: load ? 3 : 2, scale: 4 };
      if (table[fp.bits] == null) return null;
      return { size: table[fp.bits], v: 1, opc: load ? 1 : 0, scale: table[fp.bits] };
    }
    return null;
  }
  if (!gp) return null;
  if (base === 'b' || base === 'h') {
    if (gp.bits !== 32) return null;
    return { size: base === 'b' ? 0 : 1, v: 0, opc: load ? 1 : 0, scale: base === 'b' ? 0 : 1 };
  }
  if (!load) return null;
  if (base === 'sb' || base === 'sh') return { size: base === 'sb' ? 0 : 1, v: 0, opc: gp.bits === 64 ? 2 : 3, scale: base === 'sb' ? 0 : 1 };
  if (base === 'sw') return gp.bits === 64 ? { size: 2, v: 0, opc: 2, scale: 2 } : null;
  return null;
}

const LS_MNEMONICS = new Set(['ldr', 'str', 'ldrb', 'strb', 'ldrh', 'strh', 'ldrsb', 'ldrsh', 'ldrsw',
  'ldur', 'stur', 'ldurb', 'sturb', 'ldurh', 'sturh', 'ldursb', 'ldursh', 'ldursw']);

function loadStore(mn, ops, at, ctx) {
  const unscaledOnly = /^(ld|st)ur/.test(mn);
  if (ops.length !== 2) return fail(`${mn} はレジスタとメモリ（[x1, #8] など）の 2 つで指定してください。`, `${mn} takes a register and a memory operand such as [x1, #8].`);
  const shErr = rejectShift(mn, ops[0]);
  if (shErr) return shErr;
  const normalized = unscaledOnly ? mn.replace(/^(ld|st)ur/, '$1r') : mn;
  const spec = lsSpec(normalized, ops[0]);
  if (!spec) return fail(`${mn} にこのレジスタ（${ops[0]?.text || '?'}）は使えません。`, `${mn}: register ${ops[0]?.text || '?'} is not valid here.`);
  const rt = ops[0].num;
  const mem = ops[1];
  if (mem.k !== 'mem') {
    if (mem.shift) return rejectShift(mn, mem);
    if (unscaledOnly || !mn.startsWith('ldr') || mn === 'ldrb' || mn === 'ldrh' || mn === 'ldrsb' || mn === 'ldrsh') {
      return fail(`${mn} の 2 つ目は [x1, #8] のようなメモリで書いてください。`, `${mn}: second operand must be memory such as [x1, #8].`);
    }
    const target = targetValue(mem, ctx);
    if (target == null) return fail('読み込み元のアドレスが読めません（0x… か [x1, #8] の形で書いてください）。', 'Cannot read the load address (use 0x… or [x1, #8]).');
    const delta = BigInt(target) - BigInt(at);
    if (delta % 4n !== 0n) return fail('リテラルの位置は 4 バイト境界で指定してください。', 'Literal address must be 4-byte aligned.');
    const imm19 = delta / 4n;
    if (!signedFits(imm19, 19)) return fail('リテラルが遠すぎます（±1 MB まで）。adrp + ldr を使ってください。', 'Literal is out of range (±1 MB). Use adrp + ldr.');
    let opcBits;
    if (mn === 'ldrsw') opcBits = 0x98000000;
    else if (spec.v === 0) opcBits = spec.size === 3 ? 0x58000000 : 0x18000000;
    else opcBits = spec.scale === 2 ? 0x1C000000 : spec.scale === 3 ? 0x5C000000 : spec.scale === 4 ? 0x9C000000 : null;
    if (opcBits == null) return fail(`${mn} のこのレジスタではリテラル読み込みができません。`, `${mn}: literal load is not available for this register.`);
    return { word: opcBits | (field(imm19, 19) << 5) | rt };
  }
  const baseReg = regS(mem.base);
  if (!baseReg || baseReg.bits !== 64) return fail('メモリのベースは x レジスタか sp で指定してください。', 'Memory base must be an x register or sp.');
  const common = (spec.size << 30) | (spec.v << 26) | (spec.opc << 22) | (baseReg.num << 5) | rt;
  if (mem.index) {
    if (unscaledOnly || mem.mode !== 'offset') return fail(`${mn} ではレジスタオフセットは使えません。`, `${mn}: register offset is not allowed here.`);
    const idx = regZ(mem.index);
    if (!idx) return fail('インデックスのレジスタが読めません。', 'Cannot read the index register.');
    const sh = mem.shift;
    let option;
    if (!sh || sh.op === 'lsl') option = 3;
    else if (EXTEND[sh.op] != null && [2, 3, 6, 7].includes(EXTEND[sh.op])) option = EXTEND[sh.op];
    else return fail('インデックスの拡張は lsl / uxtw / sxtw / sxtx です。', 'Index extend must be lsl / uxtw / sxtw / sxtx.');
    if (((option & 1) === 1) !== (idx.bits === 64)) return fail('uxtw / sxtw には w レジスタ、lsl / sxtx には x レジスタを使ってください。', 'Use a w index with uxtw/sxtw and an x index with lsl/sxtx.');
    let s = 0;
    if (sh && sh.amount != null) {
      if (sh.amount === spec.scale) s = 1;
      else if (sh.amount !== 0) return fail(`インデックスのシフト量は 0 か ${spec.scale} です。`, `Index shift must be 0 or ${spec.scale}.`);
    }
    return { word: common | 0x38200800 | (idx.num << 16) | (option << 13) | (s << 12) };
  }
  if (mem.shift) return rejectShift(mn, mem);
  if (mem.mode === 'pre' || mem.mode === 'post') {
    if (unscaledOnly) return fail(`${mn} は書き戻し（! や事後加算）を使えません。`, `${mn} does not support writeback.`);
    const disp = mem.mode === 'pre' ? (mem.disp?.value ?? 0n) : (mem.writebackDisp?.value ?? null);
    if (disp == null) return fail('書き戻しの量が読めません。', 'Cannot read the writeback amount.');
    if (!signedFits(disp, 9)) return fail('書き戻しの量は -256〜255 です。', 'Writeback amount must be -256–255.');
    if (!spec.v && rt !== 31 && rt === baseReg.num) return writebackOverlap(mn, ops[0], mem.base);
    return { word: common | 0x38000000 | (field(disp, 9) << 12) | ((mem.mode === 'pre' ? 3 : 1) << 10) };
  }
  const disp = mem.disp?.value ?? 0n;
  const scale = BigInt(spec.scale);
  if (!unscaledOnly && disp >= 0n && (disp & ((1n << scale) - 1n)) === 0n && (disp >> scale) <= 0xfffn) {
    return { word: common | 0x39000000 | (Number(disp >> scale) << 10) };
  }
  if (signedFits(disp, 9)) return { word: common | 0x38000000 | (field(disp, 9) << 12) };
  return fail(`オフセット ${hex(disp)} は ${mn} で表せません（0〜${(4095n << scale).toString()} の ${1n << scale} の倍数か、-256〜255）。`, `Offset ${hex(disp)} is not encodable for ${mn} (multiple of ${1n << scale} up to ${(4095n << scale).toString()}, or -256–255).`);
}

// REG-PATCH-UNPREDICTABLE (tests/patch-encoding-guards.test.mjs): the editor
// accepted `str w30, [x30], #12` and `ldp x0, x0, [x3]`. The architecture
// leaves their result open, and llvm-mc refuses them. The zero register and sp
// share number 31 but never overlap.
function writebackOverlap(mn, reg, base) {
  return fail(`${mn} の書き戻しでは、${reg.text} と書き戻すベース ${base.text ?? 'レジスタ'} を同じレジスタにできません（動作が CPU 次第になります）。`,
    `${mn} with writeback cannot use ${reg.text} as both data and base (${base.text ?? 'register'}): the result is unpredictable.`);
}

function loadStorePair(mn, ops) {
  const load = mn.startsWith('ldp');
  if (ops.length !== 3 || ops[2].k !== 'mem') return fail(`${mn} はレジスタ 2 個とメモリ（[sp, #16] など）で指定してください。`, `${mn} takes two registers and memory such as [sp, #16].`);
  const shErr = rejectShift(mn, ops[0], ops[1], ops[2]);
  if (shErr) return shErr;
  let opc; let v; let scale;
  const g1 = regZ(ops[0]); const g2 = regZ(ops[1]);
  const f1 = fpr(ops[0]); const f2 = fpr(ops[1]);
  if (mn === 'ldpsw') {
    if (!g1 || !g2 || g1.bits !== 64 || g2.bits !== 64) return fail('ldpsw は x レジスタ 2 個です。', 'ldpsw takes two x registers.');
    opc = 1; v = 0; scale = 2;
  } else if (g1 && g2) {
    if (!sameWidth(g1, g2)) return widthMismatch(mn);
    opc = g1.bits === 64 ? 2 : 0; v = 0; scale = g1.bits === 64 ? 3 : 2;
  } else if (f1 && f2 && f1.bits === f2.bits && [32, 64, 128].includes(f1.bits)) {
    opc = f1.bits === 32 ? 0 : f1.bits === 64 ? 1 : 2; v = 1; scale = f1.bits === 32 ? 2 : f1.bits === 64 ? 3 : 4;
  } else {
    return fail(`${mn} のレジスタは同じ種類・同じ幅の 2 個にしてください。`, `${mn}: both registers must be the same kind and width.`);
  }
  const mem = ops[2];
  const baseReg = regS(mem.base);
  if (!baseReg || baseReg.bits !== 64 || mem.index) return fail('メモリのベースは x レジスタか sp で、オフセットは即値です。', 'Memory base must be an x register or sp with an immediate offset.');
  const mode = mem.mode === 'post' ? 1 : mem.mode === 'pre' ? 3 : 2;
  const disp = mem.mode === 'post' ? (mem.writebackDisp?.value ?? null) : (mem.disp?.value ?? 0n);
  if (disp == null) return fail('オフセットが読めません。', 'Cannot read the offset.');
  const unit = 1n << BigInt(scale);
  if (disp % unit !== 0n) return fail(`${mn} のオフセットは ${unit} の倍数です。`, `${mn}: offset must be a multiple of ${unit}.`);
  const imm7 = disp / unit;
  if (!signedFits(imm7, 7)) return fail(`${mn} のオフセットは ${-64n * unit}〜${63n * unit} です。`, `${mn}: offset must be ${-64n * unit}–${63n * unit}.`);
  if (load && ops[0].num === ops[1].num) {
    return fail(`${mn} の読み込み先に同じレジスタ（${ops[0].text}）を 2 回は使えません（動作が CPU 次第になります）。`, `${mn} cannot load into the same register (${ops[0].text}) twice: the result is unpredictable.`);
  }
  if (!v && mode !== 2 && baseReg.num !== 31 && (ops[0].num === baseReg.num || ops[1].num === baseReg.num)) {
    return writebackOverlap(mn, ops[0].num === baseReg.num ? ops[0] : ops[1], mem.base);
  }
  const word = (opc << 30) | 0x28000000 | (v << 26) | (mode << 23) | ((load ? 1 : 0) << 22) | (field(imm7, 7) << 15) | (ops[1].num << 10) | (baseReg.num << 5) | ops[0].num;
  return { word };
}

/* Scalar floating-point forms in the manual, synchronous patch editor. */
const FP_BIN = Object.freeze({ fmul: 0, fdiv: 1, fadd: 2, fsub: 3, fmax: 4, fmin: 5, fmaxnm: 6, fminnm: 7, fnmul: 8 });
const FP_UNARY = Object.freeze({ fabs: 1, fneg: 2, fsqrt: 3, frintn: 8, frintp: 9, frintm: 10, frintz: 11, frinta: 12, frintx: 14, frinti: 15 });
const FP_FUSED = Object.freeze({ fmadd: 0, fmsub: 0x8000, fnmadd: 0x200000, fnmsub: 0x208000 });
// Ordinary whole-register AdvSIMD forms. The second base is the optional FP16 encoding;
// indexed lanes use different opcodes and must not silently take this path.
const VEC_FP = Object.freeze({
  fmul:[0x2e20dc00,0x2e401c00], fadd:[0x0e20d400,0x0e401400], fdiv:[0x2e20fc00,0x2e403c00],
  fsub:[0x0ea0d400,0x0ec01400], fmax:[0x0e20f400,0x0e403400], fmin:[0x0ea0f400,0x0ec03400],
  fmaxnm:[0x0e20c400,0x0e400400], fminnm:[0x0ea0c400,0x0ec00400],
  fmla:[0x0e20cc00,0x0e400c00], fmls:[0x0ea0cc00,0x0ec00c00],
  fabs:[0x0ea0f800,0x0ef8f800], fneg:[0x2ea0f800,0x2ef8f800], fsqrt:[0x2ea1f800,0x2ef9f800],
});
const GP_ROUNDED = Object.freeze({ fcvtns:0, fcvtnu:1, fcvtas:4, fcvtau:5, fcvtps:8, fcvtpu:9, fcvtms:16, fcvtmu:17 });
const GPR_UNARY = Object.freeze({ rbit: 0, rev16: 1, rev32: 2, rev: 2, clz: 4, cls: 5 });
const SCALAR_FP = ['fmov', 'fcmp', 'fcmpe', 'scvtf', 'ucvtf', 'fcvtzs', 'fcvtzu', 'fcsel', 'fcvt', ...Object.keys(FP_BIN), ...Object.keys(FP_FUSED), ...Object.keys(FP_UNARY)];

// REG-SCALAR-FP (tests/patch-studio-assembler.test.mjs): #1.0 has imm8
// 0x70. Match the exact decimal spelling of VFPExpandImm values so e.g.
// #1.00000000000000001 cannot round to a different, encodable operand.
function fpImmediate(text) {
  if (/^#0x[0-9a-f]{1,2}$/.test(text)) return Number(text.slice(1));
  if (!/^#-?\d+(?:\.\d+)?$/.test(text)) return null;
  const decimal = text.slice(1).replace(/^(-?)0+(?=\d)/, '$1').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  for (let imm = 0; imm < 256; ++imm) {
    const exponent = ((imm >> 4) & 3) - ((imm & 64) ? 3 : -1);
    const value = (imm & 128 ? -1 : 1) * (1 + (imm & 15) / 16) * 2 ** exponent;
    if (String(value) === decimal) return imm;
  }
  return null;
}

function scalarFP(mn, ops, line) {
  const binary = Object.hasOwn(FP_BIN, mn);
  const unary = Object.hasOwn(FP_UNARY, mn);
  const fused = Object.hasOwn(FP_FUSED, mn);
  const convert = ['scvtf','ucvtf','fcvtzs','fcvtzu'].includes(mn);
  const count = fused || mn === 'fcsel' ? arity(mn, ops, 4) : binary ? arity(mn, ops, 3) : convert ? arity(mn, ops, 2, 3) : arity(mn, ops, 2);
  if (count) return count;
  const [d, n, m, a] = ops.map(op => {
    const r = fpr(op);
    return r && (r.bits === 32 || r.bits === 64 || (r.bits === 16 && (binary || unary || fused || mn === 'fcsel' || mn === 'fcvt'))) ? r : null;
  });
  const invalid = () => fail(mn + ' のレジスタの種類・幅または即値が正しくありません。',
    mn + ': invalid register type, width, condition or immediate.');
  const type = r => r.bits === 16 ? 3 : sf(r);
  if (binary || unary || fused || mn === 'fcsel') {
    if (!(unary ? sameWidth(d, n) : fused ? sameWidth(d, n, m, a) : sameWidth(d, n, m))) return invalid();
    const regs = (type(d) << 22) | (n.num << 5) | d.num;
    if (unary) return one(0x1e204000 | (FP_UNARY[mn] << 15) | regs, line);
    if (binary) return one(0x1e200800 | (FP_BIN[mn] << 12) | (m.num << 16) | regs, line);
    if (fused) return one(0x1f000000 | FP_FUSED[mn] | (m.num << 16) | (a.num << 10) | regs, line);
    const cond = condIndex(ops[3].text);
    return cond < 0 ? invalid() : one(0x1e200c00 | (m.num << 16) | (cond << 12) | regs, line);
  }
  if (mn === 'fcvt') {
    if (!d || !n || d.bits === n.bits) return invalid();
    return one(0x1e224000 | (type(n) << 22) | (type(d) << 15) | (n.num << 5) | d.num, line);
  }
  if (mn === 'fcmp' || mn === 'fcmpe') {
    const zero = /^#0+\.0+$/.test(ops[1].text);
    if (!d || (!zero && !sameWidth(d, n))) return invalid();
    return one(0x1e202000 | (mn === 'fcmpe' ? 16 : 0) | (sf(d) << 22) | (zero ? 8 : n.num << 16) | (d.num << 5), line);
  }
  if (mn === 'fmov') {
    if (sameWidth(d, n)) return one(0x1e204000 | (sf(d) << 22) | (n.num << 5) | d.num, line);
    if (d && ops[1].k === 'imm') {
      const text = ops[1].text;
      if (/^#0+(?:\.0+)?$/.test(text)) return one((d.bits === 64 ? 0x9e6703e0 : 0x1e2703e0) | d.num, line);
      const imm = fpImmediate(text);
      return imm == null ? invalid() : one(0x1e201000 | (sf(d) << 22) | (imm << 13) | d.num, line);
    }
    const gp = regZ(ops[d ? 1 : 0]);
    if (!sameWidth(d || n, gp)) return invalid();
    return one((d ? 0x1e270000 : 0x1e260000) | (sf(gp) << 31) | (sf(gp) << 22) | (ops[1].num << 5) | ops[0].num, line);
  }
  const toFloat = mn === 'scvtf' || mn === 'ucvtf';
  const unsigned = mn === 'ucvtf' || mn === 'fcvtzu';
  const fp = toFloat ? d : n;
  const gp = regZ(ops[toFloat ? 1 : 0]);
  if (!fp || (!gp && !sameWidth(d, n))) return invalid();
  const scaled = ops.length === 3;
  const scale = scaled ? immValue(ops[2]) : 0n;
  const width = gp ? gp.bits : fp.bits;
  if (scaled && (scale == null || scale < 1n || scale > BigInt(width))) return invalid();
  const regs = (ops[1].num << 5) | ops[0].num;
  if (!gp) {
    const u = unsigned ? 0x20000000 : 0;
    if (scaled) return one((toFloat ? 0x5f00e400 : 0x5f00fc00) | u | ((width * 2 - Number(scale)) << 16) | regs, line);
    return one((toFloat ? 0x5e21d800 : 0x5ea1b800) | u | (sf(fp) << 22) | regs, line);
  }
  const base = toFloat ? 0x1e020000 : 0x1e180000;
  const fraction = scaled ? ((64 - Number(scale)) << 10) : (1 << 21);
  return one(base | (unsigned ? 1 << 16 : 0) | (sf(gp) << 31) | (sf(fp) << 22) | fraction | regs, line);
}

/* ── fixed system words ──────────────────────────────────────── */

const FIXED = Object.freeze({
  yield: 0xD503203F, wfe: 0xD503205F, wfi: 0xD503207F, sev: 0xD503209F, sevl: 0xD50320BF,
  isb: 0xD5033FDF, paciasp: 0xD503233F, pacibsp: 0xD503237F, autiasp: 0xD50323BF, autibsp: 0xD50323FF,
  paciaz: 0xD503231F, pacibz: 0xD503235F, autiaz: 0xD503239F, autibz: 0xD50323DF, xpaclri: 0xD50320FF,
  retaa: 0xD65F0BFF, retab: 0xD65F0FFF, eret: 0xD69F03E0, drps: 0xD6BF03E0, clrex: 0xD5033F5F,
});
const BARRIER_OPTIONS = Object.freeze({ oshld: 1, oshst: 2, osh: 3, nshld: 5, nshst: 6, nsh: 7, ishld: 9, ishst: 10, ish: 11, ld: 13, st: 14, sy: 15 });

/* ── main entry ──────────────────────────────────────────────── */

function arity(mn, ops, ...allowed) {
  if (allowed.includes(ops.length)) return null;
  return fail(`${mn} のオペランドの数が違います（${allowed.join(' か ')} 個）。`, `${mn}: wrong number of operands (expected ${allowed.join(' or ')}).`);
}

function wrap(res, line) {
  if (!res) return null;
  if (res.error) return res;
  if (Array.isArray(res.words)) return res;
  return one(res.word, line);
}

export function encodeArm64Extended(mnRaw, ops, at, ctx = {}, line = '') {
  const mn = String(mnRaw || '').toLowerCase();
  const pc = BigInt.asUintN(64, BigInt(at ?? 0n));
  let e;
  if (mn === 'movi') {
    if ((e = arity(mn, ops, 2))) return e;
    const info = moviImmediate(ops[0], ops[1]);
    if (!info) return fail('movi のレーン幅・即値・シフトが正しくありません。', 'movi: invalid arrangement, immediate or shift.');
    return one(0x0f000400 | (info.q << 30) | (info.op << 29) | (info.cmode << 12) |
      ((info.imm8 >> 5) << 16) | ((info.imm8 & 31) << 5) | ops[0].num, line);
  }
  const shiftAllowed = ADDSUB[mn] || LOGIC[mn] || mn === 'cmp' || mn === 'cmn' || mn === 'neg' || mn === 'negs' || mn === 'tst' || mn === 'mvn' || mn === 'movk' || LS_MNEMONICS.has(mn);
  if (!shiftAllowed && (e = rejectShift(mn, ...ops))) return e;

  if (Object.hasOwn(GPR_UNARY, mn)) {
    if ((e = arity(mn, ops, 2))) return e;
    const d = regZ(ops[0]), n = regZ(ops[1]);
    if (!sameWidth(d, n) || (mn === 'rev32' && d.bits !== 64)) return widthMismatch(mn);
    const opc = mn === 'rev' && d.bits === 64 ? 3 : GPR_UNARY[mn];
    return one(0x5ac00000 | (sf(d) << 31) | (opc << 10) | (n.num << 5) | d.num, line);
  }
  if (Object.hasOwn(VEC_FP, mn) && (ops[0]?.cls === 'vec' || mn === 'fmla' || mn === 'fmls')) {
    const unary = Object.hasOwn(FP_UNARY, mn);
    if ((e = arity(mn, ops, unary ? 2 : 3))) return e;
    const [d,n,m] = ops, arr = d.arr;
    if (!['4h','8h','2s','4s','2d'].includes(arr) || !ops.every(r => r.cls === 'vec' && r.arr === arr))
      return fail('同じ要素構成のベクトルを指定してください。', 'Use vectors with the same floating-point arrangement.');
    const base = VEC_FP[mn][arr.endsWith('h') ? 1 : 0];
    return one(base | (['8h','4s','2d'].includes(arr) ? 1 << 30 : 0) | (arr === '2d' ? 1 << 22 : 0)
      | (unary ? 0 : m.num << 16) | (n.num << 5) | d.num, line);
  }
  if (Object.hasOwn(GP_ROUNDED, mn)) {
    if ((e = arity(mn, ops, 2))) return e;
    const d = regZ(ops[0]), n = fpr(ops[1]);
    if (!d || !n || ![16,32,64].includes(n.bits)) return fail('整数と小数レジスタを指定してください。', 'Expected an integer destination and floating-point source.');
    return one(0x1e200000 | (GP_ROUNDED[mn] << 16) | (sf(d) << 31) | ((n.bits === 16 ? 3 : sf(n)) << 22) | (n.num << 5) | d.num, line);
  }
  if (SCALAR_FP.includes(mn)) return scalarFP(mn, ops, line);
  if (mn === '.word' || mn === '.inst' || mn === '.long') {
    if ((e = arity(mn, ops, 1))) return e;
    const v = immValue(ops[0], ctx);
    if (v == null || v < 0n || v > 0xffffffffn) return fail(`${mn} には 0〜0xFFFFFFFF の値を書いてください。`, `${mn} takes a value 0–0xFFFFFFFF.`);
    return one(Number(v), `.inst ${hex(v)}`);
  }
  if (Object.prototype.hasOwnProperty.call(FIXED, mn)) {
    if ((e = arity(mn, ops, 0))) return e;
    return one(FIXED[mn], line);
  }
  if (mn === 'dmb' || mn === 'dsb') {
    if ((e = arity(mn, ops, 1))) return e;
    const key = String(ops[0].text || '').replace(/^#/, '').toLowerCase();
    let opt = BARRIER_OPTIONS[key];
    if (opt == null) { const v = immValue(ops[0], ctx); if (v != null && v >= 0n && v <= 15n) opt = Number(v); }
    if (opt == null) return fail(`${mn} のオプションは ish / sy などです。`, `${mn}: option must be ish / sy / …`);
    return one(0xD5033000 | (opt << 8) | (mn === 'dmb' ? 0xBF : 0x9F), line);
  }
  if (mn === 'svc' || mn === 'hvc' || mn === 'smc' || mn === 'udf' || mn === 'hlt') {
    if ((e = arity(mn, ops, 1))) return e;
    const v = immValue(ops[0], ctx);
    if (v == null || v < 0n || v > 0xffffn) return fail(`${mn} の値は 0〜0xFFFF です。`, `${mn}: value must be 0–0xFFFF.`);
    const base = { svc: 0xD4000001, hvc: 0xD4000002, smc: 0xD4000003, udf: 0x00000000, hlt: 0xD4400000 }[mn];
    return one(mn === 'udf' ? Number(v) : (base | (Number(v) << 5)), line);
  }
  if (mn === 'br' || mn === 'blr' || mn === 'braaz' || mn === 'brabz' || mn === 'blraaz' || mn === 'blrabz') {
    if ((e = arity(mn, ops, 1))) return e;
    const r = gpr(ops[0]);
    if (!r || r.sp || r.zr || r.bits !== 64) return fail(`${mn} は x0〜x30 で指定してください。`, `${mn} takes x0–x30.`);
    const base = { br: 0xD61F0000, blr: 0xD63F0000, braaz: 0xD61F081F, brabz: 0xD61F0C1F, blraaz: 0xD63F081F, blrabz: 0xD63F0C1F }[mn];
    return one(base | (r.num << 5), line);
  }
  if (mn === 'adr' || mn === 'adrp') {
    if ((e = arity(mn, ops, 2))) return e;
    const rd = regZ(ops[0]);
    if (!rd || rd.zr || rd.bits !== 64) return fail(`${mn} の書き込み先は x0〜x30 です。`, `${mn}: destination must be x0–x30.`);
    const target = targetValue(ops[1], ctx);
    if (target == null) return fail('アドレスが読めません（0x… の形で書いてください）。', 'Cannot read the address (write it as 0x…).');
    if (target < 0n || target > 0xffffffffffffffffn) return fail(`${mn} のアドレスが 64 ビットの範囲外です。`, `${mn}: target address is outside the 64-bit address space.`);
    let delta;
    if (mn === 'adrp') {
      delta = (BigInt.asUintN(64, target) >> 12n) - (pc >> 12n);
      if (!signedFits(delta, 21)) return fail('adrp の飛び先が遠すぎます（±4 GB まで）。', 'adrp target is out of range (±4 GB).');
    } else {
      delta = BigInt.asUintN(64, target) - pc;
      if (!signedFits(delta, 21)) return fail('adr の飛び先が遠すぎます（±1 MB まで）。adrp + add を使ってください。', 'adr target is out of range (±1 MB). Use adrp + add.');
    }
    const imm = field(delta, 21);
    const lo = imm & 3;
    const hi = imm >>> 2;
    return one(((mn === 'adrp' ? 0x90000000 : 0x10000000) | (lo << 29) | (hi << 5) | rd.num) >>> 0, `${mn} ${regText(rd)}, ${hex(mn === 'adrp' ? (BigInt.asUintN(64, target) & ~0xfffn) : target)}`);
  }
  if (mn === 'movk') {
    if ((e = arity(mn, ops, 2))) return e;
    if ((e = rejectShift(mn, ops[0]))) return e;
    const rd = regZ(ops[0]);
    const v = immValue(ops[1], ctx);
    if (!rd || v == null || v < 0n || v > 0xffffn) return fail('movk はレジスタと 0〜65535 の即値（lsl #0/16/32/48）です。', 'movk takes a register and 0–65535 (lsl #0/16/32/48).');
    const sh = ops[1].shift;
    const amount = sh ? sh.amount : 0;
    if (sh && sh.op !== 'lsl') return fail('movk のシフトは lsl だけです。', 'movk shift must be lsl.');
    if (!Number.isInteger(amount) || amount % 16 !== 0 || amount < 0 || amount >= rd.bits) return fail(`movk のシフトは lsl #0〜#${rd.bits - 16}（16 の倍数）です。`, `movk shift must be lsl #0–#${rd.bits - 16} in steps of 16.`);
    return one((sf(rd) << 31) | (0xE5 << 23) | ((amount / 16) << 21) | (Number(v) << 5) | rd.num, line);
  }
  if (ADDSUB[mn]) {
    if ((e = arity(mn, ops, 3))) return e;
    return wrap(addSub(mn, ops[0], ops[1], ops[2]), line);
  }
  if (mn === 'cmp' || mn === 'cmn') {
    if ((e = arity(mn, ops, 2))) return e;
    const rn = gpr(ops[0]);
    if (!rn) return fail(`${mn} のレジスタが読めません。`, `${mn}: cannot read register.`);
    const zr = { k: 'reg', cls: 'zr', bits: rn.bits, num: 31, text: rn.bits === 64 ? 'xzr' : 'wzr' };
    return wrap(addSub(mn === 'cmp' ? 'subs' : 'adds', zr, ops[0], ops[1]), line);
  }
  if (mn === 'neg' || mn === 'negs') {
    if ((e = arity(mn, ops, 2))) return e;
    const rd = gpr(ops[0]);
    if (!rd || ops[1].k !== 'reg') return fail(`${mn} はレジスタ 2 個です。`, `${mn} takes two registers.`);
    const zr = { k: 'reg', cls: 'zr', bits: rd.bits, num: 31, text: '' };
    return wrap(addSub(mn === 'neg' ? 'sub' : 'subs', ops[0], zr, ops[1]), line);
  }
  if (LOGIC[mn]) {
    if ((e = arity(mn, ops, 3))) return e;
    return wrap(logical(mn, ops[0], ops[1], ops[2]), line);
  }
  if (mn === 'tst') {
    if ((e = arity(mn, ops, 2))) return e;
    const rn = gpr(ops[0]);
    if (!rn) return fail('tst のレジスタが読めません。', 'tst: cannot read register.');
    return wrap(logical('ands', { k: 'reg', cls: 'zr', bits: rn.bits, num: 31 }, ops[0], ops[1]), line);
  }
  if (mn === 'mvn') {
    if ((e = arity(mn, ops, 2))) return e;
    const rd = gpr(ops[0]);
    if (!rd) return fail('mvn のレジスタが読めません。', 'mvn: cannot read register.');
    return wrap(logical('orn', ops[0], { k: 'reg', cls: 'zr', bits: rd.bits, num: 31 }, ops[1]), line);
  }
  if (mn === 'lsl' || mn === 'lsr' || mn === 'asr' || mn === 'ror') {
    if ((e = arity(mn, ops, 3))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]);
    if (!rd || !rn || !sameWidth(rd, rn)) return widthMismatch(mn);
    const rm = regZ(ops[2]);
    if (rm) {
      if (!sameWidth(rd, rm)) return widthMismatch(mn);
      const op2 = { lsl: 0, lsr: 1, asr: 2, ror: 3 }[mn];
      return one((sf(rd) << 31) | 0x1AC02000 | (rm.num << 16) | (op2 << 10) | (rn.num << 5) | rd.num, line);
    }
    const sh = immValue(ops[2], ctx);
    if (sh == null || sh < 0n || sh >= BigInt(rd.bits)) return fail(`${mn} のシフト量は 0〜${rd.bits - 1} です。`, `${mn}: shift must be 0–${rd.bits - 1}.`);
    const n = Number(sh);
    const size = rd.bits;
    if (mn === 'lsl') return one(bitfield(UBFM, rd, rn, (size - n) % size, size - 1 - n), line);
    if (mn === 'lsr') return one(bitfield(UBFM, rd, rn, n, size - 1), line);
    if (mn === 'asr') return one(bitfield(SBFM, rd, rn, n, size - 1), line);
    return one(((sf(rd) << 31) | 0x13800000 | (sf(rd) << 22) | (rn.num << 16) | (n << 10) | (rn.num << 5) | rd.num) >>> 0, line);
  }
  if (mn === 'lslv' || mn === 'lsrv' || mn === 'asrv' || mn === 'rorv') {
    if ((e = arity(mn, ops, 3))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    if (!sameWidth(rd, rn, rm)) return widthMismatch(mn);
    const op2 = { lslv: 0, lsrv: 1, asrv: 2, rorv: 3 }[mn];
    return one((sf(rd) << 31) | 0x1AC02000 | (rm.num << 16) | (op2 << 10) | (rn.num << 5) | rd.num, line);
  }
  if (mn === 'uxtb' || mn === 'uxth' || mn === 'sxtb' || mn === 'sxth' || mn === 'sxtw') {
    if ((e = arity(mn, ops, 2))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]);
    if (!rd || !rn || rn.bits !== 32) return fail(`${mn} は「書き込み先, w レジスタ」で指定してください。`, `${mn} takes a destination and a w register.`);
    if (mn.startsWith('u') && rd.bits !== 32) return fail(`${mn} の書き込み先は w レジスタです。`, `${mn}: destination must be a w register.`);
    if (mn === 'sxtw' && rd.bits !== 64) return fail('sxtw の書き込み先は x レジスタです。', 'sxtw: destination must be an x register.');
    const imms = mn.endsWith('b') ? 7 : mn.endsWith('h') ? 15 : 31;
    return one(bitfield(mn.startsWith('u') ? UBFM : SBFM, rd, rn, 0, imms), line);
  }
  if (['ubfx', 'sbfx', 'bfi', 'bfxil', 'ubfiz', 'sbfiz', 'bfc'].includes(mn)) {
    const want = mn === 'bfc' ? 3 : 4;
    if ((e = arity(mn, ops, want))) return e;
    const rd = regZ(ops[0]);
    const rn = mn === 'bfc' ? { num: 31, bits: rd?.bits } : regZ(ops[1]);
    if (!rd || !rn || !sameWidth(rd, rn)) return widthMismatch(mn);
    const lsb = immValue(ops[want - 2], ctx); const width = immValue(ops[want - 1], ctx);
    const size = rd.bits;
    if (lsb == null || width == null || lsb < 0n || width < 1n || lsb + width > BigInt(size)) return fail(`${mn} の lsb / 幅が範囲外です（lsb + 幅 ≤ ${size}）。`, `${mn}: lsb/width out of range (lsb + width ≤ ${size}).`);
    const l = Number(lsb); const w = Number(width);
    if (mn === 'ubfx') return one(bitfield(UBFM, rd, rn, l, l + w - 1), line);
    if (mn === 'sbfx') return one(bitfield(SBFM, rd, rn, l, l + w - 1), line);
    if (mn === 'bfxil') return one(bitfield(BFM, rd, rn, l, l + w - 1), line);
    if (mn === 'ubfiz') return one(bitfield(UBFM, rd, rn, (size - l) % size, w - 1), line);
    if (mn === 'sbfiz') return one(bitfield(SBFM, rd, rn, (size - l) % size, w - 1), line);
    return one(bitfield(BFM, rd, rn, (size - l) % size, w - 1), line);
  }
  if (CSEL[mn]) {
    if ((e = arity(mn, ops, 4))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    const cond = ops[3]?.k === 'cond' ? condIndex(ops[3].text) : -1;
    if (!sameWidth(rd, rn, rm)) return widthMismatch(mn);
    if (cond < 0) return fail(`${mn} の最後は条件（eq / ne / lt …）です。`, `${mn}: last operand must be a condition (eq / ne / lt …).`);
    const [op, o2] = CSEL[mn];
    return one((sf(rd) << 31) | (op << 30) | 0x1A800000 | (rm.num << 16) | (cond << 12) | (o2 << 10) | (rn.num << 5) | rd.num, line);
  }
  if (mn === 'cset' || mn === 'csetm') {
    if ((e = arity(mn, ops, 2))) return e;
    const rd = regZ(ops[0]);
    const cond = ops[1]?.k === 'cond' ? condIndex(ops[1].text) : -1;
    if (!rd) return fail(`${mn} のレジスタが読めません。`, `${mn}: cannot read register.`);
    if (cond < 0 || cond >= 14) return fail(`${mn} の条件は eq / ne / lt など（al / nv 以外）です。`, `${mn}: condition must be eq / ne / lt … (not al / nv).`);
    const inv = cond ^ 1;
    return one((sf(rd) << 31) | ((mn === 'csetm' ? 1 : 0) << 30) | 0x1A800000 | (31 << 16) | (inv << 12) | ((mn === 'csetm' ? 0 : 1) << 10) | (31 << 5) | rd.num, line);
  }
  if (mn === 'cinc' || mn === 'cinv' || mn === 'cneg') {
    if ((e = arity(mn, ops, 3))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]);
    const cond = ops[2]?.k === 'cond' ? condIndex(ops[2].text) : -1;
    if (!sameWidth(rd, rn)) return widthMismatch(mn);
    if (cond < 0 || cond >= 14) return fail(`${mn} の条件は eq / ne / lt など（al / nv 以外）です。`, `${mn}: condition must be eq / ne / lt … (not al / nv).`);
    const [op, o2] = { cinc: [0, 1], cinv: [1, 0], cneg: [1, 1] }[mn];
    return one((sf(rd) << 31) | (op << 30) | 0x1A800000 | (rn.num << 16) | ((cond ^ 1) << 12) | (o2 << 10) | (rn.num << 5) | rd.num, line);
  }
  if (mn === 'ccmp' || mn === 'ccmn') {
    if ((e = arity(mn, ops, 4))) return e;
    const rn = regZ(ops[0]);
    const nzcv = immValue(ops[2], ctx);
    const cond = ops[3]?.k === 'cond' ? condIndex(ops[3].text) : -1;
    if (!rn || nzcv == null || nzcv < 0n || nzcv > 15n || cond < 0) return fail(`${mn} は「レジスタ, レジスタか #0〜31, #nzcv(0〜15), 条件」です。`, `${mn} takes Rn, Rm or #0–31, #nzcv (0–15), cond.`);
    const op = mn === 'ccmp' ? 1 : 0;
    const rm = regZ(ops[1]);
    if (rm) {
      if (!sameWidth(rn, rm)) return widthMismatch(mn);
      return one((sf(rn) << 31) | (op << 30) | 0x3A400000 | (rm.num << 16) | (cond << 12) | (rn.num << 5) | Number(nzcv), line);
    }
    const imm = immValue(ops[1], ctx);
    if (imm == null || imm < 0n || imm > 31n) return fail(`${mn} の即値は 0〜31 です。`, `${mn}: immediate must be 0–31.`);
    return one((sf(rn) << 31) | (op << 30) | 0x3A400800 | (Number(imm) << 16) | (cond << 12) | (rn.num << 5) | Number(nzcv), line);
  }
  if (mn === 'madd' || mn === 'msub' || mn === 'mul' || mn === 'mneg') {
    const want = mn === 'mul' || mn === 'mneg' ? 3 : 4;
    if ((e = arity(mn, ops, want))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    const ra = want === 4 ? regZ(ops[3]) : { num: 31, bits: rd?.bits };
    if (!sameWidth(rd, rn, rm, ra)) return widthMismatch(mn);
    const o0 = mn === 'msub' || mn === 'mneg' ? 1 : 0;
    return one((sf(rd) << 31) | 0x1B000000 | (rm.num << 16) | (o0 << 15) | (ra.num << 10) | (rn.num << 5) | rd.num, line);
  }
  if (['smull', 'umull', 'smaddl', 'umaddl', 'smsubl', 'umsubl', 'smnegl', 'umnegl'].includes(mn)) {
    const want = ['smull', 'umull', 'smnegl', 'umnegl'].includes(mn) ? 3 : 4;
    if ((e = arity(mn, ops, want))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    const ra = want === 4 ? regZ(ops[3]) : { num: 31, bits: 64 };
    if (!rd || !rn || !rm || !ra || rd.bits !== 64 || rn.bits !== 32 || rm.bits !== 32 || ra.bits !== 64) return fail(`${mn} は「x, w, w${want === 4 ? ', x' : ''}」の形です。`, `${mn} takes x, w, w${want === 4 ? ', x' : ''}.`);
    const u = mn.startsWith('u') ? 1 : 0;
    const o0 = /sub|neg/.test(mn) ? 1 : 0;
    return one((0x9B200000 | (u << 23) | (rm.num << 16) | (o0 << 15) | (ra.num << 10) | (rn.num << 5) | rd.num) >>> 0, line);
  }
  if (mn === 'smulh' || mn === 'umulh') {
    if ((e = arity(mn, ops, 3))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    if (!rd || !rn || !rm || rd.bits !== 64 || !sameWidth(rd, rn, rm)) return fail(`${mn} は x レジスタ 3 個です。`, `${mn} takes three x registers.`);
    return one(((mn === 'umulh' ? 0x9BC07C00 : 0x9B407C00) | (rm.num << 16) | (rn.num << 5) | rd.num) >>> 0, line);
  }
  if (mn === 'sdiv' || mn === 'udiv') {
    if ((e = arity(mn, ops, 3))) return e;
    const rd = regZ(ops[0]); const rn = regZ(ops[1]); const rm = regZ(ops[2]);
    if (!sameWidth(rd, rn, rm)) return widthMismatch(mn);
    return one((sf(rd) << 31) | (mn === 'sdiv' ? 0x1AC00C00 : 0x1AC00800) | (rm.num << 16) | (rn.num << 5) | rd.num, line);
  }
  if (LS_MNEMONICS.has(mn)) return wrap(loadStore(mn, ops, pc, ctx), line);
  if (mn === 'ldp' || mn === 'stp' || mn === 'ldpsw') return wrap(loadStorePair(mn, ops), line);
  return null;
}

/* ── instruction-form helpers for the editor ─────────────────── */

/** Inverse of a condition mnemonic (`b.eq` → `b.ne`), or null. */
export function invertedConditionName(name) {
  const idx = condIndex(name);
  if (idx < 0 || idx >= 14) return null;
  return CONDS[idx ^ 1];
}

/** Mnemonics the extended + core assembler accepts (for autocompletion / help). */
export const ARM64_PATCH_MNEMONICS = Object.freeze([
  'nop', 'ret', 'brk', 'mov', 'movz', 'movn', 'movk', 'b', 'bl', 'b.<cond>', 'cbz', 'cbnz', 'tbz', 'tbnz', 'br', 'blr',
  'add', 'adds', 'sub', 'subs', 'cmp', 'cmn', 'neg', 'negs', 'and', 'ands', 'orr', 'orn', 'eor', 'eon', 'bic', 'bics', 'tst', 'mvn',
  'lsl', 'lsr', 'asr', 'ror', 'uxtb', 'uxth', 'sxtb', 'sxth', 'sxtw', 'ubfx', 'sbfx', 'bfi', 'bfxil', 'ubfiz', 'sbfiz', 'bfc',
  'csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg', 'ccmp', 'ccmn',
  ...SCALAR_FP, ...Object.keys(GP_ROUNDED), 'fmla', 'fmls', ...Object.keys(GPR_UNARY), 'movi',
  'mul', 'madd', 'msub', 'mneg', 'smull', 'umull', 'smulh', 'umulh', 'sdiv', 'udiv',
  'ldr', 'str', 'ldrb', 'strb', 'ldrh', 'strh', 'ldrsb', 'ldrsh', 'ldrsw', 'ldur', 'stur', 'ldp', 'stp', 'ldpsw',
  'adr', 'adrp', 'svc', 'udf', 'dmb', 'dsb', 'isb', 'paciasp', 'pacibsp', 'autiasp', 'autibsp', 'retaa', 'retab', '.inst',
]);

/*
 * 書き方の見本（入力中に出すヒント）。左が形、右がひとことの説明。
 * Syntax hints shown while typing: [form, ja, en].
 */
export const ARM64_SYNTAX = Object.freeze({
  nop: [['nop', '何もしない', 'do nothing']],
  ret: [['ret', '関数から戻る', 'return from the function']],
  mov: [['mov Xd, #値', 'レジスタに値を入れる（大きな値も可）', 'put a constant in a register (any size)'], ['mov Xd, Xn', 'レジスタをコピー', 'copy a register']],
  movz: [['movz Xd, #0〜65535{, lsl #16}', '16bit の値を入れる', 'move a 16-bit value']],
  movn: [['movn Xd, #0〜65535', '値を反転して入れる', 'move inverted 16-bit value']],
  movk: [['movk Xd, #0〜65535, lsl #16', '16bit 分だけ差し替える', 'replace 16 bits, keep the rest']],
  b: [['b 0x飛び先', 'いつも飛ぶ', 'branch always'], ['b _関数名', '名前で飛ぶ', 'branch to a symbol']],
  bl: [['bl 0x飛び先', '関数を呼ぶ', 'call a function'], ['bl _関数名', '名前で呼ぶ', 'call by name']],
  br: [['br Xn', 'レジスタのアドレスへ飛ぶ', 'branch to register']],
  blr: [['blr Xn', 'レジスタのアドレスを呼ぶ', 'call register']],
  cbz: [['cbz Wn, 0x飛び先', '0 なら飛ぶ', 'branch if zero']],
  cbnz: [['cbnz Wn, 0x飛び先', '0 でなければ飛ぶ', 'branch if not zero']],
  tbz: [['tbz Xn, #ビット, 0x飛び先', 'ビットが 0 なら飛ぶ', 'branch if bit is 0']],
  tbnz: [['tbnz Xn, #ビット, 0x飛び先', 'ビットが 1 なら飛ぶ', 'branch if bit is 1']],
  'b.': [['b.eq / b.ne / b.lt / b.ge / b.gt / b.le / b.hi / b.lo 0x飛び先', '条件が合えば飛ぶ', 'conditional branch']],
  add: [['add Xd, Xn, #0〜4095', '足し算（即値）', 'add immediate'], ['add Xd, Xn, Xm{, lsl #n}', '足し算（レジスタ）', 'add register']],
  sub: [['sub Xd, Xn, #0〜4095', '引き算（即値）', 'subtract immediate'], ['sub Xd, Xn, Xm', '引き算（レジスタ）', 'subtract register']],
  adds: [['adds Xd, Xn, #値', '足し算して比べた結果も残す', 'add and set flags']],
  subs: [['subs Xd, Xn, #値', '引き算して比べた結果も残す', 'subtract and set flags']],
  cmp: [['cmp Wn, #0〜4095', '値と比べる', 'compare with a value'], ['cmp Xn, Xm', '2 つのレジスタを比べる', 'compare registers']],
  cmn: [['cmn Xn, #値', '足して比べる', 'compare negative']],
  tst: [['tst Xn, #ビットマスク', 'ビットが立っているか調べる', 'test bits']],
  neg: [['neg Xd, Xm', '符号を反対にする', 'negate']],
  and: [['and Xd, Xn, #ビットマスク', 'ビットの AND', 'bitwise AND']],
  orr: [['orr Xd, Xn, #ビットマスク', 'ビットの OR', 'bitwise OR']],
  eor: [['eor Xd, Xn, Xm', 'ビットの XOR', 'bitwise XOR']],
  mvn: [['mvn Xd, Xm', 'ビットを全部反転', 'bitwise NOT']],
  lsl: [['lsl Xd, Xn, #n', '左へずらす（×2ⁿ）', 'shift left']],
  lsr: [['lsr Xd, Xn, #n', '右へずらす（符号なし）', 'logical shift right']],
  asr: [['asr Xd, Xn, #n', '右へずらす（符号あり）', 'arithmetic shift right']],
  csel: [['csel Xd, Xn, Xm, eq', '条件で Xn か Xm を選ぶ', 'select by condition']],
  cset: [['cset Wd, eq', '条件が合えば 1、違えば 0', '1 if condition else 0']],
  cinc: [['cinc Xd, Xn, eq', '条件が合えば +1', 'increment if condition']],
  fmov: [['fmov Sd, #1.0', '浮動小数点定数を入れる', 'move a floating-point constant'], ['fmov Dd, Dn', '値をコピー', 'copy a floating-point value']],
  fadd: [['fadd Sd, Sn, Sm', '浮動小数点の足し算', 'floating-point addition']],
  fmul: [['fmul Dd, Dn, Dm', '浮動小数点の掛け算', 'floating-point multiplication']],
  fcmp: [['fcmp Sn, Sm', '浮動小数点の比較', 'compare floating-point values'], ['fcmp Dn, #0.0', 'ゼロと比較', 'compare with zero']],
  scvtf: [['scvtf Sd, Wn', '符号付き整数を浮動小数点に変換', 'convert a signed integer to floating point']],
  fcvtzs: [['fcvtzs Xd, Dn', '小数部を切り捨て、符号付き整数に変換', 'truncate to a signed integer']],
  mul: [['mul Xd, Xn, Xm', 'かけ算', 'multiply']],
  sdiv: [['sdiv Xd, Xn, Xm', 'わり算（符号あり）', 'signed divide']],
  udiv: [['udiv Xd, Xn, Xm', 'わり算（符号なし）', 'unsigned divide']],
  ldr: [['ldr Xt, [Xn, #8]', 'メモリから読む', 'load from memory'], ['ldr Xt, [Xn, #8]!', '先に足してから読む', 'pre-index load'], ['ldr Xt, [Xn], #8', '読んでから足す', 'post-index load'], ['ldr Xt, 0xアドレス', '近くの定数を読む', 'load literal']],
  str: [['str Xt, [Xn, #8]', 'メモリへ書く', 'store to memory'], ['str Xt, [sp, #-16]!', '先に足してから書く', 'pre-index store']],
  ldrb: [['ldrb Wt, [Xn, #1]', '1 バイト読む', 'load byte']],
  strb: [['strb Wt, [Xn, #1]', '1 バイト書く', 'store byte']],
  ldrh: [['ldrh Wt, [Xn, #2]', '2 バイト読む', 'load halfword']],
  strh: [['strh Wt, [Xn, #2]', '2 バイト書く', 'store halfword']],
  ldp: [['ldp X1, X2, [sp], #16', '2 つまとめて読む', 'load pair']],
  stp: [['stp x29, x30, [sp, #-16]!', '2 つまとめて書く', 'store pair']],
  adr: [['adr Xd, 0xアドレス', '近くのアドレスを入れる（±1MB）', 'address of a label (±1 MB)']],
  adrp: [['adrp Xd, 0xアドレス', '4KB ページのアドレスを入れる', 'page address (±4 GB)']],
  brk: [['brk #0', 'ここで止める', 'breakpoint trap']],
  svc: [['svc #0x80', 'システムコール', 'system call']],
  '.inst': [['.inst 0xD503201F', '32 ビットの命令語をそのまま記述', 'raw instruction word']],
});

/* よく使う順（候補の並び）。 */
const COMMON_FIRST = Object.freeze(['mov', 'ret', 'nop', 'b', 'bl', 'cmp', 'cset', 'csel', 'cbz', 'cbnz', 'tbz', 'tbnz', 'add', 'sub', 'ldr', 'str', 'ldp', 'stp', 'adrp', 'adr', 'and', 'orr', 'eor', 'tst', 'lsl', 'lsr', 'asr', 'mul', 'movk', 'movz', 'movn', 'br', 'blr', 'brk', 'svc', 'ldrb', 'strb', 'cinc', 'neg', 'mvn']);
const SYNTAX_KEYS = Object.freeze([...new Set([...Object.keys(ARM64_SYNTAX), ...ARM64_PATCH_MNEMONICS.filter((m) => !m.includes('<'))])].sort());

/**
 * 入力中の 1 行から「書き方の見本」と「続きの候補」を返す。
 * @param {string} line
 * @returns {{ mnemonic: string, forms: Array<[string,string,string]>, completions: string[] }}
 */
export function arm64SyntaxHelp(line) {
  const text = String(line || '').replace(/\/\/.*$/, '').trimStart().toLowerCase();
  const sp = text.search(/\s/);
  const mn = sp < 0 ? text : text.slice(0, sp);
  const typingMnemonic = sp < 0;
  const key = /^b\.\w*$/.test(mn) ? 'b.' : mn;
  const forms = ARM64_SYNTAX[key] ? ARM64_SYNTAX[key].map((f) => /** @type {[string,string,string]} */ (f)) : [];
  const rank = (k) => { const i = COMMON_FIRST.indexOf(k); return i < 0 ? COMMON_FIRST.length : i; };
  const completions = typingMnemonic && mn
    ? SYNTAX_KEYS.filter((k) => k.startsWith(mn) && k !== mn && k !== 'b.').sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)).slice(0, 8)
    : [];
  return { mnemonic: mn, forms, completions };
}
