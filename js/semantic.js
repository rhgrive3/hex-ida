/*
 * semantic.js — Semantic IR から得られる高水準 fact の唯一の共通層。
 *
 * consumer は ARM64 命令列を再解釈しない。IR / SSA / Memory SSA が証明した
 * 事実だけをここから読む。fact.evidence は元になった IR 命令 ID を保持し、
 * 同じ命令を dataflow/controlflow/semantic と名前だけ変えて二重計上しない。
 */
import {
  irFor, readModifyWrite, OP, MK, VK,
  valueInfo, originOf, pointerProvenance,
} from './ir.js';
import { SCORE } from './blocks.js';

export const FACT = Object.freeze({
  READ: 'read', WRITE: 'write', RMW: 'read-modify-write',
  INCREMENT: 'increment', DECREMENT: 'decrement', CLAMP: 'clamp',
  THRESHOLD: 'threshold-comparison', ZERO_NULL: 'zero-null-comparison',
  RETURN: 'return-derived-value', ARGUMENT: 'argument-derived-value',
  GLOBAL: 'global-access', STACK: 'stack-slot', CALL_RESULT: 'call-result',
  BRANCH: 'branch-condition', TRANSFER: 'field-to-field-transfer',
  POINTER_STORE: 'store-through-pointer', SOURCE: 'source', SINK: 'sink',
});

const factCache = new WeakMap();

function instructionEvidence(inst, relation = null) {
  if (!inst) return null;
  return {
    id: 'ir:' + String(inst.id), instructionId: inst.id,
    row: inst.row == null ? null : inst.row,
    address: inst.address == null ? null : inst.address,
    relation, group: 'semantic-ir:' + String(inst.id),
  };
}

function uniqueEvidence(items) {
  const out = [], seen = new Set();
  for (const item of items || []) {
    if (!item) continue;
    const key = item.group || item.id || (String(item.address) + ':' + String(item.row));
    if (seen.has(key)) continue;
    seen.add(key); out.push(item);
  }
  return out;
}

function locationShape(loc) {
  if (!loc) return null;
  return {
    key: loc.key || null, kind: loc.kind || MK.UNKNOWN,
    disp: loc.disp == null ? null : loc.disp,
    size: loc.size == null ? null : loc.size,
    address: loc.address == null ? null : loc.address,
    base: loc.base || null,
  };
}

function valueShape(value) {
  if (!value) return null;
  const info = valueInfo(value);
  return {
    id: value.id, reg: value.reg || null, bits: value.bits || 64,
    kind: value.kind || null, constant: info.constant,
    min: info.min, max: info.max, signedness: info.signedness,
    zero: info.zero, nullability: info.nullability,
    origin: originOf(value), provenance: pointerProvenance(value),
  };
}

function fact(kind, inst, extra = {}) {
  const evidence = uniqueEvidence(extra.evidence || [instructionEvidence(inst)]);
  return {
    id: extra.id || ('fact:' + kind + ':' + (inst ? inst.id : 'none')),
    kind,
    row: inst && inst.row != null ? inst.row : null,
    address: inst && inst.address != null ? inst.address : null,
    function: extra.function == null ? null : extra.function,
    relation: extra.relation || null,
    confidence: extra.confidence == null ? 1 : extra.confidence,
    confidenceSource: extra.confidenceSource || 'semantic-ir',
    ...extra, evidence,
  };
}

const UNIDENTIFIED_VALUE_IDS = new WeakMap();
let nextUnidentifiedValueId = 1;
function semanticValueKey(v) {
  if (v.id != null) return 'id:' + String(v.id);
  let sid = UNIDENTIFIED_VALUE_IDS.get(v);
  if (!sid) { sid = 'obj:' + (nextUnidentifiedValueId++); UNIDENTIFIED_VALUE_IDS.set(v, sid); }
  return sid;
}
function sameSemanticValue(a, b, seen = new Set()) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.id != null && b.id != null && a.id === b.id) return true;
  if (a.const != null || b.const != null) {
    return a.const != null && b.const != null
      && a.const === b.const
      && Number(a.bits || 64) === Number(b.bits || 64);
  }
  const bitsA = Number(a.bits || 64), bitsB = Number(b.bits || 64);
  if (bitsA !== bitsB) return false;
  const pairKey = semanticValueKey(a) + ':' + semanticValueKey(b);
  if (seen.has(pairKey)) return false;
  const next = new Set(seen).add(pairKey);
  const ad = a.def, bd = b.def;
  const as = ad?.op === OP.MOV ? ad.args?.[0]?.value ?? null : null;
  const bs = bd?.op === OP.MOV ? bd.args?.[0]?.value ?? null : null;

  // Equal exact casts of equal sources are equal. This is a compatibility-shape
  // proof, not a new semantic engine: the casts are already explicit IR nodes.
  if (as && bs && ad.sub === bd.sub) {
    const sourceBitsA = Number(as.bits || bitsA), sourceBitsB = Number(bs.bits || bitsB);
    if (sourceBitsA === sourceBitsB && sameSemanticValue(as, bs, next)) return true;
  }
  // Plain same-width MOVs are transparent and may appear on only one side when
  // state reads are materialized at different consumer rows.
  if (as && ad.sub == null && Number(as.bits || bitsA) === bitsA && sameSemanticValue(as, b, next)) return true;
  if (bs && bd.sub == null && Number(bs.bits || bitsB) === bitsB && sameSemanticValue(a, bs, next)) return true;
  return false;
}

const GREATER_CONDITIONS = new Set(['gt', 'ge', 'hi', 'hs', 'cs']);
const LESSER_CONDITIONS = new Set(['lt', 'le', 'lo', 'cc', 'ls']);

/** Prove that a plain CSEL is exactly min/max of the values compared by NZCV. */
export function proveClampSelect(sel) {
  if (!sel || sel.op !== OP.SEL || sel.sub !== 'sel') return null;
  const whenTrue = sel.args?.[0]?.value || null;
  const whenFalse = sel.args?.[1]?.value || null;
  const flags = sel.args?.[2]?.value || sel.args?.[sel.args.length - 1]?.value || null;
  const cmp = flags?.def?.op === OP.CMP ? flags.def : null;
  if (!whenTrue || !whenFalse || !cmp || cmp.sub !== 'sub' || isConditionalCompare(cmp)) return null;
  const lhs = cmp.args?.[0]?.value || null;
  const rhs = cmp.args?.[1]?.value || null;
  if (!lhs || !rhs) return null;
  const direct = sameSemanticValue(whenTrue, lhs) && sameSemanticValue(whenFalse, rhs);
  const reversed = sameSemanticValue(whenTrue, rhs) && sameSemanticValue(whenFalse, lhs);
  if (!direct && !reversed) return null;

  const rawCondition = sel.cond || '';
  const cond = typeof rawCondition === 'string' ? rawCondition.toLowerCase() : '';
  let kind = null;
  if (GREATER_CONDITIONS.has(cond)) kind = direct ? 'max' : 'min';
  else if (LESSER_CONDITIONS.has(cond)) kind = direct ? 'min' : 'max';
  else return null;

  const constantLhs = lhs.const != null;
  const constantRhs = rhs.const != null;
  let bound = null, candidate = null;
  if (constantLhs !== constantRhs) {
    bound = constantLhs ? lhs : rhs;
    candidate = constantLhs ? rhs : lhs;
  } else {
    // Dynamic min/max is still proven; retain explicit operand identity rather
    // than inventing which side is the semantic bound.
    candidate = lhs;
  }
  return { kind, condition:cond, lhs, rhs, bound, candidate, compare:cmp };
}

const THRESHOLD_OPERATOR = Object.freeze(Object.assign(Object.create(null), {
  eq:'==', ne:'!=',
  lt:'<', le:'<=', gt:'>', ge:'>=',
  lo:'<', cc:'<', hi:'>', ls:'<=', hs:'>=', cs:'>=',
}));
const SWAPPED_CONDITION = Object.freeze(Object.assign(Object.create(null), {
  eq:'eq', ne:'ne', lt:'gt', gt:'lt', le:'ge', ge:'le',
  lo:'hi', cc:'hi', hi:'lo', ls:'hs', hs:'ls', cs:'ls',
}));
const SWAPPED_OPERATOR = Object.freeze(Object.assign(Object.create(null), { '<':'>', '<=':'>=', '>':'<', '>=':'<=', '==':'==', '!=':'!=' }));

function isConditionalCompare(cmp) {
  return Boolean(cmp && (cmp.conditional === true || cmp.extra?.conditional === true || cmp.extra?.fallbackNzcv != null));
}

function isThresholdCompare(cmp) {
  if (!cmp || isConditionalCompare(cmp)) return false;
  const sub = typeof cmp.sub === 'string' ? cmp.sub.toLowerCase() : null;
  return sub === 'sub' || sub === 'fsub';
}

/** Canonicalize a constant comparison to `subject operator threshold`. */
export function canonicalThresholdComparison(c) {
  if (!c) return null;
  if (c.cmp && !isThresholdCompare(c.cmp)) return null;
  if (c.conditional === true) return null;
  if (c.sub != null) {
    const sub = typeof c.sub === 'string' ? c.sub.toLowerCase() : '';
    if (sub !== 'sub' && sub !== 'fsub') return null;
  }
  const left = c.value || null, right = c.other || null;
  const leftConst = left?.const != null, rightConst = right?.const != null;
  if (leftConst === rightConst) return null;
  const rawConditionToken = c.cond || '';
  const originalCondition = typeof rawConditionToken === 'string' ? rawConditionToken.toLowerCase() : '';
  const rawOperator = THRESHOLD_OPERATOR[originalCondition];
  if (!rawOperator) return null;
  const swapped = leftConst;
  const subject = swapped ? right : left;
  const thresholdValue = swapped ? left : right;
  const condition = swapped ? SWAPPED_CONDITION[originalCondition] : originalCondition;
  const operator = swapped ? SWAPPED_OPERATOR[rawOperator] : rawOperator;
  if (!subject || thresholdValue?.const == null || !condition || !operator) return null;
  return {
    subject,
    thresholdValue,
    threshold: thresholdValue.const,
    condition,
    operator,
    originalCondition,
    swapped,
    operands: { left, right },
  };
}

function comparisonForBranch(branch) {
  if (!branch || branch.op !== OP.CBR || !branch.args || !branch.args.length) return null;
  if (branch.extra && (branch.extra.kind === 'cbz' || branch.extra.kind === 'cbnz')) {
    return { cmp: null, value: branch.args[0].value || null, other: null, cond: branch.extra.kind, sub: null, conditional: false, isThresholdEligible: false };
  }
  const flags = branch.args[0] && branch.args[0].value;
  const cmp = flags && flags.def && flags.def.op === OP.CMP ? flags.def : null;
  if (!cmp) return null;
  const sub = typeof cmp.sub === 'string' ? cmp.sub.toLowerCase() : null;
  const conditional = isConditionalCompare(cmp);
  return {
    cmp,
    value: cmp.args[0] && cmp.args[0].value || null,
    other: cmp.args[1] && cmp.args[1].value || null,
    cond: branch.cond || null,
    sub,
    conditional,
    isThresholdEligible: isThresholdCompare(cmp),
  };
}

function rmwFacts(ir, out, precomputedRmw = null) {
  const proofs = Array.isArray(precomputedRmw) ? precomputedRmw : readModifyWrite(ir);
  for (const r of proofs) {
    const chain = r.chain || [];
    const evidence = uniqueEvidence([
      instructionEvidence(r.load, 'read'),
      ...chain.map((i) => instructionEvidence(i, 'compute')),
      instructionEvidence(r.store, 'write'),
    ]);
    const written = r.store.args && r.store.args[0] && r.store.args[0].value || null;
    const base = {
      id: 'fact:rmw:' + r.load.id + ':' + r.store.id,
      location: locationShape(r.location), source: valueShape(r.load.dst),
      sink: valueShape(written), value: valueShape(written), operation: r.kind,
      chain: chain.map((i) => ({ id: i.id, op: i.op, sub: i.sub, row: i.row, address: i.address })),
      load: { id: r.load.id, row: r.load.row, address: r.load.address },
      store: { id: r.store.id, row: r.store.row, address: r.store.address },
      evidence, relation: 'read→compute→write',
    };
    out.push(fact(FACT.RMW, r.store, base));
    if (r.kind === 'add') out.push(fact(FACT.INCREMENT, r.store, { ...base, id: base.id + ':inc', relation: 'increase' }));
    if (r.kind === 'sub') out.push(fact(FACT.DECREMENT, r.store, { ...base, id: base.id + ':dec', relation: 'decrease' }));
    const sel = chain.find((i) => i.op === OP.SEL && i.sub === 'sel');
    const clamp = sel ? proveClampSelect(sel) : null;
    if (clamp) out.push(fact(FACT.CLAMP, sel, {
      id: base.id + ':clamp',
      location: base.location,
      value: valueShape(sel.dst),
      condition: clamp.condition,
      clampKind: clamp.kind,
      bound: valueShape(clamp.bound),
      candidate: valueShape(clamp.candidate),
      compare: {
        left: valueShape(clamp.lhs),
        right: valueShape(clamp.rhs),
        instructionId: clamp.compare.id,
      },
      evidence,
      relation: clamp.kind === 'min' ? 'upper-clamp-before-write' : 'lower-clamp-before-write',
    }));
  }
}

const BRANCH_SOURCE_OPTIONS = 32;

function sourceLoadKey(load) {
  if (!load || !load.loc) return null;
  if (load.loc.key != null) return 'key:' + String(load.loc.key);
  return String(load.loc.kind) + ':' + String(load.loc.disp) + ':' + String(load.loc.address);
}

function sourceMemoryProvenance(value, opts = {}) {
  const maxNodes = Math.max(8, opts.maxNodes || 128);
  const maxOptions = Math.max(2, opts.maxOptions || BRANCH_SOURCE_OPTIONS);
  const accept = typeof opts.accept === 'function' ? opts.accept : () => true;
  let visited = 0;
  const memo = new Map();
  const active = new Set();

  function branchArms(def) {
    if (def.op === OP.PHI) return (def.args || []).filter((a) => a && a.value);
    if (def.op === OP.SEL) return (def.args || []).slice(0, 2).filter((a) => a && a.value);
    return null;
  }

  function optionsOf(v) {
    if (!v) return [[]];
    if (memo.has(v.id)) return memo.get(v.id);
    if (active.has(v.id) || visited++ >= maxNodes) return [];
    active.add(v.id);
    const d = v.def;
    let out;
    if (!d) out = [[]];
    else if (d.op === OP.LOAD && d.loc) out = accept(d) ? [[d]] : [[]];
    else {
      const arms = branchArms(d);
      if (arms) {
        const joined = [];
        let lost = !arms.length;
        for (const arm of arms) {
          const child = optionsOf(arm.value);
          if (!child.length || joined.length + child.length > maxOptions) { lost = true; break; }
          for (const option of child) joined.push(option);
        }
        out = lost ? [] : joined;
      } else {
        let product = [[]];
        for (const a of d.args || []) {
          if (!a || !a.value) continue;
          const child = optionsOf(a.value);
          if (!child.length) { product = []; break; }
          const next = [];
          let over = false;
          for (const left of product) {
            for (const right of child) {
              next.push(left.length ? left.concat(right) : right.slice());
              if (next.length > maxOptions) { over = true; break; }
            }
            if (over) break;
          }
          if (over) { product = []; break; }
          product = next;
        }
        out = product;
      }
    }
    active.delete(v.id);
    memo.set(v.id, out);
    return out;
  }

  const options = optionsOf(value);
  const keySets = options.map((option) => {
    const keys = new Set();
    for (const load of option) { const key = sourceLoadKey(load); if (key != null) keys.add(key); }
    return keys;
  });
  const deterministicKeys = new Set();
  if (keySets.length) {
    for (const key of keySets[0]) if (keySets.every((set) => set.has(key))) deterministicKeys.add(key);
  }
  const deterministic = [], byKey = new Map(), alternatives = [];
  const seenAlternativeKeys = new Set();
  for (let index = 0; index < options.length; index++) {
    for (const load of options[index]) {
      const key = sourceLoadKey(load);
      if (key == null) continue;
      if (deterministicKeys.has(key)) {
        if (byKey.has(key)) byKey.get(key).siblings.push(load);
        else { const entry = { load, siblings: [] }; byKey.set(key, entry); deterministic.push(entry); }
      } else if (!seenAlternativeKeys.has(key)) {
        seenAlternativeKeys.add(key);
        alternatives.push(load);
      }
    }
  }
  return { deterministic, alternatives };
}

function memoryFacts(ir, out) {
  for (const inst of ir.instructions || []) {
    if (inst.op !== OP.LOAD && inst.op !== OP.STORE) continue;
    const loc = locationShape(inst.loc);
    const isLoad = inst.op === OP.LOAD;
    const v = isLoad ? inst.dst : (inst.args[0] && inst.args[0].value || null);
    const base = {
      location: loc, value: valueShape(v),
      source: isLoad ? loc : valueShape(v),
      sink: isLoad ? valueShape(v) : loc,
      relation: isLoad ? 'memory→value' : 'value→memory',
    };
    out.push(fact(isLoad ? FACT.READ : FACT.WRITE, inst, base));
    if (loc && loc.kind === MK.GLOBAL) out.push(fact(FACT.GLOBAL, inst, { ...base, id: 'fact:global:' + inst.id }));
    if (loc && loc.kind === MK.STACK) out.push(fact(FACT.STACK, inst, { ...base, id: 'fact:stack:' + inst.id }));
    if (!isLoad && (!loc || loc.kind === MK.UNKNOWN)) {
      out.push(fact(FACT.POINTER_STORE, inst, {
        ...base, id: 'fact:pointer-store:' + inst.id,
        confidence: 1, relation: 'unknown-alias-store',
      }));
    }

    if (!isLoad && loc && loc.kind === MK.FIELD) {
      const provenance = sourceMemoryProvenance(v, {
        accept: (load) => !!(load.loc && load.loc.kind === MK.FIELD && load.loc.key !== inst.loc.key),
      });
      for (const entry of provenance.deterministic) {
        const load = entry.load;
        out.push(fact(FACT.TRANSFER, inst, {
          id: 'fact:transfer:' + load.id + ':' + inst.id,
          source: { kind: 'field', location: locationShape(load.loc), value: valueShape(load.dst) },
          sink: loc,
          value: valueShape(v),
          relation: 'field→compute→field',
          evidence: uniqueEvidence([
            instructionEvidence(load, 'source-read'),
            ...entry.siblings.map((sibling) => instructionEvidence(sibling, 'source-read')),
            instructionEvidence(inst, 'destination-write'),
          ]),
        }));
      }
      if (provenance.alternatives.length) {
        const alternatives = provenance.alternatives.map((load) => ({
          instructionId: load.id,
          row: load.row == null ? null : load.row,
          address: load.address == null ? null : load.address,
          kind: 'field',
          location: locationShape(load.loc),
          value: valueShape(load.dst),
        }));
        out.push(fact(FACT.TRANSFER, inst, {
          id: 'fact:transfer:branch:' + inst.id + ':' + provenance.alternatives.map((load) => String(load.id)).join('+'),
          source: { kind: 'branch-alternatives', locations: alternatives.map((a) => a.location), value: valueShape(v) },
          sink: loc,
          value: valueShape(v),
          relation: 'field→branch-select→field',
          operationKind: 'branch-transfer',
          branchDependent: true,
          alternatives,
          confidence: SCORE.inferred,
          confidenceSource: 'semantic-ir-branch-alternatives',
          evidence: uniqueEvidence([
            ...provenance.alternatives.map((load) => instructionEvidence(load, 'branch-source-read')),
            instructionEvidence(inst, 'destination-write'),
          ]),
        }));
      }
    }
  }
}

function controlFacts(ir, out) {
  for (const inst of ir.instructions || []) {
    if (inst.op !== OP.CBR) continue;
    const c = comparisonForBranch(inst);
    if (!c) continue;
    const cmpEvidence = c.cmp ? instructionEvidence(c.cmp, 'compare') : null;
    const evidence = uniqueEvidence([cmpEvidence, instructionEvidence(inst, 'branch')]);
    const base = {
      condition: c.cond, value: valueShape(c.value), other: valueShape(c.other),
      target: inst.extra && inst.extra.target != null ? inst.extra.target : null,
      evidence, relation: 'compare→branch',
    };
    out.push(fact(FACT.BRANCH, inst, base));

    // CBZ/CBNZ always compare against zero. A propagated constant on the tested
    // value is the input, never the threshold.
    if (c.cond === 'cbz' || c.cond === 'cbnz') {
      const subject = valueShape(c.value);
      const canonical = {
        ...base,
        value: subject,
        subject,
        other: { kind:'constant', constant:0n, bits:c.value?.bits || 64 },
        threshold: 0n,
        operator: c.cond === 'cbz' ? '==' : '!=',
        originalCondition: c.cond,
        swapped: false,
        operands: { left: subject, right:{ kind:'constant', constant:0n, bits:c.value?.bits || 64 } },
      };
      out.push(fact(FACT.THRESHOLD, inst, {
        ...canonical, id: 'fact:threshold:' + inst.id,
        comparisonRow: inst.row, branchRow: inst.row,
      }));
      out.push(fact(FACT.ZERO_NULL, inst, {
        ...canonical, id: 'fact:zero:' + inst.id,
      }));
      continue;
    }

    const canonical = c.isThresholdEligible ? canonicalThresholdComparison(c) : null;
    if (canonical) {
      const normalized = {
        ...base,
        condition: canonical.condition,
        originalCondition: canonical.originalCondition,
        operator: canonical.operator,
        swapped: canonical.swapped,
        threshold: canonical.threshold,
        subject: valueShape(canonical.subject),
        value: valueShape(canonical.subject),
        other: valueShape(canonical.thresholdValue),
        operands: {
          left: valueShape(canonical.operands.left),
          right: valueShape(canonical.operands.right),
        },
      };
      out.push(fact(FACT.THRESHOLD, c.cmp || inst, {
        ...normalized, id: 'fact:threshold:' + inst.id,
        comparisonRow: c.cmp ? c.cmp.row : inst.row, branchRow: inst.row,
      }));
      if (canonical.threshold === 0n) out.push(fact(FACT.ZERO_NULL, c.cmp || inst, {
        ...normalized, id: 'fact:zero:' + inst.id,
      }));
    }
  }
}

function sourceSinkFacts(ir, out) {
  for (const inst of ir.instructions || []) {
    if (inst.op === OP.CALL && inst.dst) {
      const base = {
        value: valueShape(inst.dst),
        target: inst.extra && inst.extra.target != null ? inst.extra.target : null,
        relation: 'call→return-value',
      };
      out.push(fact(FACT.CALL_RESULT, inst, base));
      out.push(fact(FACT.SOURCE, inst, { ...base, id: 'fact:source:call:' + inst.id, sourceType: 'call-result' }));
    }
    if (inst.op === OP.RET) {
      const v = inst.args && inst.args[0] && inst.args[0].value || null;
      const origin = originOf(v);
      out.push(fact(FACT.RETURN, inst, {
        value: valueShape(v), source: origin, sink: { kind: 'return' }, relation: 'value→return',
      }));
      out.push(fact(FACT.SINK, inst, {
        id: 'fact:sink:return:' + inst.id, value: valueShape(v), sinkType: 'return', relation: 'return',
      }));
    }
  }

  for (const value of ir.values || []) {
    if (value.kind !== VK.ARG || !/^x[0-7]$/.test(String(value.reg || ''))) continue;
    out.push({
      id: 'fact:arg:' + value.id, kind: FACT.ARGUMENT,
      row: ir.blocks && ir.blocks[0] ? ir.blocks[0].startRow : 0,
      address: ir.startAddress ?? null, function: ir.startAddress ?? null,
      value: valueShape(value), relation: 'argument→value', confidence: 1,
      confidenceSource: 'semantic-ir', evidence: [],
    });
  }
}

const factCacheWithProofs = new WeakMap();
export function semanticFacts(ir, options = null) {
  if (!ir || !ir.instructions) return [];
  const precomputedRmw = Array.isArray(options?.readModifyWriteProofs)
    ? options.readModifyWriteProofs
    : null;
  if (precomputedRmw === null) {
    if (factCache.has(ir)) return factCache.get(ir).slice();
  } else {
    const byProof = factCacheWithProofs.get(ir);
    if (byProof?.has(precomputedRmw)) return byProof.get(precomputedRmw).slice();
  }
  const out = [];
  memoryFacts(ir, out); rmwFacts(ir, out, precomputedRmw); controlFacts(ir, out); sourceSinkFacts(ir, out);
  out.sort((a, b) => (a.row == null ? -1 : a.row) - (b.row == null ? -1 : b.row) || (String(a.kind) < String(b.kind) ? -1 : String(a.kind) > String(b.kind) ? 1 : 0));
  if (precomputedRmw === null) {
    factCache.set(ir, out);
  } else {
    let byProof = factCacheWithProofs.get(ir);
    if (!byProof) { byProof = new WeakMap(); factCacheWithProofs.set(ir, byProof); }
    byProof.set(precomputedRmw, out);
  }
  return out.slice();
}

export function semanticFactsFor(model, opts) {
  const ir = irFor(model, opts && opts.ir ? opts.ir : opts);
  return ir ? semanticFacts(ir) : [];
}

export function factsOfKind(irOrFacts, kind) {
  const facts = Array.isArray(irOrFacts) ? irOrFacts : semanticFacts(irOrFacts);
  return facts.filter((f) => f.kind === kind);
}

export function factsForLocation(irOrFacts, keyOrOffset) {
  const facts = Array.isArray(irOrFacts) ? irOrFacts : semanticFacts(irOrFacts);
  return facts.filter((f) => {
    const loc = f.location || ((f.sink && f.sink.key) ? f.sink : null);
    if (!loc) return false;
    if (typeof keyOrOffset === 'string') return loc.key === keyOrOffset;
    if (keyOrOffset == null) return false;
    try { return loc.disp != null && loc.disp === BigInt(keyOrOffset); } catch { return false; }
  });
}

export function semanticEvidenceIds(facts) {
  const ids = new Set();
  for (const f of facts || []) for (const e of f.evidence || []) if (e && e.id) ids.add(e.id);
  return Array.from(ids);
}
