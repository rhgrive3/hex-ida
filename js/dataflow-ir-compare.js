/*
 * SSA-backed constant-comparison recovery for the stable dataflow API.
 *
 * The legacy scanner only sees literals written directly in `cmp ..., #N`.
 * SSA also proves cases such as `mov w9, #100 ; cmp w8, w9`, which matter for
 * cap/threshold detection in pinpoint and role inference.
 */

import { irFor, OP } from './ir.js';

function sourceMnemonic(sourceByRow, row) {
  const insn = sourceByRow.get(row);
  return insn && insn.mnemonic ? String(insn.mnemonic).toLowerCase() : 'cmp';
}

function originalHasImmediate(sourceByRow, row) {
  const insn = sourceByRow.get(row);
  return !!(insn && (insn.ops || []).some((o) => o && o.k === 'imm' && (o.value != null || o.float != null)));
}

function validBits(bits) {
  return Number.isInteger(bits) && bits >= 1 && bits <= 64 ? bits : null;
}

function mask(v, bits) {
  if (v == null) return null;
  const w = bits == null ? 64 : validBits(bits);
  if (w == null) return null;
  return BigInt.asUintN(w, BigInt(v));
}

/**
 * Local, proof-only constant evaluator.
 * ir-core already propagates most arithmetic. The notable gap is MOVK/BFI, the
 * normal ARM64 way to assemble constants larger than 16 bits. We evaluate that
 * SSA expression here rather than guessing from the last MOVK fragment.
 */
const MAX_COMPARE_WALK_DEPTH = 128;

function provenConstant(value, memo, active = new Set(), depth = 0, state = null) {
  if (!value) return null;
  if (value.const != null) return value.const;
  if (memo.has(value.id)) return memo.get(value.id);
  if (depth >= MAX_COMPARE_WALK_DEPTH || active.has(value.id)) {
    if (state) state.incomplete = true;
    return null;
  }
  active.add(value.id);

  const localState = { incomplete: false };
  let result = null;
  const def = value.def;
  if (def && def.op === OP.MOV && def.args && def.args[0]) {
    if (def.args[0].shift != null || def.args[0].extend != null) {
      active.delete(value.id);
      memo.set(value.id, null);
      return null;
    }
    const srcVal = def.args[0].value;
    const inner = provenConstant(srcVal, memo, active, depth + 1, localState);
    if (inner != null) {
      const dstBits = value.bits != null ? validBits(value.bits) : (srcVal?.bits != null ? validBits(srcVal.bits) : 64);
      if (dstBits != null) {
        const sub = def.sub;
        if (sub == null || sub === 'copy' || sub === 'memory-forward' || sub === 'trunc') {
          result = mask(inner, dstBits);
        } else if (sub === 'zext') {
          const srcBits = validBits(def.extra?.srcBits ?? srcVal?.bits);
          if (srcBits != null) result = mask(BigInt.asUintN(srcBits, BigInt(inner)), dstBits);
        } else if (sub === 'sext') {
          const srcBits = validBits(def.extra?.srcBits ?? srcVal?.bits);
          if (srcBits != null) result = mask(BigInt.asIntN(srcBits, BigInt(inner)), dstBits);
        }
      }
    }
  } else if (def && def.op === OP.PHI && def.args && def.args.length) {
    const vals = def.args.map((a) => provenConstant(a && a.value, memo, active, depth + 1, localState));
    if (vals.length && vals.every((v) => v != null && v === vals[0])) result = vals[0];
  } else if (def && def.op === OP.BFI && def.args && def.args.length >= 2) {
    const rawOld = provenConstant(def.args[0].value, memo, active, depth + 1, localState);
    const rawInserted = provenConstant(def.args[1].value, memo, active, depth + 1, localState);
    const old = typeof rawOld === 'bigint' ? rawOld : (typeof rawOld === 'number' && Number.isSafeInteger(rawOld) ? BigInt(rawOld) : null);
    const inserted = typeof rawInserted === 'bigint' ? rawInserted : (typeof rawInserted === 'number' && Number.isSafeInteger(rawInserted) ? BigInt(rawInserted) : null);
    const lsb = def.extra && Number.isInteger(def.extra.lsb) ? def.extra.lsb : null;
    const width = def.extra && Number.isInteger(def.extra.width) ? def.extra.width : null;
    if (old != null && inserted != null && lsb != null && width != null && width > 0 && width <= 64 && lsb >= 0 && lsb + width <= 64) {
      const fieldMask = ((1n << BigInt(width)) - 1n) << BigInt(lsb);
      const piece = (inserted & ((1n << BigInt(width)) - 1n)) << BigInt(lsb);
      result = mask((old & ~fieldMask) | piece, value.bits || 64);
    }
  } else if (def && def.op === OP.BFX && def.args && def.args[0]) {
    const rawSrc = provenConstant(def.args[0].value, memo, active, depth + 1, localState);
    const src = typeof rawSrc === 'bigint' ? rawSrc : (typeof rawSrc === 'number' && Number.isSafeInteger(rawSrc) ? BigInt(rawSrc) : null);
    const lsb = def.extra && Number.isInteger(def.extra.lsb) ? def.extra.lsb : null;
    const width = def.extra && Number.isInteger(def.extra.width) ? def.extra.width : null;
    const bits = value.bits || 64;
    const toward = def.extra && def.extra.toward != null ? String(def.extra.toward) : 'right';
    const signed = def.extra && def.extra.signed === true;
    if (src != null && lsb != null && width != null && lsb >= 0 && width > 0 && width <= 64
        && lsb + width <= bits && (toward === 'left' || toward === 'right')) {
      const lowMask = (1n << BigInt(width)) - 1n;
      if (toward === 'left') {
        let field = src & lowMask;
        if (signed) field = BigInt.asIntN(width, field);
        result = mask(field << BigInt(lsb), bits);
      } else {
        let field = (src >> BigInt(lsb)) & lowMask;
        if (signed) field = BigInt.asIntN(width, field);
        result = mask(field, bits);
      }
    }
  }

  active.delete(value.id);
  if (localState.incomplete) {
    if (state) state.incomplete = true;
  } else {
    memo.set(value.id, result);
  }
  return result;
}

/**
 * Preserve the public physical-state identity through compatibility MOV views
 * such as an exact width truncation. This follows only projected def-use edges;
 * it does not infer a register from instruction text or architecture names.
 */
function provenRegister(value, memo, active = new Set(), depth = 0, state = null) {
  if (!value) return null;
  if (value.reg) return value.reg;
  if (memo.has(value.id)) return memo.get(value.id);
  if (depth >= MAX_COMPARE_WALK_DEPTH || active.has(value.id)) {
    if (state) state.incomplete = true;
    return null;
  }
  active.add(value.id);

  const localState = { incomplete: false };
  let result = null;
  const def = value.def;
  if (def && def.op === OP.MOV && def.args && def.args[0]) {
    result = provenRegister(def.args[0].value, memo, active, depth + 1, localState);
  } else if (def && def.op === OP.PHI && def.args && def.args.length) {
    const regs = def.args.map((a) => provenRegister(a && a.value, memo, active, depth + 1, localState));
    if (regs.length && regs[0] != null && regs.every((reg) => reg === regs[0])) result = regs[0];
  }

  active.delete(value.id);
  if (localState.incomplete) {
    if (state) state.incomplete = true;
  } else {
    memo.set(value.id, result);
  }
  return result;
}

/**
 * Return integer thresholds that SSA can prove at compare sites.
 * We deliberately require exactly one constant and one non-constant operand in
 * the comparison pair. Two constants are compiler-folding noise; zero constants
 * means there is no threshold we can state.
 */
export function findIrConstantComparisons(model, opts, precomputedIr = null) {
  if (!model || !model.instructions || !model.instructions.length) return [];
  const ir = precomputedIr || irFor(model, opts && opts.ir);
  if (!ir) return [];

  // Large game functions can contain thousands of comparisons. Row lookup used
  // to scan model.instructions for every comparison, making this path O(n²).
  const sourceByRow = new Map(model.instructions.map((i) => [i.row, i]));
  const constMemo = new Map();
  const registerMemo = new Map();
  const out = [];
  for (const inst of ir.instructions || []) {
    if (inst.op !== OP.CMP) continue;
    if ((inst.sub && inst.sub !== 'sub') || inst.extra?.conditional === true || inst.extra?.float === true) continue;
    const pair = (inst.args || []).slice(0, 2).filter((a) => a && a.value);
    if (pair.length !== 2) continue;

    const evaluated = pair.map((a) => ({ arg: a, constant: provenConstant(a.value, constMemo) }));
    const constants = evaluated.filter((x) => x.constant != null);
    const variables = evaluated.filter((x) => x.constant == null);
    if (constants.length !== 1 || variables.length !== 1) continue;
    if (variables[0].arg.extend != null || constants[0].arg.extend != null) continue;

    const varShift = variables[0].arg.shift;
    if (varShift != null) {
      const varOp = typeof varShift.op === 'string' ? varShift.op.toLowerCase() : '';
      const varAmt = typeof varShift.amount === 'bigint' ? Number(varShift.amount) : varShift.amount;
      if (!['lsl', 'lsr', 'asr', 'ror'].includes(varOp) || varAmt !== 0) continue;
    }

    let c = constants[0].constant;
    const constArg = constants[0].arg;
    if (constArg.shift != null) {
      const rawBits = constArg.bits ?? constArg.value?.bits ?? inst.bits;
      const bits = rawBits == null ? 64 : validBits(rawBits);
      if (bits == null) continue;
      const shiftOp = typeof constArg.shift.op === 'string' ? constArg.shift.op.toLowerCase() : '';
      const rawAmt = constArg.shift.amount;
      const amt = typeof rawAmt === 'bigint'
        ? (rawAmt >= 0n && rawAmt < BigInt(bits) ? rawAmt : null)
        : (typeof rawAmt === 'number' && Number.isSafeInteger(rawAmt) && rawAmt >= 0 && rawAmt < bits ? BigInt(rawAmt) : null);
      if (amt == null) continue;
      const u = BigInt.asUintN(bits, BigInt(c));
      if (shiftOp === 'lsl') c = BigInt.asUintN(bits, u << amt);
      else if (shiftOp === 'lsr') c = u >> amt;
      else if (shiftOp === 'asr') c = BigInt.asUintN(bits, BigInt.asIntN(bits, u) >> amt);
      else if (shiftOp === 'ror') c = amt === 0n ? u : BigInt.asUintN(bits, (u >> amt) | (u << (BigInt(bits) - amt)));
      else continue;
    }
    const v = variables[0].arg.value;
    out.push({
      row: inst.row,
      address: inst.address,
      register: provenRegister(v, registerMemo),
      value: c,
      float: null,
      mnemonic: sourceMnemonic(sourceByRow, inst.row),
      engine: 'ir-ssa',
      propagated: !originalHasImmediate(sourceByRow, inst.row),
    });
  }
  return out;
}

export function mergeConstantComparisons(legacy, proven) {
  const out = (legacy || []).slice();
  const at = new Map(out.map((c, i) => [c.row, i]));
  for (const ir of proven || []) {
    const pos = at.get(ir.row);
    if (pos == null) {
      at.set(ir.row, out.length);
      out.push(ir);
      continue;
    }
    // Same machine comparison: enrich, never duplicate it as independent proof.
    out[pos] = { ...out[pos], ...ir, legacy: true };
  }
  out.sort((a, b) => a.row - b.row);
  return out;
}