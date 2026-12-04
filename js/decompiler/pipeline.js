import { enhanceSemanticDecompilation as enhanceCore, readRepresentationStage, readCopiedConditionalRegions } from './pipeline-core.js';
import { applyDecompilerProfile } from './profiles.js';
export { resolveDecompilerProfile, applyDecompilerProfile, DECOMPILER_PROFILES } from './profiles.js';
import { recoverExactStackPhiExpressions } from './passes/stack-phi-recovery.js';
import { recoverExactStackReturn } from './passes/stack-return-recovery.js';
import { recoverLegacySameBlockStackSpills } from './passes/legacy-stack-recovery.js';
import { expr, sourceOf } from './ast/nodes.js';
import { printExpression, printProgram } from './pretty/c.js';
import { PASS_STAGES as PHASE8_ALL_STAGES, runPhase8Stage } from './phase8/index.js';
import { applyPhase8Projection, readProjectedConditionalRegions, readProjectedProvedCondition } from './phase8/projection.js';
import { canonicalAnalysisIdentity, boundAnalysisIdentityForIr } from './phase8/analysis-identity.js';
import { buildRenderProvenance } from './phase8/render-provenance.js';
import { captureProjectionData, captureProjectionIrData, captureRecoveryIrData } from './phase8/projection-origin.js';
import { preparePhase8RewritePlan, isPhase8RewritePlan } from './phase8/pass-validation.js';
import { applyStructuredControlProjection } from './phase8/structured-control-projection.js';
import { queryRecord, queryArray } from '../symbolic/memory/data-input.js';
import { createQueryGuard } from '../symbolic/memory/query-state.js';
import {
  canonicalMemoryForwardingContextForLoad,
  isCanonicalExactMemoryForwarding,
} from '../semantics/memoryssa/queries.js';

export { buildExpressionForTesting } from './pipeline-core.js';
export { exactLegacySameBlockStackStore } from './passes/legacy-stack-recovery.js';

// Only this existing producer issues a usable projection. Neither a serialized
// AST nor a caller-supplied valueId map establishes the IR -> rendered binding.
const producerProjections = new WeakMap();
function producerIrRoots(result) {
  const irValues = queryArray(queryRecord(result?.ir,null,128).values ?? [],null,10000);
  const byId = new Map();
  for (const value of irValues) {
    const id = queryRecord(value,null,128).id;
    if (id == null || byId.has(id)) throw new TypeError('projection-ir-value-identity-invalid');
    byId.set(id,value);
  }
  const rendered = queryArray(queryRecord(result?.semanticAst,null,128).values ?? [],null,10000);
  const roots = [];
  for (const item of rendered) {
    const valueId = queryRecord(item,null,64).valueId;
    if (!byId.has(valueId)) throw new TypeError('projection-ir-value-binding-missing');
    roots.push(byId.get(valueId));
  }
  return Object.freeze(roots);
}
function sameProducerIrRoots(result, expected) {
  const current = producerIrRoots(result);
  return current.length === expected.length && current.every((value,index) => value === expected[index]);
}
function rememberProducerProjection(result, options) {
  if (options.phase8PrepareProof !== true || !result?.semanticAst || !result?.cAst) return result;
  try {
    const observation = captureProjectionData([result.semanticAst,result.cAst],options.shouldAbort);
    const irRoots = producerIrRoots(result);
    const irObservation = captureRecoveryIrData(result.ir,irRoots,options.shouldAbort);
    producerProjections.set(result.semanticAst,{ir:result.ir,cAst:result.cAst,observation,irRoots,irObservation,
      proofOnlyRewrites:options.phase8ProofOnlyRewrites === true,
      deterministicTransforms:options.deterministicTransforms === true});
  } catch { /* The ordinary decompile still works; optional proof is withheld. */ }
  return result;
}
export function producerExpressionToken(result, expression) {
  const record = producerProjections.get(result?.semanticAst);
  return record?.ir === result?.ir && record?.cAst === result?.cAst ? record.observation.tokenOf(expression) : null;
}
/** Sticky policy of an actual prepared producer, not caller/result metadata.
 * Full freshness/admission checks remain at the existing proof boundaries. */
export function producerUsesProofOnlyRewrites(result) {
  const record = producerProjections.get(result?.semanticAst);
  return record?.ir === result?.ir && record?.cAst === result?.cAst && record?.proofOnlyRewrites === true;
}
export function producerDeterministicTransforms(result) {
  const record = producerProjections.get(result?.semanticAst);
  return record?.ir === result?.ir && record?.cAst === result?.cAst ? record?.deterministicTransforms === true : false;
}
export function isProducerProjection(result) {
  try {
    const raw = queryRecord(result,null,256), record = producerProjections.get(raw.semanticAst);
    return !!record && record.ir===raw.ir && record.cAst===raw.cAst
      && sameProducerIrRoots(raw,record.irRoots) && record.irObservation.matches() && record.observation.matches();
  } catch { return false; }
}

/** Resolve actual SSA input objects through this producer's observed value/AST
 * relation. No caller-provided ID/name map can stand in for either endpoint. */
export function readProducerInputExpressions(result, values) {
  try {
    if (!isProducerProjection(result)) return null;
    const requested = queryArray(values, null, 4096);
    const record = producerProjections.get(result.semanticAst), byValue = new Map();
    for (const [index, value] of record.irRoots.entries()) {
      byValue.set(value, byValue.has(value) ? null : result.semanticAst.values[index].expression);
    }
    const inputs = [];
    for (const value of requested) {
      const fields = queryRecord(value), expression = byValue.get(value);
      if (fields.kind !== 'arg' || !expression || expression.effect !== 'pure' || expression.bits !== fields.bits) return null;
      const token = record.observation.tokenOf(expression);
      if (token == null) return null;
      inputs.push(Object.freeze({ value, expression, token }));
    }
    return Object.freeze(inputs);
  } catch { return null; }
}

function valueOf(arg) { return arg?.value || null; }

const INVERSE_CONDITION = {
  eq:'ne', ne:'eq', hs:'lo', lo:'hs', cs:'cc', cc:'cs',
  hi:'ls', ls:'hi', ge:'lt', lt:'ge', gt:'le', le:'gt',
  mi:'pl', pl:'mi', vs:'vc', vc:'vs',
};

function isZeroValue(value) {
  return value?.const === 0n || (value?.def?.op === 'const' && (value.def.extra?.value ?? value.const) === 0n);
}

/* pipeline-core expresses ordinary CMP relations but intentionally leaves raw
 * N-flag conditions conservative. For the extremely common `cmp value,#0`, MI
 * and PL are exactly signed `< 0` and `>= 0`, so normalize them to the relational
 * conditions the semantic AST already models. */
function relationalSignCondition(inst, cond) {
  if (cond !== 'mi' && cond !== 'pl') return cond;
  const flags = valueOf(inst?.args?.[2] || inst?.args?.at?.(-1));
  const compare = flags?.def;
  if (compare?.op !== 'cmp' || compare?.sub !== 'sub' || !isZeroValue(valueOf(compare.args?.[1]))) return cond;
  return cond === 'mi' ? 'lt' : 'ge';
}

/* CNEG/CINC/CINV are aliases of CSNEG/CSINC/CSINV with the condition inverted. */
function normalizeConditionalSelectAliases(ir) {
  const changes = [];
  const alias = Object.assign(Object.create(null), { cneg:'neg', cinc:'inc', cinv:'inv' });
  for (const inst of ir?.instructions || []) {
    const replacement = typeof inst?.sub === 'string' && Object.hasOwn(alias, inst.sub) ? alias[inst.sub] : null;
    if (replacement) {
      let inverse = typeof inst.cond === 'string' && Object.hasOwn(INVERSE_CONDITION, inst.cond) ? INVERSE_CONDITION[inst.cond] : null;
      if (!inverse) continue;
      inverse = relationalSignCondition(inst, inverse);
      changes.push({ inst, sub:inst.sub, cond:inst.cond });
      inst.sub = replacement;
      inst.cond = inverse;
      continue;
    }
    const relational = relationalSignCondition(inst, inst?.cond);
    if (relational !== inst?.cond) {
      changes.push({ inst, sub:inst.sub, cond:inst.cond });
      inst.cond = relational;
    }
  }
  return () => {
    for (let i = changes.length - 1; i >= 0; i--) {
      const { inst, sub, cond } = changes[i];
      inst.sub = sub;
      inst.cond = cond;
    }
  };
}

function constrainSemanticValueWidths(result) {
  if (!result?.semanticAst?.values || !result?.ir?.values) return result;
  const irValues = new Map((result.ir.values || []).map((value) => [value.id, value]));
  for (const item of result.semanticAst.values) {
    const value = irValues.get(item.valueId);
    const node = item.expression;
    const targetBits = Number(value?.bits || 0);
    const sourceBits = Number(node?.bits || 0);
    if (!node || !targetBits || !sourceBits || sourceBits <= targetBits) continue;
    item.expression = expr.unary('trunc', node, targetBits, value?.signed ?? node.signed ?? null, node.source,
      { fromBits: sourceBits, proof: 'SSA value width after Memory-SSA substitution' });
  }
  return result;
}

function canonicalScalarReturnRegister(result, opts = {}) {
  const adapter = opts.abiAdapter || result?.abiAdapter || result?.ctx?.abiAdapter || null;
  const returnType = opts.returnType
    ?? opts.functionPrototype?.returnType
    ?? opts.prototype?.returnType
    ?? result?.prototype?.returnType
    ?? result?.types?.ret?.type
    ?? null;
  const returnBits = opts.returnBits
    ?? opts.functionPrototype?.returnBits
    ?? opts.prototype?.returnBits
    ?? result?.prototype?.returnBits
    ?? result?.types?.ret?.bits
    ?? null;
  if (adapter?.supported === true) {
    try {
      const functionPrototype = {
        ...(opts.functionPrototype || opts.prototype || result?.prototype || {}),
        ...(returnType != null ? { returnType } : {}),
        ...(returnBits != null ? { returnBits } : {}),
        returnsValue:true,
      };
      const locations = adapter.returnLocations?.({ functionPrototype, returnType, returnBits });
      if (Array.isArray(locations)) {
        return locations.length === 1 && locations[0]?.kind === 'register'
          && locations[0]?.aggregate !== true && typeof locations[0]?.reg === 'string'
          ? locations[0].reg : null;
      }
    } catch { return null; }
    return null;
  }
  if (adapter) return null;
  // The old ARM64 facade predates the canonical ABI envelope. Preserve its
  // presentation-only fallback, while a v2 IR without an adapter remains
  // unknown rather than inheriting AAPCS64's x0 return register.
  if (opts.legacyAArch64 === true || result?.ir?.compat?.projection !== 'semantic-ir-v2-to-v1') return 'x0';
  return null;
}

function returnDefBlockDominates(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  const dom = ir?.dominators?.[to];
  if (dom && typeof dom.has === 'function') return dom.has(from);
  let cur = to, guard = 0;
  while (cur != null && cur >= 0 && guard++ <= (ir?.blocks?.length || 0) + 1) {
    cur = ir?.idom?.[cur] ?? ir?.blocks?.[cur]?.idom ?? -1;
    if (cur === from) return true;
  }
  return false;
}

function returnDefBlockDepth(ir, block) {
  let depth = 0, cur = block, guard = 0;
  while (cur != null && cur >= 0 && guard++ <= (ir?.blocks?.length || 0) + 1) {
    depth++;
    cur = ir?.idom?.[cur] ?? ir?.blocks?.[cur]?.idom ?? -1;
  }
  return depth;
}

function returnBlockCanReach(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    const current = stack.pop();
    const successors = ir?.blocks?.[current]?.succ ?? ir?.blocks?.[current]?.successors ?? [];
    for (const edge of successors) {
      const next = edge && typeof edge === 'object' ? (edge.to ?? edge.block ?? edge.id) : edge;
      if (next == null || seen.has(next)) continue;
      if (next === to) return true;
      seen.add(next);
      stack.push(next);
    }
  }
  return false;
}

function latestReturnStackLoad(ir, ret, returnRegister) {
  const explicit = valueOf(ret?.args?.[0]);
  if (explicit?.def?.op === 'load' && explicit.def.loc?.kind === 'stack') return { value: explicit, load: explicit.def };

  // For implicit ABI returns, only the actual latest reaching definition of the
  // canonical return register may authorize a stack-load re-anchor. A
  // historical stack load is not return truth when a later ADD/SUB/call/etc.
  // redefines that register (#914). Never substitute AAPCS64's x0 here: on
  // RISC-V it is the hardwired zero register.
  if (!returnRegister) return null;

  if (ret?.block == null) {
    let value = null, bestRow = -Infinity;
    for (const candidate of ir?.values || []) {
      const def = candidate?.def;
      if (candidate?.reg !== returnRegister || !def || (ret?.row != null && def.row >= ret.row)) continue;
      if (def.row > bestRow) { value = candidate; bestRow = def.row; }
    }
    return value?.def?.op === 'load' && value.def.loc?.kind === 'stack' ? { value, load:value.def } : null;
  }

  let value = null, bestDepth = -1, bestRow = -Infinity, bestSameBlock = false;
  for (const candidate of ir?.values || []) {
    const def = candidate?.def;
    if (candidate?.reg !== returnRegister || !def || def === ret) continue;
    if (def.block === ret.block) {
      if (ret.row != null && (def.row == null || def.row >= ret.row)) continue;
      if (!bestSameBlock || (def.row ?? -Infinity) > bestRow) {
        value = candidate; bestRow = def.row ?? -Infinity; bestSameBlock = true;
      }
      continue;
    }
    if (bestSameBlock || !returnDefBlockDominates(ir, def.block, ret.block)) continue;
    const depth = returnDefBlockDepth(ir, def.block);
    if (depth > bestDepth || (depth === bestDepth && (def.row ?? -Infinity) > bestRow)) {
      value = candidate; bestDepth = depth; bestRow = def.row ?? -Infinity;
    }
  }
  if (!bestSameBlock && value?.def) {
    const candDef = value.def;
    for (const other of ir?.values || []) {
      const def = other?.def;
      if (other === value || other?.reg !== returnRegister || !def || def === ret) continue;
      const reachesRet = def.block === ret.block
        ? (def.row != null && ret.row != null && def.row < ret.row)
        : returnBlockCanReach(ir, def.block, ret.block);
      if (!reachesRet) continue;
      const mayOverride = def.block === candDef.block
        ? (def.row != null && candDef.row != null && def.row > candDef.row)
        : returnBlockCanReach(ir, candDef.block, def.block);
      if (mayOverride) return null;
    }
  }
  return value?.def?.op === 'load' && value.def.loc?.kind === 'stack' ? { value, load:value.def } : null;
}

function latestReturnInstruction(ir) {
  const instructions = ir.instructions || [];
  for (let index = instructions.length - 1; index >= 0; index--) {
    if (instructions[index].op === 'ret') return instructions[index];
  }
  return null;
}

function reanchorExactStackReturn(result, opts = {}) {
  if (!result?.semanticAst || !result?.ir) return result;
  const returns = (result.ir.instructions || []).filter((inst) => inst?.op === 'ret');
  if (returns.length !== 1) return result;
  const ret = returns[0];
  const returnRegister = canonicalScalarReturnRegister(result, opts);
  const found = ret ? latestReturnStackLoad(result.ir, ret, returnRegister) : null;
  if (!found?.load?.loc?.key) return result;
  const output = result.semanticAst.outputs?.find((x) => x.name === 'return');
  if (!output) return result;
  const { value, load } = found;
  output.expression = expr.load({ kind:'stack', key:load.loc.key, name:load.loc.name || `stack_${load.loc.key}`, text:load.loc.name || `stack_${load.loc.key}` },
    value?.bits || Number((load.size || 8) * 8), {
      address:load.address, row:load.row, ir:load.id, ssaDef:value?.id ?? null,
      evidence:[{ reason:'SSA return stack load re-anchor' }],
    }, { signed:load.signed ?? value?.signed ?? null });
  return result;
}


/* When a return stack LOAD has a proven same-slot reaching STORE, the spill
 * STORE remains proof provenance but does not own the reconstructed C return
 * statement after the stack temporary has been eliminated. Drop only that one
 * statement-level source row; every other source/proof entry is preserved. */
function reanchorRecoveredReturnSource(result, opts = {}) {
  if (!result?.ir || !result?.cAst) return result;
  const ret = latestReturnInstruction(result.ir);
  if (!ret) return result;
  let stackStoresByKey = null;
  let storeLookups = 0;
  const contributingStore = (key, fact) => {
    if (Number.isNaN(key)) return null; // The original strict key comparison never matches NaN.
    if (!stackStoresByKey && ++storeLookups <= 2) {
      return (result.ir.instructions || []).find((candidate) => {
        const definitionId = candidate?.memDef?.definitionId ?? candidate?.extra?.memoryDefinitionId ?? null;
        return candidate?.op === 'store' && candidate?.loc?.kind === 'stack'
          && candidate.loc.key === key && candidate.row != null
          && definitionId != null && fact.contributingDefinitionIds.includes(String(definitionId));
      }) || null;
    }
    if (!stackStoresByKey) {
      stackStoresByKey = new Map();
      for (const candidate of result.ir.instructions || []) {
        if (candidate?.op !== 'store' || candidate?.loc?.kind !== 'stack' || candidate.row == null) continue;
        const stores = stackStoresByKey.get(candidate.loc.key);
        if (stores) stores.push(candidate);
        else stackStoresByKey.set(candidate.loc.key, [candidate]);
      }
    }
    return (stackStoresByKey.get(key) || []).find((candidate) => {
      const definitionId = candidate.memDef?.definitionId ?? candidate.extra?.memoryDefinitionId ?? null;
      return definitionId != null && fact.contributingDefinitionIds.includes(String(definitionId));
    }) || null;
  };
  let stackLoadsByRow = null;
  let changed = false;
  for (const node of result.cAst.body || []) {
    if (!(node.semantic?.op === 'return' || /^return\b/.test(String(node.text || '').trim()))) continue;
    if (/\blocal_[0-9A-F]+\b/i.test(String(node.text || ''))) continue;
    if (ret.row == null) continue;
    if (!stackLoadsByRow) {
      stackLoadsByRow = new Map();
      for (const inst of result.ir.instructions || []) {
        if (inst?.op !== 'load' || inst?.loc?.kind !== 'stack' || inst?.row == null || inst.row >= ret.row) continue;
        const rowKey = String(inst.row);
        const bucket = stackLoadsByRow.get(rowKey);
        if (bucket) bucket.push(inst);
        else stackLoadsByRow.set(rowKey, [inst]);
      }
    }
    const current = sourceOf(node.source);
    const sourceRows = new Set((current.rows || []).map((row) => String(row)));
    let load = null;
    let spill = null;
    for (const rowKey of sourceRows) {
      const bucket = stackLoadsByRow.get(rowKey);
      if (!bucket) continue;
      for (const inst of bucket) {
        const fact = inst.memoryForwarding ?? inst.extra?.memoryForwarding ?? null;
        const store = inst.reachingStore || ((fact && isCanonicalExactMemoryForwarding(fact,
          canonicalMemoryForwardingContextForLoad(fact, inst,
            inst.memoryForwardingContext ?? inst.extra?.memoryForwardingContext)))
          ? contributingStore(inst.loc.key, fact)
          : null);
        if (!store || store.row == null) continue;
        if (!sourceRows.has(String(store.row))) continue;
        if (!load || inst.row > load.row) {
          load = inst;
          spill = store;
        }
      }
    }
    if (!load || !spill) continue;
    const spillRow = String(spill.row);
    const alignedAddresses = current.addresses.length === current.rows.length;
    const alignedIr = current.ir.length === current.rows.length;
    node.source = {
      ...current,
      rows:current.rows.filter((row) => String(row) !== spillRow),
      addresses:alignedAddresses
        ? current.addresses.filter((_, index) => String(current.rows[index]) !== spillRow)
        : current.addresses,
      ir:alignedIr
        ? current.ir.filter((_, index) => String(current.rows[index]) !== spillRow)
        : current.ir,
      evidence:[...(current.evidence || []), { reason:'eliminated stack spill is proof-only provenance' }],
    };
    changed = true;
  }
  if (!changed) return result;
  const printed = printProgram(result.cAst, { columnWidth:opts.columnWidth || opts.prettyColumnWidth || 88 });
  result.pseudocode = printed.text;
  result.sourceMap = printed.mapping;
  result.lines = result.cAst.body.map((node) => ({
    kind:node.kind, indent:node.indent, text:node.text,
    row:node.source?.rows?.[0] ?? null, addr:node.source?.addresses?.[0] ?? null,
    note:null, source:node.source,
  }));
  result.metrics = { ...(result.metrics || {}), sourceMappedNodes:result.sourceMap?.length || 0 };
  return result;
}

const DEMANDED_STRUCTURING_STAGES = Object.freeze([
  'canonical-facts',
  'scalar-optimization',
  'loop-facts',
  'structuring',
]);

function allowsStructuredControlProjection(opts) {
  if (opts.phase8Structuring === false || opts.phase8ControlProjection === false) return false;
  if (opts.phase8PrepareProof === true || opts.phase8ProofOnlyRewrites === true) return false;
  return true;
}

function shouldDemandStructuring(result, opts) {
  if (!allowsStructuredControlProjection(opts)) return false;
  if (opts.phase8Structuring === true || opts.phase8ControlProjection === true) return true;
  const body = result?.cAst?.body;
  if (!Array.isArray(body)) return false;
  // The projection consumes canonical CBR facts; a function with no conditional
  // terminator has nothing either half of it can prove.
  if (!Array.isArray(result.ir?.instructions) || !result.ir.instructions.some(i => i.op === 'cbr')) return false;
  const hasResidualConditionalGoto = body.some(n =>
    typeof n.text === 'string' && (n.text.includes('goto loc_') && n.text.startsWith('if '))
  );
  if (hasResidualConditionalGoto) return true;
  // The canonical loop projection also consumes this stage. A residual jump is
  // only the loop case when the canonical loop set is non-empty: recognizing it
  // from the rendered text alone would run the structurer on functions with no
  // loop to project, and would let a label name decide what a loop is.
  if (!Array.isArray(result.ir?.loops) || result.ir.loops.length === 0) return false;
  return body.some(n => typeof n.text === 'string' && /^goto\s+loc_/.test(n.text.trim()));
}

function structuredControlProjectionOptions(model, opts) {
  if (!Array.isArray(model?.instructions) || model.instructions.length === 0) return opts;
  const addressByRow = new Map();
  for (const instruction of model.instructions) {
    if (instruction?.row == null || instruction?.address == null || addressByRow.has(instruction.row)) continue;
    addressByRow.set(instruction.row, instruction.address);
  }
  if (addressByRow.size === 0) return opts;
  return { ...opts, addressOfRow:(row) => addressByRow.get(row) ?? null };
}

function attachSourceBoundRenderProvenance(result, analysis, analysisIdentityBinding, opts) {
  const bound = boundAnalysisIdentityForIr(analysisIdentityBinding, result.ir);
  const identity = bound?.valid === true ? bound : canonicalAnalysisIdentity({ ir:result.ir, analysis });
  const snapshotId = identity?.valid === true ? identity.identity.snapshotId : null;
  if (opts.deferRenderProvenance === true) {
    opts._onDeferRenderProvenance?.(snapshotId);
    return result;
  }
  const renderProvenance = buildRenderProvenance(/** @type {any} */ ({
    result,
    snapshotId,
    budget:opts.renderProvenanceBudget,
    shouldAbort:opts.shouldAbort,
  }));
  return { ...result, renderProvenance };
}

function fullPhase8Projection(result, model, opts, interactiveStage) {
  if (!result?.semantic || !result?.ir) return result;
  if (opts.phase8Optimize !== true) {
    let projected = result;
    const canProjectExpressions = opts.renderProvenance === true && opts.phase8PrepareProof !== true
      && opts.renderProvenanceBudget?.maxTransformRecords !== 0;
    if (canProjectExpressions && interactiveStage?.ledger?.published === true && interactiveStage.analysis) {
      // Render-only projection keeps the producer's existing spelling and
      // consumes only current bindings. It can describe available facts even
      // when the source IR is explicitly partial.
      projected = applyPhase8Projection(projected, interactiveStage.analysis, {
        ...opts,
        preserveInitialSpelling:true,
        analysisIdentityBinding:interactiveStage.analysisIdentityBinding,
      });
    }
    if (shouldDemandStructuring(projected, opts)) {
      const structuringBudget = {
        stages: DEMANDED_STRUCTURING_STAGES,
        maxWorkItems: opts.phase8StructuringWorkBudget ?? 5000,
        shouldAbort: opts.shouldAbort,
        budgetClass: 'standard',
      };
      const structuringStage = /** @type {any} */ (runPhase8Stage(
        { ir: result.ir, types: result.types, opts },
        structuringBudget,
      ));
      if (structuringStage.ledger?.published === true && structuringStage.analysis
          && structuringStage.ledger.sourceCompleteness === 'complete') {
        const beforeStructuring = projected;
        const structOpts = opts.deferRenderProvenance === true
          ? { ...opts, renderProvenance: false, analysisIdentityBinding: structuringStage.analysisIdentityBinding }
          : { ...opts, analysisIdentityBinding: structuringStage.analysisIdentityBinding };
        projected = applyStructuredControlProjection(projected, structuringStage.analysis,
          structuredControlProjectionOptions(model, structOpts));
        if (opts.deferRenderProvenance === true && projected !== beforeStructuring) {
          const identity = boundAnalysisIdentityForIr(structuringStage.analysisIdentityBinding, projected.ir)
            ?? canonicalAnalysisIdentity({ ir: projected.ir, analysis: structuringStage.analysis });
          opts._onDeferRenderProvenance?.(identity?.valid === true ? identity.identity.snapshotId : null);
        }
      }
    }
    const pipeline = projected.ctx?.decompilerPipeline;
    return pipeline ? {
      ...projected,
      ctx: {
        ...projected.ctx,
        decompilerPipeline: {
          ...pipeline,
          sourceCompleteness: projected.phase8?.sourceCompleteness ?? 'unknown',
        },
      },
    } : projected;
  }
  const stage = /** @type {any} */ (runPhase8Stage(
    { ir:result.ir, types:result.types, opts },
    {
      stages:opts.phase8RegionErasurePlan ? ['rendering'] : PHASE8_ALL_STAGES,
      ...(opts.phase8TimeBudgetMs != null ? { timeBudgetMs:opts.phase8TimeBudgetMs } : {}),
      ...(opts.phase8WorkBudget != null ? { maxWorkItems:opts.phase8WorkBudget } : {}),
      shouldAbort:opts.shouldAbort,
      budgetClass:'standard',
    },
  ));
  const priorPipeline = result.ctx?.decompilerPipeline || {};
  const phase8ExecutionComplete = stage.ledger?.published === true
    && stage.ledger?.completeness === 'complete';
  const priorPipelineTruncated = priorPipeline.completeness === 'partial'
    || priorPipeline.degraded === true
    || priorPipeline.rewriteStats?.budgetExceeded === true;
  let updated = {
    ...result,
    phase8:stage.ledger,
    ctx:{
      ...(result.ctx || {}),
      decompilerPipeline:{
        ...priorPipeline,
        // Ledger completeness now records pass execution. A source-partial
        // ledger can therefore preserve a complete pipeline result; only an
        // unpublished/incomplete Phase 8 run or earlier pipeline truncation
        // weakens execution completeness.
        completeness:phase8ExecutionComplete && !priorPipelineTruncated ? 'complete' : 'partial',
        sourceCompleteness:stage.ledger?.sourceCompleteness ?? 'unknown',
        phase8:stage.ledger,
        phase8Timings:stage.timings,
        phase8ElapsedMs:stage.elapsedMs,
      },
    },
  };
  if (!phase8ExecutionComplete || !stage.analysis) return updated;
  if (stage.ledger.sourceCompleteness !== 'complete') {
    // The pass set finished over an explicitly non-exhaustive source. Retain
    // the producer's spelling while binding current render histories for the
    // facts that are present. No Phase 8 expression/control rewrite is used.
    if (opts.renderProvenance === true && opts.phase8PrepareProof !== true
        && opts.renderProvenanceBudget?.maxTransformRecords !== 0) {
      return applyPhase8Projection(updated, stage.analysis, {
        ...opts,
        preserveInitialSpelling:true,
        analysisIdentityBinding:stage.analysisIdentityBinding,
      });
    }
    return attachSourceBoundRenderProvenance(updated, stage.analysis, stage.analysisIdentityBinding, opts);
  }
  // The region plan binds the actual prepared producer object. Adding stage
  // metadata must not replace that endpoint before its owned projection runs.
  if (opts.phase8RegionErasurePlan) {
    const projected = applyPhase8Projection(result, stage.analysis, {
      ...opts,
      analysisIdentityBinding:stage.analysisIdentityBinding,
    });
    return { ...projected, phase8:stage.ledger, ctx:updated.ctx };
  }
  const projectionOpts = { ...opts, analysisIdentityBinding:stage.analysisIdentityBinding };
  updated = applyPhase8Projection(updated, stage.analysis, projectionOpts);
  if (allowsStructuredControlProjection(opts)) {
    const beforeStructuring = updated;
    const structOpts = opts.deferRenderProvenance === true
      ? { ...projectionOpts, renderProvenance: false }
      : projectionOpts;
    updated = applyStructuredControlProjection(updated, stage.analysis, structuredControlProjectionOptions(model, structOpts));
    if (opts.deferRenderProvenance === true && updated !== beforeStructuring) {
      const identity = boundAnalysisIdentityForIr(stage.analysisIdentityBinding, updated.ir)
        ?? canonicalAnalysisIdentity({ ir: updated.ir, analysis: stage.analysis });
      opts._onDeferRenderProvenance?.(identity?.valid === true ? identity.identity.snapshotId : null);
    }
  }
  return updated;
}

export function enhanceSemanticDecompilation(result, model, rawOpts = {}) {
  const opts = /** @type {any} */ (applyDecompilerProfile(rawOpts));
  const proofOnlyRewrites = opts.phase8ProofOnlyRewrites === true;
  const restore = normalizeConditionalSelectAliases(result?.ir);
  let core, interactiveStage;
  try {
    // The final Phase 8 path executes the full optimizer set once below, after
    // the existing representation pipeline reaches its stable AST. The core is
    // kept on its interactive/canonical lane here so the optimizer is not run
    // twice and does not borrow the PassManager rewrite deadline.
    core = enhanceCore(result, model, { ...opts, phase8Optimize:false,phase8ProofOnlyRewrites:proofOnlyRewrites });
    interactiveStage = readRepresentationStage(core);
    core = constrainSemanticValueWidths(core);
  } finally { restore(); }
  if (proofOnlyRewrites) {
    // Recovery uses additional optional scalar rewrite engines and may remove
    // memory-bearing statements. Preserve the pre-recovery view while this
    // proof path is restricted to independently checked total scalar values.
    const prepared = {...opts,phase8ProofOnlyRewrites:proofOnlyRewrites};
    return rememberProducerProjection(fullPhase8Projection(core, model, prepared, interactiveStage), prepared);
  }
  const reanchored = reanchorExactStackReturn(core, opts);
  const legacySpillsRecovered = recoverLegacySameBlockStackSpills(reanchored, opts);
  const stackPhiRecovered = recoverExactStackPhiExpressions(legacySpillsRecovered, opts);
  const recovered = recoverExactStackReturn(reanchorExactStackReturn(stackPhiRecovered, opts), opts);
  const prepared = {...opts,phase8ProofOnlyRewrites:proofOnlyRewrites};
  return rememberProducerProjection(fullPhase8Projection(reanchorRecoveredReturnSource(recovered, opts), model, prepared, interactiveStage),prepared);
}

const CONDITION_OPTIMIZATION_OPTIONS = new Set(['conditionalBranch','identity','timeoutMs','signal','isCancelled',
  'getCurrentIdentity','now','addressBits','endian','backendTier','phase8TimeBudgetMs','phase8WorkBudget',
  'requireProofOnlyRewrites','deterministic','deterministicTransforms']);

// Compose the existing region issuers through the same public optimizer. The
// request selects one actual branch; it cannot supply a proof or a replacement
// AST. Each child retains its own bounded resources under one outer deadline.
async function optimizeConditionalPredicate(result, submitted, proofOnlyRewrites, fail, started) {
  let guard;
  try {
    if (Object.keys(submitted).some(key => !CONDITION_OPTIMIZATION_OPTIONS.has(key))) return fail('unsupported-condition-optimization-option');
    // The public proof optimizer is work-bounded by default: deterministic
    // transforms remove transform/proof wall-clock deadlines and keep the
    // deterministic work limits, so a slow host cannot change the proof result.
    // A caller may still opt into wall-clock budgets with an explicit false.
    guard = createQueryGuard({ ...submitted,
      deterministic: submitted.deterministic ?? submitted.deterministicTransforms ?? true }, {}); guard.check();
    if (submitted.phase8TimeBudgetMs != null && (typeof submitted.phase8TimeBudgetMs !== 'number'
      || !Number.isFinite(submitted.phase8TimeBudgetMs) || submitted.phase8TimeBudgetMs < 0)
      || submitted.phase8WorkBudget != null && (!Number.isSafeInteger(submitted.phase8WorkBudget)
        || submitted.phase8WorkBudget < 0 || submitted.phase8WorkBudget > 1000000)) return fail('invalid-condition-stage-budget');
    const semantic = { addressBits:submitted.addressBits ?? 64, endian:submitted.endian ?? 'little', backendTier:submitted.backendTier ?? 'tiered' };
    if (!Number.isSafeInteger(semantic.addressBits) || semantic.addressBits < 1 || semantic.addressBits > 64
      || !['little','big'].includes(semantic.endian) || !['tiered','exhaustive'].includes(semantic.backendTier)) return fail('invalid-condition-semantic-options');
    const prior = readProjectedProvedCondition(result, submitted.conditionalBranch, guard.identity);
    if (prior) {
      const reused = { ...result, proofOptimization:Object.freeze({ status:'complete', reason:null, adopted:0,
        rewritePolicy:proofOnlyRewrites ? 'deferred-optional-scalar-rewrites' : 'existing-projection',
        scope:'conditional-predicate-only', armErasureAuthorized:false, conditionPlanId:prior.planId,
        targetDecisions:Object.freeze([Object.freeze({ branchId:submitted.conditionalBranch.id,
          disposition:'already-adopted', reason:'current-committed-conditional-predicate', queryHash:prior.queryHash })]),
        decisionCoverage:Object.freeze({ requested:1, complete:true }), phase8OptimizeStage:null,
        elapsedMs:(globalThis.performance?.now?.() ?? Date.now())-started }) };
      guard.check();
      if (!isProducerProjection(result) || readProjectedProvedCondition(result, submitted.conditionalBranch, guard.identity) !== prior) {
        return fail('stale-condition-projection');
      }
      return reused;
    }
    const [{ prepareConditionalRegionStructure }, { prepareConditionalRegionCondition },
      { prepareConditionalRegionReachability }, { prepareConditionalRegionErasure, readConditionalRegionErasure }] = await Promise.all([
      import('./phase8/conditional-region-structure.js'), import('./phase8/conditional-region-condition.js'),
      import('./phase8/conditional-region-reachability.js'), import('./phase8/conditional-region-erasure.js'),
    ]);
    guard.check();
    const carrier = readProjectedConditionalRegions(result.cAst, result.ir)
      || (result.phase8Projection == null ? readCopiedConditionalRegions(result.cAst, result.ir) : null);
    const matches = carrier?.regions.filter(item => item.original.branch === submitted.conditionalBranch) ?? [];
    if (matches.length !== 1) return fail('unbound-conditional-branch');
    const lifecycle = () => ({ identity:guard.identity, timeoutMs:Math.max(0,Math.floor(guard.remainingMilliseconds())),
      // Carry the requested determinism into each child query, so a held region
      // plan is revalidated by work limits rather than a wall-clock deadline.
      deterministic:guard.deterministic(),
      signal:submitted.signal, isCancelled:submitted.isCancelled, getCurrentIdentity:submitted.getCurrentIdentity, now:submitted.now });
    const structure = prepareConditionalRegionStructure(matches[0].original.record, result.ir, lifecycle());
    if (structure.status !== 'complete') return fail(structure.reason ?? 'condition-structure-unavailable');
    const conditionPlan = await prepareConditionalRegionCondition(structure, result, { ...lifecycle(), ...semantic });
    guard.check();
    if (conditionPlan.status !== 'complete') return fail(/** @type {any} */ (conditionPlan).reason ?? 'condition-proof-unavailable');
    const reachability = await prepareConditionalRegionReachability(structure, result.ir, { ...lifecycle(), ...semantic });
    guard.check();
    if (reachability.status !== 'complete') return fail(reachability.reason ?? 'condition-reachability-unavailable');
    const plan = prepareConditionalRegionErasure(structure, reachability, result.ir,
      { ...lifecycle(), conditionPlan, projection:result });
    if (plan.status !== 'complete') return fail(plan.reason ?? 'condition-plan-unavailable');
    const current = () => {
      guard.check();
      return isProducerProjection(result) && readConditionalRegionErasure(plan, result.ir, guard.identity) === plan;
    };
    // Persistent display bindings must not retain this preparation deadline.
    // The issued plan and final boundary separately enforce query freshness.
    const aborted = () => { try { return submitted.signal?.aborted === true || submitted.isCancelled?.() === true
      || submitted.signal?.aborted === true; } catch { return true; } };
    if (!current()) return fail('stale-condition-plan');
    const projected = fullPhase8Projection(result, null, { phase8Optimize:true, phase8RegionErasurePlan:plan,
      // The public conditional optimizer owns only the header rewrite. Body
      // erasure requires the explicit region-rendering authority path.
      phase8RegionErasureBody:false,
      phase8ProofIdentity:guard.identity, phase8ProofOnlyRewrites:proofOnlyRewrites,
      phase8TimeBudgetMs:submitted.phase8TimeBudgetMs != null
        ? Math.min(submitted.phase8TimeBudgetMs, guard.remainingMilliseconds())
        : guard.deterministic() ? null : Math.min(120, guard.remainingMilliseconds()),
      phase8WorkBudget:submitted.phase8WorkBudget ?? 1000000, shouldAbort:aborted });
    if (!current() || projected.phase8?.published !== true || projected.phase8?.completeness !== 'complete'
      || projected.phase8?.sourceCompleteness !== 'complete'
      || projected.cAst === result.cAst || projected.renderProvenance?.completeness !== 'complete') return fail('condition-projection-withheld');
    const applied = projected.rewriteProof?.filter(record => record.rule === 'project-proved-conditional-predicate'
      && record.evidence?.planId === conditionPlan.planId) ?? [];
    if (applied.length !== 1) return fail('condition-projection-not-rendered');
    const decision = Object.freeze({ branchId:submitted.conditionalBranch.id, disposition:'adopted',
      reason:'committed-and-rendered-conditional-predicate', queryHash:conditionPlan.queryHash });
    const proofOptimization = Object.freeze({ status:'complete', reason:null, adopted:1,
      rewritePolicy:proofOnlyRewrites ? 'deferred-optional-scalar-rewrites' : 'existing-projection',
      scope:'conditional-predicate-only', armErasureAuthorized:false, planId:plan.planId, conditionPlanId:conditionPlan.planId,
      targetDecisions:Object.freeze([decision]), decisionCoverage:Object.freeze({ requested:1, complete:true }),
      phase8OptimizeStage:projected.ctx?.decompilerPipeline?.phase8ElapsedMs ?? null,
      elapsedMs:(globalThis.performance?.now?.() ?? Date.now())-started });
    const final = rememberProducerProjection({ ...projected, proofOptimization },
      { phase8PrepareProof:true, phase8ProofOnlyRewrites:proofOnlyRewrites, shouldAbort:aborted });
    if (aborted() || !isProducerProjection(final) || !current()) return fail('cancelled-or-stale-at-final-publication');
    return final;
  } catch (error) { return fail(guard?.reason() ?? error?.reason ?? 'invalid-or-unsupported-condition-optimization'); }
}

/** Demand-driven asynchronous proof path. The representation result comes from
 * the existing decompiler; publication uses the existing Phase 8 stage and final
 * projection, never a second optimizer or an in-place IR rewrite. */
export async function optimizeSemanticDecompilation(result, options = {}) {
  const started = globalThis.performance?.now?.() ?? Date.now();
  let submitted, original = {}, preparedPlan = null, rewritePolicy = 'unavailable';
  const normalizeFailureReason = reason => {
    // The lower symbolic query uses `deadline` internally; expose the stable
    // optimizer-level vocabulary at the public proof boundary.
    if (reason === 'deadline') return 'deadline-exceeded';
    // Auxiliary bitfield views are unsupported machine instructions when the
    // scalar bridge cannot preserve their declared width.
    if (reason === 'unknown-semantic:scalar-input-width-mismatch'
        && original?.ir?.instructions?.some(inst => inst?.op === 'bfx' || inst?.op === 'bfi')) {
      return 'unsupported-instruction';
    }
    return reason;
  };
  const fail = rawReason => { const reason = normalizeFailureReason(rawReason); return {...original, proofOptimization:Object.freeze({status:'partial',reason,adopted:0,
    rewritePolicy,
    targetDecisions:Object.freeze((preparedPlan?.targetDecisions ?? []).map(decision => Object.freeze({ ...decision,
      disposition:'unknown', reason }))),
    decisionCoverage:Object.freeze({ requested:preparedPlan?.decisionCoverage?.requested ?? null, complete:false }),
    phase8OptimizeStage:null,elapsedMs:(globalThis.performance?.now?.() ?? Date.now())-started})}; };
  try {
    submitted = queryRecord(options);
    original = queryRecord(result,null,256);
    if (!result?.semantic || !result.ir || !result.semanticAst || !result.cAst) return fail('semantic-projection-required');
    if (!isProducerProjection(result)) return fail('unissued-or-stale-projection');
    const proofOnlyRewrites = producerUsesProofOnlyRewrites(result);
    rewritePolicy = proofOnlyRewrites ? 'deferred-optional-scalar-rewrites' : 'existing-projection';
    if (submitted.requireProofOnlyRewrites === true && !proofOnlyRewrites) return fail('proof-only-preparation-required');
    if (Object.hasOwn(submitted, 'conditionalBranch')) {
      preparedPlan = { targetDecisions:[{ branchId:queryRecord(submitted.conditionalBranch).id ?? null }],
        decisionCoverage:{ requested:1 } };
      return await optimizeConditionalPredicate(result, submitted, proofOnlyRewrites, fail, started);
    }
    // Snapshot request scope before any asynchronous work. The prepared plan
    // will separately bind the exact execution-relevant IR graph.
    const identity = queryRecord(submitted.identity);
    const rawValues = queryArray(queryRecord(original.ir,null,128).values ?? []);
    const auto=[];
    for(const value of rawValues) {
      const fields=queryRecord(value), definition=fields.def==null?null:queryRecord(fields.def);
      if(fields.const==null && ['bin','un','cmp','mov','sel','bfx','bfi'].includes(definition?.op)) auto.push(value);
    }
    // An empty explicit target list means "no target was named", not "prove
    // nothing": the whole point of the optimizer is to derive the eligible
    // scalar values itself. Only a genuinely empty derivation stays a no-op.
    const explicit = queryArray(submitted.targets ?? []);
    const targets = explicit.length > 0 ? explicit : auto;
    // The public proof optimizer is work-bounded by default: deterministic
    // transforms remove transform/proof wall-clock deadlines and keep the
    // deterministic work limits, so a slow host cannot change the proof result.
    // A caller may still opt into wall-clock budgets with an explicit false.
    const deterministicTransforms = submitted.deterministicTransforms ?? submitted.deterministic ?? true;
    const plan = await preparePhase8RewritePlan(result.ir,{...submitted,
      deterministicTransforms,
      identity,targets,backendTier:submitted.backendTier ?? 'tiered'});
    preparedPlan = plan;
    const proofContext = {ir:result.ir,proofIdentity:identity,abiId:submitted.abiId};
    if (!isProducerProjection(result) || plan.status !== 'complete' || !isPhase8RewritePlan(plan,proofContext)) return fail(plan.reason ?? 'stale-proof-plan');
    // Keep hot-loop cancellation checks O(1). Full IR/proof freshness is
    // revalidated by admission and the final publication boundary.
    const aborted = () => {try {if(submitted.signal?.aborted)return true;const stopped=submitted.isCancelled?.()===true;return stopped || submitted.signal?.aborted===true;} catch {return true;}};
    // fullPhase8Projection is also the synchronous production callsite. The
    // plan is opt-in and never reaches the ordinary interactive stage.
    const projected = fullPhase8Projection(result,null,{phase8Optimize:true,phase8RewritePlan:plan,
      phase8ProofOnlyRewrites:proofOnlyRewrites,
      phase8ProofIdentity:identity,phase8AbiId:submitted.abiId,
      phase8TimeBudgetMs:submitted.phase8TimeBudgetMs ?? (deterministicTransforms === true ? null : 120),
      phase8WorkBudget:submitted.phase8WorkBudget ?? 1000000,shouldAbort:aborted});
    if (aborted() || !isProducerProjection(result) || !isPhase8RewritePlan(plan,proofContext) || projected.phase8?.published !== true
      || projected.phase8?.completeness !== 'complete' || projected.phase8?.sourceCompleteness !== 'complete') return fail('optimizer-withheld');
    const applied = projected.phase8Projection?.transforms.filter(t=>['solver-constant','solver-scalar'].includes(t.kind)) ?? [];
    const targetDecisions = Object.freeze(plan.targetDecisions.map(decision => {
      if (decision.disposition !== 'selected') return decision;
      const adopted = applied.some(transform => transform.valueId === decision.valueId && transform.queryHash === decision.queryHash);
      return Object.freeze({ ...decision, disposition:adopted ? 'adopted' : 'unknown',
        reason:adopted ? 'committed-and-rendered-scalar-projection' : 'selected-projection-not-rendered' });
    }));
    const proofOptimization = Object.freeze({status:'complete',reason:null,
      rewritePolicy,
      adopted:applied.length,targetDecisions,decisionCoverage:plan.decisionCoverage,
      planId:plan.planId,scope:plan.observableScope,taintEvidence:plan.taintEvidence,taintMetrics:plan.taintMetrics,taint:plan.taintResult,
      phase8OptimizeStage:projected.ctx?.decompilerPipeline?.phase8ElapsedMs ?? null,
      elapsedMs:(globalThis.performance?.now?.() ?? Date.now())-started});
    if (aborted()) return fail('cancelled-before-projection-publication');
    const final=rememberProducerProjection({...projected,proofOptimization},{phase8PrepareProof:true,
      phase8ProofOnlyRewrites:proofOnlyRewrites,shouldAbort:aborted});
    if(aborted() || !isProducerProjection(final) || !isProducerProjection(result) || !isPhase8RewritePlan(plan,proofContext)) return fail('cancelled-or-stale-at-final-publication');
    return final;
  } catch { return fail('invalid-or-unsupported-proof-optimization'); }
}
