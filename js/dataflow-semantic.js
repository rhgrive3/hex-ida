/*
 * dataflow-semantic.js — non-RMW Semantic Facts -> stable dataflow API.
 *
 * RMW stays in dataflow-ir.js. This adapter covers direct reads/writes/transfers
 * so the compatibility API no longer needs legacy ARM64 scanning when IR exists.
 */
import { SCORE, ev, levelOf } from './blocks.js';
import { irFor, OP, MK, originOf, pointerProvenance, mustAlias } from './ir.js';
import { semanticFacts, FACT } from './semantic.js';
import {
  isArcIdentityHelper,
  lookupPropertyHelper,
  lookupPointerHelper,
  lookupStructCopyHelper,
} from './analysis/objc-runtime-helpers.js';

const BIN_NAME = {
  add: 'add', sub: 'sub', mul: 'mul', sdiv: 'sdiv', udiv: 'udiv',
  smull: 'smull', umull: 'umull', smulh: 'smulh', umulh: 'umulh',
  and: 'and', or: 'orr', xor: 'eor', bic: 'bic', orn: 'orn', eon: 'eon',
  shl: 'lsl', lshr: 'lsr', ashr: 'asr', ror: 'ror',
  fadd: 'fadd', fsub: 'fsub', fmul: 'fmul', fdiv: 'fdiv',
  fmax: 'fmax', fmin: 'fmin', fmaxnm: 'fmaxnm', fminnm: 'fminnm',
};
const UN_NAME = {
  neg: 'neg', not: 'mvn', fneg: 'fneg', fmov: 'fmov',
  sxt8: 'sxtb', sxt16: 'sxth', sxt32: 'sxtw',
  uxt8: 'uxtb', uxt16: 'uxth', uxt32: 'uxtw',
};
const PASS_UN = new Set([
  'sxt8', 'sxt16', 'sxt32', 'uxt8', 'uxt16', 'uxt32', 'fmov',
  'sext', 'zext', 'trunc', 'bitcast',
]);

function unwrapMov(val) {
  let cur = val;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const def = cur.def;
    if (def && def.op === OP.MOV && (def.sub == null || def.sub === 'trunc' || def.sub === 'zext') && def.args?.[0]?.value) {
      cur = def.args[0].value;
      continue;
    }
    break;
  }
  return cur || null;
}

function valueBits(val) {
  return typeof val?.bits === 'number' && Number.isSafeInteger(val.bits) && val.bits > 0 ? val.bits : null;
}

function signMaskShiftAmount(val, expectedBits = null) {
  if (val == null || val.const == null) return null;
  const amount = Number(val.const);
  if (!Number.isSafeInteger(amount)) return null;
  if (expectedBits != null) return amount === expectedBits - 1 && (amount === 31 || amount === 63) ? amount : null;
  return amount === 31 || amount === 63 ? amount : null;
}

function matchAshrSignMask(val, expectedBits = null) {
  const outerBits = valueBits(val);
  const unwrapped = unwrapMov(val);
  const def = unwrapped?.def;
  if (!def || def.op !== OP.BIN || def.sub !== 'ashr') return null;
  const args = (def.args || []).filter((a) => a && a.value);
  if (args.length !== 2 || args[0].shift || args[1].shift) return null;
  const dstBits = valueBits(def.dst) ?? valueBits(unwrapped);
  const srcBits = valueBits(args[0].value);
  if (outerBits != null && dstBits != null && outerBits !== dstBits) return null;
  if (expectedBits != null && outerBits != null && outerBits !== expectedBits) return null;
  if (expectedBits != null && dstBits != null && dstBits !== expectedBits) return null;
  if (expectedBits != null && srcBits != null && srcBits !== expectedBits) return null;
  if (dstBits != null && srcBits != null && dstBits !== srcBits) return null;
  const width = expectedBits ?? outerBits ?? dstBits ?? srcBits;
  const shiftAmount = signMaskShiftAmount(args[1].value, width);
  if (shiftAmount == null) return null;
  return { ashrInst: def, source: args[0].value, bits: width ?? (shiftAmount + 1) };
}

function matchSignMaskClamp(inst) {
  if (!inst || inst.op !== OP.BIN) return null;
  const args = (inst.args || []).filter((a) => a && a.value);
  if (args.length !== 2) return null;

  const instBits = valueBits(inst.dst);
  const bits0 = valueBits(args[0].value);
  const bits1 = valueBits(args[1].value);
  if (instBits != null && bits0 != null && bits0 !== instBits) return null;
  if (instBits != null && bits1 != null && bits1 !== instBits) return null;
  if (bits0 != null && bits1 != null && bits0 !== bits1) return null;
  const width = instBits ?? bits0 ?? bits1;

  if (inst.sub === 'and') {
    if (args[0].shift || args[1].shift) return null;
    for (let i = 0; i < 2; i++) {
      const maskArg = args[i].value;
      const otherArg = args[1 - i].value;
      const notVal = unwrapMov(maskArg);
      const notDef = notVal?.def;
      if (!notDef || notDef.op !== OP.UN || notDef.sub !== 'not' || !notDef.args?.[0]?.value || notDef.args[0].shift) continue;
      const notBits = valueBits(notDef.dst) ?? valueBits(notVal);
      if (width != null && notBits != null && notBits !== width) continue;
      const effWidth = width ?? notBits;
      const ashr = matchAshrSignMask(notDef.args[0].value, effWidth);
      if (!ashr) continue;
      const srcUnwrapped = unwrapMov(ashr.source);
      const otherUnwrapped = unwrapMov(otherArg);
      const srcId = srcUnwrapped?.id;
      const otherId = otherUnwrapped?.id;
      if (srcId != null && srcId === otherId) {
        const srcBits = valueBits(srcUnwrapped);
        const otherBits = valueBits(otherUnwrapped);
        if (effWidth != null && srcBits != null && srcBits !== effWidth) continue;
        if (effWidth != null && otherBits != null && otherBits !== effWidth) continue;
        if (srcBits != null && otherBits != null && srcBits !== otherBits) continue;
        return {
          sourceArgIndex: 1 - i,
          partInsts: [notDef, ashr.ashrInst],
          partValueIds: [notDef.dst?.id, ashr.ashrInst.dst?.id].filter((id) => id != null),
        };
      }
    }
    return null;
  }

  if (inst.sub === 'bic') {
    const isAsrShift = (a) => {
      if (a?.shift?.op !== 'asr') return false;
      const shiftAmount = a.shift.amount;
      if (shiftAmount == null) return false;
      const n = Number(shiftAmount);
      if (!Number.isSafeInteger(n)) return false;
      if (width != null) return n === width - 1 && (n === 31 || n === 63);
      return n === 31 || n === 63;
    };
    const u0 = unwrapMov(args[0].value);
    const u1 = unwrapMov(args[1].value);
    const id0 = u0?.id;
    const id1 = u1?.id;
    if (id0 != null && id0 === id1 && !args[0].shift && isAsrShift(args[1])) {
      const b0 = valueBits(u0);
      const b1 = valueBits(u1);
      if ((width == null || b0 == null || b0 === width) &&
          (width == null || b1 == null || b1 === width) &&
          (b0 == null || b1 == null || b0 === b1)) {
        return {
          sourceArgIndex: 0,
          partInsts: [],
          partValueIds: [],
        };
      }
    }
    if (!args[0].shift && !args[1].shift) {
      const ashr = matchAshrSignMask(args[1].value, width);
      if (ashr) {
        const srcUnwrapped = unwrapMov(ashr.source);
        const srcId = srcUnwrapped?.id;
        if (srcId != null && srcId === id0) {
          const srcBits = valueBits(srcUnwrapped);
          const otherBits = valueBits(u0);
          if ((width == null || srcBits == null || srcBits === width) &&
              (width == null || otherBits == null || otherBits === width) &&
              (srcBits == null || otherBits == null || srcBits === otherBits)) {
            return {
              sourceArgIndex: 0,
              partInsts: [ashr.ashrInst],
              partValueIds: [ashr.ashrInst.dst?.id].filter((id) => id != null),
            };
          }
        }
      }
    }
  }
  return null;
}

function operationName(inst) {
  if (!inst) return null;
  if (inst.op === OP.BIN) return BIN_NAME[inst.sub] || inst.sub || null;
  if (inst.op === OP.MAC) return inst.sub === 'msub' ? 'msub' : 'madd';
  if (inst.op === OP.UN) return UN_NAME[inst.sub] || inst.sub || null;
  if (inst.op === OP.SEL) {
    if (inst.sub === 'inc') return 'csinc';
    if (inst.sub === 'inv') return 'csinv';
    if (inst.sub === 'neg') return 'csneg';
    return 'csel';
  }
  if (inst.op === OP.MOV) return 'mov';
  return null;
}

function locationShape(inst, loc) {
  if (!loc || loc.kind === MK.UNKNOWN) return null;
  const p = loc.kind === MK.FIELD && loc.base ? pointerProvenance(loc.base) : null;
  let disp = loc.disp != null ? loc.disp : 0n;
  let base = inst && inst.addr ? inst.addr.baseReg : null;
  if (loc.kind === MK.FIELD && p && p.must !== false && p.kind !== 'phi') {
    disp += p.offset || 0n;
    if (p.arg) base = p.arg;
  }
  return {
    base,
    disp,
    size: loc.size || (inst && inst.extra && inst.extra.size) || null,
    stack: loc.kind === MK.STACK,
    key: loc.kind === MK.GLOBAL && loc.address != null
      ? 'global@' + loc.address.toString(16)
      : (base ? base + '@' + disp.toString() : loc.key || null),
    indexAddr: null,
    self: false,
    irKey: loc.key,
    irKind: loc.kind,
  };
}

function updateEvidence(kind, inst, extra) {
  return [ev(kind === 'read' ? 'load' : 'store', inst.row, {
    base: inst.addr ? inst.addr.baseReg : null,
    disp: inst.loc && inst.loc.disp,
    engine: 'ir-semantic',
    ...(extra || {}),
  })];
}

function compatOrigin(value) {
  if (!value) return null;
  if (value.const != null) return { kind: 'imm', value: value.const, engine: 'ir-semantic' };
  const def = value.def;
  if (def && def.op === OP.LOAD && def.loc) {
    if (def.loc.kind === MK.FIELD) return {
      kind: 'field', base: def.addr && def.addr.baseReg || null, disp: def.loc.disp,
      size: def.loc.size || null, row: def.row, address: def.address, engine: 'ir-semantic',
    };
    if (def.loc.kind === MK.GLOBAL) return {
      kind: 'global', address: def.loc.address, size: def.loc.size || null,
      row: def.row, engine: 'ir-semantic',
    };
    if (def.loc.kind === MK.STACK) return {
      kind: 'stack', base: def.addr && def.addr.baseReg || 'sp', disp: def.loc.disp,
      size: def.loc.size || null, row: def.row, address: def.address, engine: 'ir-semantic',
    };
  }
  const origin = originOf(value);
  if (!origin) return null;
  if (origin.kind === 'argument') return { kind: 'arg', reg: origin.reg, engine: 'ir-semantic' };
  if (origin.kind === 'call') return { kind: 'call', target: origin.target, row: origin.row, engine: 'ir-semantic' };
  if (origin.kind === 'constant') return { kind: 'imm', value: origin.value, engine: 'ir-semantic' };
  if (origin.kind === 'global') return { kind: 'global', address: origin.address, engine: 'ir-semantic' };
  if ((origin.kind === 'field' || origin.kind === 'stack') && origin.location) {
    return {
      kind: origin.kind,
      base: origin.location.base && origin.location.base.reg || null,
      disp: origin.location.disp,
      size: origin.location.size || null,
      row: origin.row,
      address: origin.address,
      engine: 'ir-semantic',
    };
  }
  return { kind: 'computed', op: origin.op || null, row: origin.row, address: origin.address, engine: 'ir-semantic' };
}

function sameLoadLocation(a, b) {
  return !!(a && b && a.loc && b.loc && a.loc.key && a.loc.key === b.loc.key);
}

function originFingerprint(origin) {
  if (!origin) return 'none';
  const value = origin.value != null ? String(origin.value) : '';
  const address = origin.address != null ? String(origin.address) : '';
  const location = origin.location
    ? String(origin.location.key || origin.location.address || origin.location.disp || '')
    : [origin.base || '', origin.disp != null ? String(origin.disp) : '', origin.size != null ? String(origin.size) : ''].filter(Boolean).join(':');
  return [origin.kind || '', origin.reg || '', origin.op || '', origin.sub || '', value, address, location].join('|');
}

function sameSemanticStep(a, b) {
  if (!a || !b) return a === b;
  return a.op === b.op && a.imm === b.imm && a.immFloat === b.immFloat &&
    Boolean(a.signMaskClamp) === Boolean(b.signMaskClamp) &&
    Boolean(a.signMaskClampPart) === Boolean(b.signMaskClampPart) &&
    (a.sourceOperandIndex ?? null) === (b.sourceOperandIndex ?? null) &&
    (a.other || null) === (b.other || null) && originFingerprint(a.otherOrigin) === originFingerprint(b.otherOrigin);
}

function sameComputationPath(a, b) {
  return !!(a && b && sameLoadLocation(a.load, b.load) && a.steps.length === b.steps.length &&
    a.steps.every((step, index) => sameSemanticStep(step, b.steps[index])));
}

/**
 * Follow the stored SSA value back to a memory source while preserving the
 * computation chain. This is def-use traversal, not a second ARM64 scanner.
 */
const MAX_TRAVERSAL_DEPTH = 64;
const MAX_TRAVERSAL_STEPS = 4096;

function computationPath(value, active = new Set(), clampPartNodes = new Set(), clampPartIds = new Set(), memo = new Map(), budget = { steps: 0 }, depth = 0) {
  if (!value || active.has(value.id) || depth > MAX_TRAVERSAL_DEPTH) return null;
  const useMemo = clampPartNodes.size === 0 && clampPartIds.size === 0;
  if (useMemo && memo.has(value.id)) return memo.get(value.id);
  if (++budget.steps > MAX_TRAVERSAL_STEPS) return null;
  active.add(value.id);
  const def = value.def;
  let out = null;
  if (def && def.op === OP.LOAD && def.loc && def.loc.kind !== MK.UNKNOWN) {
    out = { load: def, steps: [] };
  } else if (def && def.op === OP.MOV && def.args[0]) {
    out = computationPath(def.args[0].value, active, clampPartNodes, clampPartIds, memo, budget, depth + 1);
  } else if (def && def.op === OP.UN && PASS_UN.has(def.sub) && def.args[0]) {
    out = computationPath(def.args[0].value, active, clampPartNodes, clampPartIds, memo, budget, depth + 1);
    if (out && !out.ambiguous) {
      const step = {
        op: operationName(def), imm: null, immFloat: null, other: null, otherOrigin: null,
        row: def.row, address: def.address, engine: 'ir-semantic',
      };
      if (clampPartNodes.has(def) || (def.dst && clampPartIds.has(def.dst.id))) step.signMaskClampPart = true;
      out = { load: out.load, steps: out.steps.concat([step]) };
    }
  } else if (def && def.op === OP.PHI && def.args && def.args.length) {
    const paths = def.args.map((a) => computationPath(a && a.value, active, clampPartNodes, clampPartIds, memo, budget, depth + 1)).filter(Boolean);
    if (paths.length === def.args.length && paths.length && paths.every((p) => sameLoadLocation(paths[0].load, p.load))) {
      if (paths.every((p) => sameComputationPath(paths[0], p))) out = paths[0];
      else out = { load: paths[0].load, steps: [], ambiguous: true, alternatives: paths };
    }
  } else if (def && [OP.BIN, OP.MAC, OP.UN, OP.SEL].includes(def.op)) {
    const args = (def.args || []).filter((a) => a && a.value);
    const signMask = matchSignMaskClamp(def);
    let nextPartNodes = clampPartNodes;
    let nextPartIds = clampPartIds;
    if (signMask && (signMask.partInsts.length || signMask.partValueIds.length)) {
      nextPartNodes = new Set(clampPartNodes);
      nextPartIds = new Set(clampPartIds);
      for (const p of signMask.partInsts) nextPartNodes.add(p);
      for (const id of signMask.partValueIds) nextPartIds.add(id);
    }
    const order = signMask
      ? [signMask.sourceArgIndex, ...args.map((_, idx) => idx).filter((idx) => idx !== signMask.sourceArgIndex)]
      : args.map((_, idx) => idx);
    let chosen = -1;
    let path = null;
    for (const i of order) {
      const p = computationPath(args[i].value, active, nextPartNodes, nextPartIds, memo, budget, depth + 1);
      if (p) { chosen = i; path = p; break; }
    }
    if (path) {
      if (path.ambiguous) out = path;
      else {
        const other = args.find((_, i) => i !== chosen);
        const ov = other && other.value || null;
        const opname = operationName(def);
        const step = opname ? {
          op: opname,
          imm: ov && ov.const != null ? ov.const : null,
          immFloat: null,
          other: ov && ov.reg || null,
          otherOrigin: compatOrigin(ov),
          sourceOperandIndex: chosen,
          sourceOnLeft: chosen === 0,
          row: def.row,
          address: def.address,
          engine: 'ir-semantic',
          ...(signMask ? { signMaskClamp: true } : {}),
          ...(!signMask && (clampPartNodes.has(def) || (def.dst && clampPartIds.has(def.dst.id))) ? { signMaskClampPart: true } : {}),
        } : null;
        out = { load: path.load, steps: step ? path.steps.concat([step]) : path.steps.slice() };
      }
    }
  }
  active.delete(value.id);
  if (useMemo && budget.steps <= MAX_TRAVERSAL_STEPS) memo.set(value.id, out);
  return out;
}

function directWrites(ir, facts, rmwRows, opts) {
  const out = [];
  const includeGlobals = opts?.includeGlobals === true;
  const transferRows = new Set(facts.filter((f) => f.kind === FACT.TRANSFER).map((f) => f.row));
  for (const inst of ir.instructions || []) {
    if (inst.op !== OP.STORE || rmwRows.has(inst.row) || !inst.loc) continue;
    if (inst.loc.kind === MK.UNKNOWN || inst.loc.kind === MK.STACK || (!includeGlobals && inst.loc.kind === MK.GLOBAL)) continue;
    const location = locationShape(inst, inst.loc);
    if (!location || location.key == null) continue;
    const value = inst.args[0] && inst.args[0].value || null;
    const path = computationPath(value);
    const sourceLocation = path && path.load ? locationShape(path.load, path.load.loc) : null;
    const isTransfer = !!(path && path.load && !mustAlias(path.load.loc, inst.loc));
    const kind = transferRows.has(inst.row) || isTransfer ? 'move' : 'write';
    const reg = value ? value.reg || null : null;
    const ambiguous = !!path?.ambiguous;
    const confidence = ambiguous ? SCORE.inferred : SCORE.high;
    const alternatives = ambiguous ? (path.alternatives || []).map((candidate) => ({
      from: candidate.load ? { row: candidate.load.row, address: candidate.load.address } : null,
      steps: candidate.steps.map((s) => ({ op: s.op, imm: s.imm, immFloat: s.immFloat, otherOrigin: s.otherOrigin || null,
        sourceOperandIndex: s.sourceOperandIndex ?? null, sourceOnLeft: s.sourceOnLeft ?? null,
        ...(s.signMaskClamp ? { signMaskClamp: true } : {}),
        ...(s.signMaskClampPart ? { signMaskClampPart: true } : {}),
        row: s.row, address: s.address })),
    })) : null;
    out.push({
      kind,
      operationKind: kind === 'move' ? (ambiguous ? 'branch-transfer' : (path && path.steps.length ? 'computed-transfer' : 'copy')) : null,
      engine: 'ir-semantic',
      location,
      from: path && path.load && sourceLocation ? {
        row: path.load.row,
        address: path.load.address,
        base: sourceLocation.base,
        disp: sourceLocation.disp,
        size: sourceLocation.size,
        key: sourceLocation.key,
      } : null,
      steps: path && !ambiguous ? path.steps : [],
      alternatives,
      branchDependent: ambiguous,
      store: { row: inst.row, address: inst.address, reg },
      register: reg,
      origin: compatOrigin(value),
      confidence,
      level: levelOf(confidence),
      evidence: [
        ...(path && path.load ? updateEvidence('read', path.load) : []),
        ...(path && !ambiguous ? path.steps.map((s) => ev('compute', s.row, { op: s.op, imm: s.imm, engine: 'ir-semantic' })) : []),
        ...(ambiguous ? [ev('phi-alternatives', inst.row, { alternatives: alternatives.length, engine: 'ir-semantic' })] : []),
        ...updateEvidence('write', inst),
      ],
      ir: { location: inst.loc, load: path && path.load || null, store: inst },
    });
  }
  return out;
}

function rootLoad(value, active = new Set(), memo = new Map(), budget = { steps: 0 }, depth = 0) {
  if (!value || active.has(value.id) || depth > MAX_TRAVERSAL_DEPTH) return null;
  if (memo.has(value.id)) return memo.get(value.id);
  if (++budget.steps > MAX_TRAVERSAL_STEPS) return null;
  active.add(value.id);
  const def = value.def;
  let result = null;
  if (def) {
    if (def.op === OP.LOAD) result = def;
    else if ((def.op === OP.MOV || (def.op === OP.UN && PASS_UN.has(def.sub))) && def.args[0]) {
      result = rootLoad(def.args[0].value, active, memo, budget, depth + 1);
    } else if (def.op === OP.PHI && def.args && def.args.length) {
      const loads = def.args.map((a) => rootLoad(a && a.value, active, memo, budget, depth + 1)).filter(Boolean);
      if (loads.length === def.args.length && loads.every((l) => sameLoadLocation(loads[0], l))) result = loads[0];
    }
  }
  active.delete(value.id);
  if (budget.steps <= MAX_TRAVERSAL_STEPS) memo.set(value.id, result);
  return result;
}

function returnedReads(ir) {
  const out = [];
  const covered = new Set();
  for (const ret of ir.instructions || []) {
    if (ret.op !== OP.RET) continue;
    const explicit = ret.args?.[0]?.value || null;
    const candidate = explicit || valueBefore(ir, ret, 'x0');
    if (!candidate) continue;
    const load = rootLoad(candidate);
    if (!load || !load.loc || load.loc.kind !== MK.FIELD) continue;
    const location = locationShape(load, load.loc);
    if (!location || location.key == null || covered.has(location.key)) continue;
    covered.add(location.key);
    const reg = candidate.reg || 'x0';
    const confidence = explicit ? SCORE.high : SCORE.inferred;
    out.push({
      kind: 'read',
      engine: 'ir-semantic',
      location,
      from: {
        row: load.row, address: load.address,
        base: load.addr ? load.addr.baseReg : location.base,
        disp: location.disp, size: location.size, key: location.key,
      },
      steps: [],
      store: { row: load.row, address: load.address, reg },
      register: reg,
      confidence,
      level: levelOf(confidence),
      evidence: [
        ...updateEvidence('read', load),
        ...(explicit ? [] : [ev('return-candidate', ret.row, { reg:'x0', reason:'terminal-field-load', engine:'ir-semantic' })]),
      ],
      ir: { location: load.loc, load, ret, returnCandidate: !explicit },
    });
  }
  return out;
}

const defsByInstructionCache = new WeakMap();
function defsByInstruction(ir) {
  if (defsByInstructionCache.has(ir)) return defsByInstructionCache.get(ir);
  const map = new Map();
  for (const v of ir.values || []) {
    if (!v || !v.def) continue;
    let list = map.get(v.def.id);
    if (!list) { list = []; map.set(v.def.id, list); }
    list.push(v);
  }
  defsByInstructionCache.set(ir, map);
  return map;
}

/* Find the SSA value of one register immediately before an instruction. */
export function valueBefore(ir, inst, reg) {
  if (!ir || !inst || !reg) return null;
  const defs = defsByInstruction(ir);
  let b = inst.block;
  let beforeRow = inst.row;
  const seen = new Set();
  while (b != null && b >= 0 && !seen.has(b)) {
    seen.add(b);
    const block = ir.blocks[b];
    if (!block) break;
    let best = null;
    for (const p of block.phis || []) {
      if (p.dst && p.dst.reg === reg && (b !== inst.block || p.row == null || p.row <= beforeRow)) best = p.dst;
    }
    for (const i of block.insts || []) {
      if (b === inst.block && i.row >= beforeRow) break;
      if (i.dst && i.dst.reg === reg) best = i.dst;
      for (const v of defs.get(i.id) || []) if (v.reg === reg) best = v;
    }
    if (best) return best;
    const preds = Array.isArray(block.pred) ? block.pred : (Array.isArray(block.preds) ? block.preds : null);
    if (preds && preds.length > 1 && block.idom != null && block.idom >= 0) {
      const stop = block.idom;
      const visited = new Set([b]);
      const stack = preds.slice();
      while (stack.length > 0) {
        const pid = stack.pop();
        if (pid == null || pid < 0 || pid === stop || visited.has(pid)) continue;
        visited.add(pid);
        const pb = ir.blocks[pid];
        if (!pb) continue;
        for (const p of pb.phis || []) {
          if (p.dst && p.dst.reg === reg) return null;
        }
        for (const i of pb.insts || []) {
          if (i.dst && i.dst.reg === reg) return null;
          for (const v of defs.get(i.id) || []) if (v.reg === reg) return null;
          if (i.op === OP.CALL && Array.isArray(i.extra?.clobbers) && i.extra.clobbers.includes(reg)) return null;
        }
        const pPreds = Array.isArray(pb.pred) ? pb.pred : (Array.isArray(pb.preds) ? pb.preds : []);
        for (const gp of pPreds) if (!visited.has(gp)) stack.push(gp);
      }
    }
    b = block.idom;
    beforeRow = Number.MAX_SAFE_INTEGER;
  }
  return ir.args && ir.args.get ? ir.args.get(reg) || null : null;
}

function helperLocation(offsetValue) {
  if (!offsetValue) return null;
  if (offsetValue.const != null) {
    const disp = offsetValue.const;
    return {
      base: 'x0', disp, size: 8, stack: false,
      key: 'x0@' + disp.toString(), indexAddr: null, self: true,
      irKey: null, irKind: MK.FIELD,
    };
  }
  const load = rootLoad(offsetValue);
  if (load?.loc?.kind === MK.GLOBAL && load.loc.address != null) {
    return {
      base: 'x0', disp: null, size: 8, stack: false,
      key: 'x0@iv' + load.loc.address.toString(), indexAddr: load.loc.address, self: true,
      irKey: null, irKind: MK.FIELD,
    };
  }
  const origin = originOf(offsetValue);
  if (origin && origin.kind === 'global' && origin.address != null) {
    return {
      base: 'x0', disp: null, size: 8, stack: false,
      key: 'x0@iv' + origin.address.toString(), indexAddr: origin.address, self: true,
      irKey: null, irKind: MK.FIELD,
    };
  }
  return null;
}

function unwrapArcIdentity(ir, callMeta, value) {
  let cur = unwrapMov(value);
  for (let guard = 0; guard < 4 && cur?.def?.op === OP.CALL; guard++) {
    const meta = callMeta.get(cur.def.row);
    if (!isArcIdentityHelper(meta?.name)) break;
    const prev = valueBefore(ir, cur.def, 'x0');
    if (!prev || prev.id === cur.id) break;
    cur = unwrapMov(prev);
  }
  return cur;
}

function selfBaseOffset(ir, callMeta, value) {
  const cur = unwrapArcIdentity(ir, callMeta, value);
  if (!cur) return null;
  const prov = pointerProvenance(cur);
  if (prov && prov.root === 'arg:x0' && prov.must !== false) {
    return prov.offset != null ? prov.offset : 0n;
  }
  return null;
}

function pointerSlotLocation(ir, callMeta, slotValue, size = 8) {
  if (!slotValue) return null;
  const directOff = selfBaseOffset(ir, callMeta, slotValue);
  if (directOff != null) {
    return {
      base: 'x0', disp: directOff, size, stack: false,
      key: 'x0@' + directOff.toString(), indexAddr: null, self: true,
      irKey: null, irKind: MK.FIELD,
    };
  }
  const unwrapped = unwrapMov(slotValue);
  const def = unwrapped?.def;
  if (def && def.op === OP.BIN && def.sub === 'add' && def.args?.length >= 2) {
    const a = def.args[0]?.value || null;
    const b = def.args[1]?.value || null;
    for (const [baseVal, offVal] of [[a, b], [b, a]]) {
      if (!baseVal || !offVal) continue;
      const baseOff = selfBaseOffset(ir, callMeta, baseVal);
      if (baseOff == null) continue;
      const offLoc = helperLocation(offVal);
      if (!offLoc) continue;
      if (offLoc.indexAddr != null) {
        return { ...offLoc, size };
      }
      if (offLoc.disp != null) {
        const disp = baseOff + offLoc.disp;
        return {
          base: 'x0', disp, size, stack: false,
          key: 'x0@' + disp.toString(), indexAddr: null, self: true,
          irKey: null, irKind: MK.FIELD,
        };
      }
    }
  }
  return null;
}

function makeHelperUpdate(inst, name, kind, location, valueReg) {
  const read = kind === 'read';
  const detail = {
    base: 'x0', disp: location.disp, indexAddr: location.indexAddr,
    helper: name, engine: 'ir-semantic',
  };
  return {
    kind: read ? 'read' : 'write',
    engine: 'ir-semantic',
    location,
    from: read ? { row: inst.row, address: inst.address, base: 'x0', disp: location.disp, size: location.size ?? 8, key: location.key } : null,
    steps: [],
    store: { row: inst.row, address: inst.address, reg: valueReg },
    register: valueReg,
    helper: name,
    confidence: SCORE.confirmed,
    level: levelOf(SCORE.confirmed),
    evidence: [ev(read ? 'load' : 'store', inst.row, detail)],
    ir: { call: inst },
  };
}

function propertyHelperUpdates(model, ir) {
  const out = [];
  const callMeta = new Map((model.calls || []).map((c) => [c.row, c]));
  for (const inst of ir.instructions || []) {
    if (inst.op !== OP.CALL && inst.op !== OP.BR) continue;
    const meta = callMeta.get(inst.row);
    const name = meta && meta.name || null;
    if (!name) continue;

    const abi = lookupPropertyHelper(name);
    if (abi) {
      const offsetValue = valueBefore(ir, inst, abi.offsetReg);
      const location = helperLocation(offsetValue);
      if (location) out.push(makeHelperUpdate(inst, name, abi.kind, location, abi.valueReg));
      continue;
    }

    const ptrAbi = lookupPointerHelper(name);
    if (ptrAbi) {
      const slotValue = valueBefore(ir, inst, ptrAbi.slotReg);
      const location = pointerSlotLocation(ir, callMeta, slotValue);
      if (location) out.push(makeHelperUpdate(inst, name, ptrAbi.kind, location, ptrAbi.valueReg));
      if (ptrAbi.srcSlotReg) {
        const srcSlotValue = valueBefore(ir, inst, ptrAbi.srcSlotReg);
        const srcLocation = pointerSlotLocation(ir, callMeta, srcSlotValue);
        if (srcLocation) out.push(makeHelperUpdate(inst, name, 'read', srcLocation, ptrAbi.slotReg));
      }
      continue;
    }

    const structAbi = lookupStructCopyHelper(name);
    if (structAbi) {
      const sizeVal = valueBefore(ir, inst, structAbi.sizeReg);
      const size = sizeVal?.const != null && sizeVal.const > 0n ? Number(sizeVal.const) : 8;
      const dstLoc = pointerSlotLocation(ir, callMeta, valueBefore(ir, inst, structAbi.destReg), size);
      if (dstLoc) {
        out.push(makeHelperUpdate(inst, name, 'write', dstLoc, structAbi.srcReg));
        continue;
      }
      const srcLoc = pointerSlotLocation(ir, callMeta, valueBefore(ir, inst, structAbi.srcReg), size);
      if (srcLoc) out.push(makeHelperUpdate(inst, name, 'read', srcLoc, structAbi.destReg));
    }
  }
  return out;
}

export function findIrSemanticUpdates(model, opts, rmwUpdates, precomputed = null) {
  const ir = precomputed?.ir ?? irFor(model, opts && opts.ir);
  if (!ir) return [];
  const facts = semanticFacts(ir, {
    readModifyWriteProofs: Array.isArray(precomputed?.readModifyWriteProofs)
      ? precomputed.readModifyWriteProofs
      : null,
  });
  const rmwRows = new Set((rmwUpdates || []).filter((u) => u.store).map((u) => u.store.row));
  const out = [
    ...directWrites(ir, facts, rmwRows, opts),
    ...returnedReads(ir),
    ...propertyHelperUpdates(model, ir),
  ];

  const seen = new Set();
  return out.filter((u) => {
    const k = u.kind + ':' + String(u.store && u.store.row) + ':' + String(u.location && u.location.key);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => b.confidence - a.confidence || (a.store.row - b.store.row));
}
