/*
 * Semantic IR first decompiler.
 *
 * The decompiler never reparses an ARM64 instruction when Semantic IR already
 * represents it. Unsupported IR/control-flow falls back to explicit labels and
 * gotos rather than manufacturing source structure.
 */

import { irFor, readModifyWrite, OP, VK, MK, COND, inverseCondition, mayAliasProvenance } from '../ir.js';
import { abiAdapterForIr } from '../ir-core.js';
import { analyzeGraph } from '../controlflow.js';
import { inferSemanticTypes, semanticSignature, typeNameOf } from './type-recovery.js';
import { cppMemberTypeLabel, currentCppMember, currentCppReceiver, currentCppVirtualSlot, isCppReceiverAlias } from './cxx-evidence.js';
import { buildAppleRuntimeIndex, resolveAppleCall, shouldFoldRuntimeCall, runtimeOriginForSymbol } from '../apple/runtime.js';
import { isObjcMsgSendStubName } from '../core/hex-engine-bridge.js';
import { objcMessageCallee, selectorFromSymbol } from '../apple/selector-stubs.js';
import { callArgumentIndices, knownCallPrototype, knownCallSignature } from './call-prototypes.js';
import { sourceOf, mergeSource } from './ast/nodes.js';
import { isNZCVCondition, renderNZCVCondition } from './flag-semantics.js';
import { renderIndexedMemory, renderExtendedIndex } from './address-semantics.js';
import { integerText } from './pretty/c.js';
import { captureProjectionIrData, captureRecoveryIrData, captureRecoveryDominators, PROJECTION_LIMITS } from './phase8/projection-origin.js';
import { createProjectionIrObserver, createValidationBatch, ownDataEntries } from '../core/identity/live-data.js';
import { expressionOriginHistory } from './rewrite/engine.js';
import {
  canonicalMemoryForwardingContextForLoad,
  isCanonicalExactMemoryForwarding,
} from '../semantics/memoryssa/queries.js';
import { applyDecompilerProfile } from './profiles.js';
import {
  createRenderedGlobalLedger,
  isFunctionAddressTarget,
  isReservedFunctionAddressName,
  isReservedGlobalSymbolName,
  renderableSymbolName,
  mergeRenderedGlobalLedger,
  mixedWidthStorageBytes,
  publishRenderedGlobals,
  recordRenderedFunctionAddress,
  recordRenderedGlobalAddress,
  recordRenderedGlobalValue,
} from './rendered-globals.js';
export { resolveDecompilerProfile, applyDecompilerProfile } from './profiles.js';

const MAX_EXPR_DEPTH = 48;
const MAX_EXPR_NODES = 512;
const MAX_BLOCKS = 6000;
const MAX_TERMINAL_PROOF_STEPS = MAX_BLOCKS * 4;

function terminalProofSteps(opts) {
  const requested = opts?.controlFlowProofBudget?.maxTerminalProofSteps;
  if (!Number.isSafeInteger(requested) || requested < 0) return MAX_TERMINAL_PROOF_STEPS;
  return Math.min(requested, MAX_TERMINAL_PROOF_STEPS);
}

const storeRenderLines = new WeakMap(), storeRenderHistories = new WeakMap();
const statementRenderLines = new WeakMap(), statementRenderHistories = new WeakMap();
const orderedMaterializationBindings = new WeakMap();
const phiNameBindings = new WeakMap();

// Names must come from the emitter that installed the matching edge copies.
export function readSemanticPhiNames(result, ir) {
  const binding = phiNameBindings.get(result);
  return binding?.ir === ir ? new Map(binding.names) : new Map();
}

export function readUnresolvedPhiDisposition(result, ir) {
  const binding = phiNameBindings.get(result);
  return binding?.ir === ir && binding.withheldReason === 'opaque-control';
}

export function opaquePhiPlaceholder(value) {
  if (value?.def?.op !== OP.PHI || !Number.isSafeInteger(value.id) || value.id < 0 || value.id > 0xffffffff ||
      !Number.isSafeInteger(value.bits) || value.bits <= 0 || value.bits > 64 || value.const != null) return null;
  const values = (value.def.incoming || []).filter(edge => edge?.value?.id !== value.id).map(edge => edge?.value);
  if (values.length && values.every(Boolean) &&
      values.slice(1).every(input => samePhiIncomingValue(values[0], input))) return null;
  return '__hex_unresolved_merge';
}

/** Producer-owned load and vector result bindings. These are presentation identities,
 * not alias/equivalence proofs; consumers may only reuse the exact SSA value. */
export function readSemanticOrderedMaterializations(result, ir) {
  const entry = orderedMaterializationBindings.get(result);
  try { return entry?.ir === ir && entry.isCurrent() ? entry.bindings : null; }
  catch { return null; }
}
const controlRenderLines = new WeakMap(), controlRenderHistories = new WeakMap();
const conditionalRegionHistories = new WeakMap(), conditionalRegionsByRecord = new WeakMap();

/** Initial-emitter identity only. This never authorizes a CFG transform or a
 * copied C AST span. A later carrier must bind every copied node explicitly. */
export function readSemanticConditionalRegions(result) {
  const binding = conditionalRegionHistories.get(result);
  try { return binding?.isCurrent() ? binding.history : null; } catch { return null; }
}

export function readSemanticConditionalRegion(record, ir) {
  const binding = conditionalRegionsByRecord.get(record);
  try { return binding?.ir === ir && binding.isCurrent() ? binding.region : null; } catch { return null; }
}

function beginConditionalRegion(ctx, out, state) {
  const history = ctx.conditionalRegionHistory;
  if (!history) return null;
  if (history.events.length >= history.limit || state.visited.size > history.remaining || history.remaining <= 0) {
    history.reasons.add('conditional-region-budget'); return null;
  }
  // Reserve before allocation: nested open regions must not each retain a
  // fresh full visited set against the same still-unspent budget.
  history.remaining -= state.visited.size;
  return { start:out.length, visited:new Set(state.visited), armStart:null, arms:[] };
}

function startConditionalArm(marker, out) {
  if (marker) marker.armStart = out.length;
}

function finishConditionalArm(marker, out, state, role, ctx) {
  if (!marker) return;
  const history = ctx.conditionalRegionHistory;
  const work = state.visited.size * 4;
  if (work > history.remaining || out.length - marker.start > history.remaining) {
    history.reasons.add('conditional-region-budget'); marker.failed = true; return;
  }
  history.remaining -= work;
  const blocks = [...state.visited].filter(index => !marker.visited.has(index)).map(index => ctx.ir.blocks[index]);
  marker.arms.push({ role, start:marker.armStart, end:out.length, blocks });
  marker.visited = new Set(state.visited);
}

function finishConditionalRegion(marker, out, ctx, branch, selection, separator, close) {
  if (!marker || marker.failed) return;
  const history = ctx.conditionalRegionHistory, size = out.length - marker.start;
  const joinBlock = ctx.ir.blocks[selection.join], phis = joinBlock?.phis ?? [];
  const cost = size * 2 + phis.length + marker.arms.reduce((sum, arm) => sum + arm.blocks.length, 0);
  if (history.events.length >= history.limit || cost > history.remaining) {
    history.reasons.add('conditional-region-budget'); return;
  }
  const header = out[marker.start], binding = readSemanticControlLineHistory(header, ctx.ir);
  if (!binding || binding.instruction !== branch || !joinBlock || !Array.isArray(phis)) {
    history.reasons.add('conditional-region-producer-unavailable'); return;
  }
  history.remaining -= cost;
  history.events.push(Object.freeze({ record:binding.records[0], branch,
    selection:Object.freeze({ ...selection }), header, separator, close,
    nodes:Object.freeze(out.slice(marker.start).filter(n => !n || n.__emptyBlockAnchor === undefined)), joinBlock, joinPhis:Object.freeze([...phis]),
    arms:Object.freeze(['yes', 'no'].map(role => {
      const arm = marker.arms.find(item => item.role === role);
      return Object.freeze({ role, entryBlock:ctx.ir.blocks[selection[role]],
        nodes:Object.freeze(arm ? out.slice(arm.start, arm.end).filter(n => !n || n.__emptyBlockAnchor === undefined) : []), emittedBlocks:Object.freeze(arm?.blocks ?? []) });
    })),
  }));
}

function bindConditionalRegionHistory(result, ctx) {
  const pending = ctx.conditionalRegionHistory;
  if (!pending) return result;
  const lines = result.lines, canonical = ctx.controlRenderHistory.canonical;
  let observation = null;
  try {
    if (result.coverage.mode !== 'structured') pending.reasons.add('conditional-region-cfg-fallback');
    if (ctx.opts.shouldAbort?.()) pending.reasons.add('conditional-region-cancelled');
    if (!canonical?.isCurrent()) pending.reasons.add('conditional-region-stale-input');
    if (!pending.reasons.size) {
      // One final output observation for all nested regions, rather than a
      // recursive full-line scan per region. Node identity, order and contents
      // are certified before any downstream copying or representation pass.
      // Empty complete histories also observe their input and output: absence
      // of emitted regions cannot outlive the program it describes.
      observation = captureProjectionIrData([lines], ctx.opts.shouldAbort);
      if (observation.metrics.edges > pending.maxEdges) pending.reasons.add('conditional-region-budget');
      const positions = new Map(lines.map((node, index) => [node, index]));
      if (positions.size !== lines.length || pending.events.some(region => {
        const start = positions.get(region.header);
        return start == null || region.nodes.some((node, index) => lines[start + index] !== node)
          || region.nodes.at(-1) !== region.close;
      })) pending.reasons.add('conditional-region-output-identity');
    }
  } catch { pending.reasons.add('conditional-region-observation-unavailable'); }
  const history = Object.freeze({ version:1, scope:'initial-emitter-spans-only-not-cfg-proof',
    completeness:pending.reasons.size ? 'incomplete' : 'complete', transformAuthorization:false,
    reasons:Object.freeze([...pending.reasons]), regions:Object.freeze(pending.reasons.size ? [] : [...pending.events]) });
  const isCurrent = () => !ctx.opts.shouldAbort?.() && result.ir === ctx.ir && result.lines === lines
    && (history.completeness === 'incomplete' || canonical?.isCurrent()) && (!observation || observation.matches());
  const binding = Object.freeze({ history, isCurrent });
  conditionalRegionHistories.set(result, binding);
  try {
    if (isCurrent()) for (const region of history.regions) {
      conditionalRegionsByRecord.set(region.record, Object.freeze({ ir:ctx.ir, region, isCurrent }));
    }
  } catch { /* A throwing cancellation observer cannot issue a record binding. */ }
  return result;
}
// Issued only by the real initial function renderer. Primitive string returns
// stay unchanged; invocation tickets never become semantic identities.
const initialValueTraces = new WeakMap();

function beginInitialValueTrace(ctx) {
  initialValueTraces.set(ctx, { active:null, roots:[], memo:new Map(), calls:new Map(),
    remaining:historyCap(ctx.opts.renderProvenanceBudget?.maxTransformRecords, 1024),
    reasons:new Set(), canonical:ctx.statementRenderHistory.canonical });
}

function initialValueCursor(ctx) {
  const trace = initialValueTraces.get(ctx);
  const list = trace && (trace.active?.children || trace.roots);
  return list ? { list, start:list.length } : null;
}

function selectInitialValueTickets(cursor, selected = []) {
  if (cursor) cursor.list.splice(cursor.start, cursor.list.length - cursor.start, ...selected.filter(Boolean));
}

function resetInitialValueOwner(ctx) {
  const trace = initialValueTraces.get(ctx);
  if (trace) trace.roots.length = 0;
}

function initialValueForm(ctx, form, text) {
  const frame = initialValueTraces.get(ctx)?.active;
  if (frame) frame.form = form;
  return text;
}

function takeInitialValueRecords(ctx, owner) {
  const trace = initialValueTraces.get(ctx);
  if (!trace) return [];
  for (const reason of trace.reasons) owner.reasons.add(reason);
  const pending = [...trace.roots], seen = new Set(), records = [];
  trace.roots.length = 0;
  while (pending.length) {
    const ticket = pending.pop();
    if (!ticket || seen.has(ticket)) continue;
    seen.add(ticket);
    if (seen.size > 1024) { owner.reasons.add('initial-expression-history-budget'); break; }
    if (ticket.record) records.push(ticket.record);
    else owner.reasons.add('initial-expression-history-unavailable');
    pending.push(...ticket.children);
  }
  return records;
}
export const INITIAL_CONTROL_RENDER_FORMS = Object.freeze([
  'unsupported-statement', 'while-loop', 'for-loop', 'revisit-goto', 'loop-continue', 'loop-break',
  'residual-branch-goto', 'switch-header', 'switch-case-goto', 'switch-default-goto', 'one-sided-if', 'if-else',
  'residual-conditional-goto', 'residual-false-goto', 'cfg-label', 'cfg-conditional-goto', 'cfg-false-goto', 'cfg-branch-goto',
]);
const historyCap = (value, maximum) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : maximum;

export function readSemanticStatementLineHistory(line, ir) {
  const entry = statementRenderLines.get(line);
  return entry && entry.ir === ir && entry.isCurrent() ? entry : null;
}

export function readSemanticStatementRenderHistory(result) {
  const entry = statementRenderHistories.get(result);
  return entry && entry.ir === result.ir && entry.disposition === result.semanticStatementRenderHistory ? entry : null;
}

function beginStatementRenderHistory(ctx) {
  const history = ctx.statementRenderHistory;
  if (!ctx.ir.instructions.some(inst => [OP.CALL, OP.RET, OP.STORE, OP.BR, OP.CBR, OP.UNKNOWN].includes(inst.op))) return;
  try {
    if (history.limit <= 0 || history.edges <= 0 || history.consumers <= 0) throw new Error('initial-statement-budget');
    // One bounded preimage, before rendering or prototype/symbol callbacks.
    // Reaching selection scans values beyond the finally selected operands;
    // reusing the existing IR observer keeps those rejected candidates too.
    const callsDescriptor = Object.getOwnPropertyDescriptor(ctx.model, 'calls');
    if (callsDescriptor && (!Object.hasOwn(callsDescriptor, 'value') || !callsDescriptor.enumerable)) throw new Error('initial-statement-model-data-required');
    const calls = callsDescriptor?.value, argsDescriptor = Object.getOwnPropertyDescriptor(ctx.ir, 'args');
    if (argsDescriptor && (!Object.hasOwn(argsDescriptor, 'value') || !argsDescriptor.enumerable)) throw new Error('initial-statement-args-data-required');
    const args = argsDescriptor?.value;
    if (args != null && (Object.getPrototypeOf(args) !== Map.prototype || Reflect.ownKeys(args).length)) throw new Error('initial-statement-args-map-required');
    const bindings = args == null ? [] : [...Map.prototype.entries.call(args)];
    if (bindings.length > 512) throw new Error('initial-statement-args-budget');
    const observation = captureRecoveryIrData(ctx.ir, [calls, bindings, ...ctx.ir.values.map(value => Object.getOwnPropertyDescriptor(value, 'uses')?.value)]);
    history.edges -= observation.metrics.edges;
    if (history.edges < 0) throw new Error('initial-statement-budget');
    const sameData = (object, key, descriptor) => {
      const now = Object.getOwnPropertyDescriptor(object, key);
      return descriptor ? !!now && Object.hasOwn(now, 'value') && now.enumerable && now.value === descriptor.value : !now;
    };
    const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
    const rawIsCurrent = () => sameData(ctx.model, 'calls', callsDescriptor) && sameData(ctx.ir, 'args', argsDescriptor)
      && (args == null || Object.getPrototypeOf(args) === Map.prototype && !Reflect.ownKeys(args).length && size.call(args) === bindings.length
        && bindings.every(([key, value]) => Map.prototype.has.call(args, key) && Map.prototype.get.call(args, key) === value)) && observation.matches();
    const token = {};
    history.canonical = { isCurrent:() => {
      const batch = ctx.validationBatch;
      if (!batch) return rawIsCurrent();
      const known = batch.known(token, null);
      if (known !== undefined) return known;
      const current = rawIsCurrent();
      batch.remember(token, null, current, rawIsCurrent);
      return current;
    } };
  } catch { history.edges = 0; }
}

export function readSemanticControlLineHistory(line, ir) {
  const entry = controlRenderLines.get(line);
  return entry && entry.ir === ir && entry.isCurrent() ? entry : null;
}

export function registerSemanticControlLineHistory(line, entry) {
  if (line && typeof line === 'object' && entry && typeof entry === 'object') {
    controlRenderLines.set(line, entry);
  }
}

export function readSemanticControlRenderHistory(result) {
  const entry = controlRenderHistories.get(result);
  return entry && entry.ir === result.ir && entry.disposition === result.semanticControlRenderHistory ? entry : null;
}

function beginControlRenderHistory(ctx) {
  const history = ctx.controlRenderHistory;
  if (!ctx.conditionalRegionHistory && !ctx.ir.instructions.some(inst => [OP.BR, OP.CBR, OP.UNKNOWN].includes(inst.op))) return;
  try {
    if (history.limit <= 0 || history.edges <= 0 || !ctx.statementRenderHistory.canonical) throw new Error('initial-control-budget');
    // Structural facts are the existing graph producer's data, not a second
    // CFG/dominance calculation. Sets are observed natively and not iterated
    // through caller-supplied has()/iterator implementations.
    const loops = ctx.graph.loops, loopEntries = ownDataEntries(loops, MAX_BLOCKS);
    const members = [ctx.graph.reachable], plain = [ctx.graph.immediatePostDominators, ctx.model.instructions];
    const records = loopEntries.map(([key, loop]) => {
      const fields = ownDataEntries(loop, 16);
      for (const [name, value] of fields) {
        if (['nodes', 'exits', 'latches'].includes(name)) members.push(value); else plain.push(value);
      }
      return { key, loop, fields };
    });
    // Conditional-region identity also depends on the function envelope. Keep
    // this observation at the original producer, before any later AST copy.
    const regionInputKeys = ctx.conditionalRegionHistory
      ? ['entry', 'architecture', 'addressBits', 'origin', 'extra', 'truncated'] : [];
    const roots = [[ctx.ir, 'loops'], [ctx.ir, 'ipdom'], [ctx.ir, 'postDominators'], [ctx.model, 'instructions'],
      ...regionInputKeys.map(key => [ctx.ir, key]),
      [ctx.opts, 'switches'], [ctx.model, 'switches']].map(([object, key]) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor && (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)) throw new Error('initial-control-data-required');
      if (key === 'switches' || regionInputKeys.includes(key)) plain.push(descriptor?.value);
      return { object, key, descriptor };
    });
    const switches = [...Map.prototype.entries.call(ctx.switchByRow)];
    plain.push(switches);
    const sets = captureRecoveryDominators(members), post = captureRecoveryDominators(ctx.graph.postDominators);
    const data = captureProjectionIrData(plain);
    history.edges -= sets.edges + post.edges + data.metrics.edges;
    if (history.edges < 0) throw new Error('initial-control-budget');
    const rawIsCurrent = () => { try { return ctx.statementRenderHistory.canonical.isCurrent()
      && roots.every(({ object, key, descriptor }) => {
        const now = Object.getOwnPropertyDescriptor(object, key);
        return descriptor ? !!now && Object.hasOwn(now, 'value') && now.enumerable && now.value === descriptor.value : !now;
      }) && loops.length === loopEntries.length && records.every(({ key, loop, fields }) => {
        if (Object.getOwnPropertyDescriptor(loops, key)?.value !== loop) return false;
        const now = ownDataEntries(loop, 16);
        return now.length === fields.length && fields.every(([name, value], index) => now[index][0] === name && now[index][1] === value);
      }) && sets.matches() && post.matches() && data.matches(); } catch { return false; } };
    const token = {};
    history.canonical = { isCurrent:() => {
      const batch = ctx.validationBatch;
      if (!batch) return rawIsCurrent();
      const known = batch.known(token, null);
      if (known !== undefined) return known;
      const current = rawIsCurrent();
      batch.remember(token, null, current, rawIsCurrent);
      return current;
    } };
  } catch { history.edges = 0; }
}

function retainStatementRenderLine(node, inst, detail, ctx, control = null, resultBinding = null) {
  const history = control ? ctx.controlRenderHistory : ctx.statementRenderHistory;
  const expressions = takeInitialValueRecords(ctx, history);
  const prefix = control ? 'initial-control' : 'initial-statement';
  if (history.events.length >= history.limit) { history.reasons.add(`${prefix}-history-budget`); return; }
  const own = (object, key) => object == null ? undefined : Object.getOwnPropertyDescriptor(object, key)?.value;
  const source = control ? mergeSource(node.source, inst ? sourceOf({ address:own(inst, 'address'), row:own(inst, 'row'),
    ir:own(inst, 'id'), ssaDef:own(own(inst, 'dst'), 'id') }) : null, detail?.source) : node.source;
  const record = Object.freeze({ rule:control ? `render-initial-${control}` : inst.op === OP.CALL ? 'render-initial-call' : 'render-initial-return', phase:'initial-semantic-render',
    before:`canonical:${inst?.op ?? 'block'}:${inst?.id ?? 'target'}`, after:control ? `control:${control}` : `statement:${inst.op}`,
    evidence:Object.freeze({ kind:control ? 'observed-control-render-not-cfg-equivalence' : 'observed-call-return-render-not-abi-equivalence',
      detail:control ? 'actual selected control/unsupported-statement emission; source/target identities retained, not a new CFG, flag or scalar equivalence proof'
        : 'actual emitted call/return statement; existing source identities retained, not a new ABI, scalar or control-flow proof' }),
    originHistory:expressionOriginHistory({ source }, { source }),
  });
  const records = Object.freeze([record, ...expressions]);
  history.events.push({ node, record, records });
  try {
    if (history.edges <= 0 || history.consumers <= 0 || !history.canonical?.isCurrent()) throw new Error(`${prefix}-binding-unavailable`);
    history.consumers--;
    // Reuse the return selection in typed C lowering when RET has no operand.
    // The pre-render whole-IR observation already covers every candidate and
    // reverse-use index, so do not recursively observe its SSA cycle again.
    // Nonmember details and call/control bindings still need their own capture.
    const sharedReturn = !control && inst.op === OP.RET && resultBinding == null && detail != null && ctx.ir.values.includes(detail);
    const inputs = sharedReturn ? { metrics:{ edges:0 }, matches:() => ctx.ir.values.includes(detail) }
      : captureProjectionIrData([detail, resultBinding]);
    const output = captureProjectionIrData([node]);
    history.edges -= inputs.metrics.edges + output.metrics.edges;
    const canonical = Object.freeze({ isCurrent:() => history.canonical.isCurrent() && inputs.matches() });
    if (history.edges < 0 || ctx.opts.shouldAbort?.() || !canonical.isCurrent() || !output.matches()) throw new Error(`${prefix}-binding-unavailable`);
    (control ? controlRenderLines : statementRenderLines).set(node, Object.freeze({ ir:ctx.ir, instruction:inst, canonical, records, resultBinding,
      ...(control ? { selection:detail } : { selectedReturnValue:sharedReturn && isRenderableReturnValue(detail) ? detail : null }),
      isCurrent:() => canonical.isCurrent() && output.matches() }));
  } catch { history.edges = 0; history.reasons.add(`${prefix}-binding-unavailable`); }
}

function retainControlRenderLine(node, inst, form, selection, ctx) {
  if (!INITIAL_CONTROL_RENDER_FORMS.includes(form)) {
    ctx.controlRenderHistory.reasons.add('unregistered-control-render-form'); return node;
  }
  retainStatementRenderLine(node, inst, selection, ctx, form);
  return node;
}

function bindStatementRenderHistory(result, ctx, control = false) {
  const history = control ? ctx.controlRenderHistory : ctx.statementRenderHistory;
  if (!history.events.length && !history.reasons.size) return result;
  const disposition = Object.freeze({ scope:control ? 'initial-control-render-producer' : 'initial-call-return-render-producer',
    completeness:history.reasons.size ? 'incomplete' : 'complete', reasons:Object.freeze([...history.reasons]) });
  result[control ? 'semanticControlRenderHistory' : 'semanticStatementRenderHistory'] = disposition;
  (control ? controlRenderHistories : statementRenderHistories).set(result, Object.freeze({ ir:ctx.ir, disposition,
    records:Object.freeze([...new Set(history.events.flatMap(event => event.records || [event.record]))]), reasons:disposition.reasons }));
  return result;
}

export function readSemanticStoreLineHistory(line, ir) {
  const entry = storeRenderLines.get(line);
  return entry && entry.ir === ir && entry.isCurrent() ? entry : null;
}

export function readSemanticStoreRenderHistory(result) {
  const entry = storeRenderHistories.get(result);
  return entry && entry.ir === result.ir && entry.disposition === result.semanticStoreRenderHistory ? entry : null;
}

// The compatibility facade's existing spelling normalization is an owned
// transition. Public copies/edits cannot substitute for the observed input line.
export function normalizeSemanticCompatibilityLine(line, ir) {
  if (!line || typeof line.text !== 'string') return;
  const text = line.text.replace(/\blocal_([0-9a-f]+)\b/gi, (_m, h) => 'var_' + h.toUpperCase())
    .replace(/\bvar_([0-9a-f]+)\b/gi, (_m, h) => 'var_' + h.toUpperCase());
  if (text === line.text) return;
  const entry = readSemanticStoreLineHistory(line, ir);
  const statement = readSemanticStatementLineHistory(line, ir);
  const control = readSemanticControlLineHistory(line, ir);
  line.text = text;
  for (const [binding, table] of [[entry, storeRenderLines], [statement, statementRenderLines], [control, controlRenderLines]]) {
    if (!binding) continue;
    try {
      const observation = captureProjectionIrData([line]);
      table.set(line, Object.freeze({ ...binding,
        ...(binding.spelling ? { spelling:Object.freeze({ ...binding.spelling, text:line.text }) } : {}),
        isCurrent:() => binding.canonical.isCurrent() && observation.matches(),
      }));
    } catch { /* No inferred continuity when the exact line cannot be observed. */ }
  }
}

function initialStoreCaptureFailure(error, phase) {
  const detail = typeof error?.message === 'string' ? error.message : '';
  if (/^initial-store-[a-z0-9-]+$/.test(detail)) return detail;
  if (/^projection-[a-z0-9-]+$/.test(detail)) return `initial-store-${phase}-${detail}`;
  return `initial-store-${phase}-unavailable`;
}

function observeStoreSelection(inst, rmw, upd, ctx) {
  const history = ctx.storeRenderHistory;
  if (history.events.length >= history.limit) { history.reasons.add('initial-store-history-budget'); return null; }
  const source = storeSource(inst, ctx), ir = ctx.ir, instructions = ir.instructions, position = instructions.indexOf(inst);
  let observation = null;
  try {
    if (history.edges <= 0 || history.consumers <= 0 || position < 0) throw new Error('initial-store-binding-budget');
    // Capture before renderValue can invoke a symbol callback. This is a
    // display selection, not an independent proof of the RMW analysis fact.
    // These roots enumerate the complete cyclic SSA objects needed by this
    // store selection. Root-distance graph observation avoids treating nesting
    // in the cycle as an arbitrary semantic-depth cutoff.
    observation = ctx.projectionIrObserver.captureGraph([inst, rmw, upd], ctx.opts.shouldAbort);
    history.edges -= observation.metrics.edges;
    if (history.edges < 0) throw new Error('initial-store-binding-budget');
  } catch (error) { observation = null; history.edges = 0; history.reasons.add(initialStoreCaptureFailure(error, 'observation')); }
  return Object.freeze({ source, valueId:valueOf(inst.args?.[0])?.id ?? null,
    isCurrent:() => Object.getOwnPropertyDescriptor(ir, 'instructions')?.value === instructions
    && Object.getOwnPropertyDescriptor(instructions, position)?.value === inst && observation?.matches() === true });
}

function retainStoreRenderLine(node, inst, rendered, ctx) {
  const history = ctx.storeRenderHistory;
  const expressions = takeInitialValueRecords(ctx, history);
  const selected = rendered.history, originalValues = ctx.statementRenderHistory.canonical;
  const canonical = selected && expressions.length ? Object.freeze({ ...selected,
    isCurrent:() => selected.isCurrent() && originalValues?.isCurrent() === true })
    : selected || (expressions.length && originalValues ? Object.freeze({ isCurrent:() => originalValues.isCurrent() }) : null);
  if (!canonical) return;
  const record = rendered.history ? Object.freeze({ rule:'render-initial-compound-store', phase:'initial-semantic-render',
    before:'store:assignment', after:`store:${rendered.form}`, valueId:canonical.valueId,
    evidence:Object.freeze({ kind:'observed-store-spelling-not-memory-equivalence',
      detail:'actual initial RMW renderer output, not an independent alias/atomicity/overflow/memory proof' }),
    originHistory:expressionOriginHistory({ source:canonical.source }, { source:canonical.source }),
  }) : null;
  const records = Object.freeze([...(record ? [record] : []), ...expressions]);
  history.events.push({ node, record, records });
  try {
    if (history.consumers <= 0 || history.edges <= 0 || !canonical.isCurrent()) throw new Error('initial-store-binding-unavailable');
    history.consumers--;
    const observation = ctx.projectionIrObserver.capture([node], ctx.opts.shouldAbort);
    history.edges -= observation.metrics.edges;
    if (history.edges < 0 || !canonical.isCurrent()) throw new Error('initial-store-binding-unavailable');
    storeRenderLines.set(node, Object.freeze({ ir:ctx.ir, instruction:inst, canonical, records,
      spelling:Object.freeze({ form:rendered.form || 'assignment', text:node.text }),
      isCurrent:() => canonical.isCurrent() && observation.matches(),
    }));
  } catch (error) { history.edges = 0; history.reasons.add(initialStoreCaptureFailure(error, 'binding')); }
}

function bindStoreRenderHistory(result, ctx) {
  const history = ctx.storeRenderHistory;
  if (!history.events.length && !history.reasons.size) return result;
  const disposition = Object.freeze({ scope:'initial-store-render-producer',
    completeness:history.reasons.size ? 'incomplete' : 'complete', reasons:Object.freeze([...history.reasons]) });
  result.semanticStoreRenderHistory = disposition;
  storeRenderHistories.set(result, Object.freeze({ ir:ctx.ir, disposition,
    records:Object.freeze([...new Set(history.events.flatMap(event => event.records || [event.record]))]), reasons:disposition.reasons }));
  return result;
}

// Historical display events, not a proof that the suppressed operation is
// semantically dead. Only the actual emitter can issue this private binding.
const suppressionHistories = new WeakMap();
export function readSemanticSuppressionHistory(result) {
  const entry = suppressionHistories.get(result?.ctx?.suppressed);
  return entry && entry.ir === result.ir && entry.disposition === result.semanticSuppressionHistory
    && entry.isCurrent() ? entry : null;
}

function recordSuppression(ctx, inst, reason, rule) {
  ctx.suppressed.push(evidenceOf(inst, reason));
  const history = ctx.suppressionHistory;
  if (history.events.length >= history.limit) { history.reasons.add('semantic-suppression-history-budget'); return; }
  history.events.push({ inst, reason, rule, id:inst.id, row:inst.row, address:inst.address, op:inst.op });
}

function bindSuppressionHistory(result, ctx) {
  const history = ctx.suppressionHistory;
  let observation = null, locations = [];
  const ir = ctx.ir, instructions = ir.instructions;
  try {
    const positions = history.events.length ? new Map(instructions.map((inst, index) => [inst, index])) : new Map();
    locations = history.events.map(event => [positions.get(event.inst), event.inst]);
    if (locations.some(([index]) => index == null)) throw new TypeError('suppression-instruction-unavailable');
    observation = captureProjectionIrData([ctx.suppressed, ...history.events.map(event => event.inst)], ctx.opts.shouldAbort);
    if (history.events.some(event => ['id', 'row', 'address', 'op'].some(key => !Object.is(event[key], event.inst[key])))) {
      throw new TypeError('suppression-source-changed-during-render');
    }
    const maxEdges = ctx.opts.renderProvenanceBindingBudget?.maxEdges;
    if (Number.isSafeInteger(maxEdges) && maxEdges >= 0 && observation.metrics.edges > maxEdges) {
      throw new TypeError('suppression-observation-budget');
    }
  } catch { observation = null; history.reasons.add('semantic-suppression-observation-unavailable'); }
  const records = Object.freeze(observation ? history.events.map(({ id, row, address, reason, rule }) => Object.freeze({
    kind:'display-suppression', proof:'observed-display-event-not-semantic-equivalence', rule,
    targets:Object.freeze([`ir:${id}`]),
    origin:Object.freeze({ addresses:Object.freeze(address == null ? [] : [address]),
      rows:Object.freeze(row == null ? [] : [row]), ir:Object.freeze([id]),
      ssaDefs:Object.freeze([]), ssaUses:Object.freeze([]) }),
    suppressedRender:Object.freeze({ scope:'initial-semantic-render', operation:'omit', reason }),
  })) : []);
  result.semanticSuppressionHistory = Object.freeze({ scope:'semantic-render-producer',
    completeness:history.reasons.size ? 'incomplete' : 'complete', reasons:Object.freeze([...history.reasons]) });
  const disposition = result.semanticSuppressionHistory;
  suppressionHistories.set(ctx.suppressed, Object.freeze({ ir, disposition, records,
    isCurrent() {
      return !!observation && ir.instructions === instructions && locations.every(([index, inst]) =>
        Object.getOwnPropertyDescriptor(instructions, index)?.value === inst) && observation.matches();
    } }));
  return result;
}

function line(kind, indent, text, row = null, addr = null, extra = null) {
  return { kind, indent, text, row, addr, note: null, ...(extra || {}) };
}

function valueOf(a) { return a && a.value ? a.value : null; }
function hex(v) { return BigInt(v).toString(16).toUpperCase(); }
function safeIdent(s, fallback = 'value') {
  const x = String(s || '').replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1');
  return x || fallback;
}
function paren(s) { return /^[-+]?\w+(?:->\w+|\.\w+|\[[^\]]+\])*$/.test(s) || /^0x[0-9A-F]+$/.test(s) ? s : `(${s})`; }
function isZeroVal(v) {
  return !!v && (v.const === 0n || v.const === 0 || v.reg === 'xzr' || v.reg === 'wzr' || v.reg === 'zr');
}
function unwrapValue(v) {
  let cur = v;
  const seen = new Set();
  while (cur && cur.def && cur.def.op === OP.MOV && cur.def.args?.length === 1 && cur.def.args[0]?.value) {
    // A cyclic MOV chain carries no forward progress; stop instead of looping
    // forever and resolve to the values seen so far.
    if (cur.id != null) {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
    }
    const next = cur.def.args[0].value;
    if (next === cur) break;
    cur = next;
  }
  return cur || v;
}
function sameValue(a, b) {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  if (isZeroVal(a) && isZeroVal(b)) return true;
  const ua = unwrapValue(a), ub = unwrapValue(b);
  if (ua && ub && ua.id === ub.id) return true;
  if (isZeroVal(ua) && isZeroVal(ub)) return true;
  return false;
}

function sourceForInst(inst, reason = null) {
  if (!inst) return sourceOf();
  return sourceOf({
    address: inst.address ?? null, row: inst.row ?? null, ir: inst.id ?? null,
    evidence: reason ? [{ reason }] : [],
  });
}

/*
 * A `memory-forward` MOV carries the canonical MemorySSA exact stack-operand
 * proof attached by the v2→v1 projection: its single argument is the exact
 * stored operand identity of the load it replaced. Such a move stands in for
 * the original LOAD, so provenance treats it like that load and its argument
 * like the load's reaching store — an exact identity, not a computed value.
 */
export function isExactOperandForwardMove(def) {
  if (def?.sub !== 'memory-forward' || def?.extra?.originalMemoryOp !== OP.LOAD) return false;
  const proof = def.extra?.memoryOperandForwarding;
  return proof?.status === 'exact' && proof?.exact === true
    && proof?.proofKind === 'canonical-memoryssa-direct-stack-operand-identity'
    && Array.isArray(def.args) && def.args.length === 1;
}

// Bounded preorder walk of a value's SSA dependencies. Every visited node feeds
// one deduplicating accumulator: re-merging each subtree's (already merged) list
// at every level was O(closure x depth) per statement and dominated wide phi webs.
function dependencySource(value, ctx, seen = null) {
  const cache = seen === null && value ? ctx?.depSourceCache : null;
  if (cache?.has(value.id)) return cache.get(value.id);
  const visited = seen || new Set(), out = sourceOf(), index = {};
  for (const k of ['addresses', 'rows', 'ir', 'ssaDefs', 'ssaUses']) index[k] = new Set();
  const add = (src) => { for (const k in index) for (const v of src[k]) if (!index[k].has(v)) { index[k].add(v); out[k].push(v); } };
  const walk = (v, depth) => {
    if (!v || depth > MAX_EXPR_DEPTH || visited.has(v.id)) return;
    visited.add(v.id);
    const d = v.def;
    if (!d) return add(sourceOf({ ssaUse: v.id }));
    add(sourceForInst(d)); add(sourceOf({ ssaDef: v.id }));
    if (d.op === OP.PHI) {
      for (const incoming of d.incoming || []) walk(incoming.value, depth + 1);
    } else if (d.op === OP.LOAD) {
      // A fixed stack slot's SP/FP arithmetic is frame-construction provenance,
      // not source provenance for the value loaded from that slot. Including it
      // makes unrelated prologue instructions (for example 0x...490 STP) appear
      // to own later C statements. Keep the load itself, but stop at the stack
      // memory boundary. Non-stack addressing still retains its base/index defs.
      if (d.loc?.kind !== MK.STACK) { walk(d.addr?.base, depth + 1); walk(d.addr?.index, depth + 1); }
    } else if (!isExactOperandForwardMove(d)) {
      // An exact operand-forward move is the stored identity behind the replaced
      // fixed-stack load; like the stack-load boundary above, provenance stops there.
      for (const arg of d.args || []) walk(valueOf(arg), depth + 1);
    }
  };
  walk(value, 0);
  cache?.set(value.id, out);
  return out;
}

/**
 * HEX-C4-03: a residual goto is a control-flow claim about the block it jumps
 * into, so its provenance is the block's canonical instruction evidence. Blocks
 * with a real terminator use it; otherwise the block's own instruction evidence
 * (row/address/ir id of its last concrete instruction) is the honest bound.
 */
function jumpTargetSource(bi, ctx) {
  const block = ctx?.ir?.blocks?.[bi];
  if (!block) return sourceOf();
  const term = blockTerm(block);
  if (term) return controlSource(term, ctx);
  const insts = block.insts || [];
  return sourceForInst(insts[insts.length - 1] ?? null, 'residual jump target');
}

function controlSource(inst, ctx = null) {
  if (!inst) return sourceOf();
  const flags = valueOf(inst.args?.[inst.args.length - 1]);
  const cmp = cmpFromFlags(flags);
  const parts = [
    sourceForInst(cmp, cmp ? 'condition compare' : null),
    sourceForInst(inst, 'control transfer'),
  ];
  if (ctx && inst.block != null) {
    const block = ctx.ir?.blocks?.[inst.block];
    if (block) {
      const insts = block.insts || [];
      let lastStatementRow = -1;
      for (const i of insts) {
        if (i === inst) break;
        if (i.op === OP.STORE || i.op === OP.CALL || i.op === OP.RET) {
          if (i.row != null && i.row > lastStatementRow) lastStatementRow = i.row;
        }
      }
      for (const i of insts) {
        if (i === inst) break;
        if (i.row != null && i.row > lastStatementRow) {
          if (i.op === OP.LOAD || i.op === OP.CMP || i.op === OP.MOV || i.op === OP.UN || i.op === OP.BIN || i.op === OP.CONST || i.op === OP.SEL || i.op === OP.BFX || i.op === OP.BFI) {
            parts.push(sourceForInst(i));
          }
        }
      }
    }
  }
  return mergeSource(...parts);
}

function storeSource(inst, ctx) {
  return mergeSource(
    dependencySource(valueOf(inst.args?.[0]), ctx),
    dependencySource(inst.addr?.base, ctx),
    dependencySource(inst.addr?.index, ctx),
    sourceForInst(inst, 'memory store'),
  );
}

function callSource(inst, call, ctx) {
  const parts = [sourceForInst(inst, 'call')];
  if (Array.isArray(call?.resolvedArgs)) {
    for (const arg of call.resolvedArgs) {
      if (arg?.value) parts.push(dependencySource(arg.value, ctx));
    }
  } else {
    const isAArch64 = isAArch64Context(ctx.ir, ctx.opts);
    for (const index of call?.sourceArgIndices || []) {
      parts.push(dependencySource(reachingRegisterValue(ctx.ir, inst, `x${index}`, isAArch64), ctx));
    }
  }
  return mergeSource(...parts);
}

function buildStoredValueAliases(ir) {
  const out = new Map();
  for (const inst of ir?.instructions || []) {
    if (inst.op !== OP.STORE) continue;
    const value = valueOf(inst.args?.[0]);
    if (!value) continue;
    if (!out.has(value.id)) out.set(value.id, []);
    out.get(value.id).push(inst);
  }
  return out;
}

/*
 * Once `v = old_field - damage` has been committed by a STORE, a following CMP
 * of v is a comparison of the new field value. Re-expanding v as
 * `field - damage` after emitting `field -= damage` would apply the subtraction
 * twice in the source program. Alias it back to the committed lvalue only when
 * same-basic-block ordering and the absence of an intervening memory/call
 * barrier prove that substitution safe.
 */
function storedValueAlias(value, atInst, ctx) {
  if (!value || !atInst) return null;
  const stores = ctx.storedValueAliases?.get(value.id) || [];
  for (let n = stores.length - 1; n >= 0; n--) {
    const store = stores[n];
    if (store.block !== atInst.block || store.row == null || atInst.row == null || store.row >= atInst.row) continue;
    const blocked = (ctx.ir.blocks?.[atInst.block]?.insts || []).some((inst) =>
      inst.row > store.row && inst.row < atInst.row && (inst.op === OP.STORE || inst.op === OP.CALL || inst.op === OP.UNKNOWN));
    if (blocked) continue;
    return renderMemoryLocation(store.loc, store, ctx);
  }
  return null;
}

function renderValueAt(value, atInst, ctx) {
  return storedValueAlias(value, atInst, ctx) || renderValue(value, ctx);
}

function isAArch64Context(ir, opts = null) {
  const adapter = opts?.abiAdapter || abiAdapterForIr(ir) || null;
  if (adapter) {
    const id = String(adapter.id || adapter.name || '').toLowerCase();
    const archId = String(adapter.architectureId || adapter.arch || '').toLowerCase();
    return id === 'aapcs64' || archId === 'arm64' || archId === 'aarch64'
      || /^(?:aapcs64|arm64|aarch64)/.test(id);
  }
  const arch = String(
    ir?.compat?.architectureId || ir?.architectureId || ir?.arch || ir?.architecture
    || opts?.architectureId || opts?.arch || opts?.architecture || '',
  ).toLowerCase();
  if (arch) return /^(?:arm64|aarch64|aapcs64)/.test(arch);
  if (ir?.compat?.projection === 'semantic-ir-v2-to-v1') return false;
  return true;
}

function canonicalRegister(reg, isAArch64 = false) {
  const text = String(reg || '').toLowerCase();
  const m = /^[wx](\d+)$/.exec(text);
  if (m) return `r${m[1]}`;
  if (isAArch64) {
    const fp = /^[bhsdqv]([0-9]|[12][0-9]|3[01])$/.exec(text);
    if (fp) return `v${fp[1]}`;
  }
  return text;
}

function loadReachedByStore(load, store, ctx) {
  if (load?.op !== OP.LOAD || load.loc?.key !== store.loc?.key || load.row <= store.row) return false;
  const fact = load.memoryForwarding;
  if (!isCanonicalExactMemoryForwarding(fact,
    canonicalMemoryForwardingContextForLoad(fact, load,
      load.memoryForwardingContext ?? load.extra?.memoryForwardingContext))) return false;
  const definitionId = store.memDef?.definitionId ?? store.extra?.memoryDefinitionId ?? null;
  return definitionId != null && fact.contributingDefinitionIds.includes(String(definitionId));
}

function resolveEffectiveReturnType(opts, types, funcAddr) {
  const explicit = String(opts?.returnType || opts?.functionPrototype?.returnType || opts?.prototype?.returnType || '').trim();
  const sigRet = String(opts?.notes?.typeOf?.(funcAddr, 'ret') || types?.ret?.type || 'void').trim() || 'void';
  const sigReturnType = sigRet === 'unknown' ? 'uint64' : sigRet;
  const abiReturnType = explicit || sigReturnType;
  return { sigReturnType, abiReturnType };
}

function isRenderableReturnValue(rv) {
  return Boolean(rv && ((rv.uses || []).length || rv.const != null || rv.def));
}

function zeroReturnLiteralForContext(ctx) {
  return /^(?:float|double|__fp16)\b/i.test(String(ctx?.callerReturnType || '').trim()) ? '0.0' : '0';
}

function renderReturnStatement(rv, ctx) {
  if (ctx?.callerIsVoid) return 'return;';
  if (isRenderableReturnValue(rv)) return `return ${renderValue(rv, ctx)};`;
  if (ctx?.callerIsVoid === false) return `return ${zeroReturnLiteralForContext(ctx)};`;
  return 'return;';
}

function isVoidCalleeTailCall(term, opts) {
  if (knownVoidCall(term, opts)) return true;
  if (term?.callPrototype?.returnsValue === false || term?.extra?.callPrototype?.returnsValue === false) return true;
  const protoReturnType = String(term?.callPrototype?.returnType || term?.extra?.callPrototype?.returnType || '').trim();
  return /^void\s*$/i.test(protoReturnType);
}

function returnRegisterForContext(ctx) {
  const type = String(ctx.abiReturnType || ctx.opts?.returnType || ctx.opts?.functionPrototype?.returnType || ctx.opts?.prototype?.returnType || ctx.callerReturnType || ctx.types?.ret?.type || '').toLowerCase();
  if (!type || /^void\s*$/i.test(type)) return null;
  // The calling convention owns this, not the decompiler. Assuming `x0` is the
  // result register is an AArch64 fact; on RISC-V `x0` is hardwired zero, so a
  // hardcoded name would read the wrong location entirely. Callers that supply
  // no ABI adapter are the legacy AArch64 IR facade, whose behaviour is kept.
  const adapter = ctx.opts?.abiAdapter || abiAdapterForIr(ctx.ir) || null;
  // A scalar compatibility value is publishable only when the canonical ABI
  // reports exactly one complete register location.  Aggregate returns must
  // remain represented by their complete physical pieces downstream.
  if (typeof adapter?.returnLocations === 'function') {
    let locations = null;
    try { locations = adapter.returnLocations({ returnType:type }); }
    catch { return null; }
    if (!Array.isArray(locations)) return null;
    if (locations.length !== 1 || locations[0]?.kind !== 'register' || locations[0]?.aggregate === true) return null;
    return locations[0]?.reg == null ? null : String(locations[0].reg);
  }
  const fromAbi = adapter?.returnRegister?.({ returnType: type });
  if (fromAbi) return String(fromAbi);
  if (adapter) return null;
  // The v2->v1 compatibility projection is architecture-neutral.  Its
  // canonical ABI adapter is the only authority allowed to publish a return
  // location; a missing adapter therefore stays unknown instead of inheriting
  // the legacy ARM64 x0/v0 convention.
  if (ctx.ir?.compat?.projection === 'semantic-ir-v2-to-v1') return null;
  // Legacy AArch64 IR has no ABI envelope.  Keep this presentation-only
  // fallback for that explicit facade (covered by the legacy compatibility
  // regression), but never let it leak into Semantic IR v2.
  return /^(float|double|__fp16)/.test(type) || /vector|simd/.test(type) ? 'v0' : 'x0';
}

/*
 * Registers whose spill/restore is call-frame bookkeeping rather than program
 * data. The ABI names them; `r29`/`r30` are AArch64's frame pointer and link
 * register and mean nothing on another target.
 */
function frameBookkeepingRegisters(ctx) {
  const declared = ctx.opts?.abiAdapter?.frameBookkeepingRegisters?.();
  if (Array.isArray(declared)) return new Set(declared.map(canonicalRegister));
  if (ctx.opts?.abiAdapter) return new Set();
  // No register-name fallback is valid for an architecture-neutral v2
  // projection.  The legacy r29/r30 view is presentation-only.
  if (ctx.ir?.compat?.projection === 'semantic-ir-v2-to-v1') return new Set();
  return new Set(['r29', 'r30']);
}
function instDefinesOrClobbersReg(inst, canonReg, isAArch64 = false) {
  if (!inst || !canonReg) return false;
  if (inst.op === OP.CALL) {
    if (inst.dst?.reg && canonicalRegister(inst.dst.reg, isAArch64) === canonReg) return true;
    if (!inst.dst) return true;
    if (Array.isArray(inst.clobbers) && inst.clobbers.some((r) => canonicalRegister(r, isAArch64) === canonReg)) return true;
    if (Array.isArray(inst.extra?.clobbers) && inst.extra.clobbers.some((r) => canonicalRegister(r, isAArch64) === canonReg)) return true;
    return false;
  }
  if (inst.op === OP.CLOBBER) {
    return !inst.dst?.reg || canonicalRegister(inst.dst.reg, isAArch64) === canonReg;
  }
  return false;
}

function valueClobberedBeforeRet(explicit, ret, canonReg, ir, isAArch64 = false) {
  if (!explicit || !ret || !canonReg || !ir || ret.block == null) return false;
  if (explicit.reg && canonicalRegister(explicit.reg, isAArch64) !== canonReg) return false;
  const def = explicit.def || null;
  const defBlock = def?.block ?? (ir.entry ?? 0);
  const retBlockObj = ir.blocks?.[ret.block];
  if (retBlockObj) {
    for (const inst of retBlockObj.insts || []) {
      if (!instDefinesOrClobbersReg(inst, canonReg, isAArch64)) continue;
      if (!sameBlockPrecedes(ir, inst, ret)) continue;
      if (def && def.block === ret.block && !sameBlockPrecedes(ir, def, inst)) continue;
      return true;
    }
  }
  if (defBlock !== ret.block && ir.blocks?.[defBlock]) {
    if (def && def.block === defBlock) {
      for (const inst of ir.blocks[defBlock].insts || []) {
        if (sameBlockPrecedes(ir, def, inst) && instDefinesOrClobbersReg(inst, canonReg, isAArch64)) {
          return true;
        }
      }
    }
    const seen = new Set([defBlock]);
    const queue = [...(ir.blocks[defBlock].succ || [])];
    while (queue.length) {
      const bi = queue.pop();
      if (seen.has(bi) || bi === ret.block) continue;
      seen.add(bi);
      if (!blockCanReach(ir, bi, ret.block)) continue;
      const b = ir.blocks[bi];
      if (!b) continue;
      if ((b.insts || []).some((inst) => instDefinesOrClobbersReg(inst, canonReg, isAArch64))) return true;
      for (const s of b.succ || []) {
        if (!seen.has(s) && s !== ret.block) queue.push(s);
      }
    }
  }
  return false;
}

function returnValueAt(ret, ctx) {
  if (ctx?.callerIsVoid) return null;
  const explicit=valueOf(ret?.args?.[0]);
  const reg=returnRegisterForContext(ctx);
  const isAArch64 = isAArch64Context(ctx.ir, ctx.opts);
  if (explicit) {
    if (reg && valueClobberedBeforeRet(explicit, ret, canonicalRegister(reg, isAArch64), ctx.ir, isAArch64)) {
      return reachingRegisterValue(ctx.ir, ret, reg, isAArch64);
    }
    return explicit;
  }
  return reg ? reachingRegisterValue(ctx.ir, ret, reg, isAArch64) : null;
}

function feedsReturn(value, ctx) {
  if (!value) return false;
  for (const ret of ctx.returnInsts || []) {
    const rv = returnValueAt(ret, ctx);
    if (sameValue(value, rv)) return true;
  }
  return false;
}

const LOAD_INDEX_CACHE = new WeakMap();

function getLoadLookupIndex(ir) {
  const instructions = ir?.instructions || [];
  let cached = LOAD_INDEX_CACHE.get(ir);
  if (cached && cached.length === instructions.length && cached.ref === instructions) return cached;
  const memByLocKey = new Map();
  const loadsByForwardingDefId = new Map();
  for (const x of instructions) {
    if (x?.op !== OP.LOAD) continue;
    const locKey = x.loc?.key;
    if (locKey != null) {
      let bucket = memByLocKey.get(locKey);
      if (!bucket) { bucket = []; memByLocKey.set(locKey, bucket); }
      bucket.push(x);
    }
    const defIds = x.memoryForwarding?.contributingDefinitionIds;
    if (Array.isArray(defIds)) {
      for (const id of defIds) {
        const key = String(id);
        let bucket = loadsByForwardingDefId.get(key);
        if (!bucket) { bucket = []; loadsByForwardingDefId.set(key, bucket); }
        if (bucket[bucket.length - 1] !== x) bucket.push(x);
      }
    }
  }
  cached = { length: instructions.length, ref: instructions, memByLocKey, loadsByForwardingDefId };
  LOAD_INDEX_CACHE.set(ir, cached);
  return cached;
}

/* Hide only stack stores whose loads prove register preservation/return spill. */
function isMechanicalStackSpill(inst, ctx) {
  if (inst?.op !== OP.STORE || inst.loc?.kind !== MK.STACK) return false;
  const stored = valueOf(inst.args?.[0]);
  const reg = canonicalRegister(stored?.reg);
  if (reg && frameBookkeepingRegisters(ctx).has(reg)) return true; // frame pointer / return address save
  const definitionId = inst.memDef?.definitionId ?? inst.extra?.memoryDefinitionId ?? null;
  if (definitionId == null) return false;
  const idx = getLoadLookupIndex(ctx.ir);
  const byDef = idx.loadsByForwardingDefId.get(String(definitionId)) || [];
  const byLoc = inst.loc?.key != null ? (idx.memByLocKey.get(inst.loc.key) || []) : byDef;
  const candidates = byDef.length <= byLoc.length ? byDef : byLoc;
  const loads = candidates.filter((x) => loadReachedByStore(x, inst, ctx));
  if (!loads.length) return false;
  return loads.every((load) =>
    (reg && canonicalRegister(load.dst?.reg) === reg) || feedsReturn(load.dst, ctx));
}

// Scanner string text is a display form with tab/CR/LF already written as
// \t, \r, \n. JSON.stringify would double those backslashes and the
// pseudocode showed "%d\\n"; keep the existing escapes single.
function cStringLiteral(text) {
  return JSON.stringify(text).replace(/\\\\([nrt])/g, '\\$1');
}

function isProvablyReadOnlyDataSection(sec) {
  if (!sec || typeof sec !== 'object') return false;
  if (sec.exec === true || sec.executable === true || sec.writable === true || sec.write === true
      || sec.zerofill === true || sec.nobits === true) return false;
  const permRaw = sec.perm ?? sec.perms ?? sec.prot;
  if (typeof permRaw === 'string') {
    const p = permRaw.trim().toLowerCase();
    if (/[wx]/.test(p) || !/r/.test(p)) return false;
  }
  const shFlags = sec.shFlags ?? sec.sh_flags;
  if (typeof shFlags === 'number' || typeof shFlags === 'bigint') {
    const f = BigInt(shFlags);
    if ((f & 1n) !== 0n || (f & 4n) !== 0n) return false; // SHF_WRITE | SHF_EXECINSTR
  }
  const name = String(sec.name ?? sec.section ?? sec.sectname ?? '').trim();
  if (/^(?:\.[st]?bss(?:\.|$)|__bss$|__common$|\.[st]?data(?:\.|$)|__data$|\.text(?:\.|$)|__text$|\.plt(?:\.|$)|\.got(?:\.|$))/i.test(name)) {
    return false;
  }
  if (/^(?:\.rodata(?:\.|$)|\.rdata(?:\.|$)|__cstring$|__const$|__ustring$|__TEXT,__cstring$|__TEXT,__const$)/i.test(name)) {
    return true;
  }
  if (sec.readOnly === true || sec.readonly === true) return true;
  if (sec.readable === true && sec.writable === false && sec.executable === false) return true;
  if (typeof permRaw === 'string' && /^r-?-$/i.test(permRaw.trim())) return true;
  return false;
}

function sectionAddressBounds(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const rawStart = sec.addr ?? sec.vaddr ?? sec.va ?? sec.start ?? sec.address;
  if (rawStart == null) return null;
  let start;
  try { start = BigInt(rawStart); } catch { return null; }
  const rawSize = sec.size ?? sec.memsz ?? sec.length ?? sec.bytes?.length ?? sec.data?.length;
  if (rawSize == null) return null;
  let size;
  try { size = BigInt(rawSize); } catch { return null; }
  if (size <= 0n) return null;
  return { start, end: start + size };
}

function readByteFromSection(sec, target, start, ctx) {
  const rel = Number(target - start);
  const inlineBytes = sec.bytes ?? sec.data;
  if (inlineBytes && rel >= 0 && rel < inlineBytes.length) {
    return inlineBytes[rel];
  }
  const fileOffset = sec.offset ?? sec.fileOffset;
  const fileBytes = ctx.opts?.fileBytes ?? ctx.opts?.bytes ?? ctx.opts?.binary?.bytes;
  if (fileOffset != null && fileBytes) {
    const pos = Number(BigInt(fileOffset) + (target - start));
    if (pos >= 0 && pos < fileBytes.length) return fileBytes[pos];
  }
  try {
    const direct = ctx.opts?.readByte?.(target) ?? ctx.opts?.byteAt?.(target) ?? ctx.opts?.binary?.readByte?.(target);
    if (typeof direct === 'number') return direct;
    const buf = ctx.opts?.readBytes?.(target, 1) ?? ctx.opts?.binary?.readBytes?.(target, 1);
    if (buf && buf.length >= 1) return buf[0];
  } catch { /* optional reader */ }
  return null;
}

function findSectionForAddress(target, ctx) {
  try {
    const directSec = ctx.opts?.sectionFor?.(target) ?? ctx.opts?.regionFor?.(target);
    if (directSec) {
      const bounds = sectionAddressBounds(directSec);
      if (!bounds || (target >= bounds.start && target < bounds.end)) {
        return { sec: directSec, start: bounds ? bounds.start : target, end: bounds ? bounds.end : null };
      }
    }
  } catch { /* optional lookup */ }
  const lists = [
    ctx.opts?.sections, ctx.opts?.segments, ctx.opts?.regions,
    ctx.opts?.binary?.sections, ctx.opts?.binary?.segments, ctx.opts?.binary?.regions,
    ctx.model?.sections, ctx.model?.regions,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const sec of list) {
      const bounds = sectionAddressBounds(sec);
      if (bounds && target >= bounds.start && target < bounds.end) {
        return { sec, start: bounds.start, end: bounds.end };
      }
    }
  }
  return null;
}

function isKnownDataOrDeclaredGlobal(target, ctx) {
  if (target == null) return false;
  const secInfo = findSectionForAddress(target, ctx);
  if (secInfo?.sec) {
    const name = String(secInfo.sec.name ?? secInfo.sec.section ?? secInfo.sec.sectname ?? '').trim();
    if (/^(?:\.[st]?(?:data|bss|rodata)(?:\.|$)|__(?:data|bss|common|const|cstring|rodata)(?:$|\.))|\.(?:data|bss|rodata)\b/i.test(name)) {
      return true;
    }
  }
  try {
    if (ctx.opts?.symbolFor?.(target)) return true;
  } catch { /* optional lookup */ }
  const hexKey = hex(target);
  const globalName = `global_${hexKey}`;
  for (const container of [ctx.opts?.globals, ctx.model?.globals, ctx.ir?.globals]) {
    if (!container) continue;
    if (container instanceof Set || container instanceof Map) {
      if (container.has(target) || container.has(hexKey) || container.has(globalName)) return true;
    } else if (Array.isArray(container)) {
      for (const g of container) {
        if (g === target || g === globalName || g?.name === globalName) return true;
        if (g?.address != null) {
          try { if (BigInt(g.address) === target) return true; } catch { /* ignore */ }
        }
      }
    } else if (typeof container === 'object') {
      if (globalName in container || hexKey in container || String(target) in container) return true;
    }
  }
  return false;
}

function readOnlyShortCStringAt(addr, ctx) {
  let target;
  try { target = BigInt(addr); } catch { return null; }
  const foundSec = findSectionForAddress(target, ctx);
  const matched = foundSec?.sec || null;
  const matchedStart = foundSec?.start ?? null;
  const matchedEnd = foundSec?.end ?? null;
  if (!matched || !isProvablyReadOnlyDataSection(matched)) return null;
  // Recover empty ("") and short 1-3 byte NUL-terminated printable ASCII literals
  // (e.g. "-1", "NO", "YES", "No", "Yes") that string scanners with min-length 4 skip.
  const bytes = [];
  for (let i = 0; i <= 3; i++) {
    const pos = target + BigInt(i);
    if (matchedEnd != null && pos >= matchedEnd) return null;
    const byte = readByteFromSection(matched, pos, matchedStart, ctx);
    if (byte == null) return null;
    if (byte === 0) return JSON.stringify(String.fromCharCode(...bytes));
    if (byte < 0x20 || byte > 0x7e) return null;
    bytes.push(byte);
  }
  return null;
}

function isAddressDerivedValue(value, depth = 0, seen = null, memo = null) {
  if (!value || depth > 64) return false;
  if (value.addressDerived === true || value.def?.extra?.addressDerived === true) return true;
  const visitKey = value.id != null ? value.id : value;
  const cache = memo || new Map();
  if (cache.has(visitKey)) return cache.get(visitKey);
  const visited = seen || new Set();
  if (visited.has(visitKey)) return false;
  visited.add(visitKey);
  let res = false;
  try {
    const op = value.def?.op;
    if (!op) res = false;
    else if (op === OP.ADDR) res = true;
    else if (op === OP.MOV || (OP.CAST != null && op === OP.CAST) || op === 'cast') {
      res = isAddressDerivedValue(valueOf(value.def.args?.[0]), depth, visited, cache);
    } else if (op === OP.BIN && (value.def.sub === 'add' || value.def.sub === 'sub')) {
      const leftAddr = isAddressDerivedValue(valueOf(value.def.args?.[0]), depth + 1, visited, cache);
      const rightAddr = isAddressDerivedValue(valueOf(value.def.args?.[1]), depth + 1, visited, cache);
      res = value.def.sub === 'sub' ? (leftAddr && !rightAddr) : (leftAddr || rightAddr);
    }
  } finally {
    visited.delete(visitKey);
  }
  if (visited.size === 0 || res === true) cache.set(visitKey, res);
  return res;
}

function hasAddressRefForAddr(addr, defRow, ctx, { anyRow = false } = {}) {
  if (addr == null) return false;
  let target;
  try { target = BigInt(addr); } catch { return false; }
  for (const ref of ctx?.model?.addressRefs || []) {
    if (ref?.addr == null) continue;
    if (!anyRow && ref.row !== defRow) continue;
    try { if (BigInt(ref.addr) === target) return true; } catch { /* malformed ref */ }
  }
  return false;
}

function foldedAddressOfBin(inst) {
  if (!inst || inst.op !== OP.BIN || (inst.sub !== 'add' && inst.sub !== 'sub')) return null;
  const lv = valueOf(inst.args?.[0]);
  const rv = valueOf(inst.args?.[1]);
  const lc = lv?.const ?? (lv?.def?.op === OP.ADDR ? (lv.def.extra?.value ?? lv.def.extra?.target ?? null) : null);
  const rc = rv?.const ?? (rv?.def?.op === OP.ADDR ? (rv.def.extra?.value ?? rv.def.extra?.target ?? null) : null);
  if (lc == null || rc == null) return null;
  try {
    return inst.sub === 'add' ? BigInt(lc) + BigInt(rc) : BigInt(lc) - BigInt(rc);
  } catch {
    return null;
  }
}

function isDisallowedGlobalSymbol(name, ctx) {
  return !name || isReservedGlobalSymbolName(name) || ctx?.reservedGlobalNames?.has?.(name) === true;
}

function isDisallowedFunctionAddressSymbol(name, ctx) {
  return !name || isReservedFunctionAddressName(name) || ctx?.reservedGlobalNames?.has?.(name) === true;
}

function formatAddressOrGlobal(addr, ctx) {
  const target = BigInt(addr);
  if (ctx.forceUnnamedGlobals?.has?.(target) === true) return `&global_${hex(target)}`;
  const sym = renderableSymbolName(ctx.opts?.symbolFor?.(target), target, ctx.opts);
  if (!sym) return `&global_${hex(target)}`;
  const rendered = safeIdent(sym, '');
  // N5: function/code addresses (e.g. `main`, `free`, `malloc`, `index` passed
  // as callbacks or to `__libc_start_main(main, ...)`) keep their function name
  // and are recorded as function references, NOT data-array globals.
  if (isFunctionAddressTarget(target, ctx.opts, rendered)) {
    if (isDisallowedFunctionAddressSymbol(rendered, ctx)) return `&global_${hex(target)}`;
    recordRenderedFunctionAddress(ctx.renderedGlobalLedger, rendered, target);
    return rendered;
  }
  if (isDisallowedGlobalSymbol(rendered, ctx)) return `&global_${hex(target)}`;
  // REG-NAMED-GLOBAL-ADDRESS: the bare name denotes the address (see rendered-globals.js).
  recordRenderedGlobalAddress(ctx.renderedGlobalLedger, rendered, target);
  return rendered;
}

function stringLiteralAt(addr, ctx) {
  if (addr == null) return null;
  try {
    const direct = ctx.opts.stringFor?.(BigInt(addr));
    if (typeof direct === 'string') return cStringLiteral(direct);
  } catch { /* optional resolver */ }
  for (const ref of ctx.model.addressRefs || []) {
    if (ref?.addr == null || typeof ref.text !== 'string') continue;
    try { if (BigInt(ref.addr) === BigInt(addr)) return cStringLiteral(ref.text); } catch { /* malformed ref */ }
  }
  return readOnlyShortCStringAt(addr, ctx);
}

function stringLiteralForValue(value, ctx) {
  if (value?.const == null) return null;
  const defRow = value.def?.row;
  let hasAddressRefProof = false;
  for (const ref of ctx.model.addressRefs || []) {
    if (ref?.row !== defRow || ref?.addr == null) continue;
    let matchesAddr = false;
    try { matchesAddr = BigInt(ref.addr) === BigInt(value.const); } catch { /* malformed ref */ }
    if (!matchesAddr) continue;
    if (typeof ref.text === 'string') return cStringLiteral(ref.text);
    hasAddressRefProof = true;
  }
  // A direct ADR/ADRP value (or folded adrp+add derived from OP.ADDR), or a value
  // backed by an exact row+addr entry in model.addressRefs, is provably address-like.
  // Plain arithmetic constants without addressRef proof never query stringFor.
  return (hasAddressRefProof || isAddressDerivedValue(value)) ? stringLiteralAt(value.const, ctx) : null;
}

function resolveAddressConstForValue(value, ctx, { allowAnyAddressRef = false, forceAddress = false } = {}) {
  if (!value) return null;
  const rawAddr = value.const ?? (value.def?.op === OP.CONST ? value.def.extra?.value : null);
  if (rawAddr == null) return null;
  let target;
  try { target = BigInt(rawAddr); } catch { return null; }
  const defRow = value.def?.row;
  const derived = isAddressDerivedValue(value);
  let hasRef = hasAddressRefForAddr(target, defRow, ctx, { anyRow: allowAnyAddressRef });
  if (!derived && !hasRef && !allowAnyAddressRef && isKnownDataOrDeclaredGlobal(target, ctx)) {
    hasRef = hasAddressRefForAddr(target, defRow, ctx, { anyRow: true });
  }
  if (!derived && !hasRef && !forceAddress) return null;
  const literal = stringLiteralForValue(value, ctx) || stringLiteralAt(target, ctx);
  if (literal) return { kind: 'string', text: literal };
  if (target !== 0n && (derived || hasRef)) {
    return { kind: 'address', text: formatAddressOrGlobal(target, ctx) };
  }
  return null;
}

function formatFloatConst(v, bits = 64) {
  const n=Number(v);
  if (Number.isNaN(n)) return 'NAN';
  if (n === Infinity) return 'INFINITY';
  if (n === -Infinity) return '-INFINITY';
  let text=Object.is(n,-0) ? '-0.0' : String(n);
  if (!/[.eE]/.test(text)) text += '.0';
  return Number(bits || 64) <= 32 ? text + 'f' : text;
}

// The number a scalar FP register holds, when a short literal has exactly these
// bits: 0x42c80000 is 100.0f. Null for NaN, infinity and subnormals (often raw data).
export function floatOfNormalBits(raw, bits) {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(bits, raw) << BigInt(64 - bits));
  const n = bits === 32 ? view.getFloat32(0) : view.getFloat64(0);
  return n === 0 || (Number.isFinite(n) && Math.abs(n) >= (bits === 32 ? 2 ** -126 : 2 ** -1022)) ? n : null;
}

function floatConstValueOf(value) {
  if (!value) return null;
  if (value.floatConst != null) return value.floatConst;
  if (typeof value.float === 'number') return value.float;
  const d = value.def;
  if (d?.op === OP.CONST) {
    if (d.extra?.floatConst != null) return d.extra.floatConst;
    if (typeof d.extra?.float === 'number') return d.extra.float;
    if (d.extra?.constKind === 'float' && (value.const != null || d.extra?.value != null)) {
      return value.const ?? d.extra.value;
    }
  }
  if (value.constKind === 'float' && (value.const != null || d?.extra?.value != null)) {
    return value.const ?? d?.extra?.value;
  }
  return null;
}

function formatConst(v, bits = 64, signed = null, constKind = null) {
  if (v == null) return 'unknown';
  if (constKind === 'float') return formatFloatConst(v, bits);
  return integerText(v, bits, signed);
}

const DOM_DEPTH_CACHE = new WeakMap();

function dominatorDepth(ir, block) {
  if (block == null || block < 0) return 0;
  const blocks = ir?.blocks || [];
  let cached = DOM_DEPTH_CACHE.get(ir);
  if (!cached || cached.blockCount !== blocks.length || cached.idomRef !== ir.idom) {
    cached = { blockCount: blocks.length, idomRef: ir.idom, depths: new Int32Array(blocks.length) };
    DOM_DEPTH_CACHE.set(ir, cached);
  }
  const depths = cached.depths;
  if (block < depths.length && depths[block] > 0) return depths[block];
  const maxSteps = blocks.length + 1;
  let d = 0, b = block, guard = 0;
  const path = [];
  while (b != null && b >= 0 && guard++ <= maxSteps) {
    if (b < depths.length && depths[b] > 0) {
      d += depths[b];
      break;
    }
    path.push(b);
    d++;
    b = ir.idom?.[b] ?? blocks[b]?.idom ?? -1;
  }
  if (guard <= maxSteps) {
    for (let i = 0; i < path.length; i++) {
      const bi = path[i];
      if (bi >= 0 && bi < depths.length) depths[bi] = d - i;
    }
  }
  return d;
}

function defBlockDominates(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  const dom = ir.dominators?.[to];
  if (dom && typeof dom.has === 'function') return dom.has(from);
  let cur = to, guard = 0;
  while (cur != null && cur >= 0 && guard++ <= (ir.blocks?.length || 0) + 1) {
    cur = ir.idom?.[cur] ?? ir.blocks?.[cur]?.idom ?? -1;
    if (cur === from) return true;
  }
  return false;
}

const BLOCK_REACH_CACHE = new WeakMap();
const VALUES_BY_REG_CACHE = new WeakMap();

function getReachableBlockSet(ir, from) {
  let perIr = BLOCK_REACH_CACHE.get(ir);
  const blockCount = ir?.blocks?.length || 0;
  if (!perIr || perIr.blockCount !== blockCount) {
    perIr = { blockCount, map: new Map() };
    BLOCK_REACH_CACHE.set(ir, perIr);
  }
  let seen = perIr.map.get(from);
  if (seen) return seen;
  seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    const current = stack.pop();
    const successors = ir.blocks?.[current]?.succ ?? ir.blocks?.[current]?.successors ?? [];
    for (const edge of successors) {
      const next = edge && typeof edge === 'object' ? (edge.to ?? edge.block ?? edge.id) : edge;
      if (next == null || seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }
  perIr.map.set(from, seen);
  return seen;
}

function getValuesByReg(ir, isAArch64 = false) {
  const values = ir?.values || [];
  const flag = Boolean(isAArch64);
  let cached = VALUES_BY_REG_CACHE.get(ir);
  if (!cached || cached.length !== values.length) {
    cached = { length: values.length, std: null, aarch64: null };
    VALUES_BY_REG_CACHE.set(ir, cached);
  }
  const existing = flag ? cached.aarch64 : cached.std;
  if (existing) return existing;
  const byReg = new Map();
  for (const v of values) {
    if (!v?.reg || !v.def) continue;
    const key = canonicalRegister(v.reg, flag);
    let list = byReg.get(key);
    if (!list) { list = []; byReg.set(key, list); }
    list.push(v);
  }
  if (flag) cached.aarch64 = byReg;
  else cached.std = byReg;
  return byReg;
}

const BLOCK_INST_POS_CACHE = new WeakMap();

function blockInstPosition(ir, inst) {
  if (!ir || !inst || inst.block == null) return null;
  const block = ir.blocks?.[inst.block];
  if (!block) return null;
  if (inst.op === OP.PHI) return -1;
  const insts = block.insts;
  if (!Array.isArray(insts) || insts.length === 0) return null;
  let cached = BLOCK_INST_POS_CACHE.get(insts);
  if (!cached || cached.length !== insts.length) {
    const map = new Map();
    for (let i = 0; i < insts.length; i += 1) {
      const cur = insts[i];
      if (!map.has(cur)) map.set(cur, i);
    }
    cached = { length: insts.length, map };
    BLOCK_INST_POS_CACHE.set(insts, cached);
  }
  let idx = cached.map.get(inst);
  if (idx !== undefined && insts[idx] === inst) return idx;
  if (idx !== undefined) {
    // Array elements were modified in place with the same length; rebuild index.
    const map = new Map();
    for (let i = 0; i < insts.length; i += 1) {
      const cur = insts[i];
      if (!map.has(cur)) map.set(cur, i);
    }
    cached = { length: insts.length, map };
    BLOCK_INST_POS_CACHE.set(insts, cached);
    idx = map.get(inst);
    return idx !== undefined ? idx : null;
  }
  return null;
}

function sameBlockPrecedes(ir, a, b) {
  const aPos = blockInstPosition(ir, a);
  const bPos = blockInstPosition(ir, b);
  if (aPos != null && bPos != null) return aPos < bPos;
  return a.row != null && b.row != null && a.row < b.row;
}

function sameBlockFollows(ir, a, b) {
  const aPos = blockInstPosition(ir, a);
  const bPos = blockInstPosition(ir, b);
  if (aPos != null && bPos != null) return aPos > bPos;
  if (a.row == null || b.row == null) return false;
  return a.row > b.row;
}

function blockCanReach(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  return getReachableBlockSet(ir, from).has(to);
}

function definitionCanReachUse(ir, definition, atInst) {
  if (definition.block === atInst.block) {
    return sameBlockPrecedes(ir, definition, atInst);
  }
  return blockCanReach(ir, definition.block, atInst.block);
}

function definitionMayOverrideCandidate(ir, definition, candidateDefinition) {
  if (!candidateDefinition) return true;
  if (definition.block === candidateDefinition.block) {
    return sameBlockFollows(ir, definition, candidateDefinition);
  }
  return blockCanReach(ir, candidateDefinition.block, definition.block);
}

// REG-RETURN-LOOP-PHI (#10223): a definition inside a loop reaches the code
// after the loop only through the header, whose PHI replaces it. Treating it as
// a rival dropped the return value, so "while (x > 7) x -= 7; return x;" was
// printed with "return 0;".
function reachesWithoutBlock(ir, from, to, avoided) {
  if (from === avoided) return false;
  const seen = from === to ? new Set() : new Set([from]);
  const stack = [from];
  while (stack.length) {
    for (const next of ir.blocks?.[stack.pop()]?.succ || []) {
      if (next === avoided || seen.has(next)) continue;
      if (next === to) return true;
      seen.add(next);
      stack.push(next);
    }
  }
  return false;
}

export function reachingRegisterValue(ir, atInst, reg, optsOrIsAArch64 = undefined) {
  if (!ir || !atInst || !reg) return null;
  const isAArch64 = typeof optsOrIsAArch64 === 'boolean'
    ? optsOrIsAArch64
    : isAArch64Context(ir, optsOrIsAArch64);
  const canonReg = canonicalRegister(reg, isAArch64);
  const regValues = getValuesByReg(ir, isAArch64).get(canonReg) || [];
  let best = ir.args?.get?.(reg) || null;
  if (!best && ir.args?.entries) {
    for (const [argReg, argVal] of ir.args.entries()) {
      if (canonicalRegister(argReg, isAArch64) === canonReg) { best = argVal; break; }
    }
  }
  let bestDepth = -1, bestRow = -Infinity, bestPos = -Infinity, bestSameBlock = false;
  for (const v of regValues) {
    if (canonicalRegister(v.reg, isAArch64) !== canonReg || !v.def) continue;
    const d = v.def;
    if (d === atInst) continue;
    if (d.block === atInst.block) {
      if (!sameBlockPrecedes(ir, d, atInst)) continue;
      const dPos = blockInstPosition(ir, d);
      const isBetter = !bestSameBlock
        || (dPos != null && bestPos > -Infinity ? dPos > bestPos : (d.row ?? -Infinity) > bestRow);
      if (isBetter) {
        best = v; bestPos = dPos ?? -Infinity; bestRow = d.row ?? -Infinity; bestSameBlock = true;
      }
      continue;
    }
    if (bestSameBlock || !defBlockDominates(ir, d.block, atInst.block)) continue;
    const depth = dominatorDepth(ir, d.block);
    const dPos = blockInstPosition(ir, d);
    const sameDepthBetter = depth === bestDepth && (
      (dPos != null && bestPos > -Infinity && best?.def?.block === d.block)
        ? dPos > bestPos
        : (d.row ?? -Infinity) > bestRow
    );
    if (depth > bestDepth || sameDepthBetter) {
      best = v; bestDepth = depth; bestPos = dPos ?? -Infinity; bestRow = d.row ?? -Infinity;
    }
  }
  if (bestSameBlock) return (best?.clobbered || (best?.def?.extra?.stateRead && best.def.args?.[0]?.value?.clobbered)) ? null : best;

  const blockPhis = ir.blocks?.[atInst.block]?.phis;
  if (Array.isArray(blockPhis)) {
    for (const phi of blockPhis) {
      const dst = phi?.dst;
      if (dst && !dst.clobbered && canonicalRegister(dst.reg, isAArch64) === canonReg) {
        return dst;
      }
    }
  }

  const stripCopyChain = (val) => {
    let cur = val;
    const seen = new Set();
    while (cur && cur.def && cur.def.op === OP.MOV
      && (!cur.def.sub || cur.def.sub === 'mov' || cur.def.sub === 'copy')
      && cur.def.args?.length === 1) {
      const next = valueOf(cur.def.args[0]);
      if (!next || next === cur) break;
      const key = cur.id != null ? cur.id : cur;
      if (seen.has(key)) break;
      seen.add(key);
      cur = next;
    }
    return cur;
  };
  const bestRoot = best ? stripCopyChain(best) : null;
  const candidateDefinition = best?.def ?? null;
  for (const v of regValues) {
    if (v === best || canonicalRegister(v.reg, isAArch64) !== canonReg || !v.def) continue;
    if (bestRoot && stripCopyChain(v) === bestRoot) continue;
    const d = v.def;
    if (d === atInst) continue;
    if (d.block === atInst.block && !sameBlockPrecedes(ir, d, atInst)) {
      if ((candidateDefinition == null || d.block !== candidateDefinition.block)
        && reachesWithoutBlock(ir, d.block, atInst.block, candidateDefinition?.block ?? -1)) return null;
      continue;
    }
    if (!definitionCanReachUse(ir, d, atInst)) continue;
    if (definitionMayOverrideCandidate(ir, d, candidateDefinition)
      && (candidateDefinition == null || d.block === candidateDefinition.block
        || reachesWithoutBlock(ir, d.block, atInst.block, candidateDefinition.block))) return null;
  }
  return best?.clobbered ? null : best;
}

function objcIvar(ctx, base, offset) {
  const index = ctx.runtime?.objc;
  const t = ctx.types?.values?.get(base?.id);
  const className = t?.className || t?.semanticType?.className || ctx.opts.receiverType || null;
  if (!index || !className) return null;
  let name = String(className).replace(/\s*\*$/, '');
  const seen = new Set();
  while (name && !seen.has(name)) {
    seen.add(name);
    const c = index.classes.get(name);
    if (!c) break;
    for (const iv of c.ivars || []) {
      if (Number(iv.offset) === Number(offset)) return { name: iv.name || `field_${hex(offset)}`, type: iv.type || null, className: name };
    }
    name = c.superName || null;
  }
  return null;
}

function stackName(ctx, loc) {
  const hit = (ctx.ir.stackSlots || []).find((s) => s.key === loc.key || String(s.offset ?? s.disp) === String(loc.disp));
  return hit?.name || `var_${loc.disp < 0n ? 'm' : ''}${hex(loc.disp < 0n ? -loc.disp : loc.disp)}`;
}

function concreteRecoveredType(type) {
  const name = typeNameOf(type);
  return name && name !== 'unknown' ? name : null;
}

function valueTypeThroughCopies(value, ctx, active = new Set()) {
  if (!value || active.has(value.id)) return null;
  active.add(value.id);
  const direct = concreteRecoveredType(ctx.types?.values?.get?.(value.id));
  if (direct) { active.delete(value.id); return direct; }
  const def = value.def;
  if (!def || def.op !== OP.MOV) { active.delete(value.id); return null; }
  const sources = (def.args || []).map((arg) => arg?.value).filter(Boolean);
  const names = new Set(sources.map((source) => valueTypeThroughCopies(source, ctx, active)).filter(Boolean));
  active.delete(value.id);
  return names.size === 1 ? [...names][0] : null;
}

function semanticLocalDeclarationType(local, ctx) {
  const funcAddr = ctx.opts.addr ?? ctx.model.instructions?.[0]?.address ?? null;
  try {
    const noteType = ctx.opts.notes?.typeOf?.(funcAddr, local.slot);
    if (noteType && noteType !== 'unknown') return noteType;
  } catch { /* optional user type notes */ }

  const recovered = concreteRecoveredType(local.type) || concreteRecoveredType(local.semanticType);
  if (recovered) return recovered;

  const slot = (ctx.ir.stackSlots || []).find((candidate) =>
    candidate.name === local.slot || Number(candidate.offset ?? candidate.disp ?? NaN) === Number(local.offset));
  if (!slot?.key) return null;

  const observed = new Set();
  for (const inst of ctx.ir.instructions || []) {
    if (inst.loc?.key !== slot.key) continue;
    const value = inst.op === OP.STORE ? inst.args?.[0]?.value : inst.op === OP.LOAD ? inst.dst : null;
    const name = valueTypeThroughCopies(value, ctx);
    if (name) observed.add(name);
    if (observed.size > 1) return null;
  }
  return observed.size === 1 ? [...observed][0] : null;
}

const localDeclarationOwners = new WeakMap();

export function readSemanticLocalDeclaration(node, ir) {
  const owner = localDeclarationOwners.get(node);
  return owner && owner.ir === ir && ir.stackSlots?.includes(owner.slot)
    && owner.slot.key === owner.key && node.text === `${owner.type} ${owner.name};`
    ? owner : null;
}

const DECL_WORD_TOKEN_RE = /[A-Za-z0-9_]+/g;
const DECL_PURE_WORD_RE = /^[A-Za-z0-9_]+$/;

function semanticLocalDeclarations(types, body, ctx) {
  const text = body.map((item) => item.text || '').join('\n');
  const usedTokens = new Set();
  DECL_WORD_TOKEN_RE.lastIndex = 0;
  let tokMatch;
  while ((tokMatch = DECL_WORD_TOKEN_RE.exec(text)) !== null) usedTokens.add(tokMatch[0]);
  const out = [];
  const seen = new Set();
  for (const name of ctx.objcResults?.values() ?? []) {
    if (!seen.has(name) && usedTokens.has(name) && name.startsWith('objc_result_')) {
      seen.add(name);
      out.push(line('decl', 1, `uint64 ${name};`, null));
    }
  }
  const locals = types.locals || [];
  let slotByName = null;
  if (locals.length > 0 && Array.isArray(ctx.ir.stackSlots) && ctx.ir.stackSlots.length > 0) {
    slotByName = new Map();
    for (const candidate of ctx.ir.stackSlots) {
      if (!slotByName.has(candidate.name)) slotByName.set(candidate.name, candidate);
    }
  }
  for (const local of locals) {
    const name = String(local.slot || '');
    if (!/^[A-Za-z_]\w*$/.test(name) || seen.has(name)) continue;
    if (!usedTokens.has(name)) continue;
    const type = semanticLocalDeclarationType(local, ctx);
    if (!type) continue;
    seen.add(name);
    const node = line('decl', 1, `${type} ${name};`, null);
    const slot = slotByName ? slotByName.get(local.slot) : undefined;
    if (slot?.key) localDeclarationOwners.set(node, Object.freeze({ ir:ctx.ir, slot, key:slot.key, name, type }));
    out.push(node);
  }
  const materialNames = ctx.materialNames;
  let valueById = null;
  if (materialNames && (materialNames.size > 0 || materialNames.length > 0) && Array.isArray(ctx.ir.values)) {
    valueById = new Map();
    for (const candidate of ctx.ir.values) {
      if (!valueById.has(candidate.id)) valueById.set(candidate.id, candidate);
    }
  }
  for (const [id, name] of materialNames || []) {
    const value = valueById ? valueById.get(id) : undefined;
    if (!value?.def || seen.has(name) || (!usedTokens.has(name) && !text.includes(name))) continue;
    if (value.def.op === OP.BIN && name === `vec_${id}`) {
      seen.add(name);
      out.push(line('decl', 1, `uint${value.bits} ${name};`, null));
    } else if (value.def.op === OP.LOAD) {
      const recovered = concreteRecoveredType(ctx.types?.values?.get?.(id));
      const bits = [8, 16, 32, 64, 128].includes(Number(value.bits)) ? Number(value.bits) : 64;
      const elemType = memoryElementType(value.def, bits / 8, ctx.types);
      const fpLoadType = (elemType === 'float' || elemType === 'double') ? elemType : null;
      const type = value.def.extra?.vectorBits ? elemType : recovered || fpLoadType || `${value.signed === true ? 'int' : 'uint'}${bits}`;
      seen.add(name);
      out.push(line('decl', 1, `${type} ${name};`, null));
    } else if (value.def.op === OP.CALL) {
      const callOpts = ctx.callByRow ? { ...(ctx.opts || {}), callByRow: ctx.callByRow } : ctx.opts;
      const calleeName = callCalleeNameForOrder(value.def, callOpts);
      const sig = calleeName ? knownCallSignature(calleeName) : null;
      const retType = sig?.retType;
      const recovered = concreteRecoveredType(ctx.types?.values?.get?.(id));
      const fpType = (retType === 'double' || retType === 'float')
        ? retType
        : ((recovered === 'double' || recovered === 'float') ? recovered : null);
      if (fpType) {
        seen.add(name);
        out.push(line('decl', 1, `${fpType} ${name};`, null));
      }
    }
  }
  const phiLowering = ctx.phiLowering;
  if (phiLowering) {
    const phiEntries = [
      ...(phiLowering.vars ? phiLowering.vars.values() : []),
      ...(phiLowering.temps ? phiLowering.temps.values() : []),
    ];
    for (const entry of phiEntries) {
      const name = entry?.name;
      if (!name || seen.has(name)) continue;
      if (DECL_PURE_WORD_RE.test(name)) {
        if (!usedTokens.has(name)) continue;
      } else if (!new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`).test(text)) {
        continue;
      }
      seen.add(name);
      out.push(line('decl', 1, `${entry.type || 'uint64'} ${name};`, null));
    }
  }
  for (const [name, type] of ctx.hoistedInductionDecls || []) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(line('decl', 1, `${type || 'int64'} ${name};`, null));
  }
  return out;
}

function isReceiverAlias(val, _rec, ctx) {
  const rec = currentCppReceiver(ctx?.opts || {}, ctx?.ir || null);
  return rec ? isCppReceiverAlias(val, rec, ctx?.ir || null) : false;
}

function cppMemberTypeSuffix(base, offset, ctx) {
  const member = currentCppMember(ctx?.opts || {}, ctx?.ir || null, base, offset);
  const label = cppMemberTypeLabel(member);
  return label ? ` /* ${label} */` : '';
}

export function memoryElementType(inst, sizeBytes, types = null) {
  // REG-ARM64-EOR3 (#10106): STR S0/D0 of integer vector bits must
  // truncate to the memory width without converting the value to float.
  if (inst?.extra?.vectorBits && [1, 2, 4, 8].includes(sizeBytes)) return `uint${sizeBytes * 8}`;
  const raw = Number(sizeBytes || 0);
  const bytes = (raw === 1 || raw === 2 || raw === 4 || raw === 8 || raw === 16) ? raw : 8;
  const val = inst?.op === OP.STORE ? inst?.args?.[0]?.value : inst?.dst;
  const unwrappedVal = val ? unwrapValue(val) : null;
  const inferred = (val && types?.values?.get?.(val.id))
    || (unwrappedVal && types?.values?.get?.(unwrappedVal.id))
    || (inst?.loc?.key && types?.locations?.get?.(inst.loc.key))
    || null;
  const inferredName = typeNameOf(inferred);
  const valTypeName = typeNameOf(val?.type || val?.semanticType || unwrappedVal?.type || unwrappedVal?.semanticType);
  const isFp = inst?.float === true
    || inst?.isFloat === true
    || inst?.extra?.float === true
    || inst?.extra?.isFloat === true
    || inst?.addr?.float === true
    || val?.constKind === 'float'
    || val?.floatConst != null
    || typeof val?.float === 'number'
    || (val?.float != null && val?.const == null)
    || unwrappedVal?.constKind === 'float'
    || unwrappedVal?.floatConst != null
    || typeof unwrappedVal?.float === 'number'
    || val?.def?.extra?.float === true
    || typeof val?.def?.extra?.float === 'number'
    || (val?.reg != null && /^[sd]\d+$/i.test(String(val.reg)))
    || (unwrappedVal?.reg != null && /^[sd]\d+$/i.test(String(unwrappedVal.reg)))
    || inferred?.kind === 'float'
    || inferred?.kind === 'floating'
    || inferred?.cType === 'float'
    || inferred?.cType === 'double'
    || inferred?.name === 'float'
    || inferred?.name === 'double'
    || inferredName === 'float'
    || inferredName === 'double'
    || valTypeName === 'float'
    || valTypeName === 'double'
    || (typeof inst?.sub === 'string' && /^(?:fldr|fstr|fload|fstore|movss|movsd|vmovss|vmovsd)/i.test(inst.sub))
    || (typeof inst?.mnemonic === 'string' && /^(?:fldr|fstr|movss|movsd|vmovss|vmovsd)/i.test(inst.mnemonic));
  if (isFp && bytes === 4) return 'float';
  if (isFp && bytes === 8) return 'double';
  if (bytes === 16) return 'uint128';
  const isSigned = inst?.signed === true
    || inst?.extra?.signed === true
    || inst?.addr?.signed === true
    || (typeof inst?.sub === 'string' && /^(?:ldrs[bhw]|ldurs[bhw]|sload|signed)/i.test(inst.sub))
    || (typeof inst?.mnemonic === 'string' && /^(?:ldrs[bhw]|ldurs[bhw]|movs[xzb]|movsxd)/i.test(inst.mnemonic))
    || (inst?.op === OP.LOAD && inst?.dst?.signed === true);
  const prefix = isSigned ? 'int' : 'uint';
  return `${prefix}${bytes * 8}_t`;
}

function shouldSuppressRodataStringForMem(inst, loc, types, defaultSize = 0) {
  const size = Number(inst?.addr?.size || inst?.size || loc?.size || defaultSize);
  if (size > 1) return true;
  if (inst?.extra?.float === true || inst?.dst?.kind === 'float') return true;
  const dstType = types?.values?.get?.(inst?.dst?.id);
  if (dstType && (dstType.kind === 'float' || dstType.name === 'float' || dstType.name === 'double')) return true;
  const elem = size > 0 ? memoryElementType(inst, size, types) : null;
  if (elem === 'float' || elem === 'double') return true;
  return false;
}

function isSpDerivedValue(v, memo = new Map(), depth = 0) {
  if (!v || depth > 12) return false;
  if (v.id != null && memo.has(v.id)) return memo.get(v.id);
  if (v.id != null) memo.set(v.id, false);
  let res = false;
  if (String(v.reg || '').toLowerCase() === 'sp') {
    res = true;
  } else if (v.def) {
    const d = v.def;
    if (d.op === OP.MOV) {
      res = isSpDerivedValue(valueOf(d.args?.[0]), memo, depth + 1);
    } else if (d.op === OP.BIN && (d.sub === 'add' || d.sub === 'sub')) {
      res = isSpDerivedValue(valueOf(d.args?.[0]), memo, depth + 1)
        || (d.sub === 'add' && isSpDerivedValue(valueOf(d.args?.[1]), memo, depth + 1));
    } else if (d.op === OP.PHI) {
      res = (d.incoming || []).some((inc) => isSpDerivedValue(inc?.value, memo, depth + 1));
    }
  }
  if (v.id != null) memo.set(v.id, res);
  return res;
}

function hasEscapedStackFrame(ctx) {
  if (!ctx?.ir) return false;
  if (ctx._hasEscapedStackFrame !== undefined) return ctx._hasEscapedStackFrame;
  const memo = new Map();
  let escaped = false;
  const checkCallArg = (v) => {
    if (!v) return false;
    const reg = String(v.reg || '').toLowerCase();
    if (reg === 'sp' || reg === 'x29' || reg === 'fp') return false;
    return isSpDerivedValue(v, memo);
  };
  for (const inst of ctx.ir.instructions || []) {
    if (!inst) continue;
    if (inst.op === OP.CALL) {
      if ((inst.args || []).some((a) => checkCallArg(valueOf(a)))) { escaped = true; break; }
      if (Array.isArray(inst.callArguments)) {
        for (const desc of inst.callArguments) {
          const directVal = desc?.value?.value ?? desc?.value ?? (desc?.kind && Array.isArray(desc?.uses) ? desc : null);
          if (checkCallArg(directVal)) { escaped = true; break; }
        }
        if (escaped) break;
      }
      for (let i = 0; i < 8; i++) {
        if (checkCallArg(reachingRegisterValue(ctx.ir, inst, 'x' + i))) { escaped = true; break; }
      }
      if (escaped) break;
    } else if (inst.op === OP.PHI) {
      const dstReg = String(inst.dst?.reg || '').toLowerCase();
      if (dstReg !== 'sp' && (inst.incoming || []).some((inc) => isSpDerivedValue(inc?.value, memo))) {
        escaped = true;
        break;
      }
    } else if (inst.op === OP.STORE) {
      if (isSpDerivedValue(valueOf(inst.args?.[0]), memo)) { escaped = true; break; }
      if (inst.loc?.kind !== MK.STACK && (isSpDerivedValue(inst.addr?.base, memo) || isSpDerivedValue(inst.loc?.base, memo))) {
        escaped = true;
        break;
      }
    } else if (inst.op === OP.LOAD) {
      if (inst.loc?.kind !== MK.STACK && (isSpDerivedValue(inst.addr?.base, memo) || isSpDerivedValue(inst.loc?.base, memo))) {
        escaped = true;
        break;
      }
    } else if (inst.op === OP.RET) {
      if ((inst.args || []).some((a) => isSpDerivedValue(valueOf(a), memo))) { escaped = true; break; }
    }
  }
  ctx._hasEscapedStackFrame = escaped;
  return escaped;
}

const PRIMITIVE_POINTER_RE = /^(?:const\s+)?(?:void|char|signed\s+char|unsigned\s+char|short|unsigned\s+short|int|unsigned\s+int|long|unsigned\s+long|long\s+long|unsigned\s+long\s+long|float|double|bool|_Bool|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|u?int(?:8|16|32|64|128)(?:_t)?)\s*\*+$/i;

function isKnownStructPointerType(baseType) {
  if (!baseType || typeof baseType !== 'object') return false;
  if (baseType.kind === 'struct' || baseType.pointee?.kind === 'struct') return true;
  if (baseType.className || baseType.semanticType?.className || baseType.pointee?.className) return true;
  if (baseType.kind === 'pointer') {
    const label = String(baseType.cType || baseType.name || '').trim();
    if (label && /\*$/.test(label) && !PRIMITIVE_POINTER_RE.test(label)) return true;
  }
  return false;
}

const INT64_MAX_DISP = 9223372036854775807n;

function normalizeSignedDisp64(raw) {
  return BigInt.asIntN(64, BigInt(raw));
}

function formatSignedDispMagnitude(negDisp) {
  return negDisp > INT64_MAX_DISP ? `${negDisp.toString()}ULL` : negDisp.toString();
}

export function renderMemoryLocation(loc, inst, ctx) {
  if (!loc) return 'memory_unknown';
  if (loc.kind === MK.STACK) {
    if (ctx?.opts?.phase8Optimize !== true && hasEscapedStackFrame(ctx)) {
      const size = Number(inst?.addr?.size || inst?.size || loc.size || 8);
      const elemType = memoryElementType(inst, size, ctx.types);
      if (loc.frameEpoch === 0 && (loc.baseReg === 'sp' || !loc.baseReg)) {
        const disp = loc.disp != null ? normalizeSignedDisp64(loc.disp) : 0n;
        if (disp === 0n) return `*(${elemType} *)(uintptr_t)(sp)`;
        return disp < 0n
          ? `*(${elemType} *)(uintptr_t)(sp - ${formatSignedDispMagnitude(-disp)})`
          : `*(${elemType} *)(uintptr_t)(sp + ${disp.toString()})`;
      }
      if (inst?.addr?.base) {
        const base = renderValue(inst.addr.base, ctx);
        const disp = inst.addr.disp != null
          ? normalizeSignedDisp64(inst.addr.disp)
          : (loc.disp != null ? normalizeSignedDisp64(loc.disp) : 0n);
        if (disp === 0n) return `*(${elemType} *)(uintptr_t)(${base})`;
        return disp < 0n
          ? `*(${elemType} *)(uintptr_t)((${base}) - ${formatSignedDispMagnitude(-disp)})`
          : `*(${elemType} *)(uintptr_t)((${base}) + ${disp.toString()})`;
      }
      const disp = loc.disp != null ? normalizeSignedDisp64(loc.disp) : 0n;
      if (disp === 0n) return `*(${elemType} *)(uintptr_t)(sp)`;
      return disp < 0n
        ? `*(${elemType} *)(uintptr_t)(sp - ${formatSignedDispMagnitude(-disp)})`
        : `*(${elemType} *)(uintptr_t)(sp + ${disp.toString()})`;
    }
    return stackName(ctx, loc);
  }
  if (loc.kind === MK.GLOBAL) {
    const fallback = `global_${hex(loc.address)}`;
    const addrKey = BigInt(loc.address || 0);
    const forceUnnamed = ctx.forceUnnamedGlobals?.has?.(addrKey) === true
      || ctx.forceUnnamedValueGlobals?.has?.(addrKey) === true;
    const name = forceUnnamed ? null : renderableSymbolName(ctx.opts.symbolFor?.(loc.address), loc.address, ctx.opts);
    const rawSafe = name ? safeIdent(name, '') : '';
    const safe = isDisallowedGlobalSymbol(rawSafe, ctx) ? '' : rawSafe;
    const rendered = safe || fallback;
    // REG-NAMED-GLOBAL-STORAGE / REG-GLOBAL-WINDOW-ALIAS: see rendered-globals.js.
    recordRenderedGlobalValue(ctx.renderedGlobalLedger, rendered, loc.address, loc.size ?? inst?.size);
    return rendered;
  }
  const addr = inst?.addr || {};
  if (loc.kind === MK.UNKNOWN) {
    if (addr.base && addr.index) {
      const suppressStr = shouldSuppressRodataStringForMem(inst, loc, ctx.types, 0);
      const base = renderValue(addr.base, ctx, suppressStr ? { suppressRodataString: true } : {});
      const index = renderValue(addr.index, ctx);
      const scale = Number(addr.scale || 0);
      const size = Number(addr.size || inst?.size || loc?.size || 0);
      const disp = addr.disp != null ? normalizeSignedDisp64(addr.disp) : 0n;
      const indexed = renderIndexedMemory(base, index, {
        extend: addr.extend || null,
        scale,
        size,
      });
      const baseType = ctx.types?.values?.get?.(addr.base.id);
      const isPtr = baseType?.kind === 'pointer' && baseType?.cType && baseType.cType !== 'void *' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(base);
      const scaleBytes = Number.isInteger(scale) && scale >= 0 && scale <= 4 ? (2 ** scale) : -1;
      const elemType = memoryElementType(inst, size, ctx.types);
      const idxExpr = renderExtendedIndex(index, addr.extend || null);
      if (!isPtr && size > 0 && scaleBytes === size && disp === 0n) {
        return `((${elemType} *)(uintptr_t)(${base}))[${idxExpr}]`;
      }
      if (size > 0 && scaleBytes > 0 && ((!isPtr && (scaleBytes !== size || disp !== 0n)) || (isPtr && disp !== 0n)) && ctx.opts?.phase8Optimize !== true) {
        const offsetExpr = scaleBytes === 1 ? `(${idxExpr})` : `(${idxExpr}) * ${scaleBytes}`;
        const dispExpr = disp !== 0n ? (disp < 0n ? ` - ${formatSignedDispMagnitude(-disp)}` : ` + ${disp.toString()}`) : '';
        return `*(${elemType} *)((uintptr_t)(${base}) + ${offsetExpr}${dispExpr})`;
      }
      return indexed;
    }
    if (addr.base && addr.disp != null) {
      const cxxRec = ctx.opts?.cxxEvidence?.receiver;
      if (isReceiverAlias(addr.base, cxxRec, ctx)) {
        const off = addr.disp;
        let known = null;
        try { known = ctx.opts.fieldFor?.(addr.baseReg || addr.base?.reg || null, off, inst?.row); } catch { known = null; }
        if (!known) known = objcIvar(ctx, addr.base, off);
        const field = safeIdent(known?.name || `field_${hex(off)}`, `field_${hex(off)}`);
        return `this->${field}${cppMemberTypeSuffix(addr.base, off, ctx)}`;
      }
    }
    if (addr.base && ctx.opts?.phase8Optimize !== true) {
      const suppressStr = shouldSuppressRodataStringForMem(inst, loc, ctx.types, 8);
      const base = renderValue(addr.base, ctx, suppressStr ? { suppressRodataString: true } : {});
      const size = Number(addr.size || inst?.size || loc?.size || 8);
      const elemType = memoryElementType(inst, size, ctx.types);
      const disp = addr.disp != null ? normalizeSignedDisp64(addr.disp) : 0n;
      if (disp !== 0n) {
        return disp < 0n
          ? `*(${elemType} *)((uintptr_t)(${base}) - ${formatSignedDispMagnitude(-disp)})`
          : `*(${elemType} *)((uintptr_t)(${base}) + ${disp.toString()})`;
      }
      return `*(${elemType} *)(uintptr_t)(${base})`;
    }
    return 'memory_unknown';
  }
  if (loc.kind === MK.FIELD) {
    const base = loc.base || addr.base;
    const off = normalizeSignedDisp64(loc.disp ?? addr.disp ?? 0);
    const cxxRec = ctx.opts?.cxxEvidence?.receiver;
    const isReceiver = isReceiverAlias(base, cxxRec, ctx);
    const suppressStr = shouldSuppressRodataStringForMem(inst, loc, ctx.types, 0);
    const rawBaseText = isReceiver ? 'this' : renderValue(base, ctx, suppressStr ? { asBase: true, suppressRodataString: true } : { asBase: true });
    const baseText = /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawBaseText) ? rawBaseText : `(${rawBaseText})`;
    let known = null;
    try { known = ctx.opts.fieldFor?.(addr.baseReg || base?.reg || null, off, inst?.row); } catch { known = null; }
    if (!known) known = objcIvar(ctx, base, off);
    if (!known && !isReceiver && ctx.opts?.phase8Optimize !== true) {
      const baseType = ctx.types?.values?.get?.(base?.id) || null;
      const effBytes = Number(addr.size || inst?.size || loc?.size || 0);
      const elemType = effBytes > 0 ? memoryElementType(inst, effBytes, ctx.types) : null;
      const losesWidthOrType = effBytes === 1 || effBytes === 2 || effBytes === 4
        || effBytes === 16 || (effBytes === 8 && elemType === 'double');
      if (losesWidthOrType && elemType && !isKnownStructPointerType(baseType)) {
        if (off !== 0n) {
          return off < 0n
            ? `*(${elemType} *)((uintptr_t)(${rawBaseText}) - ${formatSignedDispMagnitude(-off)})`
            : `*(${elemType} *)((uintptr_t)(${rawBaseText}) + ${off.toString()})`;
        }
        return `*(${elemType} *)(uintptr_t)(${rawBaseText})`;
      }
    }
    const field = safeIdent(known?.name || `field_${hex(off)}`, `field_${hex(off)}`);
    const typeSuffix = isReceiver ? cppMemberTypeSuffix(base, off, ctx) : '';
    return `${baseText}->${field}${typeSuffix}`;
  }
  return 'memory_unknown';
}

function argName(v, ctx) {
  const cxxRec = ctx.opts?.cxxEvidence?.receiver;
  if (isReceiverAlias(v, cxxRec, ctx)) return 'this';
  if (!v?.reg) return `v${v?.id ?? 0}`;
  const isAArch64 = isAArch64Context(ctx.ir, ctx.opts);
  const typeArgs = Array.isArray(ctx.types?.args) ? ctx.types.args : [];
  if (typeArgs.length) {
    let matched = v.id != null ? typeArgs.find((a) => a && a.valueId === v.id) : null;
    if (!matched && v.reg) {
      const canon = canonicalRegister(v.reg, isAArch64);
      matched = typeArgs.find((a) => a?.reg && canonicalRegister(a.reg, isAArch64) === canon) || null;
    }
    if (matched && Number.isInteger(matched.index) && matched.index >= 0) {
      const n = matched.index;
      if (n === 0 && (ctx.opts.receiverType || ctx.opts.methodKind === 'objc')) return 'self';
      return ctx.opts.argNames?.[n] || `a${n + 1}`;
    }
  }
  const m = /^x([0-7])$/.exec(v.reg);
  if (!m) return safeIdent(v.label || v.reg);
  const n = Number(m[1]);
  if (n === 0 && (ctx.opts.receiverType || ctx.opts.methodKind === 'objc')) return 'self';
  return ctx.opts.argNames?.[n] || `a${n + 1}`;
}

function isFloatCmpProducer(inst, flagValue) {
  if (!inst) return false;
  if (inst.op === 'fcmp' || inst.op === 'fcmpe') return true;
  if (inst.op === OP.CMP && (inst.float === true || /^f(?:c)?cmp[e]?$/i.test(String(inst.sub || inst.extra?.mnemonic || inst.extra?.op || '')))) return true;
  if (inst.op === OP.BIN || inst.op === OP.UNKNOWN || inst.op === OP.UN) {
    const mn = String(inst.sub || inst.extra?.mnemonic || inst.extra?.op || '');
    if (/^f(?:c)?cmp[e]?$/i.test(mn)) return true;
    if (inst.op === OP.BIN && inst.sub === 'fsub' && (flagValue?.reg === 'nzcv' || inst.dst?.reg === 'nzcv')) return true;
  }
  return false;
}

function cmpFromFlags(flagValue, seen = new Set()) {
  if (!flagValue) return null;
  if (flagValue.id != null) {
    if (seen.has(flagValue.id)) return null;
    seen.add(flagValue.id);
  }
  const d = flagValue.def;
  if (!d) return null;
  if (d.op === OP.CMP || isFloatCmpProducer(d, flagValue)) return d;
  if (d.op === OP.MOV || d.op === OP.CAST || d.op === 'cast') {
    return cmpFromFlags(valueOf(d.args?.[0]), seen);
  }
  return null;
}

function nzcvMatchesCond(nzcv, cond) {
  const bits = Number(nzcv || 0) & 0xf;
  const n = (bits & 8) !== 0;
  const z = (bits & 4) !== 0;
  const c = (bits & 2) !== 0;
  const v = (bits & 1) !== 0;
  switch (String(cond || '').toLowerCase()) {
    case 'eq': return z;
    case 'ne': return !z;
    case 'hs': case 'cs': return c;
    case 'lo': case 'cc': return !c;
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
    default: return null;
  }
}

const irValueByIdCache = new WeakMap();

function lookupIrValueById(ir, id) {
  if (!ir || id == null) return null;
  let byId = irValueByIdCache.get(ir);
  if (!byId || byId.size < (ir.values?.length || 0)) {
    byId = new Map();
    for (const v of ir.values || []) {
      if (v && v.id != null) byId.set(v.id, v);
    }
    irValueByIdCache.set(ir, byId);
  }
  return byId.get(id) || null;
}

function resolveConditionalArg(ref, fallbackArg, ctx) {
  if (ref == null) return valueOf(fallbackArg);
  if (typeof ref === 'object') return valueOf(ref) ?? (ref && (ref.id != null || ref.reg != null || ref.const != null || ref.kind != null) ? ref : null);
  const fb = valueOf(fallbackArg);
  if (fb && fb.id === ref) return fb;
  return lookupIrValueById(ctx?.ir, ref) ?? fb;
}

function resolveConditionalGuard(ref, fallbackArg, ctx) {
  if (ref != null && typeof ref === 'object') {
    if (ref.op === OP.CMP) return ref;
    if (ref.def) return cmpFromFlags(ref);
    return cmpFromFlags(valueOf(ref));
  }
  if (ref != null) {
    const fb = valueOf(fallbackArg);
    if (fb && fb.id === ref) return cmpFromFlags(fb);
    const found = lookupIrValueById(ctx?.ir, ref);
    if (found) return cmpFromFlags(found);
  }
  return cmpFromFlags(valueOf(fallbackArg));
}

function normalizeConditionalInnerOp(op) {
  const s = String(op || 'sub').toLowerCase();
  if (s === 'sub' || s === 'subs' || s === 'cmp' || s === 'ccmp') return 'sub';
  if (s === 'add' || s === 'adds' || s === 'cmn' || s === 'ccmn') return 'add';
  if (s === 'and' || s === 'ands' || s === 'tst') return 'and';
  if (s === 'bic' || s === 'bics') return 'bic';
  if (s === 'fsub' || s === 'fcmp' || s === 'fcmpe' || s === 'fccmp' || s === 'fccmpe') return 'fsub';
  return s;
}

function renderCmp(cmp, cond, ctx, atInst = cmp, depth = 0) {
  if (!cmp) return cond ? `condition_${cond}` : 'condition';
  if (cmp.extra?.conditional === true && depth < 8) {
    const extra = cmp.extra;
    const guardCmp = resolveConditionalGuard(extra.guardCmp, cmp.args?.[2], ctx);
    const guardExpr = renderCmp(guardCmp, extra.guardCond ?? extra.cond, ctx, atInst, depth + 1);
    const innerLhsVal = resolveConditionalArg(extra.innerLhs, cmp.args?.[0], ctx);
    const innerRhsVal = resolveConditionalArg(extra.innerRhs, cmp.args?.[1], ctx);
    const innerA = renderValueAt(innerLhsVal, atInst, ctx);
    const innerB = renderValueAt(innerRhsVal, atInst, ctx);
    const innerBits = Number(extra.innerBits || cmp.bits || innerLhsVal?.bits || innerRhsVal?.bits || 64);
    const innerOp = normalizeConditionalInnerOp(extra.innerOp || cmp.sub || 'sub');
    const innerExpr = renderNZCVCondition(innerOp, cond, innerA, innerB, innerBits, {
      address: cmp.address,
      row: cmp.row,
      ir: cmp.id,
      evidence: [{ reason: `AArch64 conditional ${innerOp} NZCV semantics` }],
    }) || `${innerA} /* ${cond || 'flags'} */`;
    const fallbackBool = nzcvMatchesCond(extra.fallbackNzcv, cond);
    if (fallbackBool === false) return `(${guardExpr} && ${innerExpr})`;
    if (fallbackBool === true) return `(!(${guardExpr}) || ${innerExpr})`;
  }
  const aValue = valueOf(cmp.args?.[0]);
  const bValue = valueOf(cmp.args?.[1]);
  const a = renderValueAt(aValue, atInst, ctx);
  const b = renderValueAt(bValue, atInst, ctx);
  const bits = Number(cmp.bits || aValue?.bits || bValue?.bits || 64);
  const subOp = normalizeConditionalInnerOp(cmp.sub || (isFloatCmpProducer(cmp, null) ? 'fsub' : 'sub'));
  const rendered = renderNZCVCondition(subOp, cond, a, b, bits, {
    address: cmp.address,
    row: cmp.row,
    ir: cmp.id,
    evidence: [{ reason: `AArch64 ${cmp.sub || 'unknown'} NZCV semantics` }],
  });
  return rendered || `${a} /* ${cond || 'flags'} */`;
}

export function renderBranchCondition(inst, ctx, invert = false) {
  if (!inst || inst.op !== OP.CBR) return 'condition';
  const kind = inst.extra?.kind || inst.sub || '';
  let s;
  if (kind === 'cbz' || kind === 'cbnz') {
    const val = renderValueAt(valueOf(inst.args?.[0]), inst, ctx);
    s = `${paren(val)} ${kind === 'cbz' ? '==' : '!='} 0`;
  } else if (kind === 'tbz' || kind === 'tbnz') {
    const bit = inst.extra?.bit ?? 0;
    const val = renderValueAt(valueOf(inst.args?.[0]), inst, ctx);
    s = `((${paren(val)} >> ${bit}) & 1) ${kind === 'tbz' ? '==' : '!='} 0`;
  } else {
    let cond = inst.cond || inst.extra?.cond || null;
    if (!cond || !isNZCVCondition(cond)) {
      return `__arm64_condition_${safeIdent(cond || 'unknown')}(/* NZCV */)`;
    }
    if (invert) {
      const inverse = inverseCondition(cond);
      if (!inverse || !isNZCVCondition(inverse)) {
        return `!(__arm64_condition_${safeIdent(cond)}(/* NZCV */))`;
      }
      cond = inverse;
    }
    const flags = valueOf(inst.args?.[inst.args.length - 1]);
    return renderCmp(cmpFromFlags(flags), cond, ctx, inst);
  }
  return invert ? `!(${s})` : s;
}

function selectAsMinMax(inst, ctx) {
  if (!inst || inst.op !== OP.SEL || inst.args.length < 3) return null;
  if (inst.sub && inst.sub !== 'sel' && inst.sub !== 'csel') return null;
  const t = valueOf(inst.args[0]), f = valueOf(inst.args[1]), flags = valueOf(inst.args[2]);
  const cmp = cmpFromFlags(flags);
  if (!cmp || cmp.args.length < 2 || cmp.sub !== 'sub' || cmp.extra?.conditional || cmp.extra?.float) return null;
  if (cmp.args[0]?.shift != null || cmp.args[1]?.shift != null || cmp.args[0]?.extend != null || cmp.args[1]?.extend != null) return null;
  if (Number(cmp.bits || 64) !== 64 || Number(inst.dst?.bits || 64) !== 64) return null;
  const a = valueOf(cmp.args[0]), b = valueOf(cmp.args[1]);
  const cond = inst.cond;
  const cursor = initialValueCursor(ctx);
  const tt = renderValue(t, ctx), ff = renderValue(f, ctx);
  // These two existing evaluations populate the original expression cache,
  // but their strings are not selected by this min/max producer.
  selectInitialValueTickets(cursor);
  const aa = renderValue(a, ctx), bb = renderValue(b, ctx);
  if (cond === 'gt') {
    if (sameValue(t, b) && sameValue(f, a)) return initialValueForm(ctx, 'select-min', `min(${aa}, ${bb})`);
    if (sameValue(t, a) && sameValue(f, b)) return initialValueForm(ctx, 'select-max', `max(${aa}, ${bb})`);
  }
  if (cond === 'lt') {
    if (sameValue(t, b) && sameValue(f, a)) return initialValueForm(ctx, 'select-max', `max(${aa}, ${bb})`);
    if (sameValue(t, a) && sameValue(f, b)) return initialValueForm(ctx, 'select-min', `min(${aa}, ${bb})`);
  }
  selectInitialValueTickets(cursor);
  return null;
}

const INTEGER_ONLY_BIN_OPS = new Set([
  'mul', 'smull', 'umull', 'sdiv', 'udiv',
  'and', 'or', 'xor', 'bic', 'shl', 'lshr', 'ashr', 'ror',
  'mod', 'rem', 'smod', 'umod', 'srem', 'urem',
]);

function typeLooksLikePointer(t) {
  if (!t) return false;
  if (typeof t === 'string') return t.includes('*');
  if (t.kind === 'pointer' || t.semanticType?.kind === 'pointer') return true;
  if (typeof t.cType === 'string' && t.cType.includes('*')) return true;
  const name = typeNameOf(t);
  return typeof name === 'string' && name.includes('*');
}

function isPointerTypedOperand(val, renderedText, ctx, seen = new Set()) {
  if (typeof renderedText === 'string') {
    const trimmed = renderedText.trim();
    if (/^\(\s*(?:uintptr_t|intptr_t|u?int(?:8|16|32|64|128)(?:_t)?|size_t|ssize_t|ptrdiff_t|long|int|unsigned|float|double)\s*\)/.test(trimmed)) {
      return false;
    }
    if ((trimmed.startsWith('&') && !trimmed.startsWith('&&'))
        || (trimmed.startsWith('"') && trimmed.endsWith('"'))
        || /^\(\s*(?:const\s+|volatile\s+|struct\s+|union\s+|enum\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*+\s*\)/.test(trimmed)) {
      return true;
    }
    if (Array.isArray(ctx?.types?.args) && !/(?:uintptr_t|intptr_t|uint64|int64|uint32|int32|size_t|\*\(|\[)/.test(trimmed)) {
      for (const a of ctx.types.args) {
        if (!a || !(typeLooksLikePointer(a.type) || typeLooksLikePointer(a.semanticType))) continue;
        const pName = `a${Number(a.index) + 1}`;
        if (new RegExp(`\\b${pName}\\b`).test(trimmed) && /^[()\sA-Za-z0-9_+-]+$/.test(trimmed)) {
          return true;
        }
      }
    }
  }
  if (!val) return false;
  const ptrMemo = (renderedText == null && ctx) ? (ctx._ptrOperandMemo ??= new Map()) : null;
  if (ptrMemo && val.id != null && ptrMemo.has(val.id)) return ptrMemo.get(val.id);
  const memoResult = (res) => { if (ptrMemo && val.id != null) ptrMemo.set(val.id, res); return res; };
  if (val.id != null) {
    if (seen.has(val.id)) return false;
    seen.add(val.id);
  }
  if (val.isPointer === true || typeLooksLikePointer(val.type) || typeLooksLikePointer(val.semanticType)) return true;
  if (typeLooksLikePointer(ctx?.types?.values?.get?.(val.id))) return true;
  if (val.kind === VK.ARG && Array.isArray(ctx?.types?.args)) {
    for (const a of ctx.types.args) {
      if (a && (a.valueId === val.id || (val.reg && a.reg === val.reg))) {
        if (typeLooksLikePointer(a.type) || typeLooksLikePointer(a.semanticType)) return true;
      }
    }
  }
  if (val.kind === VK.ARG && val.reg) {
    const m = /^[xr](\d+)$/.exec(String(val.reg).toLowerCase());
    const idx = m ? Number(m[1]) : null;
    for (const pt of [ctx?.opts?.argTypes, ctx?.opts?.paramTypes, ctx?.ir?.signature?.params]) {
      if (!pt) continue;
      if (Array.isArray(pt) && idx != null && typeLooksLikePointer(pt[idx]?.type ?? pt[idx])) return true;
      if (pt instanceof Map && typeLooksLikePointer(pt.get(val.reg))) return true;
    }
  }
  if (typeof renderedText === 'string' && ctx?.types?.locals) {
    const trimmed = renderedText.trim();
    for (const local of ctx.types.locals) {
      if (String(local.slot || '') === trimmed) {
        if (typeLooksLikePointer(local.type) || typeLooksLikePointer(local.semanticType)
            || typeLooksLikePointer(semanticLocalDeclarationType(local, ctx))) {
          return true;
        }
      }
    }
  }
  const d = val.def;
  if (!d) return false;
  if (d.op === OP.ADDR) return true;
  if (d.op === OP.CONST && resolveAddressConstForValue(val, ctx)) return true;
  if (d.op === OP.MOV) return isPointerTypedOperand(valueOf(d.args?.[0]), null, ctx, seen);
  if (d.op === OP.CAST || d.op === 'cast') {
    const castType = val.type || ctx?.types?.values?.get?.(val.id);
    if (castType && typeNameOf(castType) !== 'unknown' && !typeLooksLikePointer(castType)) return false;
    return isPointerTypedOperand(valueOf(d.args?.[0]), null, ctx, seen);
  }
  if (d.op === OP.SEL) {
    return isPointerTypedOperand(valueOf(d.args?.[0]), null, ctx, seen)
      || isPointerTypedOperand(valueOf(d.args?.[1]), null, ctx, seen);
  }
  if (d.op === OP.BIN) {
    if (d.sub === 'add') {
      const l = isPointerTypedOperand(valueOf(d.args?.[0]), null, ctx, seen);
      const r = isPointerTypedOperand(valueOf(d.args?.[1]), null, ctx, seen);
      return memoResult(l !== r);
    }
    if (d.sub === 'sub') {
      const l = isPointerTypedOperand(valueOf(d.args?.[0]), null, ctx, seen);
      const r = isPointerTypedOperand(valueOf(d.args?.[1]), null, ctx, seen);
      return memoResult(l && !r);
    }
    return memoResult(false);
  }
  if (d.op === OP.PHI) {
    return memoResult(false);
  }
  return memoResult(false);
}

function wrapPtrAsUintptr(text) {
  return `(uintptr_t)(${text})`;
}

function binText(inst, ctx) {
  const aVal = valueOf(inst.args?.[0]);
  const bVal = valueOf(inst.args?.[1]);
  let a = renderValue(aVal, ctx);
  let b = renderValue(bVal, ctx);
  // REG-ARM64-EOR3 (#10106): an FP consumer still needs the original
  // floating value. Reinterpret its bits without a numeric conversion.
  if (inst.extra?.vectorFloatInputs) {
    const view = (text, bits) => bits === 32 ? `__hex_f32_to_u32(${text})`
      : bits === 64 ? `__hex_f64_to_u64(${text})` : text;
    a = view(a, inst.extra.vectorFloatInputs[0]);
    b = view(b, inst.extra.vectorFloatInputs[1]);
  }
  if (inst.extra?.compatSource === 'vector-bits' && [64, 128].includes(inst.extra.widthBits)) {
    const width = inst.extra.widthBits;
    if (inst.sub === 'shl' || inst.sub === 'lshr') {
      const amount = bVal?.const;
      if (typeof amount === 'bigint' && amount >= 0n && amount < BigInt(width)) {
        return `(uint${width})${paren(a)} ${inst.sub === 'shl' ? '<<' : '>>'} ${amount}`;
      }
    }
    if (inst.sub === 'xor' && width === 64) return `(uint64)${paren(a)} ^ (uint64)${paren(b)}`;
  }
  const aPtr = isPointerTypedOperand(aVal, a, ctx);
  const bPtr = isPointerTypedOperand(bVal, b, ctx);
  const isGlobalAddrText = (text) => /^&global_[0-9a-fA-F]+$/.test(String(text || '').trim());
  if (INTEGER_ONLY_BIN_OPS.has(inst.sub)) {
    if (aPtr) a = wrapPtrAsUintptr(a);
    if (bPtr) b = wrapPtrAsUintptr(b);
  } else if (inst.sub === 'add') {
    if (aPtr && bPtr) {
      a = wrapPtrAsUintptr(a);
      b = wrapPtrAsUintptr(b);
    } else {
      if (isGlobalAddrText(a)) a = wrapPtrAsUintptr(a);
      if (isGlobalAddrText(b)) b = wrapPtrAsUintptr(b);
    }
  } else if (inst.sub === 'sub') {
    const baseType = ctx.types?.values?.get?.(aVal?.id) ?? aVal?.type ?? aVal?.semanticType, cType = baseType?.cType || typeNameOf(baseType);
    if (aPtr && !bPtr && !isGlobalAddrText(a) && /\*\s*$/.test(cType)) return `(${cType})(${wrapPtrAsUintptr(a)} - ${paren(b)})`;
    if ((aPtr && bPtr) || isGlobalAddrText(a)) a = wrapPtrAsUintptr(a);
    if (bPtr || isGlobalAddrText(b)) b = wrapPtrAsUintptr(b);
  }
  const op = {
    add: '+', sub: '-', mul: '*', smull: '*', umull: '*', sdiv: '/', udiv: '/',
    and: '&', or: '|', xor: '^', bic: '& ~', shl: '<<', lshr: '>>', ashr: '>>', ror: 'ror',
    fadd: '+', fsub: '-', fmul: '*', fdiv: '/',
  }[inst.sub];
  if (inst.sub === 'ror') return `ror(${a}, ${b})`;
  if (!op) return `unknown_${safeIdent(inst.sub || 'bin')}(${a}${inst.args?.length > 1 ? ', ' + b : ''})`;
  return `${paren(a)} ${op} ${paren(b)}`;
}

function unaryText(inst, ctx) {
  const srcVal = valueOf(inst.args?.[0]);
  let a = renderValue(srcVal, ctx);
  const sub = String(inst.sub || '').toLowerCase();
  const bitView = inst.extra?.vectorFloatInputs?.[0];
  if (bitView) a = `__hex_f${bitView}_to_u${bitView}(${a})`;
  // REG-ARM64-WX-CAST (#10223): W reads and writes are plain unsigned casts.
  if (sub === '__hex_arm64_x_to_w') return `(uint32)${paren(a)}`;
  if (sub === '__hex_arm64_w_to_x') return `(uint64)(uint32)${paren(a)}`;
  const castBits = inst.bits ?? inst.dst?.bits;
  const srcBits = srcVal?.bits ?? inst.args?.[0]?.bits ?? (/^s\d+$/i.test(String(srcVal?.reg || '')) ? 32 : 64);
  const srcIsFloat = Number(srcBits) === 32;
  const dstIsFloat = Number(castBits) === 32 || (castBits == null && srcIsFloat);
  if ((sub === 'neg' || sub === 'not') && isPointerTypedOperand(srcVal, a, ctx)) {
    a = wrapPtrAsUintptr(a);
  }
  if (sub === 'neg' || sub === 'fneg') return `-${paren(a)}`;
  if (sub === 'not') return `~${paren(a)}`;
  if (sub === 'is-zero' || sub === 'is_zero') return `(${a}) == 0`;
  if (sub === 'is-nonzero' || sub === 'is_nonzero') return `(${a}) != 0`;
  if (sub === 'abs') return `abs(${a})`;
  if (sub === 'fabs') {
    const fBits = Number(inst.bits ?? inst.dst?.bits ?? srcVal?.bits ?? (srcIsFloat ? 32 : 64));
    return `${fBits === 32 ? 'fabsf' : 'fabs'}(${a})`;
  }
  if (sub === 'sqrt' || sub === 'fsqrt') return `${dstIsFloat ? 'sqrtf' : 'sqrt'}(${a})`;
  if (sub === 'frinta' || sub === 'frintn') return `${dstIsFloat ? 'roundf' : 'round'}(${a})`;
  if (sub === 'frintm') return `${dstIsFloat ? 'floorf' : 'floor'}(${a})`;
  if (sub === 'frintp') return `${dstIsFloat ? 'ceilf' : 'ceil'}(${a})`;
  if (sub === 'frintz') return `${dstIsFloat ? 'truncf' : 'trunc'}(${a})`;
  const extMap = { sxtb: 'int8', sxth: 'int16', sxtw: 'int32', uxtb: 'uint8', uxth: 'uint16', uxtw: 'uint32' };
  if (extMap[inst.sub]) return `(${extMap[inst.sub]})${paren(a)}`;
  if (/^sxt/.test(inst.sub || '')) return `(${inst.sub.replace('sxt', 'int')})${paren(a)}`;
  if (/^uxt/.test(inst.sub || '')) return `(${inst.sub.replace('uxt', 'uint')})${paren(a)}`;
  const sintType = castBits === 32 ? 'int32_t' : 'int64_t';
  const uintType = castBits === 32 ? 'uint32_t' : 'uint64_t';
  const intSrcBits = Number(inst.args?.[0]?.bits ?? srcVal?.bits ?? 64);
  if (sub === 'fcvtzs' || sub === 'f2i') return `((${sintType})(double)${paren(a)})`;
  if (sub === 'fcvtzu' || sub === 'f2u') return `((${uintType})(double)${paren(a)})`;
  if (sub === 'fcvtps') return `((${sintType})${srcIsFloat ? 'ceilf' : 'ceil'}(${a}))`;
  if (sub === 'fcvtms') return `((${sintType})${srcIsFloat ? 'floorf' : 'floor'}(${a}))`;
  if (sub === 'fcvtas' || sub === 'fcvtns') return `((${sintType})${srcIsFloat ? 'roundf' : 'round'}(${a}))`;
  if (sub === 'fcvtpu') return `((${uintType})${srcIsFloat ? 'ceilf' : 'ceil'}(${a}))`;
  if (sub === 'fcvtmu') return `((${uintType})${srcIsFloat ? 'floorf' : 'floor'}(${a}))`;
  if (sub === 'fcvtau' || sub === 'fcvtnu') return `((${uintType})${srcIsFloat ? 'roundf' : 'round'}(${a}))`;
  if (sub === 'scvtf' || sub === 'i2f') return `((${castBits === 32 ? 'float' : 'double'})(${intSrcBits === 32 ? 'int32_t' : 'int64_t'})${paren(a)})`;
  if (sub === 'ucvtf' || sub === 'u2f') return `((${castBits === 32 ? 'float' : 'double'})(${intSrcBits === 32 ? 'uint32_t' : 'uint64_t'})${paren(a)})`;
  if (sub === 'fcvt') return `((${castBits === 32 ? 'float' : 'double'})${paren(a)})`;
  // Emitted helpers keep their exact name; safeIdent would strip the leading "__"
  // and call a function that is never defined.
  if (/^__hex_\w+$/.test(inst.sub || '')) return `${inst.sub}(${a})`;
  return `${safeIdent(inst.sub || 'un')}(${a})`;
}

function explicitCallArgByReg(inst, isAArch64 = false) {
  const byReg = new Map();
  if (!inst) return byReg;
  const callArgs = Array.isArray(inst.callArguments) ? inst.callArguments : null;
  const args = Array.isArray(inst.args) ? inst.args : null;
  if (callArgs) {
    for (let k = 0; k < callArgs.length; k++) {
      const desc = callArgs[k];
      const reg = desc?.reg ?? desc?.location?.registerId ?? null;
      if (!reg) continue;
      const canon = canonicalRegister(reg, isAArch64);
      const directVal = desc?.value?.value ?? desc?.value ?? (desc?.kind && Array.isArray(desc?.uses) ? desc : null);
      if (directVal && directVal.def !== inst && !directVal.clobbered && directVal.kind !== VK.UNDEF && !byReg.has(canon)) {
        byReg.set(canon, directVal);
      }
    }
    if (args && callArgs.length === args.length) {
      for (let k = 0; k < callArgs.length; k++) {
        const desc = callArgs[k];
        const reg = desc?.reg ?? desc?.location?.registerId ?? null;
        if (!reg) continue;
        const canon = canonicalRegister(reg, isAArch64);
        const v = valueOf(args[k]);
        if (v && v.def !== inst && !v.clobbered && v.kind !== VK.UNDEF && !byReg.has(canon)) {
          byReg.set(canon, v);
        }
      }
    }
  }
  if (args && (!inst.extra?.indirect || callArgs)) {
    for (const arg of args) {
      const v = valueOf(arg);
      if (!v || v.def === inst || v.clobbered || v.kind === VK.UNDEF || !v.reg) continue;
      const canon = canonicalRegister(v.reg, isAArch64);
      if (!byReg.has(canon)) byReg.set(canon, v);
    }
  }
  return byReg;
}

const PRINTF_FORMAT_ARG_INDEX = new Map([
  ['printf', 0],
  ['fprintf', 1],
  ['sprintf', 1],
  ['snprintf', 2],
  ['dprintf', 1],
  ['asprintf', 1],
  ['sprintf_chk', 3],
  ['snprintf_chk', 4],
]);

function decodeCStringLiteral(text) {
  if (typeof text !== 'string' || text.length < 2 || text[0] !== '"' || text[text.length - 1] !== '"') return null;
  let out = '';
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length - 1) return null;
      const esc = text[++i];
      if (esc === 'n') out += '\n';
      else if (esc === 'r') out += '\r';
      else if (esc === 't') out += '\t';
      else if (esc === '\\') out += '\\';
      else if (esc === '"') out += '"';
      else if (esc === "'") out += "'";
      else if (esc === '0') out += '\0';
      else if (esc === 'x') {
        const hexM = /^[0-9a-fA-F]{1,2}/.exec(text.slice(i + 1, text.length - 1));
        if (!hexM) return null;
        out += String.fromCharCode(parseInt(hexM[0], 16));
        i += hexM[0].length;
      } else {
        out += esc;
      }
    } else if (ch === '"') {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}

function parsePrintfFormatSpecifiers(fmt) {
  const specs = [];
  let i = 0;
  while (i < fmt.length) {
    if (fmt[i] !== '%') { i++; continue; }
    i++;
    if (i >= fmt.length) return null;
    if (fmt[i] === '%') { i++; continue; }
    // Flags
    while (i < fmt.length && "-+ #0'".includes(fmt[i])) i++;
    // Reject positional arguments (%1$d)
    if (i < fmt.length && fmt[i] >= '1' && fmt[i] <= '9') {
      let j = i;
      while (j < fmt.length && fmt[j] >= '0' && fmt[j] <= '9') j++;
      if (fmt[j] === '$') return null;
    }
    // Width
    if (i < fmt.length && fmt[i] === '*') {
      specs.push('gp');
      i++;
    } else {
      while (i < fmt.length && fmt[i] >= '0' && fmt[i] <= '9') i++;
    }
    // Precision
    if (i < fmt.length && fmt[i] === '.') {
      i++;
      if (i < fmt.length && fmt[i] === '*') {
        specs.push('gp');
        i++;
      } else {
        while (i < fmt.length && fmt[i] >= '0' && fmt[i] <= '9') i++;
      }
    }
    // Length modifiers
    if (i + 1 < fmt.length && (fmt.slice(i, i + 2) === 'hh' || fmt.slice(i, i + 2) === 'll')) {
      i += 2;
    } else if (i < fmt.length && 'hljztL'.includes(fmt[i])) {
      i++;
    }
    if (i >= fmt.length) return null;
    const conv = fmt[i++];
    if ('aAeEfFgG'.includes(conv)) specs.push('fp');
    else if ('diuoxXcspn'.includes(conv)) specs.push('gp');
    else return null;
  }
  return specs;
}

const CSTRING_CYCLE = Symbol('cstring-cycle');

function resolveConstantCStringInner(value, ctx, seen, memo = new Map()) {
  if (!value) return null;
  if (value.id != null) {
    if (memo.has(value.id)) return memo.get(value.id);
    if (seen.has(value.id)) return CSTRING_CYCLE;
    seen.add(value.id);
  }
  try {
    if (value.const != null) {
      const lit = stringLiteralForValue(value, ctx);
      if (lit) return decodeCStringLiteral(lit);
    }
    const d = value.def;
    if (!d) return null;
    if (d.op === OP.ADDR) {
      const addr = value.const ?? d.extra?.value ?? d.extra?.target;
      const lit = stringLiteralForValue(value, ctx) || stringLiteralAt(addr, ctx);
      if (lit) return decodeCStringLiteral(lit);
      return null;
    }
    if (d.op === OP.CONST && d.extra?.value != null) {
      const resolved = resolveAddressConstForValue(value, ctx);
      if (resolved?.kind === 'string') return decodeCStringLiteral(resolved.text);
      return null;
    }
    if (d.op === OP.BIN && (d.sub === 'add' || d.sub === 'sub') && isAddressDerivedValue(value)) {
      const folded = foldedAddressOfBin(d);
      if (folded != null) {
        const lit = stringLiteralAt(folded, ctx);
        if (lit) return decodeCStringLiteral(lit);
      }
      return null;
    }
    if (d.op === OP.MOV || d.op === OP.CAST || d.op === 'cast') {
      const r = resolveConstantCStringInner(valueOf(d.args?.[0]), ctx, seen, memo);
      if (value.id != null && r !== CSTRING_CYCLE) memo.set(value.id, r);
      return r;
    }
    if (d.op === OP.PHI) {
      const rawIncoming = Array.isArray(d.incoming) && d.incoming.length
        ? d.incoming.map((x) => valueOf(x))
        : (d.args || []).map((x) => valueOf(x));
      const nonSelf = rawIncoming.filter((v) => v && v !== value && (value.id == null || v.id !== value.id));
      if (!nonSelf.length) {
        if (value.id != null) memo.set(value.id, null);
        return null;
      }
      let common = null;
      let sawCycle = false;
      for (const inc of nonSelf) {
        const s = resolveConstantCStringInner(inc, ctx, seen, memo);
        if (s === CSTRING_CYCLE) { sawCycle = true; continue; }
        if (s == null) return null;
        if (common == null) common = s;
        else if (common !== s) return null;
      }
      if (common != null) return common;
      return sawCycle ? CSTRING_CYCLE : null;
    }
    return null;
  } finally {
    if (value.id != null) seen.delete(value.id);
  }
}

function resolveConstantCString(value, ctx, seen = new Set()) {
  const res = resolveConstantCStringInner(value, ctx, seen);
  return res === CSTRING_CYCLE ? null : res;
}

function resolveFpCallArg(explicitArgs, ir, inst, fpIdx, isFloat) {
  const order = isFloat
    ? [`s${fpIdx}`, `d${fpIdx}`, `v${fpIdx}`, `q${fpIdx}`]
    : [`d${fpIdx}`, `v${fpIdx}`, `q${fpIdx}`, `s${fpIdx}`];
  for (const reg of order) {
    const v = explicitArgs.get(reg);
    if (v) return v;
  }
  for (const reg of order) {
    const v = reachingRegisterValue(ir, inst, reg);
    if (v) return v;
  }
  return null;
}

// REG-ELF-DIRECT-INPUTS: use the existing SSA operands, never a name or
// stale argument registers from before a BL. This estimate stays partial.
function preparedInputs(ctx, inst, target, values, texts) {
  if (!ctx.opts.allowLinkedStorageDisplay || target == null) return null;
  const summary = ctx.opts.linkedCallInputs?.[target];
  if (!summary || !Number.isInteger(summary.arity) || summary.arity < 0 || summary.arity > 8) return null;
  const insns = ctx.model.instructions;
  const at = inst.row - ctx.model.startRow;
  if (insns[at]?.callTarget !== target || insns[at].row !== inst.row) return null;
  if (summary.arity === 0) return summary;
  const pending = new Set(Array.from({ length:summary.arity }, (_, i) => i));
  for (let k = at - 1; k >= Math.max(0, at - 24); --k) {
    const ins = insns[k];
    if (ins.isCall || ins.isBranch || ins.isReturn || ins.unknownMnemonic || ins.parseError || ins.data) break;
    for (const n of pending) {
      if (!ins.writes?.includes((summary.fp ? 'v' : 'x') + n)) continue;
      if (summary.fp) {
        if (ins.mnemonic !== 'fmov' || ins.ops[0]?.text !== 's' + n || ins.reads.length) return null;
      } else {
        const row = values[n]?.def?.row;
        // A spill can carry the MOV's SSA copy at its own row. Only
        // the store of that exact register to SP may intervene.
        const spill = insns[k+1];
        if (row !== ins.row && !(row === spill?.row && spill.mnemonic === 'str' &&
            spill.reads.includes('x' + n) && spill.reads.includes('sp'))) return null;
        if (!texts[n] || texts[n] === 'unknown') return null;
      }
      pending.delete(n);
    }
    if (!pending.size) return summary;
  }
  return null;
}

function callRecord(inst, ctx) {
  if (ctx.callCache.has(inst.id)) {
    const trace = initialValueTraces.get(ctx), cursor = initialValueCursor(ctx);
    if (cursor) selectInitialValueTickets(cursor, trace.calls.get(inst.id) || []);
    const cachedLedger = ctx.callGlobalCache?.get?.(inst.id);
    if (cachedLedger && ctx.renderedGlobalLedger) mergeRenderedGlobalLedger(ctx.renderedGlobalLedger, cachedLedger);
    return ctx.callCache.get(inst.id);
  }
  const target = inst.extra?.target ?? null;
  const modelCall = ctx.callByRow ? (ctx.callByRow.get(inst.row) || null) : ((ctx.model.calls || []).find((c) => c.row === inst.row) || null);
  let name = modelCall?.name || (target != null ? ctx.opts.symbolFor?.(target) : null) || inst.extra?.name || '';
  // A direct call whose target address has neither a symbol nor a model name must keep
  // that proven target explicit. Falling through to renderCall's operand fallback would
  // print the first argument as the callee and drop the only callee identity the IR
  // holds. Address-form naming matches this module's function-header fallback and the
  // legacy renderer (`sub_<HEX>`), and leaves genuinely indirect calls untouched.
  if (!name && target != null) name = `sub_${hex(target)}`;

  const isAArch64 = isAArch64Context(ctx.ir, ctx.opts);
  const explicitArgs = explicitCallArgByReg(inst, isAArch64);
  const values = [];
  for (let i = 0; i < 8; i++) {
    const reg = 'x' + i;
    values.push(explicitArgs.get(canonicalRegister(reg, isAArch64)) ?? reachingRegisterValue(ctx.ir, inst, reg, isAArch64));
  }
  const slotEv = currentCppVirtualSlot(ctx.opts, ctx.ir, inst, values[0]);

  if (slotEv && slotEv.exactTargetKnown && slotEv.exactTargetAddress != null) {
    const resolved = ctx.opts.symbolFor?.(slotEv.exactTargetAddress) || slotEv.exactTargetName || null;
    if (resolved) {
      name = resolved;
    }
  }
  const cursor = initialValueCursor(ctx), argumentTickets = [], extraArgTickets = [];
  // Capture each speculative candidate argument's global references in a scratch
  // ledger so unemitted GP registers (e.g. unknown-arity calls) never pollute
  // `ctx.renderedGlobalLedger` (REG-NAMED-GLOBAL-ADDRESS / U04 / U10).
  const argLedgers = [];
  const savedLedger = ctx.renderedGlobalLedger;
  const argText = values.map((v) => {
    const input = initialValueCursor(ctx);
    const scratch = savedLedger ? createRenderedGlobalLedger() : null;
    if (savedLedger) ctx.renderedGlobalLedger = scratch;
    let text = null;
    try {
      text = v ? renderValue(v, ctx) : null;
    } finally {
      if (savedLedger) ctx.renderedGlobalLedger = savedLedger;
    }
    argLedgers.push(scratch);
    argumentTickets.push(input ? input.list.slice(input.start) : []);
    return text;
  });
  const extraCallLedger = savedLedger ? createRenderedGlobalLedger() : null;
  let origin;
  let objc;
  let selector = modelCall?.selector || null;
  let receiverType = null;
  let logicalArgs = [];
  let sourceArgIndices = [];
  let resolvedArgs = null;
  let arityKnown = true;
  let variadicPrefixOnly = false;
  let rec;
  if (savedLedger) ctx.renderedGlobalLedger = extraCallLedger;
  try {
    // #10201 (decompile-engine-field.test.mjs): treating an imported
    // objc_msgSend$foo: as C after omitting X0/X1 prints only (3), losing
    // the receiver in [1 foo:3]. Use the same stub check as ABI publication.
    const stub = isObjcMsgSendStubName(name);
    origin = stub ? 'objc' : runtimeOriginForSymbol(name);
    objc = origin === 'objc';
    if (stub && !selector) selector = selectorFromSymbol(name);
    if (objc) {
      const selValue = values[1];
      const selAddr = selValue?.const ?? (selValue?.def?.op === OP.ADDR ? selValue.const : null);
      if (!selector && selAddr != null) selector = ctx.opts.selectorFor?.(selAddr) || ctx.runtime?.selectors?.byAddress?.get(selAddr.toString())?.[0]?.selector || null;
      receiverType = typeNameOf(ctx.types.values.get(values[0]?.id));
      if (receiverType === 'unknown' || receiverType === 'id' || receiverType === 'void *') receiverType = ctx.opts.receiverType || null;
    }

    if (objc) {
      const selectorArity = selector ? (selector.match(/:/g) || []).length : null;
      if (selectorArity == null) {
        arityKnown = false;
        sourceArgIndices = [0, 1].filter((i) => values[i]);
      } else {
        const indexes = Array.from({ length: selectorArity }, (_, i) => i + 2).filter((i) => i < 8);
        logicalArgs = indexes.map((i) => argText[i]).filter((x) => x != null);
        sourceArgIndices = [0, 1, ...indexes].filter((i) => values[i] && !(stub && i === 1));
      }
    } else {
      let override = null;
      try { override = ctx.opts.callPrototypeFor?.(target, name, inst) || null; } catch { override = null; }
      if (!override) override = inst.callPrototype ?? inst.extra?.callPrototype ?? null;
      const knownSig = knownCallSignature(name);
      let paramTypes = knownSig?.paramTypes;
      const knownProto = knownCallPrototype(name);
      const prepared = !knownProto && !knownSig && !override && !slotEv && !modelCall?.api?.args &&
        isAArch64 && target !== ctx.opts.addr ? preparedInputs(ctx, inst, target, values, argText) : null;
      if (prepared) {
        ctx.unknownOrdinaryCallArity = true;
        ctx.unknownCallArities++;
        if (prepared.fp) paramTypes = Array(prepared.arity).fill('float');
        else override = { arity:prepared.arity };
      }
      const hasFpSigParams = !override && isAArch64
        && Array.isArray(paramTypes)
        && paramTypes.some((t) => t === 'float' || t === 'double');
      if (hasFpSigParams) {
        resolvedArgs = [];
        let gpIdx = 0;
        let fpIdx = 0;
        for (const paramType of paramTypes) {
          if (paramType === 'float' || paramType === 'double') {
            const idx = fpIdx++;
            const reg = paramType === 'float' ? `s${idx}` : `d${idx}`;
            const val = idx < 8
              ? (explicitArgs.get(canonicalRegister(reg, true)) ?? reachingRegisterValue(ctx.ir, inst, reg, true))
              : null;
            const input = initialValueCursor(ctx);
            const text = val ? renderValue(val, ctx) : null;
            const tickets = input ? input.list.slice(input.start) : [];
            resolvedArgs.push({ reg, value: val || null, text: text ?? 'unknown', tickets });
          } else {
            const idx = gpIdx++;
            const reg = `x${idx}`;
            if (idx < 8) {
              resolvedArgs.push({
                reg,
                value: values[idx] || null,
                text: argText[idx] ?? 'unknown',
                tickets: argumentTickets[idx] || [],
              });
            } else {
              const val = explicitArgs.get(canonicalRegister(reg, true)) ?? reachingRegisterValue(ctx.ir, inst, reg, true);
              const input = initialValueCursor(ctx);
              const text = val ? renderValue(val, ctx) : null;
              const tickets = input ? input.list.slice(input.start) : [];
              resolvedArgs.push({ reg, value: val || null, text: text ?? 'unknown', tickets });
            }
          }
        }
        logicalArgs = resolvedArgs.map((a) => a.text);
        sourceArgIndices = [];
        arityKnown = true;
        variadicPrefixOnly = !!knownProto?.variadic;
      } else {
        let indexes = callArgumentIndices({ name, modelCall, override, defaultCallArgs: ctx.opts.defaultCallArgs });
        if (knownProto && !knownProto.variadic && Array.isArray(indexes) && indexes.length > knownProto.arity) {
          indexes = indexes.slice(0, knownProto.arity);
        }
        if (indexes == null) {
          if (slotEv) {
            if (slotEv.argumentCount != null) {
              logicalArgs = Array.from({ length: slotEv.argumentCount }, (_, i) => argText[i] ?? 'unknown');
              sourceArgIndices = Array.from({ length: slotEv.argumentCount }, (_, i) => i).filter((i) => values[i]);
              arityKnown = true;
            } else {
              // The virtual-dispatch proof establishes the receiver, not the full
              // callee prototype. Preserve receiver readability as a lower bound
              // but keep arity unknown so additional arguments are never erased.
              logicalArgs = values[0] ? [argText[0] || 'this'] : [];
              sourceArgIndices = values[0] ? [0] : [];
              arityKnown = false;
            }
          } else if (!override && target != null && ctx.opts?.addr != null && target === ctx.opts.addr && Array.isArray(ctx.types?.args)) {
            if (ctx.types.args.length === 0) {
              logicalArgs = [];
              sourceArgIndices = [];
              arityKnown = true;
            } else {
              resolvedArgs = [];
              for (let i = 0; i < ctx.types.args.length; i++) {
                const a = ctx.types.args[i];
                const reg = a?.reg ? String(a.reg) : `x${Number.isInteger(a?.index) ? a.index : i}`;
                const gpMatch = /^[xw]([0-7])$/i.exec(reg);
                if (gpMatch) {
                  const idx = Number(gpMatch[1]);
                  resolvedArgs.push({
                    reg,
                    value: values[idx] || null,
                    text: argText[idx] ?? 'unknown',
                    tickets: argumentTickets[idx] || [],
                  });
                } else {
                  const fpMatch = /^([sdvq])([0-7])$/i.exec(reg);
                  const canon = canonicalRegister(reg, isAArch64);
                  let val = explicitArgs.get(canon) ?? explicitArgs.get(reg) ?? reachingRegisterValue(ctx.ir, inst, reg, isAArch64);
                  if (!val && fpMatch) {
                    val = resolveFpCallArg(explicitArgs, ctx.ir, inst, Number(fpMatch[2]), fpMatch[1].toLowerCase() === 's');
                  }
                  const input = initialValueCursor(ctx);
                  const text = val ? renderValue(val, ctx) : null;
                  const tickets = input ? input.list.slice(input.start) : [];
                  resolvedArgs.push({ reg, value: val || null, text: text ?? 'unknown', tickets });
                }
              }
              logicalArgs = resolvedArgs.map((a) => a.text);
              sourceArgIndices = [];
              arityKnown = true;
            }
          } else {
            arityKnown = false;
          }
        } else {
          logicalArgs = indexes.map((i) => argText[i] ?? 'unknown');
          sourceArgIndices = indexes.filter((i) => values[i]);
          variadicPrefixOnly = !!knownProto?.variadic && !override;
          if (variadicPrefixOnly) {
            const normName = knownProto?.name || String(name || '').replace(/^_+/, '').replace(/@.*$/, '');
            const fmtArgIdx = PRINTF_FORMAT_ARG_INDEX.get(normName);
            if (fmtArgIdx != null && fmtArgIdx < argText.length) {
              const fmtStr = resolveConstantCString(values[fmtArgIdx], ctx) ?? decodeCStringLiteral(argText[fmtArgIdx]);
              const specs = fmtStr != null ? parsePrintfFormatSpecifiers(fmtStr) : null;
              if (specs) {
                let nextGp = indexes.length;
                let nextFp = 0;
                const recoveredArgs = [];
                const recoveredGpIndices = [];
                const recoveredFpTickets = [];
                // Isolate speculative variadic FP renders so aborted recovery never
                // leaks unused global accesses into extraCallLedger (B->A-4).
                const variadicFpLedger = savedLedger ? createRenderedGlobalLedger() : null;
                let allResolved = true;
                for (const kind of specs) {
                  if (kind === 'fp') {
                    if (!isAArch64 || nextFp >= 8) { allResolved = false; break; }
                    const fpVal = explicitArgs.get(`d${nextFp}`)
                      ?? explicitArgs.get(`v${nextFp}`)
                      ?? explicitArgs.get(`q${nextFp}`)
                      ?? explicitArgs.get(`s${nextFp}`)
                      ?? reachingRegisterValue(ctx.ir, inst, `d${nextFp}`, isAArch64)
                      ?? reachingRegisterValue(ctx.ir, inst, `v${nextFp}`, isAArch64)
                      ?? reachingRegisterValue(ctx.ir, inst, `s${nextFp}`, isAArch64);
                    if (!fpVal) { allResolved = false; break; }
                    const fpInput = initialValueCursor(ctx);
                    if (variadicFpLedger) ctx.renderedGlobalLedger = variadicFpLedger;
                    try {
                      recoveredArgs.push(renderValue(fpVal, ctx));
                    } finally {
                      if (savedLedger) ctx.renderedGlobalLedger = extraCallLedger;
                    }
                    if (fpInput) recoveredFpTickets.push(...fpInput.list.slice(fpInput.start));
                    nextFp++;
                  } else {
                    if (nextGp >= 8 || !values[nextGp] || argText[nextGp] == null) { allResolved = false; break; }
                    recoveredArgs.push(argText[nextGp]);
                    recoveredGpIndices.push(nextGp);
                    nextGp++;
                  }
                }
                if (allResolved) {
                  logicalArgs = [...logicalArgs, ...recoveredArgs];
                  sourceArgIndices = [...sourceArgIndices, ...recoveredGpIndices];
                  if (recoveredFpTickets.length) extraArgTickets.push(...recoveredFpTickets);
                  if (variadicFpLedger) mergeRenderedGlobalLedger(extraCallLedger, variadicFpLedger);
                  variadicPrefixOnly = false;
                }
              }
            }
          }
        }
      }
    }

    if (!objc && !arityKnown) ctx.unknownCallArities++;
    const objcCMode = ctx.opts?.objcSyntax === 'c';
    const info = {
      name, target, runtime: origin, args: logicalArgs, arityKnown, variadicPrefixOnly, sourceArgIndices, resolvedArgs,
      receiver: ctx.objcReceivers?.get(inst) || argText[0] || (ctx.forwardedReceiver === inst ? ctx.opts.notes?.varName?.(ctx.opts.addr, 'a0') || 'a1' : 'receiver'),
      receiverType, selector,
      callee: objcMessageCallee(name),
      ...(objcCMode ? { style: 'c' } : {}),
      stubAddress: target, callingConvention: ctx.opts.swiftCallingConventionFor?.(target, name) || null,
      kind: ctx.opts.swiftDispatchFor?.(inst)?.kind || (inst.extra?.indirect ? 'indirect' : 'direct'),
      virtualSlot: slotEv,
      ...(ctx.opts.swiftDispatchFor?.(inst) || {}),
    };
    const resolved = resolveAppleCall(ctx.runtime, info);
    rec = { ...info, resolved };
  } finally {
    if (savedLedger) ctx.renderedGlobalLedger = savedLedger;
  }
  if (savedLedger) {
    const emittedCallLedger = createRenderedGlobalLedger();
    if (Array.isArray(resolvedArgs)) {
      for (const a of resolvedArgs) {
        const gpM = /^[xw]([0-7])$/i.exec(String(a?.reg || ''));
        if (gpM) mergeRenderedGlobalLedger(emittedCallLedger, argLedgers[Number(gpM[1])]);
      }
    } else {
      const mergedIdx = new Set(sourceArgIndices);
      if (objc && values[0]) mergedIdx.add(0);
      for (const idx of mergedIdx) mergeRenderedGlobalLedger(emittedCallLedger, argLedgers[idx]);
    }
    mergeRenderedGlobalLedger(emittedCallLedger, extraCallLedger);
    ctx.callGlobalCache?.set?.(inst.id, emittedCallLedger);
    mergeRenderedGlobalLedger(savedLedger, emittedCallLedger);
  }
  ctx.callCache.set(inst.id, rec);
  const trace = initialValueTraces.get(ctx);
  if (trace) {
    const selected = Array.isArray(resolvedArgs)
      ? resolvedArgs.flatMap((a) => a.tickets || [])
      : [...sourceArgIndices.flatMap(index => argumentTickets[index]), ...extraArgTickets];
    if (selected.length) trace.calls.set(inst.id, Object.freeze(selected));
    selectInitialValueTickets(cursor, selected);
  }
  return rec;
}

function sanitizeSwiftDollarTokens(text) {
  const s = String(text || '');
  if (!s.includes('$')) return s;
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (s[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (s[j] === quote) { j++; break; }
        j++;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && i + 1 < n && s[i + 1] === '/') {
      let j = i + 2;
      while (j < n && s[j] !== '\n') j++;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && i + 1 < n && s[i + 1] === '*') {
      let j = i + 2;
      while (j + 1 < n && !(s[j] === '*' && s[j + 1] === '/')) j++;
      j = j + 1 < n ? j + 2 : n;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
      const tok = s.slice(i, j);
      if (tok.includes('$')) {
        let sanitized = tok.replace(/\$/g, '_');
        if (!sanitized || /^[0-9]/.test(sanitized)) sanitized = `swift_${sanitized}`;
        out += sanitized;
      } else {
        out += tok;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function renderCall(inst, ctx) {
  const c = callRecord(inst, ctx);
  if (c.resolved.runtime === 'objc' && c.resolved.message) {
    if (ctx.opts?.objcSyntax === 'c' && /^\[/.test(c.resolved.message.text || '')) {
      const callee = c.callee || 'objc_msgSend';
      const stripAt = (v) => String(v).replace(/^@(?=")/, '');
      const cArgs = [stripAt(c.receiver), JSON.stringify(c.selector), ...(c.args || []).map(stripAt)];
      return `${callee}(${cArgs.join(', ')})`;
    }
    return c.resolved.message.text;
  }
  // Guard ID: lane2-wo1-kf-002 — C mode (objcSyntax === 'c') must emit a valid
  // sanitized C identifier (e.g. _s4Test3fooSiyF("$100")), not demangled Swift
  // display syntax like `Test.foo() -> Int("$100")`.
  if (c.resolved.runtime === 'swift' && c.resolved.text && ctx.opts?.objcSyntax !== 'c') {
    return sanitizeSwiftDollarTokens(c.resolved.text);
  }
  const name = c.name ? safeIdent(c.name, 'unknown_call') : null;
  if (name) {
    const args = !c.arityKnown
      ? (c.virtualSlot && c.receiver ? `${c.receiver} /* , additional arguments unknown */` : '/* arguments unknown */')
      : c.args.join(', ') + (c.variadicPrefixOnly ? (c.args.length ? ' /* , varargs unknown */' : '/* varargs unknown */') : '');
    return `${name}(${args})`;
  }
  const targetValue = valueOf(inst.args?.[0]);
  if (c.virtualSlot && c.virtualSlot.virtualSlotKnown) {
    const receiver = c.receiver || 'this';
    const args = c.arityKnown
      ? (c.args.length ? c.args.join(', ') : receiver)
      : `${receiver} /* , additional arguments unknown */`;
    return `(*(code **)(...))(${args})`;
  }
  return `unknown_call(${targetValue ? renderValue(targetValue, ctx) : '/* target unknown */'})`;
}

/** Reconstruct one SSA value as an expression with memoization and hard budgets. */
export function renderValue(value, ctx, flags = {}) {
  const trace = initialValueTraces.get(ctx);
  if (!trace) return renderValueText(value, ctx, flags);
  if (trace.remaining <= 0) {
    trace.reasons.add('initial-expression-history-budget');
    // Stop allocating tickets, not evaluating the original renderer. Removing
    // this private observer during the synchronous call also prevents a nested
    // unobserved value from overwriting its parent's selected form.
    initialValueTraces.delete(ctx);
    try { return renderValueText(value, ctx, flags); }
    finally { initialValueTraces.set(ctx, trace); }
  }
  trace.remaining--;
  const parent = trace.active, frame = { form:null, children:[], record:null };
  trace.active = frame;
  try {
    const text = renderValueText(value, ctx, flags);
    try {
      if (!trace.canonical || !frame.form) throw new Error('initial-expression-history-unavailable');
      const own = (object, key) => object == null ? undefined : Object.getOwnPropertyDescriptor(object, key)?.value;
      const definition = own(value, 'def');
      const source = sourceOf({ ir:own(definition, 'id'), address:own(definition, 'address'),
        row:own(definition, 'row'), ssaDef:own(value, 'id') });
      frame.record = Object.freeze({ rule:`render-initial-value-${frame.form}`, phase:'initial-expression-render',
        valueId:own(value, 'id') ?? null, before:'canonical:value', after:`initial-expression:${frame.form}`,
        evidence:Object.freeze({ kind:'observed-initial-expression-not-equivalence',
          detail:'actual initial string-render selection; invocation and canonical identities retained, not a new scalar, memory or ABI proof' }),
        originHistory:expressionOriginHistory({ source }, { source }),
      });
    } catch { trace.reasons.add('initial-expression-history-unavailable'); }
    Object.freeze(frame.children); Object.freeze(frame);
    (parent?.children || trace.roots).push(frame);
    return text;
  } finally { trace.active = parent; }
}

function renderValueText(value, ctx, flags) {
  if (!value) return initialValueForm(ctx, 'unknown', 'unknown');
  const marker = ctx.phiLowering?.withheldReason === 'opaque-control' && !ctx.phiVarNames?.has(value.id)
    ? opaquePhiPlaceholder(value) : null;
  if (marker) return initialValueForm(ctx, 'opaque-phi-value', marker + '(' + value.id + ')');
  const cxxRec = ctx.opts?.cxxEvidence?.receiver;
  if (ctx.materialNames?.has(value.id) && !flags.ignoreMaterial) {
    if (flags.asBase && isReceiverAlias(value, cxxRec, ctx)) return initialValueForm(ctx, 'cxx-this-receiver', 'this');
    return initialValueForm(ctx, 'materialized-reference', ctx.materialNames.get(value.id));
  }
  const key = `${value.id}:${flags.asBase ? 'b' : 'v'}${flags.suppressRodataString ? ':noStr' : ''}`;
  if (ctx.exprCache.has(key)) {
    const trace = initialValueTraces.get(ctx), cached = trace?.memo.get(key);
    if (trace?.active) {
      if (cached) trace.active.children.push(cached);
      else trace.reasons.add('initial-expression-memo-unavailable');
    }
    const cachedGlobals = ctx.exprGlobalCache?.get?.(key);
    if (cachedGlobals && ctx.renderedGlobalLedger) mergeRenderedGlobalLedger(ctx.renderedGlobalLedger, cachedGlobals);
    return initialValueForm(ctx, 'memo-reuse', ctx.exprCache.get(key));
  }
  const topLevel = ctx.exprActive.size === 0;
  if (ctx.exprActive.has(value.id) || ctx.exprNodes++ > MAX_EXPR_NODES) {
    ctx.exprFallbackHit = true;
    return initialValueForm(ctx, 'bounded-fallback', value.reg ? safeIdent(value.reg) : `v${value.id}`);
  }
  const prevFallbackHit = ctx.exprFallbackHit === true;
  ctx.exprFallbackHit = false;
  ctx.exprActive.add(value.id);
  const prevValueLedger = ctx.renderedGlobalLedger || null;
  const localValueLedger = prevValueLedger ? createRenderedGlobalLedger() : null;
  if (prevValueLedger) ctx.renderedGlobalLedger = localValueLedger;
  let out = null;
  let fallbackHit = false;
  try {
  if (flags.asBase && isReceiverAlias(value, cxxRec, ctx)) out = initialValueForm(ctx, 'cxx-this-receiver', 'this');
  if (!out && value.def?.extra?.scalarFpKnownBits && [32, 64].includes(value.bits) && typeof value.const === 'bigint') {
    const bits = value.bits;
    const n = floatOfNormalBits(value.const, bits);
    out = initialValueForm(ctx, 'scalar-fp-bitcopy-constant', n != null ? formatFloatConst(n, bits)
      : `__hex_u${bits}_to_f${bits}(${formatConst(value.const, bits, false)})`);
  }
  const floatConstVal = floatConstValueOf(value);
  if (!out && floatConstVal != null) {
    out = initialValueForm(ctx, 'precomputed-float', formatFloatConst(floatConstVal, value.bits ?? value.def?.bits ?? 64));
  }
  if (!out && value.const != null && value.def?.op !== OP.ADDR && !value.def?.extra?.scalarVectorView) {
    const resolvedAddr = !flags.suppressRodataString ? resolveAddressConstForValue(value, ctx) : null;
    if (resolvedAddr?.kind === 'string') {
      out = initialValueForm(ctx, 'precomputed-integer-or-literal', resolvedAddr.text);
    } else if (resolvedAddr?.kind === 'address') {
      out = initialValueForm(ctx, 'address', resolvedAddr.text);
    } else {
      out = initialValueForm(ctx, 'precomputed-integer-or-literal', formatConst(value.const, value.bits));
    }
  }
  if (!out && value.kind === VK.ARG) out = initialValueForm(ctx, 'argument', argName(value, ctx));
  const d = value.def;
  if (!out && d) {
    if (d.op === OP.CONST) {
      const constFloat = floatConstValueOf(value);
      const isFloatConst = constFloat != null;
      const resolvedAddr = (!isFloatConst && !flags.suppressRodataString) ? resolveAddressConstForValue(value, ctx) : null;
      if (resolvedAddr?.kind === 'string') out = initialValueForm(ctx, 'constant-definition', resolvedAddr.text);
      else if (resolvedAddr?.kind === 'address') out = initialValueForm(ctx, 'address', resolvedAddr.text);
      else out = initialValueForm(ctx, 'constant-definition', isFloatConst
        ? formatFloatConst(constFloat, value.bits ?? d.bits ?? 64)
        : formatConst(value.const ?? d.extra?.value ?? 0n, value.bits, value.signed ?? null));
    } else if (d.op === OP.MOV) {
      const operand = renderValue(valueOf(d.args?.[0]), ctx, flags.suppressRodataString ? { suppressRodataString: true } : {});
      // REG-FMOV-BITS (#10223): FMOV between Wn/Xn and Sn/Dn keeps the bits. Printing
      // only the operand turned `(x | 0x3f800000) - 1.0f` into an integer conversion.
      const [from, to] = d.extra?.scalarFpBitcopy === 'toFloat' ? ['u', 'f'] : ['f', 'u'];
      const bitcopy = d.extra?.scalarFpBitcopy && [32, 64].includes(d.bits);
      out = initialValueForm(ctx, 'mov-operand', bitcopy ? `__hex_${from}${d.bits}_to_${to}${d.bits}(${operand})` : operand);
    }
    else if (d.op === OP.BIN) {
      let foldedText = null;
      if ((d.sub === 'add' || d.sub === 'sub') && isAddressDerivedValue(value)) {
        const foldedAddr = foldedAddressOfBin(d);
        if (foldedAddr != null) {
          const literal = !flags.suppressRodataString ? stringLiteralAt(foldedAddr, ctx) : null;
          if (literal) foldedText = literal;
          else if (foldedAddr !== 0n) foldedText = formatAddressOrGlobal(foldedAddr, ctx);
        }
      }
      out = foldedText
        ? initialValueForm(ctx, 'address', foldedText)
        : initialValueForm(ctx, 'binary', binText(d, ctx));
    }
    else if (d.op === OP.UN) out = initialValueForm(ctx, 'unary', unaryText(d, ctx));
    else if (d.op === OP.MAC) {
      const a = renderValue(valueOf(d.args?.[0]), ctx), b0 = renderValue(valueOf(d.args?.[1]), ctx), c0 = renderValue(valueOf(d.args?.[2]), ctx);
      const widen=d.extra?.widen;
      const b=widen==='signed'?`(int64_t)(int32_t)${paren(b0)}`:widen==='unsigned'?`(uint64_t)(uint32_t)${paren(b0)}`:b0;
      const c=widen==='signed'?`(int64_t)(int32_t)${paren(c0)}`:widen==='unsigned'?`(uint64_t)(uint32_t)${paren(c0)}`:c0;
      out = initialValueForm(ctx, 'multiply-accumulate', d.sub === 'msub' ? `${paren(a)} - ${paren(b)} * ${paren(c)}` : `${paren(a)} + ${paren(b)} * ${paren(c)}`);
    } else if (d.op === OP.BFX) {
      const a = renderValue(valueOf(d.args?.[0]), ctx), l=d.extra?.lsb ?? 0, w=d.extra?.width ?? 0;
      if (d.extra?.toward === 'left') out = initialValueForm(ctx, 'bitfield-insert-zero', `${d.extra?.signed?'__arm64_sbfiz':'__arm64_ubfiz'}(${a}, ${l}, ${w})`);
      else out = initialValueForm(ctx, 'bit-extract', `${d.extra?.signed?'__arm64_sbfx':'bit_extract'}(${a}, ${l}, ${w})`);
    } else if (d.op === OP.BFI) {
      const a = renderValue(valueOf(d.args?.[0]), ctx), b = renderValue(valueOf(d.args?.[1]), ctx), l=d.extra?.lsb ?? 0, w=d.extra?.width ?? 0;
      if (d.extra?.compatSource === 'vector-bits' && l === 0 && w === 8 && value.bits === 128) {
        out = initialValueForm(ctx, 'bit-insert', `(${paren(a)} & ~(uint128)255) | (${paren(b)} & 255)`);
      } else out = initialValueForm(ctx, 'bit-insert', d.extra?.bitfieldKind === 'bfxil' ? `bit_insert(${a}, bit_extract(${b}, ${l}, ${w}), 0, ${w})` : `bit_insert(${a}, ${b}, ${l}, ${w})`);
    } else if (d.op === OP.LOAD) {
      if (isCanonicalExactMemoryForwarding(d.memoryForwarding,
        canonicalMemoryForwardingContextForLoad(d.memoryForwarding, d,
          d.memoryForwardingContext ?? d.extra?.memoryForwardingContext))
          && !flags.noMemoryFold && d.memoryForwarding.value != null) {
        out = initialValueForm(ctx, 'canonical-load-constant', formatConst(d.memoryForwarding.value, value.bits, value.signed ?? null));
      }
      if (!out) {
        let locText = renderMemoryLocation(d.loc, d, ctx);
        // REG-NAMED-GLOBAL-STORAGE / A-NEW-2: when a named global is widened
        // for mixed-width accesses (e.g. `extern uint64 g_counter`), a narrower
        // load (`ldr w10`) must truncate to its access width rather than reading
        // all 64 bits. Truncating in value space preserves strict aliasing.
        if (d.loc?.kind === MK.GLOBAL && ctx.mixedWidthNamedGlobals?.has?.(locText)) {
          const declaredSz = ctx.mixedWidthNamedGlobals.get(locText) || 8;
          const loadSz = Number(d.loc?.size ?? d.size ?? 0);
          if (loadSz > 0 && loadSz < declaredSz) {
            const signed = d.signed === true;
            const narrowTy = signed
              ? ({ 1: 'int8', 2: 'int16', 4: 'int32', 8: 'int64' })[loadSz]
              : ({ 1: 'uint8', 2: 'uint16', 4: 'uint32', 8: 'uint64' })[loadSz];
            if (narrowTy) {
              const dstBits = Number(value.bits || 0);
              locText = dstBits > loadSz * 8
                ? `(${signed ? 'int64' : 'uint64'})(${narrowTy})${locText}`
                : `(${narrowTy})${locText}`;
            }
          }
        }
        out = initialValueForm(ctx, 'memory-load', locText);
      }
    } else if (d.op === OP.SEL) {
      out = selectAsMinMax(d, ctx);
      if (!out) {
        const tVal = valueOf(d.args?.[0]), fVal = valueOf(d.args?.[1]);
        const renderSelArm = (armVal, siblingIsAddr = false) => {
          if (armVal && !(ctx.materialNames?.has(armVal.id))) {
            const resolved = resolveAddressConstForValue(armVal, ctx, {
              allowAnyAddressRef: true,
              forceAddress: siblingIsAddr,
            });
            if (resolved) return resolved.text;
          }
          return renderValue(armVal, ctx);
        };
        let t = renderSelArm(tVal, false);
        let f = renderSelArm(fVal, false);
        const looksAddrOrStr = (s) => typeof s === 'string' && (s.startsWith('"') || s.startsWith('&global_'));
        if (looksAddrOrStr(t) && !looksAddrOrStr(f)) f = renderSelArm(fVal, true);
        else if (looksAddrOrStr(f) && !looksAddrOrStr(t)) t = renderSelArm(tVal, true);
        const negArm = (s) => (s.startsWith('-') ? `-(${s})` : `-${paren(s)}`);
        if (d.sub === 'inc') f = `(${paren(f)} + 1)`;
        else if (d.sub === 'inv') f = `~${paren(f)}`;
        else if (d.sub === 'neg') f = negArm(f);
        else if (d.sub === 'cinc') { f = t; t = `(${paren(t)} + 1)`; }
        else if (d.sub === 'cinv') { f = t; t = `~${paren(t)}`; }
        else if (d.sub === 'cneg') { f = t; t = negArm(t); }
        const cond = renderCmp(cmpFromFlags(valueOf(d.args?.[2])), d.cond, ctx);
        out = initialValueForm(ctx, 'select-conditional', `(${cond} ? ${t} : ${f})`);
      }
    } else if (d.op === OP.ADDR) {
      const addr = value.const ?? d.extra?.value ?? d.extra?.target;
      const literal = flags.suppressRodataString ? null : (stringLiteralForValue(value, ctx) || stringLiteralAt(addr, ctx));
      let addressText = 'address_unknown';
      if (!literal && addr != null) {
        const addrKey = BigInt(addr);
        const forceUnnamedAddr = ctx.forceUnnamedGlobals?.has?.(addrKey) === true;
        // Callback count and argument form are pinned by
        // tests/phase8/provenance/initial-expression-render-matrix.test.mjs.
        const rawSym = forceUnnamedAddr ? null : ctx.opts.symbolFor?.(addr);
        const rawSafe = renderableSymbolName(rawSym, addrKey, ctx.opts) ? safeIdent(ctx.opts.symbolFor(addr), '') : '';
        const isFnAddr = Boolean(rawSafe) && isFunctionAddressTarget(addrKey, ctx.opts, rawSafe);
        const safe = isFnAddr
          ? (isDisallowedFunctionAddressSymbol(rawSafe, ctx) ? '' : rawSafe)
          : (isDisallowedGlobalSymbol(rawSafe, ctx) ? '' : rawSafe);
        addressText = safe || `&global_${hex(addr)}`;
        // REG-NAMED-GLOBAL-ADDRESS / N5: record function vs data address separately.
        if (safe) {
          if (isFnAddr) recordRenderedFunctionAddress(ctx.renderedGlobalLedger, safe, addr);
          else recordRenderedGlobalAddress(ctx.renderedGlobalLedger, safe, addr);
        }
      }
      out = initialValueForm(ctx, 'address', literal || addressText);
    } else if (d.op === OP.CALL) {
      const canonical = d.dst || ctx.callResultByInst?.get(d) || null;
      if (ctx.opts?.phase8Optimize !== true && value !== canonical && !isSameCallReturnFamily(value.reg, canonical?.reg)) {
        if (isCallClobberedValue(value)) {
          out = initialValueForm(ctx, 'call-clobber', '0');
        } else {
          out = initialValueForm(ctx, 'register-fallback', value.reg ? safeIdent(value.reg) : `v${value.id}`);
        }
      } else {
        out = initialValueForm(ctx, 'call', renderCall(d, ctx));
      }
    }
    else if (d.op === OP.PHI) {
      if (ctx.phiVarNames?.has(value.id) && !flags.ignorePhiVar) {
        out = initialValueForm(ctx, 'phi-variable', ctx.phiVarNames.get(value.id));
      } else {
        const nonSelf = (d.incoming || []).filter((x) => x?.value && x.value.id !== value.id);
        const sourceList = nonSelf.length ? nonSelf : (d.incoming || []);
        const parts = sourceList.map((x) => renderValue(x.value, ctx)).filter(Boolean);
        const uniq = [...new Set(parts)];
        if (uniq.length === 1) out = initialValueForm(ctx, 'phi-deduplication', uniq[0]);
        else out = initialValueForm(ctx, 'phi-multiple', `phi(${uniq.join(', ')})`);
      }
    }
  }
  if (!out) out = initialValueForm(ctx, 'register-fallback', value.reg ? safeIdent(value.reg) : `v${value.id}`);
  } finally {
    if (prevValueLedger) {
      ctx.renderedGlobalLedger = prevValueLedger;
      mergeRenderedGlobalLedger(prevValueLedger, localValueLedger);
    }
    fallbackHit = ctx.exprFallbackHit === true;
    ctx.exprFallbackHit = topLevel ? false : Boolean(prevFallbackHit || fallbackHit);
    ctx.exprActive.delete(value.id);
    if (topLevel) ctx.exprNodes = 0;
  }
  if (!fallbackHit) {
    ctx.exprCache.set(key, out);
    if (localValueLedger) ctx.exprGlobalCache?.set?.(key, localValueLedger);
    const trace = initialValueTraces.get(ctx);
    if (trace?.active) trace.memo.set(key, trace.active);
  }
  return out;
}

function targetBlock(ir, cbr, rowOfAddress) {
  // Prefer the taken-edge block the semantic projection already proved. The
  // v2->v1 projection resolves conditional-branch targets from Semantic IR
  // control targets, so the block index is direct evidence and needs no
  // address round-trip. Callers that build IR from a linear listing (the legacy
  // js/ir.js facade) have no such evidence and still resolve by address.
  const provenBlock = cbr?.extra?.targetBlock;
  if (Number.isInteger(provenBlock) && ir.blocks?.[provenBlock] != null) return provenBlock;
  const addr = cbr?.extra?.target;
  if (addr == null) return null;
  const row = rowOfAddress?.(addr);
  if (row == null) return null;
  return ir.blocks.find((b) => row >= b.startRow && row <= b.endRow)?.index ?? null;
}

function branchSucc(ir, block, term, ctx) {
  const succ = block.succ || [];
  if (term?.op !== OP.CBR || succ.length < 2) return { yes: succ[0] ?? null, no: succ[1] ?? null, exact: term?.op !== OP.CBR };
  const yes = targetBlock(ir, term, ctx.opts.rowOfAddress);
  if (yes == null || !succ.includes(yes)) return { yes: null, no: null, exact: false };
  return { yes, no: succ.find((x) => x !== yes) ?? null, exact: true };
}

function blockTerm(block) {
  const xs = block.insts || [];
  for (let i = xs.length - 1; i >= 0; i--) if ([OP.CBR, OP.BR, OP.RET].includes(xs[i].op)) return xs[i];
  return null;
}

// A canonical unknown control effect with no CFG successor is still a proven
// control-flow sink: execution does not fall through to another basic block,
// even though the exact destination/behavior is unavailable.  Keep this
// architecture-neutral by consuming only the published unknown category, never
// instruction text or decoder mnemonics.
function opaqueTerminalControlBlock(block, ctx) {
  if (!block || blockTerm(block) != null) return false;
  const insts = block.insts || [];
  const last = insts.at(-1);
  if (!last || last.op !== OP.UNKNOWN) return false;
  const reason = last.extra?.reason ?? last.reason ?? null;
  if (reason !== 'unresolved-indirect-control-flow') return false;
  const categories = last.extra?.unknownCategories ?? last.unknownCategories ?? [];
  if (!Array.isArray(categories) || !categories.includes('control')) return false;

  const succ = block.succ || [];
  if (succ.length === 0) return true;
  if (succ.length !== 1) return false;

  // Canonical Semantic IR represents an unresolved indirect transfer with a
  // typed unknown-control node followed by one synthetic empty successor.  The
  // successor is not executable fallthrough: it is a placeholder for the
  // unknown destination.  Accept that shape only when the placeholder is an
  // empty sink with this block as its sole predecessor.
  const sink = ctx?.ir?.blocks?.[succ[0]];
  if (!sink || (sink.insts || []).length !== 0 || (sink.phis || []).length !== 0
      || (sink.succ || []).length !== 0) return false;
  const predecessors = ctx?.graph?.predecessors?.[sink.index] ?? sink.pred ?? [];
  return predecessors.length === 1 && predecessors[0] === block.index;
}

function terminalProofExit(block, ctx) {
  const term = blockTerm(block), succ = block?.succ || [];
  if (term?.op === OP.RET && succ.length === 0) return 'return';
  if (opaqueTerminalControlBlock(block, ctx)) return 'opaque-control';
  return null;
}

function provenBranchPredicate(inst) {
  if (inst?.op !== OP.CBR) return false;
  const kind = inst.extra?.kind || inst.sub || '';
  if (kind === 'cbz' || kind === 'cbnz' || kind === 'tbz' || kind === 'tbnz') {
    return valueOf(inst.args?.[0]) != null;
  }
  const cond = inst.cond || inst.extra?.cond || null;
  return isNZCVCondition(cond) && cmpFromFlags(valueOf(inst.args?.[inst.args.length - 1])) != null;
}

// This does not discover a loop.  It only checks whether the canonical
// natural-loop record already attached to ctx.graph can safely be reached as
// the continuation of a terminal conditional arm.  In particular, a source
// `if (c) return; <loop>` is allowed to expose the already-proven loop, while
// a side entry, an early exit, or a nested owner remains faithful CFG output.
//
// The initial renderer owns loop construction, so keep this proof local to the
// one new control-flow composition rather than deriving a second loop view.
function provenNaturalLoopContinuation(outerHeader, continuation, ctx, state, allowed = null) {
  if (state.activeLoop != null || continuation == null) return null;
  const graph = ctx.graph;
  const blocks = ctx.ir.blocks || [];
  const continuationBlock = blocks[continuation];
  if (graph.loopAnalysis?.complete !== true || !continuationBlock
      || !provenBranchPredicate(blockTerm(blocks[outerHeader]))) return null;

  let loop = graph.loopByHeader?.get(continuation) ?? null;
  let loopHeader = continuation;
  let preheader = null;
  if (!loop) {
    const targets = continuationBlock.succ || [];
    if (targets.length !== 1) return null;
    loopHeader = targets[0];
    loop = graph.loopByHeader?.get(loopHeader) ?? null;
    preheader = continuation;
  }
  if (!loop || loop.header !== loopHeader || !loop.nodes?.has?.(loopHeader) || !loop.latches?.has?.(loopHeader)) return null;

  const nodes = loop.nodes;
  const latches = [...loop.latches];
  const exits = [...(loop.exits || [])];
  const loopHeaderBlock = blocks[loopHeader];
  const term = blockTerm(loopHeaderBlock);
  if (!loopHeaderBlock || latches.length !== 1 || latches[0] !== loopHeader
      || exits.length !== 1 || term?.op !== OP.CBR || !provenBranchPredicate(term)
      || (loopHeaderBlock.succ || []).length !== 2) return null;

  // This lane handles the canonical self-latch form only.  Normal and nested
  // natural loops continue through the established loop renderer; accepting a
  // second owner here would risk moving a child exit onto the parent loop.
  if (nodes.size !== 1 || nodes.has(continuation) && continuation !== loopHeader) return null;
  if (preheader != null) {
    const predecessors = graph.predecessors?.[preheader] || [];
    if (predecessors.length !== 1 || predecessors[0] !== outerHeader) return null;
  }

  const exit = exits[0];
  const internalSuccessors = (loopHeaderBlock.succ || []).filter((target) => nodes.has(target));
  const outsideSuccessors = (loopHeaderBlock.succ || []).filter((target) => !nodes.has(target));
  if (internalSuccessors.length !== 1 || internalSuccessors[0] !== loopHeader
      || outsideSuccessors.length !== 1 || outsideSuccessors[0] !== exit) return null;

  // Header dominance/back-edge membership are already canonical graph facts,
  // but bind this transformation to those exact facts instead of treating a
  // self branch as sufficient proof by itself.
  if (graph.dominators?.[loopHeader]?.has?.(loopHeader) !== true
      || !graph.backEdges?.some?.((edge) => edge.from === loopHeader && edge.to === loopHeader)) return null;

  // A loop has one source entry here: the direct continuation path.  A branch
  // to any non-header member, or an extra header predecessor, would make the
  // source placement below hide an independent entry.
  const headerPredecessors = graph.predecessors?.[loopHeader] || [];
  const outsidePredecessors = headerPredecessors.filter((predecessor) => !nodes.has(predecessor));
  const expectedEntry = preheader ?? outerHeader;
  if (outsidePredecessors.length !== 1 || outsidePredecessors[0] !== expectedEntry) return null;
  for (const node of nodes) {
    for (const predecessor of graph.predecessors?.[node] || []) {
      if (!nodes.has(predecessor) && node !== loopHeader) return null;
    }
  }

  // Do not compose through a child/parent ownership boundary.  This is an
  // ownership check over the existing loop set, not a new loop detector.
  for (const candidate of graph.loops || []) {
    if (candidate === loop || !candidate?.nodes || candidate.nodes.size <= nodes.size) continue;
    if ([...nodes].every((node) => candidate.nodes.has(node))) return null;
  }

  // A header store/call/unknown would be emitted outside the while by the
  // established renderer.  Refuse it here rather than moving or duplicating a
  // side effect.  Loads are also rejected because this proof does not establish
  // their fault/volatile behaviour independently of the source header.
  if ((loopHeaderBlock.insts || []).some((inst) => [OP.STORE, OP.CALL, OP.LOAD, OP.UNKNOWN].includes(inst.op))) return null;

  // The renderer expresses a self-latch by re-evaluating the header condition.
  // Every phi must therefore have exactly the proven external entry and the
  // canonical self back-edge; an unaccounted incoming edge is rejected.
  for (const phi of loopHeaderBlock.phis || []) {
    const incoming = phi?.incoming || [];
    if (incoming.length !== 2) return null;
    const outside = incoming.filter((edge) => !nodes.has(edge.from));
    const inside = incoming.filter((edge) => nodes.has(edge.from));
    if (outside.length !== 1 || outside[0].from !== expectedEntry
        || inside.length !== 1 || inside[0].from !== loopHeader) return null;
  }

  if ([...nodes].some((node) => state.visited.has(node))) return null;
  if (allowed && (![...nodes, exit].every((node) => allowed.has(node)))) return null;

  const budget = state.terminalProofBudget;
  const proofCost = 8 + (loopHeaderBlock.phis || []).length * 2;
  if (!budget || budget.remaining < proofCost) return null;
  budget.remaining -= proofCost;
  return { loop, header:loopHeader, exit, preheader };
}

// Some reducible conditionals do not have a concrete post-dominator because
// one nested path returns before a shared continuation/cleanup is reached.  If
// one direct successor can be used as that continuation, prove that the other
// arm is a closed acyclic region whose only exits are either the continuation
// or explicit returns.  This recovers source-level early-exit shapes without
// pretending the continuation post-dominates the header.
function earlyExitConditionalContinuation(header, yes, no, ctx, state, stop = null, allowed = null) {
  if (yes == null || no == null || yes === no) return null;
  const reachable = ctx.graph.reachable || new Set();
  const predecessors = ctx.graph.predecessors || [];
  const proofBudget = state.terminalProofBudget;
  if (!proofBudget || proofBudget.remaining <= 0) return null;

  const candidates = [
    { bodyStart:yes, continuation:no, invert:false },
    { bodyStart:no, continuation:yes, invert:true },
  ];
  for (const candidate of candidates) {
    const { bodyStart, continuation } = candidate;
    if (continuation === header || state.visited.has(continuation)) continue;
    if (allowed && (!allowed.has(bodyStart) || !allowed.has(continuation))) continue;

    const done = new Set(), active = new Set();
    let work = 0, reachedContinuation = false, sawTerminalExit = false, failed = false;
    function visit(bi) {
      if (bi === continuation) { reachedContinuation = true; return true; }
      if (++work > MAX_BLOCKS || proofBudget.remaining-- <= 0 || bi === header || state.visited.has(bi)) return false;
      if (allowed && !allowed.has(bi)) return false;
      if (active.has(bi)) return false;
      if (done.has(bi)) return true;
      const block = ctx.ir.blocks[bi];
      if (!block) return false;
      active.add(bi);
      const term = blockTerm(block), succ = block.succ || [], terminalExit = terminalProofExit(block, ctx);
      if (terminalExit) {
        sawTerminalExit = true;
      } else {
        if (term?.op === OP.BR && succ.length !== 1) failed = true;
        else if (term?.op === OP.CBR && succ.length !== 2) failed = true;
        else if (!term && succ.length !== 1) failed = true;
        else if (term && ![OP.BR, OP.CBR].includes(term.op)) failed = true;
        else if (!succ.length) failed = true;
        if (!failed) for (const next of succ) if (!visit(next)) { failed = true; break; }
      }
      active.delete(bi);
      if (failed) return false;
      done.add(bi); return true;
    }
    if (!visit(bodyStart) || !sawTerminalExit) continue;
    // Mixed exit-to-continuation + return is the shared-cleanup case.  When
    // structuring inside an already bounded region, a purely terminal arm is
    // also safe if the sibling successor is itself proven to reach that bound.
    const continuationReachesStop = stop != null && (continuation === stop
      || ctx.graph.postDominators?.[continuation]?.has?.(stop) === true);
    const loopContinuation = !reachedContinuation && !continuationReachesStop
      ? provenNaturalLoopContinuation(header, continuation, ctx, state, allowed) : null;
    if (!reachedContinuation && !continuationReachesStop && !loopContinuation) continue;

    let closed = true;
    for (const bi of done) {
      for (const pred of predecessors[bi] || []) {
        if (!reachable.has(pred) || done.has(pred)) continue;
        if (bi === bodyStart && pred === header) continue;
        closed = false; break;
      }
      if (!closed) break;
    }
    if (!closed) continue;
    return { ...candidate, bodyBlocks:done, loopContinuation, bodyReachesContinuation: reachedContinuation };
  }
  return null;
}

// A conditional can have a real shared continuation without that continuation
// post-dominating the header: an early-return path may bypass it.  Find the
// nearest common reachable continuation and prove each pre-continuation arm is
// closed and acyclic, with every path ending either at that continuation or an
// explicit return.  This is deliberately narrower than general region
// structuring and rejects side entries, cycles, and ambiguous shared prefixes.
function sharedEarlyExitContinuation(header, yes, no, ctx, state, allowed = null) {
  if (yes == null || no == null || yes === no) return null;
  const reachable = ctx.graph.reachable || new Set();
  const predecessors = ctx.graph.predecessors || [];
  const dominators = ctx.graph.dominators || [];
  const proofBudget = state.terminalProofBudget;
  if (!proofBudget || proofBudget.remaining <= 0) return null;

  function distances(start) {
    const dist = new Map([[start, 0]]), queue = [start];
    for (let qi = 0; qi < queue.length; qi++) {
      const bi = queue[qi];
      if (proofBudget.remaining-- <= 0) return null;
      if (bi === header || state.visited.has(bi) || (allowed && !allowed.has(bi))) continue;
      const block = ctx.ir.blocks[bi];
      if (!block || blockTerm(block)?.op === OP.RET) continue;
      for (const next of block.succ || []) {
        if (next === header || state.visited.has(next) || (allowed && !allowed.has(next))) continue;
        if (!dist.has(next)) { dist.set(next, dist.get(bi) + 1); queue.push(next); }
      }
    }
    return dist;
  }

  const yesDist = distances(yes), noDist = distances(no);
  if (!yesDist || !noDist) return null;
  const candidates = [...yesDist.keys()].filter((bi) => noDist.has(bi)
    && bi !== header && !state.visited.has(bi)
    && (!allowed || allowed.has(bi))
    && dominators[bi]?.has?.(header) === true)
    .sort((a, b) => Math.max(yesDist.get(a), noDist.get(a)) - Math.max(yesDist.get(b), noDist.get(b))
      || yesDist.get(a) + noDist.get(a) - yesDist.get(b) - noDist.get(b)
      || (ctx.ir.blocks[a]?.startRow ?? a) - (ctx.ir.blocks[b]?.startRow ?? b));

  function proveArm(start, continuation) {
    const done = new Set(), active = new Set();
    let reachedContinuation = false, sawTerminalExit = false;
    function visit(bi) {
      if (bi === continuation) { reachedContinuation = true; return true; }
      if (proofBudget.remaining-- <= 0 || bi === header || state.visited.has(bi)) return false;
      if (allowed && !allowed.has(bi)) return false;
      if (active.has(bi)) return false;
      if (done.has(bi)) return true;
      if (dominators[bi]?.has?.(header) !== true) return false;
      const block = ctx.ir.blocks[bi];
      if (!block) return false;
      active.add(bi);
      const term = blockTerm(block), succ = block.succ || [], terminalExit = terminalProofExit(block, ctx);
      if (terminalExit) {
        sawTerminalExit = true;
      } else {
        if (term?.op === OP.BR && succ.length !== 1) return false;
        if (term?.op === OP.CBR && succ.length !== 2) return false;
        if (!term && succ.length !== 1) return false;
        if (term && ![OP.BR, OP.CBR].includes(term.op)) return false;
        if (!succ.length) return false;
        for (const next of succ) if (!visit(next)) return false;
      }
      active.delete(bi); done.add(bi); return true;
    }
    return visit(start) && reachedContinuation ? { blocks:done, sawTerminalExit } : null;
  }

  for (const continuation of candidates.slice(0, 32)) {
    const yesArm = proveArm(yes, continuation), noArm = proveArm(no, continuation);
    if (!yesArm || !noArm || (!yesArm.sawTerminalExit && !noArm.sawTerminalExit)) continue;
    let overlap = false;
    for (const bi of yesArm.blocks) if (noArm.blocks.has(bi)) { overlap = true; break; }
    if (overlap) continue;

    const body = new Set([...yesArm.blocks, ...noArm.blocks]);
    let closed = true;
    for (const [entry, nodes] of [[yes, yesArm.blocks], [no, noArm.blocks]]) {
      for (const bi of nodes) {
        for (const pred of predecessors[bi] || []) {
          if (!reachable.has(pred) || nodes.has(pred)) continue;
          if (bi === entry && pred === header) continue;
          closed = false; break;
        }
        if (!closed) break;
      }
      if (!closed) break;
    }
    if (!closed) continue;
    // The continuation itself must not have a reachable side entry outside
    // the two proven arms; otherwise moving it after the if/else hides a real
    // control-flow entry.
    for (const pred of predecessors[continuation] || []) {
      if (!reachable.has(pred) || body.has(pred)) continue;
      if (pred === header && (continuation === yes || continuation === no)) continue;
      closed = false; break;
    }
    if (!closed) continue;
    return { continuation, yesBlocks:yesArm.blocks, noBlocks:noArm.blocks };
  }
  return null;
}

// A conditional whose arms never reconverge has no concrete post-dominator,
// but it can still be represented as a source-level if/else when both arms are
// closed, acyclic regions whose every path ends in an explicit return.  Keep
// this proof deliberately narrower than general SESE structuring: it must not
// absorb shared tails, loop paths, or another reachable entry into either arm.
function terminalConditionalPartition(header, yes, no, ctx, state, allowed = null) {
  if (yes == null || no == null || yes === no) return null;
  const reachable = ctx.graph.reachable || new Set();
  const predecessors = ctx.graph.predecessors || [];
  const proofBudget = state.terminalProofBudget;
  if (!proofBudget || proofBudget.remaining <= 0) return null;

  function collect(start) {
    const done = new Set(), active = new Set();
    let work = 0;
    function visit(bi) {
      if (++work > MAX_BLOCKS || proofBudget.remaining-- <= 0 || bi === header || state.visited.has(bi)) return false;
      if (allowed && !allowed.has(bi)) return false;
      if (active.has(bi)) return false;
      if (done.has(bi)) return true;
      const block = ctx.ir.blocks[bi];
      if (!block) return false;
      active.add(bi);
      const term = blockTerm(block), succ = block.succ || [], terminalExit = terminalProofExit(block, ctx);
      if (terminalExit) {
        // The sink itself is emitted normally.  The proof only establishes
        // that no successor edge can escape this arm.
      } else {
        if (term?.op === OP.BR && succ.length !== 1) return false;
        if (term?.op === OP.CBR && succ.length !== 2) return false;
        if (!term && succ.length !== 1) return false;
        if (term && ![OP.BR, OP.CBR].includes(term.op)) return false;
        if (!succ.length) return false;
        for (const next of succ) if (!visit(next)) return false;
      }
      active.delete(bi); done.add(bi); return true;
    }
    return visit(start) ? done : null;
  }

  const yesBlocks = collect(yes), noBlocks = collect(no);
  if (!yesBlocks || !noBlocks) return null;
  for (const bi of yesBlocks) if (noBlocks.has(bi)) return null;

  const closedEntry = (nodes, entry) => {
    for (const bi of nodes) {
      for (const pred of predecessors[bi] || []) {
        if (!reachable.has(pred) || nodes.has(pred)) continue;
        if (bi === entry && pred === header) continue;
        return false;
      }
    }
    return true;
  };
  if (!closedEntry(yesBlocks, yes) || !closedEntry(noBlocks, no)) return null;
  return { yesBlocks, noBlocks };
}

function materialization(ctx) {
  const names = new Map();
  const instructions = ctx.ir.instructions || [];
  const blocks = ctx.ir.blocks || [];
  const position = new Map(instructions.map((inst, index) => [inst, index]));
  const strongPrefix = new Array(instructions.length + 1).fill(0);
  const storePositions = [];
  const blockRange = new Map();
  const blockHasStrong = new Set();
  const blockStores = new Map();
  const strongOrderingBarrier = (inst) => inst?.op === OP.CALL ||
    inst?.op === OP.CLOBBER || inst?.op === OP.UNKNOWN;
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    const isStrong = strongOrderingBarrier(inst);
    strongPrefix[i + 1] = strongPrefix[i] + (isStrong ? 1 : 0);
    const bi = inst?.block;
    if (bi != null) {
      const range = blockRange.get(bi);
      if (range) {
        if (i < range.start) range.start = i;
        if (i > range.end) range.end = i;
      } else {
        blockRange.set(bi, { start: i, end: i });
      }
      if (isStrong) blockHasStrong.add(bi);
      if (inst?.op === OP.STORE) {
        let list = blockStores.get(bi);
        if (!list) { list = []; blockStores.set(bi, list); }
        list.push(inst);
      }
    }
    if (inst?.op === OP.STORE) storePositions.push(i);
  }
  const preds = new Map();
  for (let bi = 0; bi < blocks.length; bi++) {
    for (const s of blocks[bi]?.succ || []) {
      let list = preds.get(s);
      if (!list) { list = []; preds.set(s, list); }
      list.push(bi);
    }
  }
  const cycleBlocksCache = new Map();
  const cycleBlocksFor = (originBlock) => {
    if (originBlock == null || !blocks[originBlock]) return null;
    if (cycleBlocksCache.has(originBlock)) return cycleBlocksCache.get(originBlock);
    const fwd = new Set();
    const stack = [...(blocks[originBlock].succ || [])];
    while (stack.length) {
      const b = stack.pop();
      if (fwd.has(b)) continue;
      fwd.add(b);
      for (const s of blocks[b]?.succ || []) {
        if (!fwd.has(s)) stack.push(s);
      }
    }
    if (!fwd.has(originBlock)) {
      cycleBlocksCache.set(originBlock, null);
      return null;
    }
    const cycle = new Set();
    const bstack = [originBlock];
    while (bstack.length) {
      const b = bstack.pop();
      if (cycle.has(b)) continue;
      cycle.add(b);
      for (const p of preds.get(b) || []) {
        if (fwd.has(p) && !cycle.has(p)) bstack.push(p);
      }
    }
    cycleBlocksCache.set(originBlock, cycle);
    return cycle;
  };
  const blockHasAliasingBarrier = (load, bi) => {
    if (blockHasStrong.has(bi)) return true;
    const stores = blockStores.get(bi);
    if (!stores) return false;
    for (const store of stores) {
      if (mayAliasProvenance(load?.loc, store?.loc)) return true;
    }
    return false;
  };
  const barrierBetween = (load, current, from, to) => {
    if (to <= from + 1) return false;
    if (strongPrefix[to] - strongPrefix[from + 1] > 0) return true;
    let lo = 0, hi = storePositions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (storePositions[mid] <= from) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < storePositions.length; k++) {
      const index = storePositions[k];
      if (index >= to) break;
      const store = instructions[index];
      if (!mayAliasProvenance(load?.loc, store?.loc)) continue;
      // Even a store of the same SSA value is an ordering barrier. Re-rendering
      // a prior load after that store would introduce a second memory observation
      // that did not exist in the machine program (and is observably wrong for
      // MMIO/faulting memory). Preserve the original load instead.
      return true;
    }
    return false;
  };
  const pathBlocksCache = new Map();
  const blocksBetween = (fromBlock, toBlock, includeTarget) => {
    if (fromBlock == null || toBlock == null || !blocks[fromBlock] || !blocks[toBlock]) return null;
    const key = `${fromBlock}:${toBlock}:${includeTarget ? 1 : 0}`;
    if (pathBlocksCache.has(key)) return pathBlocksCache.get(key);
    const fwd = new Set();
    const stack = [...(blocks[fromBlock].succ || [])];
    while (stack.length) {
      const b = stack.pop();
      if (fwd.has(b)) continue;
      fwd.add(b);
      for (const s of blocks[b]?.succ || []) {
        if (!fwd.has(s)) stack.push(s);
      }
    }
    if (!fwd.has(toBlock)) {
      pathBlocksCache.set(key, null);
      return null;
    }
    const between = new Set();
    const bstack = includeTarget ? [toBlock] : [...(preds.get(toBlock) || [])];
    while (bstack.length) {
      const b = bstack.pop();
      if (!fwd.has(b) || between.has(b)) continue;
      between.add(b);
      if (b === fromBlock) continue;
      for (const p of preds.get(b) || []) {
        if (fwd.has(p) && !between.has(p)) bstack.push(p);
      }
    }
    between.delete(fromBlock);
    if (!includeTarget) between.delete(toBlock);
    pathBlocksCache.set(key, between);
    return between;
  };
  const loopOfBlock = (bi) => {
    if (bi == null) return null;
    if (ctx.graph?.loopByNode?.has(bi)) return ctx.graph.loopByNode.get(bi);
    for (const lp of ctx.ir.loops || []) {
      if (lp?.nodes?.has?.(bi) || (Array.isArray(lp?.nodes) && lp.nodes.includes(bi))) return lp;
    }
    return null;
  };
  const implicitRetUses = new Map();
  for (const ret of ctx.returnInsts || []) {
    if (ret?.args?.length) continue;
    const rv = returnValueAt(ret, ctx);
    if (rv?.id != null) {
      let list = implicitRetUses.get(rv.id);
      if (!list) { list = []; implicitRetUses.set(rv.id, list); }
      list.push(ret);
    }
  }
  const phiHasLiveUse = (phiInst) => {
    const seenPhis = new Set();
    const stack = [phiInst];
    while (stack.length) {
      const p = stack.pop();
      const dst = p?.dst;
      if (!dst || seenPhis.has(dst.id)) continue;
      seenPhis.add(dst.id);
      if (implicitRetUses.has(dst.id)) return true;
      for (const u of dst.uses || []) {
        if (!u || u === p || u.clobbered) continue;
        if (u.op === OP.PHI) stack.push(u);
        else return true;
      }
    }
    return false;
  };
  const crossesBarrier = (value) => {
    const def = value?.def;
    const di = position.get(def);
    if (di == null) return false;
    const originBlock = def.block;
    const originLoop = loopOfBlock(originBlock);
    const seenValues = new Set();
    const queue = [value];
    while (queue.length) {
      const current = queue.pop();
      if (!current || seenValues.has(current.id)) continue;
      seenValues.add(current.id);
      const uses = [...(current.uses || []), ...(implicitRetUses.get(current.id) || [])];
      for (const use of uses) {
        if (use === current.def || use?.clobbered) continue;
        if (use.op === OP.PHI && !phiHasLiveUse(use)) continue;
        const ui = position.get(use);
        if (use.op !== OP.PHI && use.block != null && use.block !== originBlock) return true;
        if (use.op === OP.PHI) {
          const originRange = blockRange.get(originBlock);
          if (originRange && barrierBetween(def, current, di, originRange.end + 1)) return true;
          for (const inc of use.incoming || []) {
            if (inc?.value !== current || inc.from == null) continue;
            if (loopOfBlock(inc.from) !== originLoop) return true;
            if (inc.from === originBlock) {
              const cycle = cycleBlocksFor(originBlock);
              if (cycle) {
                for (const bi of cycle) {
                  if (blockHasAliasingBarrier(def, bi)) return true;
                }
              }
              continue;
            }
            const between = blocksBetween(originBlock, inc.from, true);
            if (between) {
              for (const bi of between) {
                if (blockHasAliasingBarrier(def, bi)) return true;
              }
            }
          }
        } else if (ui == null) {
          continue;
        } else if (ui > di) {
          const currentDef = current.def || def;
          const currentIndex = position.get(currentDef);
          const fromIndex = currentIndex != null && currentIndex < ui ? Math.min(di, currentIndex) : di;
          if (barrierBetween(def, current, fromIndex, ui)) return true;
        } else if (use.block === originBlock) {
          // Same-block use at or before `def` (e.g. loop back-edge):
          // check barriers after `di`, before `ui`, or in any cycle block.
          const cycle = cycleBlocksFor(originBlock);
          if (cycle) {
            const range = blockRange.get(originBlock);
            if (range) {
              if (barrierBetween(def, current, di, range.end + 1)) return true;
              if (barrierBetween(def, current, range.start - 1, ui)) return true;
            }
            for (const bi of cycle) {
              if (bi === originBlock) continue;
              if (blockHasAliasingBarrier(def, bi)) return true;
            }
          }
        } else {
          // Cross-block use with ui <= di (e.g. loop header PHI or consumer block
          // ordered before def block in linear IR): check tail of originBlock,
          // head of use.block (for non-PHI), and all intermediate/loop blocks.
          const originRange = blockRange.get(originBlock);
          if (originRange && barrierBetween(def, current, di, originRange.end + 1)) return true;
          if (use.op === OP.PHI) {
            for (const inc of use.incoming || []) {
              if (inc?.value !== current || inc.from == null) continue;
              if (inc.from === originBlock) continue;
              const between = blocksBetween(originBlock, inc.from, true);
              if (between) {
                for (const bi of between) {
                  if (blockHasAliasingBarrier(def, bi)) return true;
                }
              }
            }
          } else {
            return true;
          }
        }
        // Follow pure SSA transforms transitively — and trivial PHIs (e.g.
        // loop-invariant self-loop PHIs like phi(x, self)) which buildPhiLowering
        // collapses back to their single non-self incoming value instead of
        // materializing a PHI variable on the incoming edge.
        const isTrivialPhiUse = use.op === OP.PHI && use.dst && (() => {
          const nonSelf = (use.incoming || [])
            .map((e) => e?.value)
            .filter((val) => val != null && val.id !== use.dst.id);
          if (!nonSelf.length) return false;
          const first = nonSelf[0];
          return nonSelf.every((val) => val === first || samePhiIncomingValue(val, first));
        })();
        if (use.dst && (isTrivialPhiUse || (use.op !== OP.PHI && use.op !== OP.CALL && use.op !== OP.LOAD &&
            use.op !== OP.STORE && use.op !== OP.CLOBBER && use.op !== OP.UNKNOWN))) {
          queue.push(use.dst);
        }
      }
    }
    return false;
  };
  for (const v of ctx.ir.values || []) {
    if (!v.def) continue;
    const meaningfulUses = (v.uses || []).filter((u) => u !== v.def && !u.clobbered);
    if (!meaningfulUses.length && !implicitRetUses.has(v.id)) continue;
    if (v.def.op === OP.CALL) {
      names.set(v.id, `call_${v.id}`);
      continue;
    }
    // A vector reduction is otherwise duplicated at every scalar shift.
    // Bind the complete result once, at the original instruction.
    if (v.def.op === OP.BIN && v.def.sub === 'xor' && (
        (v.bits === 128 && v.def.extra?.attributes?.machineEffects?.operationMetadata?.vectorBitOp === 'xor3' &&
          v.def.extra?.attributes?.machineEffects?.operationMetadata?.vectorResult === true) ||
        (v.bits === 64 && v.def.extra?.compatSource === 'vector-bits'))) {
      names.set(v.id, `vec_${v.id}`);
    }
    /*
     * A load is an observation at a specific point in the machine program.
     * Re-rendering that load only at a later consumer is unsound across a call,
     * store, unknown effect or explicit clobber: the intervening operation may
     * change the memory being observed. Preserve the observation by binding it
     * at the original load. Pure values remain freely inlineable.
     */
    if (v.def.op === OP.LOAD && crossesBarrier(v)) names.set(v.id, `load_${v.id}`);
  }
  return names;
}

const CALL_INT_RETURN_REG_ORDER = [
  'x0', 'w0', 'rax', 'eax', 'ax', 'al', 'r0', 'a0', 'x10',
];
const CALL_FP_RETURN_REG_ORDER = [
  'd0', 's0', 'v0', 'q0', 'h0', 'b0', 'xmm0', 'ymm0', 'zmm0', 'fa0', 'f10', 'st0',
];
const CALL_RETURN_REG_ORDER = [
  ...CALL_INT_RETURN_REG_ORDER,
  ...CALL_FP_RETURN_REG_ORDER,
];
const CALL_FP_FIRST_REG_ORDER = [
  ...CALL_FP_RETURN_REG_ORDER,
  ...CALL_INT_RETURN_REG_ORDER,
];
const CALL_INT_RETURN_REGS = new Set(CALL_INT_RETURN_REG_ORDER);
const CALL_FP_RETURN_REGS = new Set(CALL_FP_RETURN_REG_ORDER);
const CALL_MULTI_RETURN_REGS = new Set([
  'x1', 'w1', 'rdx', 'edx', 'dx', 'dl', 'r1', 'a1', 'x11',
  'd1', 's1', 'v1', 'q1', 'h1', 'b1',
  'd2', 's2', 'v2', 'q2', 'h2', 'b2',
  'd3', 's3', 'v3', 'q3', 'h3', 'b3',
  'xmm1', 'ymm1', 'zmm1', 'fa1', 'f11', 'st1',
]);

function callReturnRegFamily(reg) {
  if (!reg) return null;
  const r = String(reg).toLowerCase();
  if (CALL_INT_RETURN_REGS.has(r)) return 'int';
  if (CALL_FP_RETURN_REGS.has(r)) return 'fp';
  return null;
}

export function isSameCallReturnFamily(aReg, bReg) {
  if (!aReg || !bReg) return false;
  const a = String(aReg).toLowerCase();
  const b = String(bReg).toLowerCase();
  if (a === b) return true;
  const fa = callReturnRegFamily(a);
  return fa != null && fa === callReturnRegFamily(b);
}

export function isCallClobberedValue(v) {
  if (!v) return false;
  if (v.clobbered === true) return true;
  if (v.kind === VK.UNDEF && v.unknown === true) {
    const r = String(v.reg || '').toLowerCase();
    if (r && !CALL_INT_RETURN_REGS.has(r) && !CALL_FP_RETURN_REGS.has(r) && !CALL_MULTI_RETURN_REGS.has(r)) {
      return true;
    }
  }
  return false;
}

function callCalleeNameForOrder(inst, opts = null) {
  if (!inst) return null;
  if (inst.extra?.name) return inst.extra.name;
  const fromRow = opts?.callByRow?.get?.(inst.row)?.name;
  if (fromRow) return fromRow;
  const target = inst.extra?.target ?? inst.target;
  if (target != null && opts?.symbolFor) {
    try { return opts.symbolFor(target) || null; } catch { return null; }
  }
  return null;
}

function knownVoidCall(inst, opts = null) {
  const calleeName = callCalleeNameForOrder(inst, opts);
  const sig = calleeName ? knownCallSignature(calleeName) : null;
  return sig?.retType === 'void';
}

export function buildCallResultMap(ir, materialNames = null, opts = null) {
  const byInst = new Map();
  const candidatesByInst = new Map();
  for (const v of ir?.values || []) {
    const def = v?.def;
    if (!def || def.op !== OP.CALL) continue;
    if (knownVoidCall(def, opts)) continue;
    if (def.dst === v) {
      byInst.set(def, v);
      continue;
    }
    if (materialNames) {
      if (!materialNames.has(v.id)) continue;
    } else if (!(v.uses || []).some((u) => u !== def && !u.clobbered)) {
      continue;
    }
    let list = candidatesByInst.get(def);
    if (!list) {
      list = [];
      candidatesByInst.set(def, list);
    }
    list.push(v);
  }
  for (const [inst, list] of candidatesByInst) {
    if (byInst.has(inst)) continue;
    const calleeName = callCalleeNameForOrder(inst, opts);
    const sig = calleeName ? knownCallSignature(calleeName) : null;
    if (sig?.retType === 'void') continue;
    if (inst.dst) {
      byInst.set(inst, inst.dst);
      continue;
    }
    if (inst.returnReg) {
      const targetReg = String(inst.returnReg).toLowerCase();
      const exact = list.find((v) => String(v.reg || '').toLowerCase() === targetReg);
      if (exact) {
        byInst.set(inst, exact);
        continue;
      }
    }
    const prefersFp = sig?.retType === 'float' || sig?.retType === 'double' || sig?.retType === 'long double';
    const order = prefersFp ? CALL_FP_FIRST_REG_ORDER : CALL_RETURN_REG_ORDER;
    let picked = null;
    for (const reg of order) {
      const match = list.find((v) => String(v.reg || '').toLowerCase() === reg);
      if (match) {
        picked = match;
        break;
      }
    }
    if (!picked && list.length === 1 && !list[0].reg) {
      picked = list[0];
    }
    if (picked) byInst.set(inst, picked);
  }
  return byInst;
}

function callResultValue(inst, ctx) {
  if (!inst) return null;
  const callOpts = ctx?.callByRow ? { ...(ctx?.opts || {}), callByRow: ctx.callByRow } : ctx?.opts;
  if (knownVoidCall(inst, callOpts)) return null;
  if (inst.dst) return ctx.materialNames.has(inst.dst.id) ? inst.dst : null;
  const candidate = ctx.callResultByInst?.get(inst) || null;
  return candidate && ctx.materialNames.has(candidate.id) ? candidate : null;
}

// REG-OBJC-RESULT (decompile-engine-field): the ABI-neutral IR may lack an X0
// result for objc_alloc. Preserve that result in the display when every incoming
// path carries it to a selector. A folded ARC retain also forwards the same object.
function connectObjcResults(ctx) {
  if (!isAArch64Context(ctx.ir, ctx.opts) || !ctx.callByRow.size) return;
  const results = new Map();
  const receivers = new Map();
  const exits = new Map();
  const x0 = reg => /^(?:x|w)0$/i.test(reg);
  // IR block indices are not address ordered. Visit forward predecessors
  // first, leaving loop-carried and otherwise unvisited sources unresolved.
  for (const block of [...ctx.ir.blocks].sort((a, b) => a.startRow - b.startRow)) {
    const incoming = ctx.graph.predecessors?.[block.index] ?? [];
    let producer = exits.get(incoming[0]);
    if (producer && !incoming.every(i => exits.get(i) === producer)) producer = null;
    for (const inst of block.insts || []) {
      if (inst.op !== OP.CALL && !inst.extra?.isTailCall) {
        if (inst.op === OP.UNKNOWN || x0(inst.dst?.reg) ||
            (inst.extra?.stateWrite && x0(inst.extra.publicStateIdentity)) ||
            instDefinesOrClobbersReg(inst, 'x0', true)) producer = null;
        continue;
      }
      const name = !inst.extra?.indirect && (ctx.callByRow.get(inst.row)?.name || inst.extra?.name);
      const selector = !!name && isObjcMsgSendStubName(name);
      if (producer && /^_?objc_retainAutoreleasedReturnValue$/.test(name) && !ctx.opts.expert) {
        const copy = callResultValue(inst, ctx);
        if (copy && x0(copy.reg)) results.set(producer, ctx.materialNames.get(copy.id));
        continue;
      }
      if (producer && selector) {
        const dst = callResultValue(producer, ctx);
        let local = results.get(producer) || ctx.materialNames.get(dst?.id);
        if (!local) {
          local = 'objc_result_' + producer.id;
          while (ctx.reservedGlobalNames.has(local)) local += '_';
          ctx.reservedGlobalNames.add(local);
        }
        results.set(producer, local);
        receivers.set(inst, local);
      }
      producer = null;
      if (!(selector || /^_?objc_(?:alloc|alloc_init|allocWithZone|opt_new)$/.test(name))) continue;
      if (isVoidCalleeTailCall(inst, {callByRow:ctx.callByRow})) continue;
      // REG-OBJC-RESULT: [provider] with a void prototype leaves no object
      // in X0, even when followed immediately by a second message.
      let prototype;
      try { prototype = ctx.opts.callPrototypeFor?.(inst.extra?.target, name, inst); }
      catch { continue; }
      prototype ??= inst.callPrototype ?? inst.extra?.callPrototype;
      if (prototype?.returnsValue === false || prototype?.void === true) continue;
      // REG-OBJC-RESULT (decompile-engine-field): a __fp16 or long double
      // provider returns in V0, so it cannot supply the next receiver in X0.
      // AAPCS64 providers also report {result:'float'} or {returnClass:'fp'}
      // without returnType. An indirect or non-GP result cannot supply X0.
      const cls = String(prototype?.returnClass || prototype?.abiClass || prototype?.resultClass || '').trim();
      if (prototype?.indirectResult || (cls && !/^(?:gp|gpr|integer|int|pointer|ptr|object)$/i.test(cls))) continue;
      const type = String(prototype?.returnType || prototype?.ret || prototype?.result || ctx.callByRow.get(inst.row)?.api?.ret || '').trim();
      if (/^(?:CGFloat|long\s+double|float(?:16|32|64))$/i.test(type)) continue;
      if (type && !x0(returnRegisterForContext({ ir:ctx.ir, opts:ctx.opts, abiReturnType:type }))) continue;
      producer = inst;
    }
    exits.set(block.index, producer);
  }
  ctx.objcResults = results;
  ctx.objcReceivers = receivers;
}

function rmwOperand(rmw, ctx) {
  void ctx;
  const loadValue=rmw.load?.dst;
  const written=valueOf(rmw.store?.args?.[0]);
  // Width/cast copies sit between the computed arithmetic value and the store
  // (the apply_damage store is `mov trunc` of the `sub`), so follow the same
  // one-argument MOV chain the operand comparison below uses. A cyclic chain
  // cannot reach arithmetic; only exact BIN identity counts.
  const updateRoot=unwrapValue(written);
  const inst=updateRoot?.def;
  if (!inst || inst.op !== OP.BIN || !['add','sub','mul','sdiv','udiv'].includes(inst.sub)) return null;
  const a=valueOf(inst.args?.[0]), b=valueOf(inst.args?.[1]);
  if (sameValue(a,loadValue)) return { op:inst.sub, other:b, reversed:false };
  if (sameValue(b,loadValue)) return { op:inst.sub, other:a, reversed:true };
  return null;
}

const compoundAdmissionCache = new WeakMap();
/**
 * The compound-spelling admission the initial emitter itself uses for a store:
 * the read/modify/write proof for this exact store, no select in the update
 * chain, and a direct non-reversed qualifying update reached through only
 * one-argument MOV copies (a MOV cycle, or any non-MOV step between the
 * computed arithmetic and the store, keeps the plain assignment spelling).
 * The C AST store renderer consults
 * this same authority so display spelling and initial history can never drift:
 * re-deriving compound eligibility from the collapsed expression alone would
 * spell compound assignments the initial renderer refused.
 */
export function readSemanticStoreCompoundAdmission(ir, store) {
  if (!ir || !store) return null;
  let entries = compoundAdmissionCache.get(ir);
  if (!entries) { entries = readModifyWrite(ir); compoundAdmissionCache.set(ir, entries); }
  const rmw = entries.find((entry) => entry.store === store || entry.store?.id === store?.id);
  if (!rmw) return null;
  if ((rmw.chain || []).some((x) => x.op === OP.SEL)) return null;
  const upd = rmwOperand(rmw, null);
  return upd && !upd.reversed ? upd : null;
}

function statementForStore(inst, ctx) {
  let lhs = renderMemoryLocation(inst.loc, inst, ctx);
  let storeNarrowTy = null;
  if (inst.loc?.kind === MK.GLOBAL && ctx.mixedWidthNamedGlobals?.has?.(lhs)) {
    const declaredSz = ctx.mixedWidthNamedGlobals.get(lhs) || 8;
    const storeSz = Number(inst.loc?.size ?? inst.size ?? 0);
    // REG-NAMED-GLOBAL-STORAGE / U26 / U28: narrow stores to a wider declared
    // global (`uint64`/`uint128`) must use `uint8` (char-alias exempt) or a
    // `may_alias` typedef (`__hex_alias_u16`/`u32`/`u64`) so GCC/Clang -O2
    // strict aliasing cannot elide subsequent reads of the widened global.
    if (storeSz > 0 && storeSz < declaredSz) {
      storeNarrowTy = ({ 1: 'uint8', 2: '__hex_alias_u16', 4: '__hex_alias_u32', 8: '__hex_alias_u64' })[storeSz] || null;
      if (storeNarrowTy) lhs = `*(${storeNarrowTy} *)&${lhs}`;
    }
  }
  // REG-NAMED-GLOBAL-STORAGE / A-NEW-1: never emit `*(T *)&g++` (C precedence
  // binds `++` tighter than `&` and `*`, causing a compile error).
  const rmw = storeNarrowTy ? null : ctx.rmwByStore.get(inst.id);
  if (rmw) {
    const hasSelect = (rmw.chain || []).some((x) => x.op === OP.SEL);
    const upd = rmwOperand(rmw, ctx);
    if (upd && !hasSelect && !upd.reversed) {
      const history = observeStoreSelection(inst, rmw, upd, ctx);
      const rhs = renderValue(upd.other, ctx);
      const op = { add: '+=', sub: '-=', mul: '*=', sdiv: '/=', udiv: '/=' }[upd.op];
      if (upd.op === 'add' && upd.other?.const === 1n) return { text:`${lhs}++;`, form:'post-increment', history };
      if (upd.op === 'sub' && upd.other?.const === 1n) return { text:`${lhs}--;`, form:'post-decrement', history };
      if (op) return { text:`${lhs} ${op} ${rhs};`, form:`${upd.op}-assignment`, history };
    }
  }
  let rhs = renderValue(valueOf(inst.args?.[0]), ctx, { noMemoryFold: true });
  const bits = inst.extra?.vectorStoreFloatBits;
  if (bits === 32 || bits === 64) rhs = `__hex_f${bits}_to_u${bits}(${rhs})`;
  return { text:`${lhs} = ${rhs};` };
}

function evidenceOf(inst, reason) {
  return { row: inst.row, address: inst.address ?? null, ir: inst.id, op: inst.op, text: inst.text || null, reason };
}

function escapePhiRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function samePhiIncomingValue(a, b) {
  if (sameValue(a, b)) return true;
  const ua = unwrapValue(a), ub = unwrapValue(b);
  if (!ua || !ub) return false;
  if (ua.const != null && ub.const != null && ua.const === ub.const && ua.def?.op !== OP.ADDR && ub.def?.op !== OP.ADDR) {
    return true;
  }
  if (ua.floatConst != null && ub.floatConst != null && Object.is(ua.floatConst, ub.floatConst)) {
    return true;
  }
  return false;
}

function phiVariableType(value, ctx) {
  const safeDeclType = (t) => (t && !/[\[\]()]/.test(t) ? t : null);
  const isPtrType = (t) => Boolean(t && (/\*$/.test(t) || t === 'id'));
  const incomingTypes = new Set();
  let hasNonSelfIncoming = false;
  let allIncomingPtr = true;
  for (const edge of value.def?.incoming || []) {
    if (!edge?.value || edge.value.id === value.id) continue;
    hasNonSelfIncoming = true;
    const t = safeDeclType(concreteRecoveredType(ctx.types?.values?.get?.(edge.value.id)));
    if (t) incomingTypes.add(t);
    if (!isPtrType(t) && !isZeroVal(edge.value)) allIncomingPtr = false;
  }
  const ptrSafe = hasNonSelfIncoming && allIncomingPtr;
  const recovered = safeDeclType(concreteRecoveredType(ctx.types?.values?.get?.(value.id)));
  if (recovered && (!isPtrType(recovered) || ptrSafe)) return recovered;
  if (floatConstValueOf(value) != null) {
    return Number(value.bits) === 32 ? 'float' : 'double';
  }
  if (incomingTypes.size === 1) {
    const only = [...incomingTypes][0];
    if (!isPtrType(only) || ptrSafe) return only;
  }
  const bits = [8, 16, 32, 64, 128].includes(Number(value.bits)) ? Number(value.bits) : 64;
  return `${value.signed === true ? 'int' : 'uint'}${bits}`;
}

const FUNCTION_ENTRY_EDGE = -1;
const VIRTUAL_ENTRY_ID = '@semantic-ssa-virtual-entry'; // semantics/ssa/contract.js

function buildPhiLowering(ctx) {
  const ir = ctx.ir;
  const entryIndex = ir.entry || 0;
  const blocks = ir.blocks || [];
  const reachable = ctx.graph?.reachable || new Set(blocks.map((_, i) => i));
  // Preserve ordinary caller-proved edge copies even when another path has
  // an opaque exit. Unallocated scalar joins on that partial route must not
  // be presented as an ordinary call to phi() or as an assigned variable.
  const withheldReason = ctx.opts?.phase8Optimize === true &&
      ir.instructions.some(inst => reachable.has(inst.block) && inst.extra?.opaqueExternalTarget != null)
    ? 'opaque-control' : null;
  // Wide joins still retain the original phase 8 control projection.
  if (ctx.opts?.phase8Optimize === true && blocks.some((block, index) => reachable.has(index) &&
      [...(block?.phis || []), ...(block?.insts || [])].some(inst =>
        inst?.op === OP.PHI && inst.dst?.bits > 64 && inst.incoming?.length >= 2))) {
    return { varNames: new Map(), edgeCopies: new Map(), decls: [], skippedPhiIds: new Set(),
      temps: new Map(), tempCounter: 0, baseReserved: new Set(), reserved: new Set(), withheldReason };
  }
  const reserved = new Set();
  for (const local of ctx.types?.locals || []) {
    if (local?.slot) reserved.add(String(local.slot));
  }
  for (const name of ctx.materialNames?.values?.() || []) reserved.add(name);
  for (const iv of ctx.inductions || []) {
    if (iv?.name) reserved.add(iv.name);
  }
  const argCount = ir.args instanceof Map ? ir.args.size : 0;
  for (let i = 1; i <= argCount; i++) reserved.add(`a${i}`);

  const vars = new Map();
  const varNames = new Map();
  const edgeCopies = new Map();

  const allocName = (base) => {
    let name = base;
    let suffix = 1;
    while (reserved.has(name)) name = `${base}_${suffix++}`;
    reserved.add(name);
    return name;
  };

  for (let bi = 0; bi < blocks.length; bi++) {
    if (!reachable.has(bi)) continue;
    const block = blocks[bi];
    if (!block) continue;
    const seenPhiIds = new Set();
    const phis = [...(block.phis || []), ...(block.insts || []).filter((inst) => inst?.op === OP.PHI)];
    for (const phi of phis) {
      if (!phi || phi.op !== OP.PHI || !phi.dst || phi.dst.id == null) continue;
      if (seenPhiIds.has(phi.dst.id)) continue;
      seenPhiIds.add(phi.dst.id);

      const v = phi.dst;
      const meaningfulUses = (v.uses || []).filter((u) => u !== phi && !u?.clobbered);
      if (!meaningfulUses.length && !feedsReturn(v, ctx)) continue;

      const rawIncoming = Array.isArray(phi.incoming) ? phi.incoming.filter((e) => e && e.value != null) : [];
      if (rawIncoming.length < 2) continue;

      let validCfg = true;
      const byPred = new Map();
      for (const edge of rawIncoming) {
        // REG-PHI-ENTRY-LOOP (#10223): a loop whose header is the function entry
        // has no predecessor block for the arguments. That edge is the call
        // itself; without its copy "phi(a2, v1 - 1)" read an unset local.
        const from = edge.from == null && bi === entryIndex
          && String(edge.semanticPredecessorBlockId ?? VIRTUAL_ENTRY_ID).startsWith(VIRTUAL_ENTRY_ID)
          ? FUNCTION_ENTRY_EDGE : edge.from;
        if (from !== FUNCTION_ENTRY_EDGE && (!Number.isInteger(from) || !blocks[from] || !(blocks[from].succ || []).includes(bi))) {
          validCfg = false;
          break;
        }
        if (byPred.has(from)) {
          if (!samePhiIncomingValue(byPred.get(from), edge.value)) {
            validCfg = false;
            break;
          }
        } else {
          byPred.set(from, edge.value);
        }
      }
      if (!validCfg || byPred.size < 2) continue;

      const nonSelf = [...byPred.values()].filter((val) => val.id !== v.id);
      if (nonSelf.length <= 1) continue;
      const first = nonSelf[0];
      if (nonSelf.every((val) => samePhiIncomingValue(val, first))) continue;

      const name = allocName(`${ctx.opts?.phase8Optimize === true ? 'local_phi' : 'phi'}_${v.id}`);
      const type = phiVariableType(v, ctx);
      vars.set(v.id, { id: v.id, name, type, value: v, phi, block: bi });
      varNames.set(v.id, name);

      for (const [from, val] of byPred) {
        if (from !== FUNCTION_ENTRY_EDGE && !reachable.has(from)) continue;
        const edgeKey = `${from}->${bi}`;
        if (!edgeCopies.has(edgeKey)) edgeCopies.set(edgeKey, []);
        edgeCopies.get(edgeKey).push({ phi, dstId: v.id, dstName: name, dstType: type, value: val });
      }
    }
  }

  return {
    vars,
    varNames,
    edgeCopies,
    withheldReason,
    reserved,
    baseReserved: new Set(reserved),
    temps: new Map(),
    tempCounter: 0,
    skippedPhiIds: new Set(),
  };
}

const PHI_STRING_OR_WORD_RE = /"(?:\\.|[^"\\])*"|[A-Za-z0-9_]+/g;

function extractPhiWordIdents(expr) {
  const idents = new Set();
  if (!expr) return idents;
  PHI_STRING_OR_WORD_RE.lastIndex = 0;
  let m;
  while ((m = PHI_STRING_OR_WORD_RE.exec(expr)) !== null) {
    if (m[0].charCodeAt(0) !== 34 /* '"' */) idents.add(m[0]);
  }
  return idents;
}

function exprReferencesIdent(expr, ident) {
  if (!expr || !ident || !expr.includes(ident)) return false;
  const stripped = expr.replace(/"(?:\\.|[^"\\])*"/g, '""');
  return new RegExp(`(?<![A-Za-z0-9_])${escapePhiRegExp(ident)}(?![A-Za-z0-9_])`).test(stripped);
}

function replaceIdentInExpr(expr, ident, replacement) {
  if (!expr || !ident || !expr.includes(ident)) return expr;
  if (DECL_PURE_WORD_RE.test(ident)) {
    return expr.replace(PHI_STRING_OR_WORD_RE, (tok) => (tok === ident ? replacement : tok));
  }
  const re = new RegExp(`(?<![A-Za-z0-9_])${escapePhiRegExp(ident)}(?![A-Za-z0-9_])`, 'g');
  return expr.replace(/"(?:\\.|[^"\\])*"|[^"]+/g, (seg) => (seg.startsWith('"') ? seg : seg.replace(re, replacement)));
}

function activeEdgeCopies(fromBi, toBi, ctx) {
  const lowering = ctx.phiLowering;
  if (!lowering || fromBi == null || toBi == null) return [];
  const raw = lowering.edgeCopies.get(`${fromBi}->${toBi}`);
  if (!raw || !raw.length) return [];
  const skipped = lowering.skippedPhiIds;
  return skipped?.size ? raw.filter((c) => !skipped.has(c.dstId)) : raw;
}

function hasPhiCopiesForEdge(fromBi, toBi, ctx) {
  const copies = activeEdgeCopies(fromBi, toBi, ctx);
  if (!copies.length) return false;
  return copies.some((c) => c.value?.id !== c.dstId);
}

function emitPhiCopiesForEdge(fromBi, toBi, out, ctx, indent, anchorInst = null) {
  const copies = activeEdgeCopies(fromBi, toBi, ctx);
  if (!copies.length) return 0;
  const lowering = ctx.phiLowering;

  const pending = [];
  for (const c of copies) {
    if (c.value?.id === c.dstId) continue;
    resetInitialValueOwner(ctx);
    const rhs = renderValue(c.value, ctx);
    if (rhs === c.dstName) continue;
    pending.push({
      dst: c.dstName,
      dstType: c.dstType,
      rhs,
      phi: c.phi,
      value: c.value,
    });
  }
  resetInitialValueOwner(ctx);
  if (!pending.length) return 0;

  const fallbackRow = anchorInst?.row ?? ctx.ir.blocks[fromBi]?.endRow ?? null;
  const fallbackAddr = anchorInst?.address ?? ctx.blockAddress(fromBi);
  const makeCopyLine = (lhs, rhs, phi, incomingValue) => {
    const source = mergeSource(
      sourceForInst(phi, 'phi-out-of-ssa'),
      dependencySource(incomingValue, ctx),
      anchorInst ? sourceForInst(anchorInst, 'phi-edge') : sourceOf(),
    );
    const extra = typeof fromBi === 'number' && fromBi !== FUNCTION_ENTRY_EDGE ? { source, block: fromBi } : { source };
    return line('stmt', indent, `${lhs} = ${rhs};`, fallbackRow, fallbackAddr, extra);
  };

  const allPureWordDst = pending.every((item) => DECL_PURE_WORD_RE.test(item.dst));
  let useCount = null;
  if (allPureWordDst) {
    useCount = new Map();
    for (const item of pending) {
      const idents = extractPhiWordIdents(item.rhs);
      item.rhsIdents = idents;
      for (const ident of idents) useCount.set(ident, (useCount.get(ident) || 0) + 1);
    }
  }

  let emitted = 0;
  while (pending.length) {
    let readyIdx = -1;
    if (useCount) {
      for (let i = 0; i < pending.length; i++) {
        const dst = pending[i].dst;
        const totalUses = useCount.get(dst) || 0;
        const selfUse = pending[i].rhsIdents.has(dst) ? 1 : 0;
        if (totalUses - selfUse === 0) {
          readyIdx = i;
          break;
        }
      }
    } else {
      for (let i = 0; i < pending.length; i++) {
        const dst = pending[i].dst;
        let usedByOther = false;
        for (let j = 0; j < pending.length; j++) {
          if (i === j) continue;
          if (exprReferencesIdent(pending[j].rhs, dst)) {
            usedByOther = true;
            break;
          }
        }
        if (!usedByOther) {
          readyIdx = i;
          break;
        }
      }
    }

    if (readyIdx >= 0) {
      const item = pending.splice(readyIdx, 1)[0];
      if (useCount) {
        for (const ident of item.rhsIdents) useCount.set(ident, (useCount.get(ident) || 1) - 1);
      }
      out.push(makeCopyLine(item.dst, item.rhs, item.phi, item.value));
      emitted++;
    } else {
      const victim = pending[0];
      let tmpName = `phi_tmp_${lowering.tempCounter++}`;
      while (lowering.reserved.has(tmpName)) tmpName = `phi_tmp_${lowering.tempCounter++}`;
      lowering.reserved.add(tmpName);
      lowering.temps.set(tmpName, { name: tmpName, type: victim.dstType });
      out.push(makeCopyLine(tmpName, victim.dst, victim.phi, victim.phi.dst));
      emitted++;
      if (useCount) {
        for (const item of pending) {
          if (!item.rhsIdents.has(victim.dst)) continue;
          item.rhs = replaceIdentInExpr(item.rhs, victim.dst, tmpName);
          item.rhsIdents.delete(victim.dst);
          useCount.set(victim.dst, (useCount.get(victim.dst) || 1) - 1);
          if (!item.rhsIdents.has(tmpName)) {
            item.rhsIdents.add(tmpName);
            useCount.set(tmpName, (useCount.get(tmpName) || 0) + 1);
          }
        }
      } else {
        for (const item of pending) {
          item.rhs = replaceIdentInExpr(item.rhs, victim.dst, tmpName);
        }
      }
    }
  }
  return emitted;
}

function loopExitHasCompetingPhiEdges(loop, exit, ctx) {
  if (!hasPhiCopiesForEdge(loop.header, exit, ctx)) return false;
  for (const node of loop.nodes || []) {
    if (node === loop.header) continue;
    const succs = ctx.ir.blocks[node]?.succ || [];
    if (succs.includes(exit)) return true;
  }
  return false;
}

function computeForLoopHandledPhis(ctx) {
  const skipped = new Set();
  const loops = ctx.ir.loops || [];
  for (const loop of loops) {
    const block = ctx.ir.blocks[loop.header];
    const term = block ? blockTerm(block) : null;
    if (!term || term.op !== OP.CBR || (block.succ || []).length !== 2) continue;
    const { yes, no } = branchSucc(ctx.ir, block, term, ctx);
    const yesInside = loop.nodes.has(yes), noInside = loop.nodes.has(no);
    if (yesInside === noInside) continue;
    const bodyStart = yesInside ? yes : no;
    const exit = yesInside ? no : yes;
    if (bodyStart === loop.header || blockHasObservableStatements(block, ctx)) continue;
    if (loop.exits.size !== 1) continue;
    if (loopExitHasCompetingPhiEdges(loop, exit, ctx)) continue;
    // Check if nested loop would be rejected by emitRegion's nestedLoop guard
    let blockedByOuter = false;
    for (const outer of loops) {
      if (outer === loop || outer.nodes.size <= loop.nodes.size) continue;
      if ([...loop.nodes].every((n) => outer.nodes.has(n))) {
        const exitsInside = [...loop.exits].every((e) => outer.nodes.has(e));
        const pureHeader = (block.insts || []).every((inst) => ![OP.CALL, OP.STORE, OP.UNKNOWN, OP.CLOBBER].includes(inst.op));
        if (!exitsInside || !pureHeader) { blockedByOuter = true; break; }
      }
    }
    if (blockedByOuter) continue;
    const iv = (ctx.inductions || []).find((x) => x.loop.header === loop.header);
    if (iv && iv.init && iv.conditionInst === term && iv.value?.id != null) {
      skipped.add(iv.value.id);
    }
  }
  return skipped;
}

function emitBlockStatements(block, out, ctx, indent) {
  const term = blockTerm(block);
  for (const inst of block.insts || []) {
    resetInitialValueOwner(ctx);
    if (inst.op === OP.BIN && inst.dst && ctx.materialNames.get(inst.dst.id) === `vec_${inst.dst.id}`) {
      const rhs = renderValue(inst.dst, ctx, { ignoreMaterial:true });
      out.push(line('stmt', indent, `${ctx.materialNames.get(inst.dst.id)} = ${rhs};`, inst.row, inst.address,
        { source:mergeSource(dependencySource(inst.dst, ctx), sourceForInst(inst, 'vector-result')) }));
      continue;
    }
    if (inst === term || inst.op === OP.CMP || inst.op === OP.PHI || inst.op === OP.CONST || inst.op === OP.MOV || inst.op === OP.BIN || inst.op === OP.UN || inst.op === OP.SEL || inst.op === OP.ADDR || inst.op === OP.MAC || inst.op === OP.BFX || inst.op === OP.BFI || inst.op === OP.CLOBBER) continue;
    if (inst.op === OP.LOAD) {
      if (!inst.dst || !ctx.materialNames.has(inst.dst.id)) continue;
      const rhs = renderValue(inst.dst, ctx, { ignoreMaterial: true });
      const node = line('stmt', indent, `${ctx.materialNames.get(inst.dst.id)} = ${rhs};`, inst.row, inst.address,
        { source: mergeSource(dependencySource(inst.dst, ctx), sourceForInst(inst, 'load-order')) });
      out.push(node);
      ctx.evidence.push(evidenceOf(inst, 'ordered memory load'));
    } else if (inst.op === OP.STORE) {
      if (isMechanicalStackSpill(inst, ctx)) {
        recordSuppression(ctx, inst, 'compiler-only stack spill', 'omit-mechanical-stack-spill');
        continue;
      }
      const rendered = statementForStore(inst, ctx);
      const node = line('stmt', indent, rendered.text, inst.row, inst.address, { source: storeSource(inst, ctx) });
      retainStoreRenderLine(node, inst, rendered, ctx);
      out.push(node);
      ctx.evidence.push(evidenceOf(inst, 'Memory SSA store'));
    } else if (inst.op === OP.CALL) {
      const c = callRecord(inst, ctx);
      if (shouldFoldRuntimeCall(c.name, { expert: ctx.opts.expert })) {
        // Test the callee name first: only retain-style calls keep a copy, and
        // resolving the result value for every folded call (release, etc.)
        // changed the observable symbol-resolution sequence.
        const keepsCopy = /^_?objc_(?:retain|retainAutoreleasedReturnValue|autoreleaseReturnValue|retainAutorelease|retainAutoreleaseReturnValue|unsafeClaimAutoreleasedReturnValue)$/.test(c.name);
        const foldedDst = keepsCopy ? callResultValue(inst, ctx) : null;
        const foldedDstName = foldedDst ? ctx.materialNames.get(foldedDst.id) : null;
        if (foldedDstName) {
          const arg0Val = c.args && c.args.length > 0 ? c.args[0] : null;
          if (arg0Val) {
            const arg0Text = renderValue(arg0Val, ctx, { preferExpr: true });
            const extra = { source: callSource(inst, c, ctx) };
            const copyNode = line('stmt', indent, `${foldedDstName} = ${arg0Text};`, inst.row, inst.address, extra);
            out.push(copyNode);
            continue;
          }
        }
        recordSuppression(ctx, inst, `folded runtime noise: ${c.name}`, 'omit-runtime-noise-call'); continue;
      }
      if (c.arityKnown === false && !['objc', 'swift'].includes(c.resolved.runtime) && isAArch64Context(ctx.ir, ctx.opts)) ctx.unknownOrdinaryCallArity = true;
      const call = renderCall(inst, ctx);
      const extra = { source: callSource(inst, c, ctx) };
      const callDst = callResultValue(inst, ctx);
      const callDstName = ctx.objcResults?.get(inst) || (callDst ? ctx.materialNames.get(callDst.id) : null);
      const node = callDstName
        ? line('stmt', indent, `${callDstName} = ${call};`, inst.row, inst.address, extra)
        : line('stmt', indent, `${call};`, inst.row, inst.address, extra);
      const resultBinding = callDstName
        ? Object.freeze({ name: callDstName, callText: `${call};`, value: callDst }) : null;
      retainStatementRenderLine(node, inst, c, ctx, null, resultBinding);
      out.push(node);
      ctx.evidence.push(evidenceOf(inst, c.resolved.runtime === 'objc' ? 'Objective-C dispatch' : c.resolved.runtime === 'swift' ? 'Swift dispatch' : 'call'));
    } else if (inst.op === OP.UNKNOWN) {
      // Unknown semantics do not erase known SSA inputs. In particular, an
      // unresolved indirect transfer still depends on its computed target.
      // Follow only those inputs, using the same bounded traversal and stack
      // boundaries as other statements; nearby instructions are not evidence.
      const seen = new Set();
      const source = mergeSource(sourceForInst(inst, 'unsupported instruction'),
        ...(inst.args || []).map(arg => dependencySource(valueOf(arg), ctx, seen)));
      out.push(retainControlRenderLine(line('stmt', indent, `__asm(${JSON.stringify(inst.text || 'unknown')});`, inst.row, inst.address, { source }),
        inst, 'unsupported-statement', { op:inst.op }, ctx)); ctx.unknown++;
      ctx.evidence.push(evidenceOf(inst, 'unsupported IR instruction retained faithfully'));
    }
  }
  resetInitialValueOwner(ctx);
  return term;
}

/** Recover canonical SSA induction variables. */
export function recoverInductionVariables(ir, ctx = null) {
  const out = [];
  for (const loop of ir.loops || []) {
    const block = ir.blocks[loop.header];
    for (const phi of block?.phis || []) {
      if (!phi.dst || (phi.incoming || []).length !== 2) continue;
      const outside = phi.incoming.find((x) => !loop.nodes.has(x.from));
      const inside = phi.incoming.find((x) => loop.nodes.has(x.from));
      if (!outside || !inside) continue;
      const stepDef = inside.value?.def;
      if (!stepDef || stepDef.op !== OP.BIN || !['add', 'sub'].includes(stepDef.sub)) continue;
      const a = valueOf(stepDef.args?.[0]), b = valueOf(stepDef.args?.[1]);
      let step = null;
      if (sameValue(a, phi.dst) && b?.const != null) step = stepDef.sub === 'add' ? b.const : -b.const;
      else if (stepDef.sub === 'add' && sameValue(b, phi.dst) && a?.const != null) step = a.const;
      if (step == null || step === 0n) continue;
      const term = blockTerm(block);
      if (!term || term.op !== OP.CBR) continue;
      const name = `i${out.length || ''}`;
      out.push({ loop, phi, value: phi.dst, name, init: outside.value, step, conditionInst: term,
        initText: ctx ? renderValue(outside.value, ctx) : null,
        conditionText: ctx ? renderBranchCondition(term, ctx) : null });
    }
  }
  return out;
}

function inductionUsedOutsideLoop(iv, loop, ctx) {
  if (!iv?.value || !loop?.nodes) return false;
  const queue = [iv.value];
  const visited = new Set([iv.value.id]);
  while (queue.length) {
    const cur = queue.shift();
    for (const u of cur.uses || []) {
      if (!u) continue;
      if (u.block != null && !loop.nodes.has(u.block)) return true;
      if (u.dst && !visited.has(u.dst.id)) {
        if (u.op === OP.PHI && u.block != null && loop.nodes.has(u.block)) continue;
        if (ctx?.materialNames?.has?.(u.dst.id)) continue;
        visited.add(u.dst.id);
        queue.push(u.dst);
      }
    }
  }
  for (const ret of ctx?.returnInsts || []) {
    if (ret?.block != null && !loop.nodes.has(ret.block)) {
      const rv = returnValueAt(ret, ctx);
      if (rv && visited.has(rv.id)) return true;
    }
  }
  return false;
}

function blockHasObservableStatements(block, ctx) {
  const term = blockTerm(block);
  for (const inst of block?.insts || []) {
    if (inst === term) continue;
    if (inst.op === OP.BIN && inst.dst && ctx.materialNames.get(inst.dst.id) === `vec_${inst.dst.id}`) return true;
    if (inst.op === OP.LOAD) {
      if (inst.dst && ctx.materialNames.has(inst.dst.id)) return true;
    } else if (inst.op === OP.STORE) {
      if (!isMechanicalStackSpill(inst, ctx)) return true;
    } else if (inst.op === OP.CALL) {
      const c = callRecord(inst, ctx);
      if (!shouldFoldRuntimeCall(c.name, { expert: ctx.opts.expert })) return true;
    } else if (inst.op === OP.UNKNOWN) {
      return true;
    }
  }
  return false;
}

function backedgePhisConflictWithConditionOrExit(loop, exit, cond, ctx) {
  const backedgeCopies = activeEdgeCopies(loop.header, loop.header, ctx).filter((c) => c.value?.id !== c.dstId);
  if (!backedgeCopies.length) return false;
  const written = backedgeCopies.map((c) => c.dstName).filter(Boolean);
  for (const name of written) {
    if (exprReferencesIdent(cond, name)) return true;
  }
  const exitCopies = activeEdgeCopies(loop.header, exit, ctx).filter((c) => c.value?.id !== c.dstId);
  for (const ec of exitCopies) {
    resetInitialValueOwner(ctx);
    const rhs = renderValue(ec.value, ctx);
    for (const name of written) {
      if (exprReferencesIdent(rhs, name)) return true;
    }
  }
  resetInitialValueOwner(ctx);
  const outsideRetValIds = new Set();
  for (const ret of ctx.returnInsts || []) {
    if (!ret || ret.args?.length || ret.block == null || loop.nodes.has(ret.block)) continue;
    const rv = returnValueAt(ret, ctx);
    if (rv?.id != null) outsideRetValIds.add(rv.id);
  }
  for (const c of backedgeCopies) {
    const phiDst = c.phi?.dst || (ctx.ir?.values || []).find((v) => v?.id === c.dstId);
    if (!phiDst) continue;
    const seen = new Set();
    const queue = [phiDst];
    while (queue.length) {
      const cur = queue.pop();
      if (!cur || seen.has(cur.id)) continue;
      seen.add(cur.id);
      if (outsideRetValIds.has(cur.id)) return true;
      for (const use of cur.uses || []) {
        if (!use || use === cur.def || use.clobbered) continue;
        if (use.op === OP.PHI) {
          for (const inc of use.incoming || []) {
            if (inc?.value !== cur) continue;
            if (inc.from != null && !loop.nodes.has(inc.from)) return true;
          }
          continue;
        }
        if (use.block != null && !loop.nodes.has(use.block)) return true;
        if (use.dst && !ctx.materialNames?.has(use.dst.id)) {
          queue.push(use.dst);
        }
      }
    }
  }
  return false;
}

function loopRender(loop, block, term, ctx, state, indent, stop) {
  if (!term || term.op !== OP.CBR || block.succ.length !== 2) return null;
  const { yes, no } = branchSucc(ctx.ir, block, term, ctx);
  const yesInside = loop.nodes.has(yes), noInside = loop.nodes.has(no);
  if (yesInside === noInside) return null;
  const bodyStart = yesInside ? yes : no;
  const exit = yesInside ? no : yes;
  if (loopExitHasCompetingPhiEdges(loop, exit, ctx)) return null;
  const earlyReturnProof = loop.exits.size === 1 ? null : provenTerminalLoopExits(loop, exit, ctx, state);
  if (loop.exits.size !== 1 && !earlyReturnProof) return null;
  const invert = !yesInside;
  const isSelfLoop = bodyStart === loop.header;
  const hasHeaderStmts = blockHasObservableStatements(block, ctx);
  if (isSelfLoop || hasHeaderStmts) {
    const lines = [retainControlRenderLine(line('ctrl', indent, 'do {', term.row, term.address, { source: controlSource(term, ctx) }),
      term, 'while-loop', { header:loop.header, bodyStart, exit, invert, inductionValueId:null }, ctx)];
    emitBlockStatements(block, lines, ctx, indent + 1);
    if (isSelfLoop) {
      const cond = renderBranchCondition(term, ctx, invert);
      if (backedgePhisConflictWithConditionOrExit(loop, exit, cond, ctx)) {
        const exitCond = renderBranchCondition(term, ctx, !invert);
        lines.push(line('ctrl', indent + 1, `if (${exitCond}) break;`, term.row, term.address, { source: controlSource(term, ctx) }));
        emitPhiCopiesForEdge(loop.header, loop.header, lines, ctx, indent + 1, term);
        lines.push(line('ctrl', indent, '} while (1);', term.row, term.address, { source: controlSource(term, ctx) }));
      } else {
        emitPhiCopiesForEdge(loop.header, loop.header, lines, ctx, indent + 1, term);
        lines.push(line('ctrl', indent, `} while (${cond});`, term.row, term.address, { source: controlSource(term, ctx) }));
      }
      emitPhiCopiesForEdge(loop.header, exit, lines, ctx, indent, term);
    } else {
      const exitCond = renderBranchCondition(term, ctx, !invert);
      lines.push(line('ctrl', indent + 1, `if (${exitCond}) break;`, term.row, term.address, { source: controlSource(term, ctx) }));
      emitPhiCopiesForEdge(loop.header, bodyStart, lines, ctx, indent + 1, term);
      const local = { ...state, activeLoop: loop, loopHeader: loop.header, loopExit: exit,
        loopBreakProof:provenSingleExitLoop(loop, exit, ctx, state), loopEarlyReturnProof:earlyReturnProof };
      emitRegion(bodyStart, loop.header, lines, ctx, local, indent + 1, loop.nodes, term);
      lines.push(line('ctrl', indent, '} while (1);', term.row, term.address, { source: controlSource(term, ctx) }));
      emitPhiCopiesForEdge(loop.header, exit, lines, ctx, indent, term);
    }
    return { lines, next: exit === stop ? stop : exit, emittedHeader: true };
  }
  const iv = ctx.inductions.find((x) => x.loop.header === loop.header);
  let head, form = 'while-loop';
  if (iv && iv.init && iv.conditionInst === term && (!ctx.phiLowering || ctx.phiLowering.skippedPhiIds.has(iv.value.id))) {
    form = 'for-loop';
    (ctx.emittedInductionNames ??= new Map()).set(iv.value.id, iv.name);
    ctx.materialNames.set(iv.value.id, iv.name);
    ctx.exprCache.clear();
    const init = renderValue(iv.init, ctx, { ignoreMaterial: true });
    let cond = renderBranchCondition(term, ctx, invert);
    const step = iv.step === 1n ? `${iv.name}++` : iv.step === -1n ? `${iv.name}--` : `${iv.name} += ${iv.step}`;
    const ivType = typeNameOf(ctx.types.values.get(iv.value.id)) === 'unknown' ? 'int64' : typeNameOf(ctx.types.values.get(iv.value.id));
    if (inductionUsedOutsideLoop(iv, loop, ctx)) {
      (ctx.hoistedInductionDecls ??= new Map()).set(iv.name, ivType);
      head = `for (${iv.name} = ${init}; ${cond}; ${step})`;
    } else {
      head = `for (${ivType} ${iv.name} = ${init}; ${cond}; ${step})`;
    }
  } else head = `while (${renderBranchCondition(term, ctx, invert)})`;
  const lines = [retainControlRenderLine(line('ctrl', indent, `${head} {`, term.row, term.address, { source: controlSource(term, ctx) }),
    term, form, { header:loop.header, bodyStart, exit, invert, inductionValueId:form === 'for-loop' ? iv.value.id : null }, ctx)];
  emitPhiCopiesForEdge(loop.header, bodyStart, lines, ctx, indent + 1, term);
  const local = { ...state, activeLoop: loop, loopHeader: loop.header, loopExit: exit,
    loopBreakProof:provenSingleExitLoop(loop, exit, ctx, state), loopEarlyReturnProof:earlyReturnProof };
  emitRegion(bodyStart, loop.header, lines, ctx, local, indent + 1, loop.nodes, term);
  lines.push(line('ctrl', indent, '}'));
  emitPhiCopiesForEdge(loop.header, exit, lines, ctx, indent, term);
  return { lines, next: exit === stop ? stop : exit, emittedHeader: false };
}

// Bind a conditional `break` to the existing loop record.  This is deliberately
// a proof over the canonical loop data, not another loop detector: the header,
// membership, latches, and exit set were all materialized by analyzeGraph.
function provenSingleExitLoop(loop, exit, ctx, state) {
  if (!loop || exit == null || state.activeLoop === loop) return null;
  const nodes = loop.nodes;
  const graph = ctx.graph;
  if (graph.loopAnalysis?.complete !== true || !nodes?.has?.(loop.header)
      || !loop.exits?.has?.(exit) || loop.exits.size !== 1
      || !provenBranchPredicate(blockTerm(ctx.ir.blocks[loop.header]))) return null;
  const latches = [...(loop.latches || [])];
  if (!latches.length) return null;
  const entry = Number.isInteger(ctx.ir.entry) ? ctx.ir.entry : 0;
  const externalHeaderPredecessors = (graph.predecessors?.[loop.header] || [])
    .filter((predecessor) => !nodes.has(predecessor));
  if (loop.header === entry ? externalHeaderPredecessors.length !== 0 : externalHeaderPredecessors.length !== 1) return null;
  for (const node of nodes) {
    const term = blockTerm(ctx.ir.blocks[node]);
    if (graph.dominators?.[node]?.has?.(loop.header) !== true || (node !== loop.header && state.visited.has(node))
        || (term?.op === OP.CBR && !provenBranchPredicate(term))
        || (ctx.ir.blocks[node]?.insts || []).some((inst) => inst.op === OP.UNKNOWN)) return null;
    for (const predecessor of graph.predecessors?.[node] || []) {
      if (!nodes.has(predecessor) && node !== loop.header) return null;
    }
  }
  for (const latch of latches) {
    const latchBlock = ctx.ir.blocks[latch];
    if (!latchBlock || !(latchBlock.succ || []).includes(loop.header)
        || !graph.backEdges?.some?.((edge) => edge.from === latch && edge.to === loop.header)) return null;
  }
  // A child loop receives its own activeLoop record in loopRender.  A target
  // outside that record is never treated as this loop's break.
  return Object.freeze({ loop, header:loop.header, exit });
}

function phiTransitionFrom(block, predecessor) {
  for (const phi of block?.phis || []) {
    const incoming = phi?.incoming;
    if (!Array.isArray(incoming) || !incoming.some((edge) => edge?.from === predecessor)) return false;
  }
  return true;
}

// A loop may have a normal guard exit plus a direct terminal return from its
// body.  Those are not interchangeable `break` destinations: the return arm
// carries its own stores/calls and bypasses the normal continuation.  Admit the
// shape only when every non-guard exit is a direct, single-owner return block.
function provenTerminalLoopExits(loop, normalExit, ctx, state) {
  if (!loop || normalExit == null || state.activeLoop != null) return null;
  const graph = ctx.graph;
  const blocks = ctx.ir.blocks || [];
  const nodes = loop.nodes;
  const header = loop.header;
  const headerBlock = blocks[header];
  if (graph.loopAnalysis?.complete !== true || !nodes?.has?.(header) || !headerBlock || !provenBranchPredicate(blockTerm(headerBlock))
      || !loop.exits?.has?.(normalExit) || loop.exits.size < 2) return null;
  const latches = [...(loop.latches || [])];
  if (latches.length !== 1) return null;
  const latch = latches[0];
  if (!(blocks[latch]?.succ || []).includes(header)
      || !graph.backEdges?.some?.((edge) => edge.from === latch && edge.to === header)) return null;

  for (const node of nodes) {
    const term = blockTerm(blocks[node]);
    if (graph.dominators?.[node]?.has?.(header) !== true || (node !== header && state.visited.has(node))
        || (term?.op === OP.CBR && !provenBranchPredicate(term))
        || ![OP.BR, OP.CBR].includes(term?.op)) return null;
    if ((blocks[node]?.insts || []).some((inst) => inst.op === OP.UNKNOWN)) return null;
    for (const predecessor of graph.predecessors?.[node] || []) {
      if (!nodes.has(predecessor) && node !== header) return null;
    }
  }
  const externalHeaderPredecessors = (graph.predecessors?.[header] || []).filter((predecessor) => !nodes.has(predecessor));
  const entry = Number.isInteger(ctx.ir.entry) ? ctx.ir.entry : 0;
  if (header === entry ? externalHeaderPredecessors.length !== 0 : externalHeaderPredecessors.length !== 1) return null;
  if (!phiTransitionFrom(blocks[normalExit], header)) return null;

  // Nested ownership is intentionally excluded from this root fix.  A child
  // return is safe only after a separate proof that it does not bypass parent
  // cleanup, so it remains faithful rather than becoming a parent-loop exit.
  for (const candidate of graph.loops || []) {
    if (candidate === loop || !candidate?.nodes || candidate.nodes.size <= nodes.size) continue;
    if ([...nodes].every((node) => candidate.nodes.has(node))) return null;
  }

  const earlyTargets = new Set();
  for (const node of nodes) {
    for (const target of blocks[node]?.succ || []) {
      if (nodes.has(target)) continue;
      if (node === header && target === normalExit) continue;
      const targetBlock = blocks[target];
      if (!targetBlock || blockTerm(targetBlock)?.op !== OP.RET || (targetBlock.succ || []).length !== 0) return null;
      const targetPredecessors = graph.predecessors?.[target] || [];
      if (targetPredecessors.length !== 1 || targetPredecessors[0] !== node) return null;
      if (!phiTransitionFrom(targetBlock, node)) return null;
      earlyTargets.add(target);
    }
  }
  if (!earlyTargets.size) return null;

  const budget = state.terminalProofBudget;
  const proofCost = 12 + nodes.size * 3 + earlyTargets.size * 2;
  if (!budget || budget.remaining < proofCost) return null;
  budget.remaining -= proofCost;
  return Object.freeze({ loop, header, normalExit, targets:Object.freeze([...earlyTargets].sort((a, b) => a - b)) });
}

function emitRegion(start, stop, out, ctx, state, indent, allowed = null, fromTerm = null) {
  let bi = start, guard = 0, prevTerm = fromTerm;
  while (bi != null && bi !== stop && guard++ < MAX_BLOCKS) {
    resetInitialValueOwner(ctx);
    if (allowed && !allowed.has(bi)) {
      if (state.activeLoop && bi === state.loopExit) {
        out.push(retainControlRenderLine(
          line('ctrl', indent, 'break;', prevTerm?.row ?? null, prevTerm?.address ?? null, { source: prevTerm ? controlSource(prevTerm, ctx) : jumpTargetSource(bi, ctx) }),
          prevTerm ?? null, 'loop-break', { target: bi, header: state.loopHeader }, ctx));
        return;
      }
      state.gotoTargets?.add(bi);
      const gotoSource = prevTerm
        ? mergeSource(controlSource(prevTerm, ctx), jumpTargetSource(bi, ctx))
        : jumpTargetSource(bi, ctx);
      out.push(retainControlRenderLine(
        line('stmt', indent, `goto loc_${hex(ctx.blockAddress(bi))};`, prevTerm?.row ?? null, prevTerm?.address ?? null, { source: gotoSource }),
        prevTerm ?? null, 'revisit-goto', { target: bi, stop, loopHeader: state.loopHeader ?? null }, ctx));
      state.gotos++;
      return;
    }
    if (state.activeLoop && bi === state.loopHeader) {
      out.push(retainControlRenderLine(
        line('ctrl', indent, 'continue;', prevTerm?.row ?? null, prevTerm?.address ?? null, { source: prevTerm ? controlSource(prevTerm, ctx) : jumpTargetSource(bi, ctx) }),
        prevTerm ?? null, 'loop-continue', { target: bi, header: state.loopHeader }, ctx));
      return;
    }
    if (state.visited.has(bi)) {
      // HEX-C4-03: a residual goto is a control-flow claim, so it must carry
      // the canonical origin of both the jumping instruction (when known) and
      // the block it jumps into. Attributing a revisit goto solely to its
      // target block causes downstream control projection to misclassify it as
      // belonging to the target block rather than the predecessor branch.
      state.gotoTargets?.add(bi);
      const gotoSource = prevTerm
        ? mergeSource(controlSource(prevTerm, ctx), jumpTargetSource(bi, ctx))
        : jumpTargetSource(bi, ctx);
      out.push(retainControlRenderLine(
        line('stmt', indent, `goto loc_${hex(ctx.blockAddress(bi))};`, prevTerm?.row ?? null, prevTerm?.address ?? null, { source: gotoSource }),
        prevTerm ?? null, 'revisit-goto', { target:bi, stop, loopHeader:state.loopHeader ?? null }, ctx));
      state.gotos++; return;
    }
    state.visited.add(bi);
    const block = ctx.ir.blocks[bi];
    if (!block) return;
    const currentBi = bi;
    const blockStartLen = out.length;
    try {

    const loop = ctx.graph.loopByHeader.get(bi);
    const term = blockTerm(block);
    // Reuse the same natural-loop emitter inside a containing loop. Every
    // inner node and exit must remain in the parent's body; a cross-level exit
    // still needs an explicit edge rather than an inner break with new meaning.
    const nestedLoop = loop && state.activeLoop && loop.header !== state.loopHeader
      && loop.nodes.size < state.activeLoop.nodes.size
      && [...loop.nodes].every(node => state.activeLoop.nodes.has(node))
      && [...loop.exits].every(exit => state.activeLoop.nodes.has(exit))
      // loopRender emits header statements before the loop. A newly nested
      // loop must not move a repeated statement out of it. LOAD expressions
      // remain in the condition/body and are evaluated on each iteration.
      && block.insts.every(inst => ![OP.CALL,OP.STORE,OP.UNKNOWN,OP.CLOBBER].includes(inst.op));
    let term2;
    if (loop && (!state.activeLoop || nestedLoop)) {
      const lr = loopRender(loop, block, term, ctx, state, indent, stop);
      if (lr) {
        if (!lr.emittedHeader) term2 = emitBlockStatements(block, out, ctx, indent);
        else term2 = term;
        out.push(...lr.lines);
        prevTerm = term2 ?? term ?? block.insts?.[block.insts.length - 1] ?? null;
        bi = lr.next;
        continue;
      }
      term2 = emitBlockStatements(block, out, ctx, indent);
    } else {
      term2 = emitBlockStatements(block, out, ctx, indent);
    }
    if (!term2) {
      const lastInst = block.insts?.[block.insts.length - 1] ?? null;
      const next = block.succ.length === 1 ? block.succ[0] : null;
      if (next != null) emitPhiCopiesForEdge(bi, next, out, ctx, indent, lastInst);
      prevTerm = lastInst; bi = next; continue;
    }
    if (term2.op === OP.RET) {
      const rv = returnValueAt(term2, ctx);
      const text = renderReturnStatement(rv, ctx);
      const node = line('stmt', indent, text, term2.row, term2.address, { source: mergeSource(dependencySource(rv, ctx), sourceForInst(term2, 'return')) });
      retainStatementRenderLine(node, term2, rv, ctx);
      out.push(node); ctx.evidence.push(evidenceOf(term2, 'return')); return;
    }
    if (term2.op === OP.BR) {
      if (emitNonlocalBranch(term2, out, ctx, indent)) return;
      const next = block.succ[0] ?? null;
      if (next != null) emitPhiCopiesForEdge(bi, next, out, ctx, indent, term2);
      if (state.activeLoop && next === state.loopHeader) { out.push(retainControlRenderLine(line('ctrl', indent, 'continue;', term2.row, term2.address, { source: controlSource(term2, ctx) }),
        term2, 'loop-continue', { target:next, header:state.loopHeader }, ctx)); return; }
      if (state.activeLoop && next === state.loopExit) { out.push(retainControlRenderLine(line('ctrl', indent, 'break;', term2.row, term2.address, { source: controlSource(term2, ctx) }),
        term2, 'loop-break', { target:next, header:state.loopHeader }, ctx)); return; }
      if (next === stop) return;
      if (next != null && !state.visited.has(next) && (!allowed || allowed.has(next))) { prevTerm = term2; bi = next; continue; }
      if (next != null) { state.gotoTargets?.add(next); out.push(retainControlRenderLine(line('stmt', indent, `goto loc_${hex(ctx.blockAddress(next))};`, term2.row, term2.address, { source: mergeSource(controlSource(term2, ctx), jumpTargetSource(next, ctx)) }),
        term2, 'residual-branch-goto', { target:next, stop }, ctx)); state.gotos++; }
      return;
    }
    if (term2.op === OP.CBR) {
      const sw = ctx.switchByRow.get(term2.row);
      if (sw) {
        const expr = sw.expr || renderValue(reachingRegisterValue(ctx.ir, term2, sw.reg || 'x0'), ctx);
        out.push(retainControlRenderLine(line('ctrl', indent, `switch (${expr}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
          term2, 'switch-header', { switch:sw }, ctx));
        for (const c of sw.cases || []) {
          state.gotoTargets?.add(c.block);
          if (hasPhiCopiesForEdge(bi, c.block, ctx)) {
            out.push(line('ctrl', indent + 1, `case ${c.value}: {`, null, null, { source: jumpTargetSource(c.block, ctx) }));
            emitPhiCopiesForEdge(bi, c.block, out, ctx, indent + 2, term2);
            out.push(retainControlRenderLine(line('stmt', indent + 2, `goto loc_${hex(ctx.blockAddress(c.block))};`, null, null, { source: jumpTargetSource(c.block, ctx) }),
              term2, 'switch-case-goto', { switch:sw, case:c }, ctx));
            out.push(line('ctrl', indent + 1, '}'));
          } else {
            out.push(retainControlRenderLine(line('ctrl', indent + 1, `case ${c.value}: goto loc_${hex(ctx.blockAddress(c.block))};`, null, null, { source: jumpTargetSource(c.block, ctx) }),
              term2, 'switch-case-goto', { switch:sw, case:c }, ctx));
          }
        }
        if (sw.defaultBlock != null) {
          state.gotoTargets?.add(sw.defaultBlock);
          if (hasPhiCopiesForEdge(bi, sw.defaultBlock, ctx)) {
            out.push(line('ctrl', indent + 1, 'default: {', null, null, { source: jumpTargetSource(sw.defaultBlock, ctx) }));
            emitPhiCopiesForEdge(bi, sw.defaultBlock, out, ctx, indent + 2, term2);
            out.push(retainControlRenderLine(line('stmt', indent + 2, `goto loc_${hex(ctx.blockAddress(sw.defaultBlock))};`, null, null, { source: jumpTargetSource(sw.defaultBlock, ctx) }),
              term2, 'switch-default-goto', { switch:sw, target:sw.defaultBlock }, ctx));
            out.push(line('ctrl', indent + 1, '}'));
          } else {
            out.push(retainControlRenderLine(line('ctrl', indent + 1, `default: goto loc_${hex(ctx.blockAddress(sw.defaultBlock))};`, null, null, { source: jumpTargetSource(sw.defaultBlock, ctx) }),
              term2, 'switch-default-goto', { switch:sw, target:sw.defaultBlock }, ctx));
          }
        }
        out.push(line('ctrl', indent, '}')); state.gotos += (sw.cases || []).length + (sw.defaultBlock != null ? 1 : 0); return;
      }
      const branch = branchSucc(ctx.ir, block, term2, ctx);
      const { yes, no } = branch;
      // A body edge to a direct return block is structurally an early return,
      // not a break.  The proof was attached by loopRender only after checking
      // exact loop ownership, normal guard exit, target predecessor ownership,
      // PHI inputs, side entries, and the bounded canonical loop facts.
      const earlyReturnProof = state.loopEarlyReturnProof;
      const earlyTarget = earlyReturnProof?.targets?.includes(yes) ? yes
        : earlyReturnProof?.targets?.includes(no) ? no : null;
      if (branch.exact && provenBranchPredicate(term2) && earlyReturnProof?.loop === state.activeLoop && earlyTarget != null
          && ((yes === earlyTarget && no === earlyReturnProof.header)
            || (no === earlyTarget && yes === earlyReturnProof.header))
          && earlyReturnProof.loop.nodes.has(bi)
          && phiTransitionFrom(ctx.ir.blocks[earlyTarget], bi)) {
        const invert = no === earlyTarget;
        const cond = renderBranchCondition(term2, ctx, invert);
        out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source:controlSource(term2, ctx) }),
          term2, 'one-sided-if', { yes, no, earlyReturn:true, target:earlyTarget, header:earlyReturnProof.header, invert }, ctx));
        emitPhiCopiesForEdge(bi, earlyTarget, out, ctx, indent + 1, term2);
        emitRegion(earlyTarget, null, out, ctx, state, indent + 1, null, term2);
        out.push(line('ctrl', indent, '}'));
        emitPhiCopiesForEdge(bi, earlyReturnProof.header, out, ctx, indent, term2);
        return;
      }
      // A conditional whose two proven targets are this loop's own header and
      // its one canonical exit is a source `break`.  This does not infer a
      // break from an arbitrary outward branch: the loop renderer attached an
      // exact ownership/exit proof above, the edge source remains a member, and
      // every PHI at the destination explicitly accepts this predecessor.
      const breakProof = state.loopBreakProof;
      const breakTarget = breakProof?.exit;
      const continueTarget = breakProof?.header;
      if (branch.exact && provenBranchPredicate(term2) && breakProof?.loop === state.activeLoop
          && breakTarget != null && continueTarget != null
          && ((yes === breakTarget && no === continueTarget) || (no === breakTarget && yes === continueTarget))
          && breakProof.loop.nodes.has(bi)
          && !breakProof.loop.nodes.has(breakTarget)
          && phiTransitionFrom(ctx.ir.blocks[breakTarget], bi)) {
        const invert = no === breakTarget;
        const cond = renderBranchCondition(term2, ctx, invert);
        const breakNode = retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source:controlSource(term2, ctx) }),
          term2, 'loop-break', { target:breakTarget, header:continueTarget, conditional:true, invert }, ctx);
        out.push(breakNode);
        emitPhiCopiesForEdge(bi, breakTarget, out, ctx, indent + 1, term2);
        out.push(retainControlRenderLine(line('ctrl', indent + 1, 'break;', term2.row, term2.address, { source:mergeSource(controlSource(term2, ctx), jumpTargetSource(breakTarget, ctx)) }),
          term2, 'loop-break', { target:breakTarget, header:continueTarget, conditional:true, invert }, ctx));
        out.push(line('ctrl', indent, '}'));
        emitPhiCopiesForEdge(bi, continueTarget, out, ctx, indent, term2);
        return;
      }
      const join = ctx.graph.immediatePostDominators?.[bi];
      const structural = join != null && join !== bi && yes != null && no != null && (!allowed || (allowed.has(yes) && allowed.has(no)));
      if (structural) {
        const region = beginConditionalRegion(ctx, out, state);
        let separator = null, close;
        const yesEmpty = yes === join;
        const noEmpty = no === join;
        if (yesEmpty !== noEmpty) {
          const invert = yesEmpty;
          const bodyStart = yesEmpty ? no : yes;
          const cond = renderBranchCondition(term2, ctx, invert);
          out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
            term2, 'one-sided-if', { yes, no, join, invert, bodyStart }, ctx));
          startConditionalArm(region, out);
          emitPhiCopiesForEdge(bi, bodyStart, out, ctx, indent + 1, term2);
          emitRegion(bodyStart, join, out, ctx, state, indent + 1, allowed, term2);
          finishConditionalArm(region, out, state, yesEmpty ? 'no' : 'yes', ctx);
          if (hasPhiCopiesForEdge(bi, join, ctx)) {
            separator = line('ctrl', indent, '} else {'); out.push(separator);
            startConditionalArm(region, out);
            emitPhiCopiesForEdge(bi, join, out, ctx, indent + 1, term2);
            finishConditionalArm(region, out, state, yesEmpty ? 'yes' : 'no', ctx);
          }
          close = line('ctrl', indent, '}'); out.push(close);
        } else {
          const cond = renderBranchCondition(term2, ctx);
          out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
            term2, 'if-else', { yes, no, join }, ctx));
          startConditionalArm(region, out);
          emitPhiCopiesForEdge(bi, yes, out, ctx, indent + 1, term2);
          emitRegion(yes, join, out, ctx, state, indent + 1, allowed, term2);
          finishConditionalArm(region, out, state, 'yes', ctx);
          separator = line('ctrl', indent, '} else {'); out.push(separator);
          startConditionalArm(region, out);
          emitPhiCopiesForEdge(bi, no, out, ctx, indent + 1, term2);
          emitRegion(no, join, out, ctx, state, indent + 1, allowed, term2);
          finishConditionalArm(region, out, state, 'no', ctx);
          close = line('ctrl', indent, '}'); out.push(close);
        }
        finishConditionalRegion(region, out, ctx, term2,
          { header:bi, yes, no, join, invert:yesEmpty !== noEmpty && yesEmpty, form:(yesEmpty !== noEmpty && !separator) ? 'one-sided-if' : 'if-else' }, separator, close);
        prevTerm = null; bi = join; continue;
      }
      const earlyExit = join == null && branch.exact
        ? earlyExitConditionalContinuation(bi, yes, no, ctx, state, stop, allowed) : null;
      if (earlyExit) {
        const cond = renderBranchCondition(term2, ctx, earlyExit.invert);
        const needsElseForPhi = earlyExit.bodyReachesContinuation && hasPhiCopiesForEdge(bi, earlyExit.continuation, ctx);
        out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
          term2, needsElseForPhi ? 'if-else' : 'one-sided-if', { yes, no, join:earlyExit.continuation, invert:earlyExit.invert,
            bodyStart:earlyExit.bodyStart, earlyExit:true }, ctx));
        emitPhiCopiesForEdge(bi, earlyExit.bodyStart, out, ctx, indent + 1, term2);
        emitRegion(earlyExit.bodyStart, earlyExit.continuation, out, ctx, state, indent + 1, allowed, term2);
        if (needsElseForPhi) {
          out.push(line('ctrl', indent, '} else {'));
          emitPhiCopiesForEdge(bi, earlyExit.continuation, out, ctx, indent + 1, term2);
          out.push(line('ctrl', indent, '}'));
        } else {
          out.push(line('ctrl', indent, '}'));
          emitPhiCopiesForEdge(bi, earlyExit.continuation, out, ctx, indent, term2);
        }
        prevTerm = null; bi = earlyExit.continuation; continue;
      }
      const sharedEarlyExit = join == null && branch.exact
        ? sharedEarlyExitContinuation(bi, yes, no, ctx, state, allowed) : null;
      if (sharedEarlyExit) {
        const cond = renderBranchCondition(term2, ctx);
        out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
          term2, 'if-else', { yes, no, join:sharedEarlyExit.continuation, earlyExitShared:true }, ctx));
        emitPhiCopiesForEdge(bi, yes, out, ctx, indent + 1, term2);
        emitRegion(yes, sharedEarlyExit.continuation, out, ctx, state, indent + 1, allowed, term2);
        out.push(line('ctrl', indent, '} else {'));
        emitPhiCopiesForEdge(bi, no, out, ctx, indent + 1, term2);
        emitRegion(no, sharedEarlyExit.continuation, out, ctx, state, indent + 1, allowed, term2);
        out.push(line('ctrl', indent, '}'));
        prevTerm = null; bi = sharedEarlyExit.continuation; continue;
      }
      const terminal = join == null && branch.exact
        ? terminalConditionalPartition(bi, yes, no, ctx, state, allowed) : null;
      if (terminal) {
        const cond = renderBranchCondition(term2, ctx);
        out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) {`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
          term2, 'if-else', { yes, no, join:null, terminal:true }, ctx));
        emitPhiCopiesForEdge(bi, yes, out, ctx, indent + 1, term2);
        emitRegion(yes, null, out, ctx, state, indent + 1, allowed, term2);
        out.push(line('ctrl', indent, '} else {'));
        emitPhiCopiesForEdge(bi, no, out, ctx, indent + 1, term2);
        emitRegion(no, null, out, ctx, state, indent + 1, allowed, term2);
        out.push(line('ctrl', indent, '}'));
        return;
      }
      const cond = renderBranchCondition(term2, ctx);
      if (yes != null) {
        state.gotoTargets?.add(yes);
        if (hasPhiCopiesForEdge(bi, yes, ctx)) {
          const copyLines = [];
          emitPhiCopiesForEdge(bi, yes, copyLines, ctx, indent + 1, term2);
          if (copyLines.length) {
            const copyStmts = copyLines.map((l) => l.text).join(' ');
            out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) { ${copyStmts} goto loc_${hex(ctx.blockAddress(yes))}; }`, term2.row, term2.address, { source: mergeSource(controlSource(term2, ctx), jumpTargetSource(yes, ctx)) }),
              term2, 'residual-conditional-goto', { yes, no, join }, ctx));
          } else {
            out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) goto loc_${hex(ctx.blockAddress(yes))};`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
              term2, 'residual-conditional-goto', { yes, no, join }, ctx));
          }
        } else {
          out.push(retainControlRenderLine(line('ctrl', indent, `if (${cond}) goto loc_${hex(ctx.blockAddress(yes))};`, term2.row, term2.address, { source: controlSource(term2, ctx) }),
            term2, 'residual-conditional-goto', { yes, no, join }, ctx));
        }
      }
      if (no != null) {
        state.gotoTargets?.add(no);
        emitPhiCopiesForEdge(bi, no, out, ctx, indent, term2);
        out.push(retainControlRenderLine(line('stmt', indent, `goto loc_${hex(ctx.blockAddress(no))};`, term2.row, term2.address, { source: mergeSource(controlSource(term2, ctx), jumpTargetSource(no, ctx)) }),
          term2, 'residual-false-goto', { yes, no, join }, ctx));
      }
      state.gotos += (yes != null ? 1 : 0) + (no != null ? 1 : 0); return;
    }
    } finally {
      if (state.blockAnchors && !state.blockAnchors.has(currentBi)) {
        if (out.length > blockStartLen) {
          state.blockAnchors.set(currentBi, { firstNode: out[blockStartLen], indent });
        } else {
          const marker = { __emptyBlockAnchor: currentBi, indent };
          out.push(marker);
          state.blockAnchors.set(currentBi, { firstNode: marker, empty: true, indent });
        }
      }
    }
  }
}

export function hasUnbalancedBracesInLines(nodes) {
  let depth = 0;
  let inBlockComment = false;
  for (const n of nodes) {
    const raw = n?.text;
    if (!raw) continue;
    let inString = false;
    let inChar = false;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (inString) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (inChar) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === '\'') inChar = false;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '\'') {
        inChar = true;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth < 0) return true;
      }
    }
  }
  return depth !== 0;
}

function emitNonlocalBranch(term, out, ctx, indent) {
  const target = term.extra?.opaqueExternalTarget;
  if (target != null) {
    const hint = target.address == null ? 'target unverified' : `to 0x${hex(target.address)}`;
    out.push(line('stmt', indent, `__hex_unresolved_external_branch(); /* external branch ${hint}; behavior unknown; no fallthrough */`, term.row, term.address, { source:controlSource(term, ctx) }));
    return true;
  }
  if (!term.extra?.isTailCall || (!term.extra?.name && term.extra?.target == null)) return false;
  const c = callRecord(term, ctx);
  if (c.arityKnown === false && c.resolved.runtime !== 'objc' && isAArch64Context(ctx.ir, ctx.opts)) ctx.unknownTailArity = true;
  const callText = renderCall(term, ctx);
  let text;
  if (ctx?.callerIsVoid) {
    text = `${callText}; return;`;
  } else if (isVoidCalleeTailCall(term, ctx?.opts)) {
    text = ctx?.callerIsVoid === false
      ? `${callText}; return ${zeroReturnLiteralForContext(ctx)};`
      : `${callText}; return;`;
  } else {
    text = `return ${callText};`;
  }
  const node = line('stmt', indent, text, term.row, term.address, {
    source: mergeSource(controlSource(term, ctx), sourceForInst(term, 'tail-call')),
  });
  retainStatementRenderLine(node, term, c, ctx);
  out.push(node);
  ctx.evidence.push(evidenceOf(term, 'tail-call'));
  return true;
}

function faithfulCfg(ctx, indent = 1) {
  const out = [];
  const emittedLabels = new Set();
  const reachable = ctx.graph.reachable || new Set(ctx.ir.blocks.map((b) => b.index));
  for (const bi of [...reachable].sort((a, b) => ctx.ir.blocks[a].startRow - ctx.ir.blocks[b].startRow)) {
    const block = ctx.ir.blocks[bi];
    const labelText = `loc_${hex(ctx.blockAddress(bi))}:`;
    if (!emittedLabels.has(labelText)) {
      emittedLabels.add(labelText);
      const label = line('label', indent, labelText, block.startRow, ctx.blockAddress(bi));
      // Keep the public label shape unchanged; its private producer retains the
      // canonical destination source without inventing a branch instruction.
      out.push(retainControlRenderLine(label, null, 'cfg-label', { target:bi,
        source:sourceOf({ row:block.startRow, address:label.addr, ir:block.insts.map(inst => Object.getOwnPropertyDescriptor(inst, 'id')?.value) }) }, ctx));
    }
    const term = emitBlockStatements(block, out, ctx, indent + 1);
    if (!term) {
      if ((block.succ || []).length === 1) {
        const lastInst = block.insts?.[block.insts.length - 1] ?? null;
        emitPhiCopiesForEdge(bi, block.succ[0], out, ctx, indent + 1, lastInst);
      }
      continue;
    }
    if (term.op === OP.RET) {
      const rv = returnValueAt(term, ctx);
      const node = line('stmt', indent + 1, renderReturnStatement(rv, ctx), term.row, term.address, { source: mergeSource(dependencySource(rv, ctx), sourceForInst(term, 'return')) });
      retainStatementRenderLine(node, term, rv, ctx);
      out.push(node);
    } else if (term.op === OP.CBR) {
      const { yes, no } = branchSucc(ctx.ir, block, term, ctx);
      if (yes != null) {
        const cond = renderBranchCondition(term, ctx);
        if (hasPhiCopiesForEdge(bi, yes, ctx)) {
          const copyLines = [];
          emitPhiCopiesForEdge(bi, yes, copyLines, ctx, indent + 2, term);
          if (copyLines.length) {
            const copyStmts = copyLines.map((l) => l.text).join(' ');
            out.push(retainControlRenderLine(line('ctrl', indent + 1, `if (${cond}) { ${copyStmts} goto loc_${hex(ctx.blockAddress(yes))}; }`, term.row, term.address, { source: mergeSource(controlSource(term, ctx), jumpTargetSource(yes, ctx)) }),
              term, 'cfg-conditional-goto', { yes, no }, ctx));
          } else {
            out.push(retainControlRenderLine(line('ctrl', indent + 1, `if (${cond}) goto loc_${hex(ctx.blockAddress(yes))};`, term.row, term.address, { source: controlSource(term, ctx) }),
              term, 'cfg-conditional-goto', { yes, no }, ctx));
          }
        } else {
          out.push(retainControlRenderLine(line('ctrl', indent + 1, `if (${cond}) goto loc_${hex(ctx.blockAddress(yes))};`, term.row, term.address, { source: controlSource(term, ctx) }),
            term, 'cfg-conditional-goto', { yes, no }, ctx));
        }
      }
      if (no != null) {
        emitPhiCopiesForEdge(bi, no, out, ctx, indent + 1, term);
        out.push(retainControlRenderLine(line('stmt', indent + 1, `goto loc_${hex(ctx.blockAddress(no))};`, term.row, term.address, { source: mergeSource(controlSource(term, ctx), jumpTargetSource(no, ctx)) }),
          term, 'cfg-false-goto', { yes, no }, ctx));
      }
    } else if (term.op === OP.BR) {
      if (emitNonlocalBranch(term, out, ctx, indent + 1)) continue;
      const next = block.succ[0];
      if (next == null) continue;
      emitPhiCopiesForEdge(bi, next, out, ctx, indent + 1, term);
      out.push(retainControlRenderLine(line('stmt', indent + 1, `goto loc_${hex(ctx.blockAddress(next))};`, term.row, term.address, { source: mergeSource(controlSource(term, ctx), jumpTargetSource(next, ctx)) }),
        term, 'cfg-branch-goto', { target:next }, ctx));
    }
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const cur = out[i];
    if (!cur || cur.kind === 'comment' || !String(cur.text || '').trim()) continue;
    if (cur.kind === 'label') {
      out.push(line('stmt', indent + 1, ';', cur.row, cur.addr));
    }
    break;
  }
  return out;
}

function summarize(lines, ctx) {
  const text = lines.map((l) => l.text).join('\n');
  const rmw = text.match(/(self->\w+)\s*=\s*max\(\1\s*-\s*([^,]+),\s*0\)/);
  if (rmw) return `${rmw[1].replace('self->', '')}から${rmw[2].trim()}を引き、0未満にならないよう制限して保存しています。`;
  const add = text.match(/(self->\w+)\s*\+=\s*([^;]+)/);
  if (add) return `${add[1].replace('self->', '')}に${add[2].trim()}を加えて保存しています。`;
  if (ctx.evidence.some((e) => e.reason === 'Objective-C dispatch')) return 'Objective-C のメッセージ送信を型・selector 情報付きで呼び出す処理として表現しています。';
  if (ctx.evidence.some((e) => e.reason === 'Swift dispatch')) return 'Swift の呼び出しを ABI 情報付きで呼び出す処理として表現しています。';
  if (ctx.rmw.length) return '同じメモリ位置を読み、計算結果を書き戻す更新処理を行っています。';
  return 'Semantic IR から復元できた処理を、確認できる範囲でC風に表示しています。';
}

function pseudocode(lines) {
  return lines.map((l) => `${'    '.repeat(Math.max(0, l.indent || 0))}${l.text}`).join('\n');
}

function runtimeFromOpts(opts) {
  if (opts.appleRuntime?.runtime === 'mixed') return opts.appleRuntime;
  return buildAppleRuntimeIndex({
    objc: opts.objcRuntimeIndex || opts.objcModel || opts.appleRuntime?.objc || null,
    swift: opts.swiftModel || opts.appleRuntime?.swift || null,
    selectorRefs: opts.selectorRefs || [], selectorStubs: opts.selectorStubs || [], fixups: opts.fixups || [],
  });
}

/** Main IR-first entry point. */
export function decompileSemantic(model, rawOpts = {}) {
  // #10201: an explicit signature prevents implicit receiver forwarding.
  /** @type {ReturnType<typeof applyDecompilerProfile> & { prototype?: { params?: unknown }, functionPrototype?: { params?: unknown }, argTypes?: unknown, paramTypes?: unknown }} */
  const opts = applyDecompilerProfile(rawOpts);
  // Internal re-render inputs (REG-NAMED-GLOBAL-STORAGE); not part of the public options shape.
  /** @type {{ _forceUnnamedGlobals?: unknown, _forceUnnamedValueGlobals?: unknown, _mixedWidthNamedGlobals?: unknown }} */
  const internalGlobalOpts = /** @type {any} */ (opts);
  const ir = opts.ir != null ? opts.ir : irFor(model, {
    rowOfAddress: opts.rowOfAddress,
    ...(typeof opts.symbolFor === 'function' ? { symbolFor: opts.symbolFor } : {}),
  });
  if (!ir || !ir.instructions?.length) return null;
  const runtime = runtimeFromOpts(opts);
  let types = inferSemanticTypes(ir, model, { runtime, abiAdapter: opts.abiAdapter ?? null });
  // #10201: a leaf tail branch has no explicit call inputs. An untouched
  // x0 is the incoming receiver, never an uninitialized local (field test).
  const tail = ir.instructions.at(-1);
  const forwardedReceiver = tail?.extra?.isTailCall && isObjcMsgSendStubName(tail.extra.name)
    && isAArch64Context(ir, opts) && tail.block === (ir.entry || 0)
    && (!types.args.length || types.args[0].reg === 'x0')
    && !opts.prototype?.params && !opts.functionPrototype?.params && !opts.argTypes && !opts.paramTypes && !ir.signature?.params
    && !ir.instructions.some(i => i.op === OP.CALL || i.op === OP.UNKNOWN || /^(?:x|w)0$/.test(i.dst?.reg))
    && !reachingRegisterValue(ir, tail, 'x0', true);
  if (forwardedReceiver && !types.args.length) {
    types = { ...types, args: [{ reg: 'x0', index: 0, type: 'uint64' }] };
  }
  const graph = analyzeGraph(ir.blocks.map((b) => b.succ), ir.entry || 0);
  ir.loops = graph.loops;
  // Post-dominance is already computed by analyzeGraph. Attaching it here is
  // what lets P8-5 read the join point of a conditional from the canonical
  // control-flow analysis instead of deriving a second opinion about it.
  ir.postDominators = graph.postDominators;
  ir.ipdom = graph.immediatePostDominators;
  const rmw = readModifyWrite(ir);
  const firstAddr = model.instructions?.[0]?.address ?? opts.addr ?? 0n;
  const missingAddress = Symbol('missing block address');
  const rowToAddress = new Map();
  for (const block of ir.blocks) rowToAddress.set(block.startRow, missingAddress);
  if (Array.isArray(model.instructions)) {
    for (const inst of model.instructions) {
      if (inst && !Number.isNaN(inst.row) && rowToAddress.get(inst.row) === missingAddress) {
        rowToAddress.set(inst.row, inst.address);
      }
    }
  }
  const funcAddr = opts.addr ?? firstAddr;
  const { sigReturnType, abiReturnType } = resolveEffectiveReturnType(opts, types, funcAddr);
  const ctx = {
    forwardedReceiver: forwardedReceiver ? tail : null,
    ir, model, opts, runtime, types, graph, rmw,
    funcAddr,
    callerReturnType: abiReturnType,
    callerIsVoid: /^void\s*$/i.test(abiReturnType),
    abiReturnType,
    projectionIrObserver:createProjectionIrObserver({ deterministicTransforms:opts.deterministicTransforms === true }),
    rmwByStore: new Map(rmw.map((r) => [r.store.id, r])),
    storedValueAliases: buildStoredValueAliases(ir),
    returnInsts: (ir.instructions || []).filter((i) => i.op === OP.RET),
    exprCache: new Map(), exprGlobalCache: new Map(), exprActive: new Set(), exprNodes: 0,
    callCache: new Map(), callGlobalCache: new Map(), depSourceCache: new Map(), validationBatch: null,
    renderedGlobalLedger: createRenderedGlobalLedger(),
    reservedGlobalNames: new Set(),
    forceUnnamedGlobals: internalGlobalOpts._forceUnnamedGlobals instanceof Set ? internalGlobalOpts._forceUnnamedGlobals : null,
    forceUnnamedValueGlobals: internalGlobalOpts._forceUnnamedValueGlobals instanceof Set ? internalGlobalOpts._forceUnnamedValueGlobals : null,
    mixedWidthNamedGlobals: internalGlobalOpts._mixedWidthNamedGlobals instanceof Map ? internalGlobalOpts._mixedWidthNamedGlobals : null,
    callByRow: (() => {
      const map = new Map();
      for (const c of model.calls || []) {
        if (c && !map.has(c.row)) map.set(c.row, c);
      }
      return map;
    })(),
    evidence: [], suppressed: [], unknown: 0, unknownCallArities: 0, unknownTailArity: false, unknownOrdinaryCallArity: false,
    suppressionHistory: { events:[], reasons:new Set(), limit:Number.isSafeInteger(opts.renderProvenanceBudget?.maxTransformRecords)
      && opts.renderProvenanceBudget.maxTransformRecords >= 0 ? Math.min(opts.renderProvenanceBudget.maxTransformRecords, 1024) : 1024 },
    storeRenderHistory: { events:[], reasons:new Set(), limit:historyCap(opts.renderProvenanceBudget?.maxTransformRecords, 1024),
      consumers:historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096),
      edges:historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges) },
    statementRenderHistory: { events:[], reasons:new Set(), limit:historyCap(opts.renderProvenanceBudget?.maxTransformRecords, 1024),
      consumers:historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096),
      edges:historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges), canonical:null },
    controlRenderHistory: { events:[], reasons:new Set(), limit:historyCap(opts.renderProvenanceBudget?.maxTransformRecords, 1024),
      consumers:historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096),
      edges:historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges), canonical:null },
    conditionalRegionHistory: opts.phase8PrepareRegionProof === true ? { events:[], reasons:new Set(),
      limit:historyCap(opts.renderProvenanceBudget?.maxTransformRecords, 1024),
      remaining:historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096),
      maxEdges:historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges) } : null,
    materialNames: new Map(), switchByRow: new Map((opts.switches || model.switches || []).map((s) => [s.row, s])),
    blockAddress: (bi) => {
      const startRow = ir.blocks[bi]?.startRow;
      const address = rowToAddress.get(startRow);
      return address === missingAddress || address == null
        ? firstAddr + BigInt(startRow || 0) * 4n
        : address;
    },
  };
  beginStatementRenderHistory(ctx);
  beginControlRenderHistory(ctx);
  beginInitialValueTrace(ctx);
  ctx.materialNames = materialization(ctx);
  ctx.callResultByInst = buildCallResultMap(ir, ctx.materialNames, {
    callByRow: ctx.callByRow,
    symbolFor: ctx.opts?.symbolFor,
  });
  if (ctx.types?.values instanceof Map) {
    const callTypeOpts = { callByRow: ctx.callByRow, symbolFor: ctx.opts?.symbolFor };
    for (const [callInst, canonical] of ctx.callResultByInst) {
      if (!canonical || canonical.id == null) continue;
      const calleeName = callCalleeNameForOrder(callInst, callTypeOpts);
      const sig = calleeName ? knownCallSignature(calleeName) : null;
      if (sig?.retType === 'double' || sig?.retType === 'float') {
        const curType = typeNameOf(ctx.types.values.get(canonical.id));
        if (curType !== 'double' && curType !== 'float') {
          ctx.types.values.set(canonical.id, {
            kind: 'float',
            bits: sig.retType === 'float' ? 32 : 64,
            name: sig.retType,
            cType: sig.retType,
          });
        }
      }
    }
  }
  for (const v of ir.values || []) {
    const def = v?.def;
    if (!def || def.op !== OP.CALL || !ctx.materialNames.has(v.id)) continue;
    const canonical = def.dst || ctx.callResultByInst.get(def) || null;
    if (canonical && v !== canonical) {
      if (isSameCallReturnFamily(v.reg, canonical.reg)) {
        const canonicalCallName = `call_${canonical.id}`;
        ctx.materialNames.set(v.id, canonicalCallName);
        ctx.materialNames.set(canonical.id, canonicalCallName);
      } else if (isCallClobberedValue(v) && ctx.opts?.phase8Optimize !== true) {
        ctx.materialNames.delete(v.id);
      }
    } else if (!canonical && isCallClobberedValue(v) && ctx.opts?.phase8Optimize !== true) {
      ctx.materialNames.delete(v.id);
    }
  }
  ctx.inductions = recoverInductionVariables(ir, ctx);
  ctx.phiLowering = buildPhiLowering(ctx);
  ctx.phiVarNames = ctx.phiLowering.varNames;
  ctx.exprCache.clear();
  ctx.exprGlobalCache.clear();
  ctx.callGlobalCache.clear();
  ctx.renderedGlobalLedger = createRenderedGlobalLedger();
  const baseMaterialNames = new Map(ctx.materialNames);
  ctx.phiLowering.skippedPhiIds = computeForLoopHandledPhis(ctx);

  const name = safeIdent(opts.notes?.nameOf?.(opts.addr) || opts.name || model.name || `sub_${hex(opts.addr ?? firstAddr)}`, 'sub');
  const signature = semanticSignature(name, types, opts.notes, opts.addr ?? firstAddr, opts, ir);
  // REG-NAMED-GLOBAL-STORAGE / A-NEW-3: reserve the function's own name,
  // parameter names, and materialized/phi local names so a colliding binary
  // global symbol is anonymized to `global_HEX` / `&global_HEX` instead of
  // redefining the function or silently aliasing a parameter/local.
  ctx.reservedGlobalNames.add(name);
  const sigOpen = signature.indexOf('(');
  const sigClose = signature.lastIndexOf(')');
  if (sigOpen >= 0 && sigClose > sigOpen) {
    for (const part of signature.slice(sigOpen + 1, sigClose).split(',')) {
      const m = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*$/.exec(part.trim());
      if (m && m[1] !== 'void') ctx.reservedGlobalNames.add(m[1]);
    }
  }
  for (const mName of ctx.materialNames.values()) if (mName) ctx.reservedGlobalNames.add(mName);
  for (const pName of ctx.phiVarNames.values()) if (pName) ctx.reservedGlobalNames.add(pName);
  connectObjcResults(ctx);
  const body = [];
  const state = { visited: new Set(), gotos: 0, activeLoop: null, loopHeader: null, loopExit: null,
    gotoTargets: new Set(), blockAnchors: new Map(),
    terminalProofBudget: { remaining: terminalProofSteps(opts) } };
  const runBatchedEmission = (fn) => {
    const validation = createValidationBatch();
    ctx.validationBatch = validation;
    try {
      validation.run(fn);
    } finally {
      ctx.validationBatch = null;
    }
    if (validation.settle() > 0) {
      if (ctx.statementRenderHistory.events.length || ctx.statementRenderHistory.canonical?.isCurrent() === false) {
        ctx.statementRenderHistory.edges = 0;
        ctx.statementRenderHistory.reasons.add('initial-statement-binding-unavailable');
      }
      if (ctx.controlRenderHistory.events.length || ctx.controlRenderHistory.canonical?.isCurrent() === false) {
        ctx.controlRenderHistory.edges = 0;
        ctx.controlRenderHistory.reasons.add('initial-control-binding-unavailable');
      }
      if (ctx.storeRenderHistory.events.length) {
        ctx.storeRenderHistory.edges = 0;
        ctx.storeRenderHistory.reasons.add('initial-store-binding-unavailable');
      }
    }
  };

  let missing = [];
  let hasUndefinedLabel = false;
  let hasUnbalancedBraces = false;
  const reachable = graph.reachable || new Set();
  let coverage;
  runBatchedEmission(() => {
    emitPhiCopiesForEdge(FUNCTION_ENTRY_EDGE, ir.entry || 0, body, ctx, 1);
    emitRegion(ir.entry || 0, null, body, ctx, state, 1);
    missing = [...reachable].filter((b) => !state.visited.has(b));
    coverage = { mode: 'structured', reachable: reachable.size, emitted: state.visited.size, missing: missing.length, recovered: 0, structuredMissing: missing.length };
    if (!missing.length) {
      const anchorToBi = new Map();
      for (const [bi, anchor] of state.blockAnchors) {
        if (!anchor?.firstNode) continue;
        let list = anchorToBi.get(anchor.firstNode);
        if (!list) {
          list = [];
          anchorToBi.set(anchor.firstNode, list);
        }
        list.push({ bi, empty: !!anchor.empty, indent: anchor.indent });
      }
      const emittedLabels = new Set();
      const resolvedBody = [];
      for (let i = 0; i < body.length; i += 1) {
        const node = body[i];
        const infos = anchorToBi.get(node);
        if (infos) {
          for (const info of infos) {
            if (state.gotoTargets.has(info.bi)) {
              const block = ctx.ir.blocks[info.bi];
              const labelText = `loc_${hex(ctx.blockAddress(info.bi))}:`;
              if (!emittedLabels.has(labelText) && block) {
                emittedLabels.add(labelText);
                const label = line('label', Math.max(0, info.indent - 1), labelText, block.startRow, ctx.blockAddress(info.bi));
                resolvedBody.push(retainControlRenderLine(label, null, 'cfg-label', { target: info.bi,
                  source: sourceOf({ row: block.startRow, address: label.addr, ir: block.insts.map(inst => Object.getOwnPropertyDescriptor(inst, 'id')?.value) }) }, ctx));
                if (info.empty) {
                  resolvedBody.push(line('stmt', info.indent, ';', block.startRow, ctx.blockAddress(info.bi), { source: jumpTargetSource(info.bi, ctx) }));
                }
              }
            }
          }
        }
        if (node && node.__emptyBlockAnchor !== undefined) continue;
        resolvedBody.push(node);
      }
      for (const bi of state.gotoTargets) {
        const labelText = `loc_${hex(ctx.blockAddress(bi))}:`;
        if (!emittedLabels.has(labelText)) {
          hasUndefinedLabel = true;
          break;
        }
      }
      if (!hasUndefinedLabel) {
        for (const n of resolvedBody) {
          const text = n?.text;
          if (!text || !text.includes('goto ')) continue;
          for (const m of text.matchAll(/\bgoto\s+(loc_[0-9A-Fa-f]+)\s*;/g)) {
            if (!emittedLabels.has(`${m[1]}:`)) {
              hasUndefinedLabel = true;
              break;
            }
          }
          if (hasUndefinedLabel) break;
        }
      }
      if (!hasUndefinedLabel && hasUnbalancedBracesInLines(resolvedBody)) {
        hasUnbalancedBraces = true;
      }
      body.length = 0;
      for (const node of resolvedBody) body.push(node);
      if (ctx.conditionalRegionHistory?.events?.length) {
        const bodyIndex = new Map(body.map((n, idx) => [n, idx]));
        ctx.conditionalRegionHistory.events = ctx.conditionalRegionHistory.events.map((region) => {
          const startIdx = bodyIndex.get(region.header);
          const endIdx = bodyIndex.get(region.close);
          if (startIdx == null || endIdx == null || endIdx < startIdx) return region;
          const updatedNodes = Object.freeze(body.slice(startIdx, endIdx + 1));
          if (updatedNodes.length === region.nodes.length && updatedNodes.every((n, idx) => n === region.nodes[idx])) return region;
          const sepIdx = region.separator ? bodyIndex.get(region.separator) : null;
          const firstRole = region.selection?.invert ? 'no' : 'yes';
          const updatedArms = Object.freeze(region.arms.map((arm) => {
            if (region.separator && sepIdx != null) {
              const armNodes = arm.role === firstRole
                ? body.slice(startIdx + 1, sepIdx)
                : body.slice(sepIdx + 1, endIdx);
              return Object.freeze({ ...arm, nodes: Object.freeze(armNodes) });
            }
            const armNodes = arm.role === firstRole ? body.slice(startIdx + 1, endIdx) : [];
            return Object.freeze({ ...arm, nodes: Object.freeze(armNodes) });
          }));
          return Object.freeze({ ...region, nodes: updatedNodes, arms: updatedArms });
        });
      }
    }
  });
  if (missing.length || hasUndefinedLabel || hasUnbalancedBraces) {
    body.length = 0; state.visited.clear(); state.gotos = 0;
    ctx.materialNames = new Map(baseMaterialNames);
    ctx.exprCache.clear();
    ctx.exprGlobalCache.clear();
    ctx.callCache.clear();
    ctx.callGlobalCache.clear();
    ctx.renderedGlobalLedger = createRenderedGlobalLedger();
    ctx.evidence.length = 0;
    Object.assign(ctx, { unknown:0, unknownCallArities:0, unknownOrdinaryCallArity:false });
    ctx.hoistedInductionDecls?.clear?.();
    ctx.emittedInductionNames?.clear?.();
    if (ctx.phiLowering) {
      ctx.phiLowering.skippedPhiIds.clear();
      ctx.phiLowering.temps.clear();
      ctx.phiLowering.tempCounter = 0;
      ctx.phiLowering.reserved = new Set(ctx.phiLowering.baseReserved);
    }
    // Only the selected final emission belongs to the history. Keep legacy
    // ctx.suppressed diagnostics unchanged, including the abandoned attempt.
    ctx.suppressionHistory.events.length = 0; ctx.suppressionHistory.reasons.clear();
    ctx.storeRenderHistory.events.length = 0; ctx.storeRenderHistory.reasons.clear();
    ctx.storeRenderHistory.consumers = historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096);
    ctx.storeRenderHistory.edges = historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges);
    ctx.statementRenderHistory.events.length = 0; ctx.statementRenderHistory.reasons.clear();
    ctx.statementRenderHistory.consumers = historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096);
    ctx.statementRenderHistory.edges = historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges);
    ctx.controlRenderHistory.events.length = 0; ctx.controlRenderHistory.reasons.clear();
    ctx.controlRenderHistory.consumers = historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096);
    ctx.controlRenderHistory.edges = historyCap(opts.renderProvenanceBindingBudget?.maxEdges, PROJECTION_LIMITS.edges);
    if (ctx.conditionalRegionHistory) {
      ctx.conditionalRegionHistory.events.length = 0;
      ctx.conditionalRegionHistory.reasons.clear();
      ctx.conditionalRegionHistory.remaining = historyCap(opts.renderProvenanceBindingBudget?.maxConsumers, 4096);
    }
    beginInitialValueTrace(ctx);
    runBatchedEmission(() => {
      emitPhiCopiesForEdge(FUNCTION_ENTRY_EDGE, ir.entry || 0, body, ctx, 1);
      body.push(...faithfulCfg(ctx, 1));
    });
    coverage = { mode: 'linear', reachable: reachable.size, emitted: reachable.size, missing: 0, recovered: missing.length, structuredMissing: missing.length };
  }

  const lines = [
    line('sig', 0, signature, model.instructions?.[0]?.row ?? null, firstAddr, { source: sourceOf({ address: firstAddr, row: model.instructions?.[0]?.row ?? null, evidence: [{ reason: 'function entry' }] }) }),
    line('ctrl', 0, '{'),
  ];
  for (const l of semanticLocalDeclarations(types, body, ctx)) lines.push(l);
  for (const l of body) lines.push(l);
  lines.push(line('ctrl', 0, '}'));

  const warnings = [...(types.warnings || [])];
  if (ctx.phiLowering.withheldReason === 'opaque-control' &&
      body.some(line => String(line.text).includes('__hex_unresolved_merge('))) {
    warnings.push('Some merged values may be unresolved because outgoing control flow could not be proven. An unresolved merge has no executable definition.');
  }
  if (state.gotos) warnings.push(`${state.gotos} control-flow edge(s) remain explicit because a safe source structure was not proven.`);
  if (coverage.mode === 'linear') warnings.push('Structured CFG proof was incomplete; faithful address/edge mode was used.');
  if (ctx.unknown) warnings.push(`${ctx.unknown} unsupported IR instruction(s) remain as __asm.`);
  if (ctx.unknownCallArities) warnings.push(`${ctx.unknownCallArities} call site(s) have unknown arity; live argument registers were intentionally not guessed.`);
  // `ir.truncated` is the legacy projection of the canonical Semantic IR's
  // completeness (`semantics/compat/semantic-ir-v2-to-v1.js`), which is not
  // `complete` for independent reasons: unsupported instructions kept as
  // `__asm`, call context that cannot be minted, and genuine work/time budget
  // exhaustion. This layer cannot tell those apart, so it must state only the
  // truncation it observed and never assert the budget cause it cannot prove
  // (#8653; see the p8triage evidence for an x86-64 vector-family function that
  // carries no budget truncation at all).
  if (ir.truncated) warnings.push('Semantic IR is explicitly truncated; the result is partial.');
  // #8887: canonical natural-loop materialization is resource-fenced. When the fence
  // fires the graph keeps its exact dominance/SCC facts but publishes no loops, so
  // this result must say so instead of reading like a loop-free function.
  if (graph.loopAnalysis && graph.loopAnalysis.complete === false) {
    warnings.push(`Natural-loop analysis stopped at the graph resource budget (${graph.loopAnalysis.stopReason}); loop structure is not proven and this result is not loop-structured.`);
  }

  const opaqueExit = ir.instructions.some((inst) => inst.extra?.opaqueExternalTarget != null && reachable.has(inst.block));
  const lossReasons = [opaqueExit && 'opaque-external-branch', ctx.unknownTailArity && 'unknown-tail-call-arguments',
    ctx.unknownOrdinaryCallArity && 'unknown-call-arguments'].filter(Boolean);
  const result = bindConditionalRegionHistory(bindStatementRenderHistory(bindStatementRenderHistory(bindStoreRenderHistory(bindSuppressionHistory({
    lines, signature, types, summary: summarize(body, ctx), pseudocode: pseudocode(lines),
    evidence: ctx.evidence, warnings, labels: new Set(body.filter((l) => l.kind === 'label').map((l) => l.text.replace(/:$/, ''))),
    coverage, ir, ctx: { runtime, suppressed: ctx.suppressed, inductions: ctx.inductions, emittedInductionNames: ctx.emittedInductionNames || new Map(), irPrimary: true, unknownInstructions: ctx.unknown, phase8Optimize: opts.phase8Optimize === true,
      ...publishRenderedGlobals(ctx.renderedGlobalLedger) },
    semantic: true,
    ...(lossReasons.length ? { completeness:'partial', partial:true, lossReasons } : {}),
    objcSyntax: opts?.objcSyntax === 'c' ? 'c' : 'objc',
  }, ctx), ctx), ctx), ctx, true), ctx);
  phiNameBindings.set(result, { ir, names: new Map(ctx.phiVarNames), withheldReason:ctx.phiLowering.withheldReason });
  const bindings = new Map();
  for (const [id, name] of ctx.materialNames) {
    const value = (ir.values || []).find((candidate) => candidate.id === id);
    if (value?.def?.op === OP.LOAD || (value?.def?.op === OP.BIN && name === `vec_${id}`)) bindings.set(id, Object.freeze({ name, value, definition:value.def }));
  }
  if (bindings.size) {
    const values = ir.values;
    orderedMaterializationBindings.set(result, Object.freeze({ ir, bindings,
      isCurrent:() => Object.getOwnPropertyDescriptor(ir, 'values')?.value === values
        && [...bindings.values()].every((binding) => values.includes(binding.value) && binding.value.def === binding.definition),
    }));
  }
  if (
    !internalGlobalOpts._forceUnnamedGlobals
    && !internalGlobalOpts._forceUnnamedValueGlobals
    && !internalGlobalOpts._mixedWidthNamedGlobals
    && (ctx.renderedGlobalLedger.values.size || ctx.renderedGlobalLedger.conflictAddresses?.size || ctx.renderedGlobalLedger.addresses.size)
  ) {
    // Two distinct anonymization sets (PR #10074 U01/U04/U10/U24/U25/U29):
    // - `forceUnnamedBoth`: distinct addresses colliding on one symbol name ->
    //   both value (`global_HEX`) and address (`&global_HEX`) must be unnamed.
    // - `forceUnnamedValues`: ONE address emitted as both address and value ->
    //   keep the symbol name for the address (`extern uint8 sym[];`) and switch
    //   the value access to `global_HEX` (aliased to `sym + 0x0` in closure).
    const forceUnnamedBoth = new Set(ctx.renderedGlobalLedger.conflictAddresses || []);
    const forceUnnamedValues = new Set();
    const mixedNamed = new Map();
    for (const [gName, entry] of ctx.renderedGlobalLedger.values) {
      if (entry?.conflict && entry.addresses) {
        for (const a of entry.addresses) forceUnnamedBoth.add(a);
      } else if (!/^global_[0-9A-F]+$/.test(gName) && entry?.sizes?.size > 1) {
        const maxSz = Math.max(...entry.sizes);
        mixedNamed.set(gName, mixedWidthStorageBytes(maxSz));
      }
    }
    for (const [gName, addr] of ctx.renderedGlobalLedger.addresses) {
      const valEntry = ctx.renderedGlobalLedger.values.get(gName);
      if (addr == null) {
        if (valEntry) {
          for (const a of valEntry.addresses || []) forceUnnamedBoth.add(a);
        }
        continue;
      }
      if (!valEntry) continue;
      if (valEntry.conflict || valEntry.address !== addr) {
        forceUnnamedBoth.add(addr);
        for (const a of valEntry.addresses || []) forceUnnamedBoth.add(a);
        mixedNamed.delete(gName);
      } else {
        // Exact emitted address+value overlap at one address (no regex guess).
        forceUnnamedValues.add(addr);
        mixedNamed.delete(gName);
      }
    }
    if (forceUnnamedBoth.size || forceUnnamedValues.size || mixedNamed.size) {
      return decompileSemantic(model, {
        ...rawOpts,
        ...(forceUnnamedBoth.size ? { _forceUnnamedGlobals: forceUnnamedBoth } : {}),
        ...(forceUnnamedValues.size ? { _forceUnnamedValueGlobals: forceUnnamedValues } : {}),
        ...(mixedNamed.size ? { _mixedWidthNamedGlobals: mixedNamed } : {}),
      });
    }
  }
  return result;
}
