/*
 * High-level semantic decompiler pipeline.
 * It consumes the existing Semantic IR/SSA/Memory-SSA and deliberately does not
 * re-interpret ARM64 instruction text. The legacy decompiler remains an isolated
 * fallback at the public facade.
 */
import {
  createRenderedGlobalLedger,
  isFunctionAddressTarget,
  isReservedFunctionAddressName,
  isReservedGlobalSymbolName,
  renderableSymbolName,
  mixedWidthStorageBytes,
  publishRenderedGlobals,
  recordRenderedFunctionAddress,
  recordRenderedGlobalAddress,
  recordRenderedGlobalValue,
} from './rendered-globals.js';
import { children, expr, mergeSource, sourceOf, mapChildren, structuralKey, sameExpr } from './ast/nodes.js';
import { RewriteEngine, createExpressionOriginHistoryRecorder } from './rewrite/engine.js';
import { DEFAULT_RULES } from './rewrite/rules.js';
import { captureProjectionIrData, PROJECTION_LIMITS } from './phase8/projection-origin.js';
import { createProjectionIrObserver, createValidationBatch, withoutValidationBatch } from '../core/identity/live-data.js';
import { renderBitvectorCast } from './phase8/proof-expression.js';
import { recoverArm64ClangIdiom, recognizeClamp, recognizeDivisionByConstant } from './idioms/arm64-clang.js';
import { recoverHighVariables } from './types/high-variables.js';
import { cppMemberTypeLabel, currentCppMember, currentCppReceiver, currentCppVirtualSlot, isCppReceiverAlias } from './cxx-evidence.js';
import { recoverFunctionPrototype } from './types/prototype.js';
import { recoverAggregateLayouts } from './types/layout.js';
import { PassManager } from './passes/manager.js';
import { valueDependsOnAny } from './value-dependency.js';
import { MAX_EXPRESSION_CONSUMER_WITNESSES } from './phase8/contract.js';
export { MAX_EXPRESSION_CONSUMER_WITNESSES } from './phase8/contract.js';
import { mayAliasProvenance } from '../ir.js';
import { applyDecompilerProfile, resolveDecompilerProfile, DECOMPILER_PROFILES } from './profiles.js';
export { applyDecompilerProfile, resolveDecompilerProfile, DECOMPILER_PROFILES } from './profiles.js';
import { INTERACTIVE_STAGES as PHASE8_INTERACTIVE_STAGES, PASS_STAGES as PHASE8_ALL_STAGES, runPhase8Stage } from './phase8/index.js';
import { printExpression, printProgram, expressionReadability } from './pretty/c.js';
import { explainSemanticFacts } from './explain.js';
import { readSwitchLineHistory, readSwitchRenderHistory } from './switch.js';
import { readSemanticStoreLineHistory, readSemanticStoreRenderHistory,
  readSemanticStatementLineHistory, readSemanticStatementRenderHistory,
  readSemanticControlLineHistory, readSemanticControlRenderHistory,
  readSemanticConditionalRegions, readSemanticLocalDeclaration,
  readSemanticOrderedMaterializations, readSemanticStoreCompoundAdmission, readSemanticPhiNames,
  readUnresolvedPhiDisposition, opaquePhiPlaceholder,
  buildCallResultMap, isSameCallReturnFamily, isCallClobberedValue, memoryElementType, floatOfNormalBits } from './semantic-core.js';
import { buildNZCVConditionExpression } from './flag-semantics.js';
import { readProjectedMemoryOperandTransition, projectedMemoryOperandTransitionExpected,
  projectedConstantTransitionCandidate, projectedConstantTransitionExpected,
  projectedStateTransitionCandidates, projectedStateTransitionExpected } from '../semantics/compat/semantic-ir-v2-to-v1.js';
import { abiAdapterForIr, readFacadeConstantTransitions, facadeConstantTransitionExpected, facadeStateTransitionCandidates, facadeProjectedConstantTransitionCandidate,
  readFacadePreservedStateHistory, facadePreservedStateTransitionExpected,
  readFacadeLocationHistory, facadeLocationTransitionExpected,
  readFacadeTypedResultHistory, facadeTypedResultTransitionExpected,
  readFacadeStackEscapeHistory, facadeStackEscapeTransitionExpected,
  readFacadeAbiBindingHistory, facadeAbiBindingExpected, readFacadeProjectedMemoryOperandTransition } from '../ir-core.js';
import { semanticViewStateCandidates, semanticViewPredecessorCandidate, readSemanticViewPredecessor,
  readSemanticViewHistory, semanticViewTransitionExpected } from './semantic-views.js';

const readViewCarried = (channel, original) => (ir, source) => readSemanticViewPredecessor(ir, channel, source) || original(ir, source);
import {
  canonicalMemoryForwardingContextForLoad,
  isCanonicalExactMemoryForwarding,
} from '../semantics/memoryssa/queries.js';

function valueOf(a) { return a?.value || null; }

// Presentation provenance belongs to the actual producer/consumer pair, not
// to an expression's text or a shared input's source IDs. No public metadata
// can issue a binding, and the expression/load identity is never modified.
const expressionHistoryConsumers = new WeakMap();
const expressionHistoryInputs = new WeakMap();
const initialControlConsumers = new WeakMap();
const copiedConditionalRegions = new WeakMap();

/** Exact original-to-copy handoff, not condition equivalence or erasure proof. */
export function readCopiedConditionalRegions(program, ir) {
  const binding = copiedConditionalRegions.get(program);
  try { return binding?.ir === ir && binding.isCurrent() ? binding.history : null; }
  catch { return null; }
}

export function readInitialControlConsumer(consumer) {
  return initialControlConsumers.get(consumer) || null;
}
const storeSpellingProducers = new WeakMap();
const callResultSpellingProducers = new WeakMap();

export function readCallResultSpellingProducer(node, ir) {
  const entry = callResultSpellingProducers.get(node);
  return entry && entry.ir === ir && entry.observation.matches() && entry.consumer.isCurrent() ? entry : null;
}
const buildHistoryObservations = new WeakMap();
const compatOperationEvents = new WeakMap();
// Issued descriptions only, not a currentness certificate. The renderer must
// also find this exact event in the current owning normalization history.
export function compatOperationEventCandidate(record, ir) {
  const candidate = compatOperationEvents.get(record);
  return candidate?.ir === ir ? candidate.event : null;
}
// Count exact issued public-state events once, not their different expression
// consumers. This is storage accounting only; each consumer keeps its own
// original observation and source history below.
export function expressionHistoryRecordCount(records, ir) {
  if ((records?.length || 0) > MAX_EXPRESSION_CONSUMER_WITNESSES) return records.length;
  return new Set((records || []).map(record => {
    const event = compatOperationEventCandidate(record, ir);
    return event?.stage === 'public-state-normalization' ? event : record;
  })).size;
}
const reusableBuildHistoryRecords = new WeakSet();
const projectionDataObservers = new WeakMap();

// Reuse only the actual C-AST producer's immutable DATA certificates. This
// carries no consumer, rewrite or semantic authority, and caches no live match.
export function readProjectionDataObserver(program) {
  return projectionDataObservers.get(program) || null;
}
function buildOriginHistory(state, before, after) {
  state.recordOriginHistory ??= createExpressionOriginHistoryRecorder();
  return state.recordOriginHistory(before, after);
}
function valueHistoryRecord(record, valueId) {
  // One observed builder operation is not a new transformation each time a
  // downstream value inherits it. Keep its producer-assigned valueId and exact
  // identity; consumer.records carries each actual dependency.
  // Public copies and unobserved rewrite descriptions cannot acquire membership.
  if (reusableBuildHistoryRecords.has(record)) return record;
  const copy = { ...record, valueId };
  const observation = buildHistoryObservations.get(record);
  if (observation) buildHistoryObservations.set(copy, observation);
  return copy;
}
function currentBuildHistory(records) {
  const checked = new Set(), shared = new Set();
  const current = records.every(record => {
    const observation = buildHistoryObservations.get(record);
    for (const check of observation?.sharedChecks || []) shared.add(check);
    for (const current of observation?.producerChecks || []) if (!checked.has(current)) {
      checked.add(current);
      if (!current()) return false;
    }
    const matches = observation?.consumerMatches || observation?.matches;
    if (!matches || checked.has(matches)) return true;
    checked.add(matches);
    return matches() !== false;
  });
  // Share the original matcher, never its answer across reads. Recheck after
  // every distinct consumer/slot observation so a later observer cannot mutate
  // inputs which an earlier selection already checked in this same batch.
  return current && [...shared].every(check => check());
}
function consumerObservationBudget(state) {
  const requested = state.opts?.renderProvenanceBindingBudget;
  const cap = (value, maximum) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : maximum;
  return state.expressionBindingBudget ??= {
    consumers:cap(requested?.maxConsumers, 4096), edges:cap(requested?.maxEdges, PROJECTION_LIMITS.edges * 4),
    reasons:new Set(),
  };
}

function captureConsumerIrData(roots, state, graph = false) {
  state.projectionIrObserver ??= createProjectionIrObserver();
  return state.projectionIrObserver[graph ? 'captureCertifiedDataGraph' : 'captureCertifiedData'](roots, state.opts?.shouldAbort);
}

function fieldProjectionRecords(semantic, state) {
  if (!state.fieldLocations?.size) return [];
  // Only actual consumed locations get history. Equal names/offsets and
  // speculative aggregate layouts cannot identify an emitted access.
  const records = new Set(), seen = new Set(), pending = [semantic.expression];
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  const collect = location => {
    const producer = state.fieldLocations.get(location);
    if (!producer) return;
    if (!producer.record) {
      if ((state.fieldProjectionCount || 0) >= maximum) {
        consumerObservationBudget(state).reasons.add('field-projection-history-budget'); return;
      }
      producer.record = Object.freeze({ rule:'render-field-access', phase:'render',
        before:`memory:${producer.instruction.op}:${producer.instruction.id}`, after:structuralKey(producer.access),
        evidence:Object.freeze({ kind:'canonical-memory-access-projection', detail:'field spelling projects an existing memory access; a supplied field name is presentation metadata, not type or layout proof' }),
        originHistory:buildOriginHistory(state, { source:mergeSource(origin(producer.instruction), producer.access.base?.source) }, producer.access),
      });
      (state.rewriteProof ??= []).push(producer.record);
      state.fieldProjectionCount = (state.fieldProjectionCount || 0) + 1;
    }
    records.add(producer.record);
    // Loads are leaves in the ordinary expression walker; an address can
    // itself contain a field load whose canonical origin must remain visible.
    pending.push(location.base);
  };
  collect(semantic.location);
  while (pending.length && seen.size < 4096) {
    const node = pending.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    if (node.kind === 'load') collect(node.location);
    pending.push(...children(node));
  }
  if (pending.length) consumerObservationBudget(state).reasons.add('field-projection-traversal-budget');
  return [...records];
}

function containsExpression(root, expression) {
  const pending = [root], seen = new Set();
  while (pending.length && seen.size < 4096) {
    const node = pending.pop();
    if (node === expression) return true;
    if (!node || seen.has(node)) continue;
    seen.add(node); pending.push(...children(node));
  }
  return false;
}
function semanticExpressionConsumer(semantic, value, instruction, state, nested = false, rendered = null) {
  const selected = compatOperationSelection(value, state, [instruction], false);
  const operations = recordCompatOperationSelection(value, semantic.expression, selected, state).map(record => valueHistoryRecord(record, value?.id ?? null));
  (state.rewriteProof ??= []).push(...operations);
  const produced = state.expressionProofs?.get(value?.id);
  const elisions = state.renderElisions?.get(instruction?.id);
  const fields = fieldProjectionRecords(semantic, state);
  const records = elisions?.length || fields.length || rendered?.records.length || operations.length
    ? Object.freeze([...(produced?.records || []), ...(elisions || []), ...fields, ...(rendered?.records || []), ...operations]) : produced?.records;
  if (!records?.length) return semantic;
  if (!produced || (produced.expression !== semantic.expression
      && (!nested || !containsExpression(semantic.expression, produced.expression)))) {
    if (fields.length) consumerObservationBudget(state).reasons.add('field-projection-consumer-unavailable');
    return semantic;
  }
  return bindObservedExpressionConsumer(semantic, value, instruction, state, records, rendered);
}

function bindObservedExpressionConsumer(semantic, value, instruction, state, records, rendered = null) {
  if (!Array.isArray(records)) return semantic;
  // Bound cumulative observation work for the function, not just each
  // individual graph: many consumers may share a large definition graph.
  const budget = consumerObservationBudget(state);
  if (budget.consumers <= 0 || budget.edges <= 0) {
    budget.reasons.add('binding-budget');
    return semantic;
  }
  budget.consumers--;
  try {
    const inputs = state.constructionInputObservation;
    const shared = inputs?.contains(value, instruction) ? inputs : null;
    const observation = captureConsumerIrData([semantic, records, ...(shared ? [] : [value, instruction])], state);
    const remaining = budget.edges - observation.metrics.edges;
    budget.edges = Math.max(0, remaining);
    if (remaining < 0) {
      budget.reasons.add('binding-budget');
      return semantic;
    }
    if (shared && !shared.matches()) {
      budget.reasons.add('stale-expression-build-history'); return semantic;
    }
    if (!currentBuildHistory(records)) {
      budget.reasons.add('stale-expression-build-history'); return semantic;
    }
    if (rendered && !rendered.isCurrent()) {
      budget.reasons.add(rendered.reason ?? 'stale-store-render-history'); return semantic;
    }
    const inputsCurrent = () => (!shared || shared.matches()) && observation.matches() && currentBuildHistory(records);
    const consumer = Object.freeze({
      ir:state.ir, expression:semantic.expression, op:semantic.op, instructionId:semantic.ir, instruction,
      location:semantic.location, records,
      isCurrent:() => inputsCurrent() && (!rendered || rendered.isCurrent()),
    });
    expressionHistoryInputs.set(consumer, inputsCurrent);
    expressionHistoryConsumers.set(semantic, consumer);
  } catch {
    // A failed bounded observation must not be retried for every later line.
    budget.edges = 0;
    budget.reasons.add('binding-observation-unavailable');
  }
  return semantic;
}

export function readExpressionHistoryConsumer(semantic, ir) {
  const binding = expressionHistoryConsumers.get(semantic);
  if (!binding || binding.ir !== ir) return null;
  const data = key => Object.getOwnPropertyDescriptor(semantic, key)?.value;
  if (data('expression') !== binding.expression || data('op') !== binding.op
      || data('ir') !== binding.instructionId || data('location') !== binding.location
      || !binding.isCurrent()) return null;
  return binding;
}

// The printed source map asks for the consumer of every output line. Several
// printed entries share one C-AST node, so the same consumer currentness walk
// was repeated for each entry. This map is a pure synchronous section: nothing
// in it mutates the observed graph. A single caller-owned validation section
// lets it reuse one answer per consumer, and `settle` re-derives every reused
// answer before the map is returned; if any answer changed, the section is
// discarded and the map is rebuilt without reuse, so a mutation can never be
// shipped as a stale consumer source.
function consumerSourceMap(advanced) {
  const mapping = advanced.printed.mapping, body = advanced.cAst.body, ir = advanced.ir;
  const collect = () => mapping.map((entry, index) => readExpressionHistoryConsumer(body[index]?.semantic, ir));
  const build = consumers => mapping.map((entry, index) => {
    const consumer = consumers[index];
    return consumer ? { ...entry, source:mergeSource(entry.source,
      ...consumer.records.map(record => record.originHistory?.before).filter(Boolean)) } : entry;
  });
  const batch = createValidationBatch();
  let consumers = null;
  batch.run(() => { consumers = collect(); });
  return batch.settle() === 0 ? build(consumers) : build(collect());
}

// A spelling transition needs the actual C AST node as well as the semantic
// expression consumer. Equal text, copied nodes or a public descriptor cannot
// establish which spelling this producer emitted.
export function readStoreSpellingProducer(node, ir) {
  const entry = storeSpellingProducers.get(node);
  return entry && entry.ir === ir && entry.observation.matches() && entry.consumer.isCurrent() ? entry : null;
}

function bindStoreSpelling(node, known, state) {
  if (!known?.storeSpelling || known.storeSpelling.form === 'assignment') return;
  const consumer = readExpressionHistoryConsumer(node.semantic, state.ir);
  if (!consumer) return;
  const budget = consumerObservationBudget(state);
  try {
    if (budget.edges <= 0) throw new Error('store-spelling-observation-budget');
    const observation = captureConsumerIrData([node], state);
    budget.edges -= observation.metrics.edges;
    if (budget.edges < 0 || !consumer.isCurrent() || node.text !== known.text) throw new Error('store-spelling-observation-unavailable');
    storeSpellingProducers.set(node, Object.freeze({ ir:state.ir, consumer, observation,
      form:known.storeSpelling.form, text:known.text, valueId:known.storeSpelling.valueId,
    }));
  } catch { budget.edges = 0; budget.reasons.add('store-spelling-observation-unavailable'); }
}
function safeIdent(s, fallback = 'value') {
  const x = String(s || '').replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1');
  return x || fallback;
}

function isDisallowedGlobalSymbol(name, state) {
  return !name || isReservedGlobalSymbolName(name) || state?.reservedGlobalNames?.has?.(name) === true;
}

function isDisallowedFunctionAddressSymbol(name, state) {
  return !name || isReservedFunctionAddressName(name) || state?.reservedGlobalNames?.has?.(name) === true;
}

// REG-NAMED-GLOBAL-STORAGE / REG-NAMED-GLOBAL-ADDRESS / N5: symbol spellings of
// a global/function address are tagged on the AST node (`globalAddressName`,
// `isFunctionAddress`) and collected from the final emitted `advanced.cAst`
// rather than during speculative `buildValueRaw` calls.
function namedGlobalAddressInfo(state, address) {
  const addrBig = BigInt(address || 0);
  if (state.forceUnnamedGlobals?.has?.(addrBig) === true) return null;
  const name = renderableSymbolName(state.opts?.symbolFor?.(address), addrBig, state.opts);
  if (!name) return null;
  const text = safeIdent(name, '');
  if (isFunctionAddressTarget(addrBig, state.opts, text)) {
    if (isDisallowedFunctionAddressSymbol(text, state)) return null;
    return { name: text, isFunction: true };
  }
  if (isDisallowedGlobalSymbol(text, state)) return null;
  return { name: text, isFunction: false };
}
function constNode(v, value = v?.const ?? 0n) { return expr.constant(value, v?.bits || 64, v?.signed ?? null, origin(v?.def, v)); }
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

function cStringLiteral(text) {
  return JSON.stringify(text);
}

function isProvablyReadOnlyDataSection(sec) {
  if (!sec || typeof sec !== 'object') return false;
  if (sec.exec === true || sec.executable === true || sec.writable === true || sec.write === true
      || sec.zerofill === true || sec.nobits === true) return false;
  const permRaw = sec.perm ?? sec.perms ?? sec.prot;
  if (typeof permRaw === 'string') {
    const perm = permRaw.trim().toLowerCase();
    if (/[wx]/.test(perm) || !/r/.test(perm)) return false;
  }
  const shFlags = sec.shFlags ?? sec.sh_flags;
  if (typeof shFlags === 'number' || typeof shFlags === 'bigint') {
    const f = BigInt(shFlags);
    if ((f & 1n) !== 0n || (f & 4n) !== 0n) return false;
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

function readBytesFromSection(sec, target, start, maxLen, state) {
  const rel = Number(target - start);
  const inlineBytes = sec.bytes ?? sec.data;
  if (inlineBytes && rel >= 0 && rel < inlineBytes.length) {
    const end = Math.min(inlineBytes.length, rel + maxLen);
    return inlineBytes.slice(rel, end);
  }
  const fileOffset = sec.offset ?? sec.fileOffset;
  const fileBytes = state.opts?.fileBytes ?? state.opts?.bytes ?? state.opts?.binary?.bytes;
  if (fileOffset != null && fileBytes) {
    try {
      const pos = Number(BigInt(fileOffset) + (target - start));
      if (pos >= 0 && pos < fileBytes.length) {
        const end = Math.min(fileBytes.length, pos + maxLen);
        return fileBytes.slice(pos, end);
      }
    } catch { /* malformed fileOffset */ }
  }
  try {
    const buf = state.opts?.readBytes?.(target, maxLen) ?? state.opts?.binary?.readBytes?.(target, maxLen);
    if (buf && buf.length >= 1) return buf;
    const readByte = state.opts?.readByte ?? state.opts?.byteAt ?? state.opts?.binary?.readByte;
    if (typeof readByte === 'function') {
      const out = [];
      for (let i = 0; i < maxLen; i += 1) {
        const b = readByte(target + BigInt(i));
        if (typeof b !== 'number') break;
        out.push(b);
        if (b === 0) break;
      }
      return out.length ? out : null;
    }
  } catch { /* optional reader */ }
  return null;
}

const DATA_SECTION_NAME_RE = /\.(?:rodata|data|bss|tdata|tbss|sdata|sbss|got|const|cstring)\b|^__(?:const|data|bss|common|cstring)\b/i;

function findSectionForAddress(target, state) {
  if (!state) return null;
  try {
    const directSec = state.opts?.sectionFor?.(target) ?? state.opts?.regionFor?.(target);
    if (directSec) {
      const bounds = sectionAddressBounds(directSec);
      if (!bounds || (target >= bounds.start && target < bounds.end)) {
        return { section: directSec, start: bounds ? bounds.start : target, end: bounds ? bounds.end : null };
      }
    }
  } catch { /* optional lookup */ }
  const lists = [
    state.opts?.sections, state.opts?.segments, state.opts?.regions,
    state.opts?.binary?.sections, state.opts?.binary?.segments, state.opts?.binary?.regions,
    state.model?.sections, state.model?.regions,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const sec of list) {
      const bounds = sectionAddressBounds(sec);
      if (bounds && target >= bounds.start && target < bounds.end) {
        return { section: sec, start: bounds.start, end: bounds.end };
      }
    }
  }
  return null;
}

function isDataLikeSection(sec) {
  if (!sec || typeof sec !== 'object') return false;
  if (isProvablyReadOnlyDataSection(sec)) return true;
  const name = String(sec.name ?? sec.section ?? '').trim();
  if (name && DATA_SECTION_NAME_RE.test(name)) return true;
  const perm = String(sec.perm ?? sec.perms ?? sec.prot ?? '').toLowerCase();
  return Boolean(perm && perm.includes('r') && !perm.includes('x'));
}

function hasAnySectionMetadata(state) {
  if (!state) return false;
  if (typeof state.opts?.sectionFor === 'function' || typeof state.opts?.regionFor === 'function') return true;
  const lists = [
    state.opts?.sections, state.opts?.segments, state.opts?.regions,
    state.opts?.binary?.sections, state.opts?.binary?.segments, state.opts?.binary?.regions,
    state.model?.sections, state.model?.regions,
  ];
  return lists.some((list) => Array.isArray(list) && list.length > 0);
}

function isDataAddressRef(ref, target, state) {
  if (!ref || target == null || target === 0n) return false;
  if (typeof ref.text === 'string') return true;
  const refSecName = String(ref.section ?? ref.sectionName ?? '').trim();
  if (refSecName && DATA_SECTION_NAME_RE.test(refSecName)) return true;
  const found = findSectionForAddress(target, state);
  if (found) return isDataLikeSection(found.section);
  return !hasAnySectionMetadata(state);
}

function readOnlyCStringAt(addr, state) {
  let target;
  try { target = BigInt(addr); } catch { return null; }
  const found = findSectionForAddress(target, state);
  const matched = found?.section || null;
  const matchedStart = found?.start ?? null;
  const matchedEnd = found?.end ?? null;
  if (!matched || !isProvablyReadOnlyDataSection(matched)) return null;
  const maxLen = matchedEnd != null ? Number(matchedEnd - target < 256n ? matchedEnd - target : 256n) : 256;
  if (maxLen <= 0) return null;
  const bytes = readBytesFromSection(matched, target, matchedStart, maxLen, state);
  if (!bytes || !bytes.length) return null;
  const chars = [];
  let terminated = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = Number(bytes[i]) & 0xff;
    if (b === 0) { terminated = true; break; }
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      chars.push(b);
    } else {
      return null;
    }
  }
  if (!terminated) return null;
  return JSON.stringify(String.fromCharCode(...chars));
}

function isAddressDerivedConstant(v, state = null, depth = 0, seen = null) {
  if (!v || depth > 8) return false;
  const visited = seen || new Set();
  if (v.id != null) {
    if (visited.has(v.id)) return false;
    visited.add(v.id);
  }
  try {
    if (v.addressDerived === true) return true;
    const d = v.def;
    if (!d) return false;
    if (d.op === 'addr') return true;
    if (d.extra?.addressDerived === true) return true;
    const rawConst = v.const ?? (d.op === 'const' ? d.extra?.value ?? null : null);
    if (rawConst != null && state?.model?.addressRefs?.length) {
      let target = null;
      try { target = BigInt(rawConst); } catch { target = null; }
      if (target != null && target !== 0n) {
        for (const ref of state.model.addressRefs) {
          if (ref?.addr == null) continue;
          let refAddr;
          try { refAddr = BigInt(ref.addr); } catch { continue; }
          if (refAddr !== target) continue;
          if (d.row != null && ref.row != null && ref.row === d.row) return true;
          if (d.op === 'const' && isDataAddressRef(ref, target, state)) return true;
        }
      }
    }
    if (d.op === 'mov' || d.op === 'cast' || (d.op === 'un' && ['zext', 'sext', 'trunc', 'cast'].includes(d.sub))) {
      return isAddressDerivedConstant(valueOf(d.args?.[0]), state, depth + 1, visited);
    }
    if (d.op === 'bin' && (d.sub === 'add' || d.sub === 'sub')) {
      const leftAddr = isAddressDerivedConstant(valueOf(d.args?.[0]), state, depth + 1, visited);
      const rightAddr = isAddressDerivedConstant(valueOf(d.args?.[1]), state, depth + 1, visited);
      if (d.sub === 'sub') return leftAddr && !rightAddr;
      return leftAddr || rightAddr;
    }
    if (d.op === 'phi') {
      const nonSelf = (d.incoming || [])
        .map((x) => (x?.value && typeof x.value === 'object' && 'id' in x.value ? x.value : (x?.id != null ? x : null)))
        .filter((inc) => inc && !(v.id != null && inc.id === v.id));
      return nonSelf.length > 0 && nonSelf.every((inc) => isAddressDerivedConstant(inc, state, depth + 1, visited));
    }
    return false;
  } finally {
    if (v.id != null) visited.delete(v.id);
  }
}

function resolveConstantAddressValue(v, depth = 0, seen = null) {
  if (!v || depth > 8) return null;
  const visited = new Set(seen || []);
  if (v.id != null) {
    if (visited.has(v.id)) return null;
    visited.add(v.id);
  }
  if (v.const != null) {
    try { return BigInt(v.const); } catch { return null; }
  }
  const d = v.def;
  if (!d) return null;
  if (d.op === 'addr') {
    const raw = d.extra?.value ?? d.extra?.target ?? null;
    if (raw == null) return null;
    try { return BigInt(raw); } catch { return null; }
  }
  if (d.op === 'const') {
    const raw = d.extra?.value ?? null;
    if (raw == null) return null;
    try { return BigInt(raw); } catch { return null; }
  }
  if (d.op === 'mov' || d.op === 'cast' || (d.op === 'un' && ['zext', 'sext', 'trunc', 'cast'].includes(d.sub))) {
    return resolveConstantAddressValue(valueOf(d.args?.[0]), depth + 1, visited);
  }
  if (d.op === 'bin' && (d.sub === 'add' || d.sub === 'sub')) {
    const lc = resolveConstantAddressValue(valueOf(d.args?.[0]), depth + 1, visited);
    const rc = resolveConstantAddressValue(valueOf(d.args?.[1]), depth + 1, visited);
    if (lc != null && rc != null) {
      try {
        return d.sub === 'add' ? BigInt(lc) + BigInt(rc) : BigInt(lc) - BigInt(rc);
      } catch { return null; }
    }
    return null;
  }
  if (d.op === 'phi') {
    const nonSelf = (d.incoming || [])
      .map((x) => (x?.value && typeof x.value === "object" && "id" in x.value ? x.value : (x?.id != null ? x : null)))
      .filter((inc) => inc && !(v.id != null && inc.id === v.id));
    if (nonSelf.length === 0) return null;
    let resolved = null;
    for (const inc of nonSelf) {
      const c = resolveConstantAddressValue(inc, depth + 1, visited);
      if (c == null) return null;
      let bi;
      try { bi = BigInt(c); } catch { return null; }
      if (resolved == null) resolved = bi;
      else if (resolved !== bi) return null;
    }
    return resolved;
  }
  return null;
}

function stringLiteralAt(addr, state) {
  if (addr == null) return null;
  let target;
  try { target = BigInt(addr); } catch { return null; }
  try {
    const direct = state.opts?.stringFor?.(target);
    if (typeof direct === 'string') return cStringLiteral(direct);
  } catch { /* optional resolver */ }
  for (const ref of state.model?.addressRefs || []) {
    if (ref?.addr == null || typeof ref.text !== 'string') continue;
    try { if (BigInt(ref.addr) === target) return cStringLiteral(ref.text); } catch { /* malformed ref */ }
  }
  return readOnlyCStringAt(target, state);
}

function stringLiteralForValue(v, state, addressDerived = false) {
  const rawConst = v?.const ?? (v?.def?.op === 'const' ? v.def.extra?.value ?? null : null);
  if (rawConst == null) return null;
  let target;
  try { target = BigInt(rawConst); } catch { return null; }
  const defRow = v.def?.row;
  for (const ref of state.model?.addressRefs || []) {
    if (ref?.row !== defRow || ref?.addr == null || typeof ref.text !== 'string') continue;
    try { if (BigInt(ref.addr) === target) return cStringLiteral(ref.text); } catch { /* malformed ref */ }
  }
  const derived = addressDerived || v.def?.op === 'addr' || isAddressDerivedConstant(v, state);
  return derived ? stringLiteralAt(target, state) : null;
}
function typeFor(state, v) { return state.types?.values?.get?.(v?.id) || null; }
function signedFor(state, v) { const t = typeFor(state, v); return t?.signed ?? v?.signed ?? null; }
function origin(inst, v = null, reason = null) {
  return sourceOf({ address: inst?.address ?? null, row: inst?.row ?? null, ir: inst?.id ?? null, ssaDef: v?.id ?? inst?.dst?.id ?? null,
    ssaUses: (inst?.args || []).map(valueOf).filter(Boolean).map((x) => x.id), evidence: reason ? [{ reason }] : [] });
}

function abiArgumentLocationsForState(state) {
  const functionPrototype = state.opts?.functionPrototype || state.opts?.prototype || state.prototype || null;
  try {
    const locations = state.opts?.abiAdapter?.argumentLocations?.({ functionPrototype });
    if (Array.isArray(locations)) return locations
      .filter((location) => location && typeof location.reg === 'string')
      .map((location, ordinal) => ({
        index:Number.isInteger(Number(location.index)) ? Number(location.index) : ordinal,
        reg:String(location.reg),
        abiClass:location.abiClass ?? null,
        aggregate:location.aggregate === true,
        pieceIndex:location.pieceIndex ?? null,
        pieces:location.pieces ?? null,
      }));
    const registers = state.opts?.abiAdapter?.argumentRegisters?.({ functionPrototype });
    return Array.isArray(registers) ? registers.map((reg, index) => ({ index, reg:String(reg), abiClass:null })) : [];
  } catch { return []; }
}

const stateAbiArgLocCache = new WeakMap();
const highVarGroupByIdCache = new WeakMap();

function abiArgumentLocationForRegister(state, reg) {
  const name = String(reg || '');
  const adapter = state.opts?.abiAdapter ?? null;
  const functionPrototype = state.opts?.functionPrototype || state.opts?.prototype || state.prototype || null;
  let cached = stateAbiArgLocCache.get(state);
  if (!cached || cached.adapter !== adapter || cached.functionPrototype !== functionPrototype) {
    const byReg = new Map();
    for (const location of abiArgumentLocationsForState(state)) {
      if (!byReg.has(location.reg)) byReg.set(location.reg, location);
    }
    cached = { adapter, functionPrototype, byReg };
    stateAbiArgLocCache.set(state, cached);
  }
  return cached.byReg.get(name) || null;
}

function highVariableGroupById(highVariables, groupId) {
  if (groupId == null) return null;
  const groups = highVariables?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  let cached = highVarGroupByIdCache.get(groups);
  if (!cached || cached.length !== groups.length) {
    const byId = new Map();
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      if (g && !byId.has(g.id)) byId.set(g.id, g);
    }
    cached = { length: groups.length, byId };
    highVarGroupByIdCache.set(groups, cached);
  }
  return cached.byId.get(groupId) || null;
}

function isAArch64PipelineContext(ir, opts) {
  const adapter = opts?.abiAdapter || abiAdapterForIr(ir) || null;
  if (adapter) {
    const id = String(adapter.id || adapter.name || '').toLowerCase();
    const archId = String(adapter.architectureId || adapter.arch || '').toLowerCase();
    return id === 'aapcs64' || archId === 'arm64' || archId === 'aarch64'
      || /^(?:aapcs64|arm64|aarch64)/.test(id);
  }
  const arch = String(ir?.compat?.architectureId || ir?.architectureId || ir?.arch || ir?.architecture || opts?.arch || opts?.architecture || opts?.architectureId || '').toLowerCase();
  if (arch) return /^(?:arm64|aarch64|aapcs64)/.test(arch);
  if (ir?.compat?.projection === 'semantic-ir-v2-to-v1') return false;
  return true;
}

function isFloatingPipelineValue(val, state) {
  if (!val) return false;
  const t = state?.types?.values?.get?.(val.id);
  if (t && (t.kind === 'float' || t.name === 'float' || t.name === 'double')) return true;
  return val.float != null
    || val.floatConst != null
    || val.constKind === 'float'
    || val.kind === 'float'
    || val.machineType?.kind === 'float';
}

function isFloatingAstNode(node) {
  return node?.floating === true
    || node?.float === true
    || node?.kind === 'float-const'
    || node?.kind === 'float'
    || node?.type === 'float'
    || node?.type === 'double';
}

// The semantic emitter declares an observed scalar vector reduction as an
// unsigned 64-bit temporary, even though the machine view is an FP register.
// Use that binding, not a register name or an unknown SSA type, to avoid first
// converting the integer numerically to double when an FMOV reads its bits.
function isMaterializedVectorBits(node, width, state) {
  if (node?.bits !== width || isFloatingAstNode(node)) return false;
  // The low 32 bits may already be an explicit unsigned view of the same
  // 64-bit binding. Keep that truncation rather than converting it to float.
  const carrier = width === 32 && node.kind === 'unary' && node.op === 'trunc'
    && node.fromBits === 64 && node.signed === false ? node.arg : node;
  if (carrier?.kind !== 'var' || carrier.bits !== 64 || isFloatingAstNode(carrier)) return false;
  const observed = state.orderedMaterializations?.get(carrier.ssaId);
  return !!observed && observed.name === carrier.name && observed.value?.bits === 64 &&
    observed.value.def === observed.definition && observed.definition?.dst === observed.value &&
    observed.definition.op === 'bin' && observed.definition.sub === 'xor' &&
    observed.definition.extra?.compatSource === 'vector-bits';
}

// A float view used as vector bits is a reinterpretation, not a conversion.
function vectorBitsOperand(node, width, source) {
  if (width !== 32 && width !== 64) return node;
  // Exact inverse pair: keep the FMOV itself intact for its scalar consumers.
  if (node.kind === 'intrinsic' && node.name === `__hex_u${width}_to_f${width}` &&
      node.bits === width && node.args?.length === 1 && node.args[0].bits === width) {
    return { ...node.args[0], source:mergeSource(node.args[0].source, node.source, source) };
  }
  return expr.intrinsic(`__hex_f${width}_to_u${width}`, [node], width, false, source);
}

function canonicalPipelineRegister(reg, isAArch64 = false) {
  const text = String(reg || '').toLowerCase();
  const gp = /^[wx](\d+)$/.exec(text);
  if (gp) return `r${gp[1]}`;
  if (isAArch64) {
    const fp = /^[bhsdqv]([0-9]|[12][0-9]|3[01])$/.exec(text);
    if (fp) return `v${fp[1]}`;
  }
  return text;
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

function exprMemoKey(v, flags = {}) {
  return `${v?.id}:${flags.forAddress ? 'a' : 'v'}${flags.suppressRodataString ? ':noStr' : ''}`;
}

function argumentName(v, state) {
  if (v?.reg === 'sp') return 'sp';
  const cxxRec = currentCppReceiver(state.opts, state.ir);
  if (cxxRec && isCppReceiverAlias(v, cxxRec, state.ir)) return 'this';
  const reg = String(v?.reg || '');
  const isAArch64 = isAArch64PipelineContext(state.ir, state.opts);
  const typeArgs = Array.isArray(state.types?.args) ? state.types.args : [];
  const isEntryArg = v?.kind === 'arg' || !v?.def;
  if (typeArgs.length && isEntryArg) {
    let matched = v?.id != null ? typeArgs.find((a) => a && a.valueId === v.id) : null;
    if (!matched && reg) {
      const canon = canonicalPipelineRegister(reg, isAArch64);
      matched = typeArgs.find((a) => a?.reg && canonicalPipelineRegister(a.reg, isAArch64) === canon) || null;
    }
    if (matched && Number.isInteger(matched.index) && matched.index >= 0) {
      const index = matched.index;
      if (index === 0 && (state.opts?.receiverType || state.opts?.methodKind === 'objc')) return 'self';
      return state.opts?.argNames?.[index] || `a${index + 1}`;
    }
  }
  const groupId = state.highVariables?.valueToGroup?.get(v?.id);
  const group = highVariableGroupById(state.highVariables, groupId);
  if (group?.name) return group.name;
  const location = abiArgumentLocationForRegister(state, reg);
  if (!location) return safeIdent(reg || `value_${v?.id}`);
  const index = location.index;
  if (index === 0 && (state.opts?.receiverType || state.opts?.methodKind === 'objc')) return 'self';
  return state.opts?.argNames?.[index] || `a${index + 1}`;
}

function isPointerCTypeString(t) {
  return typeof t === 'string' && t.includes('*');
}

function isPointerTypeDescriptor(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.kind === 'pointer') return true;
  if (isPointerCTypeString(t.cType) || isPointerCTypeString(t.name) || isPointerCTypeString(t.type)) return true;
  const sem = t.semanticType;
  if (sem && typeof sem === 'object') {
    if (sem.kind === 'pointer') return true;
    if (isPointerCTypeString(sem.cType) || isPointerCTypeString(sem.name) || isPointerCTypeString(sem.type)) return true;
  }
  return false;
}

function splitTopLevelParams(paramList) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < paramList.length; i += 1) {
    const ch = paramList[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(paramList.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(paramList.slice(start));
  return parts;
}

function extractDeclaredPointerVarNames(lines) {
  const names = new Set();
  if (!Array.isArray(lines)) return names;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const text = String(line?.text ?? '').trim();
    if (!text) continue;
    if (line?.kind === 'sig' || (i === 0 && !text.endsWith(';') && text.includes('(') && text.endsWith(')'))) {
      const open = text.indexOf('(');
      const close = text.lastIndexOf(')');
      if (open >= 0 && close > open) {
        const inner = text.slice(open + 1, close).trim();
        if (inner && inner !== 'void') {
          for (const rawParam of splitTopLevelParams(inner)) {
            const param = rawParam.trim();
            if (!param.includes('*')) continue;
            const fnPtrMatch = /\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(param);
            if (fnPtrMatch) { names.add(fnPtrMatch[1]); continue; }
            const ptrMatch = /\*\s*(?:(?:const|volatile|restrict)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?$/.exec(param);
            if (ptrMatch) names.add(ptrMatch[1]);
          }
        }
      }
      continue;
    }
    if (line?.kind === 'decl' || ((line?.indent ?? 0) > 0 && text.endsWith(';') && !/^(?:return|if|else|while|for|switch|goto|case|default)\b/.test(text))) {
      const declMatch = /^(?:(?:const|volatile|static|register|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*\s*\*+(?:\s*(?:const|volatile|restrict|\*))*\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;)/.exec(text);
      if (declMatch) names.add(declMatch[1]);
    }
  }
  return names;
}

const statePointerVarNamesCache = new WeakMap();

function pointerVarNamesForState(state) {
  if (!state) return undefined;
  const cached = statePointerVarNamesCache.get(state);
  if (cached && cached.prototype === state.prototype && cached.highVariables === state.highVariables && cached.types === state.types) {
    return cached.names;
  }
  const names = new Set();
  if (state.declPointerVarNames instanceof Set) {
    for (const n of state.declPointerVarNames) if (n) names.add(n);
  }
  const explicit = state.opts?.pointerVarNames;
  if (explicit instanceof Set || Array.isArray(explicit)) {
    for (const n of explicit) if (typeof n === 'string' && n) names.add(n);
  }
  const irValuesById = new Map();
  for (const v of state.ir?.values || []) {
    if (v?.id != null) irValuesById.set(v.id, v);
  }
  for (const list of [state.types?.args, state.types?.params, state.prototype?.arguments]) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (!a) continue;
      if (!isPointerCTypeString(a.type) && !isPointerCTypeString(a.cType) && !isPointerTypeDescriptor(a.semanticType) && !isPointerTypeDescriptor(a)) continue;
      if (typeof a.name === 'string' && a.name) names.add(a.name);
      if (Number.isInteger(a.index)) {
        if (a.index === 0 && currentCppReceiver(state.opts, state.ir)) names.add('this');
        else if (a.index === 0 && (state.opts?.receiverType || state.opts?.methodKind === 'objc')) names.add('self');
        else names.add(state.opts?.argNames?.[a.index] || `a${a.index + 1}`);
      }
      if (a.valueId != null) {
        const v = irValuesById.get(a.valueId);
        if (v) names.add(argumentName(v, state));
      }
    }
  }
  if (state.types?.values instanceof Map) {
    for (const v of state.ir?.values || []) {
      if (!v) continue;
      const isEntryArg = v.kind === 'arg' || (!v.def && state.ir?.args?.get?.(v.reg) === v);
      if (!isEntryArg) continue;
      if (isPointerTypeDescriptor(state.types.values.get(v.id))) {
        names.add(argumentName(v, state));
      }
    }
  }
  if (state.localDeclarations instanceof Map) {
    for (const owner of state.localDeclarations.values()) {
      if (owner?.name && (isPointerCTypeString(owner.type) || isPointerCTypeString(owner.cType) || isPointerTypeDescriptor(owner.semanticType))) {
        names.add(owner.name);
      }
    }
  }
  const result = names.size ? names : undefined;
  statePointerVarNamesCache.set(state, {
    prototype: state.prototype,
    highVariables: state.highVariables,
    types: state.types,
    names: result,
  });
  return result;
}

function exprPrintOpts(state, extra = null) {
  const pointerVarNames = pointerVarNamesForState(state);
  if (!pointerVarNames && !extra) return undefined;
  if (!pointerVarNames) return extra;
  return extra ? { ...extra, pointerVarNames } : { pointerVarNames };
}

function encodedLocationIdentity(value) {
  return [...String(value ?? '')].map((char) => /[A-Za-z0-9]/.test(char)
    ? char
    : `_${char.codePointAt(0).toString(16).toUpperCase()}_`).join('');
}

function stackLocationName(loc, addr) {
  const key = typeof loc?.key === 'string' ? loc.key : '';
  const canonical = /^stack:([+-]?\d+)$/.exec(key);
  if (canonical) {
    const coordinate = BigInt(canonical[1]);
    if (coordinate === 0n) return 'local_0';
    const magnitude = (coordinate < 0n ? -coordinate : coordinate).toString(16).toUpperCase();
    return coordinate < 0n ? `local_m${magnitude}` : `local_p${magnitude}`;
  }
  // A malformed/noncanonical key must not collapse onto another slot merely
  // because their local displacements have the same absolute value. Encode the
  // full available identity losslessly enough for a stable C identifier.
  const fallbackIdentity = key || `disp:${String(loc?.disp ?? addr?.disp ?? 'unknown')}`;
  return `local_slot_${encodedLocationIdentity(fallbackIdentity) || 'unknown'}`;
}

const escapedStackFrameCache = new WeakMap();

function hasEscapedStackFrame(state) {
  const ir = state?.ir;
  if (!ir || typeof ir !== 'object') return false;
  if (escapedStackFrameCache.has(ir)) return escapedStackFrameCache.get(ir);
  const spDerived = new Set();
  const mark = (v) => {
    if (!v || typeof v !== 'object') return false;
    if (spDerived.has(v)) return false;
    spDerived.add(v);
    return true;
  };
  const spArg = ir.args?.get?.('sp');
  if (spArg) mark(spArg);
  for (const v of ir.values || []) {
    if (v?.reg === 'sp') mark(v);
  }
  if (spDerived.size === 0) {
    escapedStackFrameCache.set(ir, false);
    return false;
  }
  const insts = ir.instructions || [];
  let changed = true;
  let guard = 0;
  while (changed && guard < 16) {
    changed = false;
    guard += 1;
    for (let i = 0; i < insts.length; i += 1) {
      const ins = insts[i];
      if (!ins?.dst || spDerived.has(ins.dst)) continue;
      if (ins.op === 'mov') {
        if (spDerived.has(valueOf(ins.args?.[0]))) changed = mark(ins.dst) || changed;
      } else if (ins.op === 'bin' && (ins.sub === 'add' || ins.sub === 'sub')) {
        const a0 = valueOf(ins.args?.[0]);
        const a1 = valueOf(ins.args?.[1]);
        if (spDerived.has(a0) || (ins.sub === 'add' && spDerived.has(a1))) {
          changed = mark(ins.dst) || changed;
        }
      } else if (ins.op === 'sel') {
        if (spDerived.has(valueOf(ins.args?.[0])) || spDerived.has(valueOf(ins.args?.[1]))) {
          changed = mark(ins.dst) || changed;
        }
      } else if (ins.op === 'phi') {
        if ((ins.args || []).some((a) => spDerived.has(valueOf(a)))) {
          changed = mark(ins.dst) || changed;
        }
      }
    }
  }
  let escaped = false;
  for (let i = 0; i < insts.length; i += 1) {
    const ins = insts[i];
    if (!ins) continue;
    if (ins.op === 'call' || ins.op === 'ret') {
      if ((ins.args || []).some((a) => spDerived.has(valueOf(a)))) { escaped = true; break; }
    } else if (ins.op === 'phi' && ins.dst?.reg !== 'sp') {
      if ((ins.args || []).some((a) => spDerived.has(valueOf(a)))) { escaped = true; break; }
    } else if (ins.op === 'load' || ins.op === 'store') {
      if (ins.loc?.kind !== 'stack') {
        const b1 = valueOf(ins.addr?.base) || ins.addr?.base;
        const b2 = valueOf(ins.loc?.base) || ins.loc?.base;
        const idx = valueOf(ins.addr?.index) || ins.addr?.index;
        if (spDerived.has(b1) || spDerived.has(b2) || spDerived.has(idx)) { escaped = true; break; }
      }
      if (ins.op === 'store' && spDerived.has(valueOf(ins.args?.[0]))) {
        escaped = true;
        break;
      }
    }
  }
  escapedStackFrameCache.set(ir, escaped);
  return escaped;
}

function stackFrameOffset(loc, addr) {
  const key = typeof loc?.key === 'string' ? loc.key : '';
  const canonical = /^stack:([+-]?\d+)$/.exec(key);
  if (canonical) {
    try { return BigInt.asIntN(64, BigInt(canonical[1])); } catch { /* fall through */ }
  }
  const raw = loc?.disp ?? addr?.disp;
  if (raw != null) {
    try { return BigInt.asIntN(64, BigInt(raw)); } catch { /* fall through */ }
  }
  return null;
}

function pointerPointeeByteSize(cType) {
  const m = /^(?:(?:const|volatile|restrict)\s+)*(.+?)\s*\*$/.exec(String(cType || '').trim());
  if (!m || m[1].includes('*')) return null;
  const pointee = m[1].replace(/\b(?:const|volatile|restrict)\b/g, '').replace(/\s+/g, ' ').trim();
  switch (pointee) {
    case 'uint8_t': case 'int8_t': case 'uint8': case 'int8':
    case 'char': case 'signed char': case 'unsigned char':
    case 'bool': case '_Bool':
      return 1;
    case 'uint16_t': case 'int16_t': case 'uint16': case 'int16':
    case 'short': case 'unsigned short': case 'signed short':
    case 'short int': case 'unsigned short int':
      return 2;
    case 'uint32_t': case 'int32_t': case 'uint32': case 'int32':
    case 'int': case 'unsigned int': case 'signed int': case 'unsigned':
    case 'float':
      return 4;
    case 'uint64_t': case 'int64_t': case 'uint64': case 'int64':
    case 'long': case 'unsigned long': case 'long long': case 'unsigned long long':
    case 'uintptr_t': case 'intptr_t': case 'size_t': case 'ssize_t': case 'ptrdiff_t':
    case 'double':
      return 8;
    case 'uint128': case 'int128': case 'uint128_t': case 'int128_t':
    case '__uint128_t': case '__int128_t': case '__int128':
      return 16;
    default:
      return null;
  }
}

function memoryLocation(inst, state) {
  const loc = inst?.loc || {};
  const addr = inst?.addr || {};
  if (loc.kind === 'stack') {
    if (hasEscapedStackFrame(state)) {
      const stackOff = stackFrameOffset(loc, addr);
      if (stackOff !== null) {
        const effBytes = Number(addr.size || inst?.size || loc?.size || 8);
        const elemType = memoryElementType(inst, effBytes > 0 ? effBytes : 8, state.types) || 'uint64_t';
        const addrExpr = stackOff === 0n
          ? 'sp'
          : (stackOff < 0n ? `sp - ${(-stackOff).toString()}` : `sp + ${stackOff.toString()}`);
        const text = `*(${elemType} *)(uintptr_t)(${addrExpr})`;
        return {
          kind: 'deref',
          key: loc.key || `stack:${stackOff.toString()}`,
          base: expr.variable('sp', 64, false, origin(inst)),
          disp: stackOff,
          text,
        };
      }
    }
    // A declaration and every use denote one recovered stack location. Keep
    // the initial producer's spelling when it issued a typed declaration;
    // renaming only the rewritten stores would leave the declaration orphaned
    // and retained control expressions referring to a second storage object.
    const name = state.localDeclarations?.get(loc.key)?.name ?? stackLocationName(loc, addr);
    return { kind: 'stack', key: loc.key, name, text: name };
  }
  if (loc.kind === 'global') {
    const addrBig = BigInt(loc.address || 0);
    const fallback = `global_${addrBig.toString(16).toUpperCase()}`;
    const forceUnnamed = state.forceUnnamedGlobals?.has?.(addrBig) === true
      || state.forceUnnamedValueGlobals?.has?.(addrBig) === true;
    const name = forceUnnamed ? null : renderableSymbolName(state.opts?.symbolFor?.(loc.address), addrBig, state.opts);
    const rawSafe = name ? safeIdent(name, '') : '';
    const safe = isDisallowedGlobalSymbol(rawSafe, state) ? '' : rawSafe;
    const text = safe || fallback;
    const size = Number(loc.size ?? inst?.size ?? 0) || 0;
    return { kind: 'global', key: loc.key, address: loc.address, name: text, text, size };
  }
  if (loc.kind === 'field') {
    const off = BigInt(loc.disp ?? addr.disp ?? 0);
    let known = null;
    try { known = state.opts?.fieldFor?.(addr.baseReg || loc.base?.reg || null, off, inst?.row) || null; } catch { known = null; }
    const suppressStr = shouldSuppressRodataStringForMem(inst, loc, state.types, 0);
    let base = buildValue(loc.base || addr.base, state, suppressStr ? { forAddress: true, suppressRodataString: true } : { forAddress: true });
    const cxxRec = currentCppReceiver(state.opts, state.ir);
    const baseVal = loc.base || addr.base;
    const isReceiver = Boolean(cxxRec && isCppReceiverAlias(baseVal, cxxRec, state.ir));
    if (isReceiver) {
      base = expr.variable('this', 64, false, origin(inst));
    }
    if (!known && !isReceiver) {
      const baseType = typeFor(state, baseVal);
      const effBytes = Number(addr.size || inst?.size || loc?.size || 0);
      const elemType = effBytes > 0 ? memoryElementType(inst, effBytes, state.types) : null;
      const losesWidthOrType = effBytes === 1 || effBytes === 2 || effBytes === 4
        || effBytes === 16 || (effBytes === 8 && elemType === 'double');
      if (losesWidthOrType && elemType && !isKnownStructPointerType(baseType)) {
        const baseText = printExpression(base, 0, exprPrintOpts(state));
        const text = off !== 0n
          ? (off < 0n
            ? `*(${elemType} *)((uintptr_t)(${baseText}) - ${(-off).toString()})`
            : `*(${elemType} *)((uintptr_t)(${baseText}) + ${off.toString()})`)
          : `*(${elemType} *)(uintptr_t)(${baseText})`;
        return { kind: 'deref', key: loc.key || `memory:${inst?.id || '?'}`, base, disp: off, text };
      }
    }
    const offsetText = off < 0n
      ? `-0x${(-off).toString(16).toUpperCase()}`
      : `0x${off.toString(16).toUpperCase()}`;
    // Legacy offset labels can look like member names without binary name
    // evidence. The provenance-recording product route keeps the explicit byte
    // offset for a proven C++ receiver; the retention route (no render
    // provenance recorded) keeps the seed's `field_XX` spelling so enhancement
    // never silently rewrites the initial emitter's line.
    const receiverOffsetText = state.opts?.renderProvenance === true
      ? offsetText : off.toString(16).toUpperCase();
    const fallbackName = isReceiver ? `field_${receiverOffsetText}` : `field_${off.toString(16).toUpperCase()}`;
    const name = safeIdent(isReceiver ? fallbackName : (known?.name || fallbackName));
    const fieldBytes = Number(loc.size || inst?.size || 0);
    const fieldBits = fieldBytes > 0 ? fieldBytes * 8 : 64;
    const access = expr.field(base, name, off, fieldBits, origin(inst));
    const member = isReceiver ? currentCppMember(state.opts, state.ir, baseVal, off) : null;
    const memberType = cppMemberTypeLabel(member);
    const text = `${printExpression(access, 0, exprPrintOpts(state))}${memberType ? ` /* ${memberType} */` : ''}`;
    const location = { kind: 'field', key: loc.key, offset: off, base, name, expression: access, text };
    (state.fieldLocations ??= new Map()).set(location, { instruction:inst, access });
    return location;
  }
  if (addr.base && addr.index) {
    const suppressStr = shouldSuppressRodataStringForMem(inst, loc, state.types, 0);
    const base = buildValue(addr.base, state, suppressStr ? { forAddress: true, suppressRodataString: true } : { forAddress: true });
    let index = buildValue(addr.index, state, { forAddress: true });
    if (addr.extend) {
      index = applyShift(index, { op: String(addr.extend).toLowerCase(), amount: 0 });
    }
    const rawScale = Number(addr.scale || 0);
    const validScale = Number.isInteger(rawScale) && rawScale >= 0 && rawScale <= 4;
    const scale = validScale ? (1 << rawScale) : -1;
    const elemBytes = Number(addr.size || inst?.size || loc?.size || 0);
    const disp = addr.disp != null ? BigInt(addr.disp) : 0n;
    if (validScale && elemBytes > 0 && elemBytes === scale && disp === 0n) {
      const elemType = memoryElementType(inst, elemBytes, state.types);
      const baseType = state.types?.values?.get?.(addr.base.id);
      const baseCType = String(baseType?.cType || '').trim();
      const basePointeeBytes = pointerPointeeByteSize(baseCType);
      const baseCTypeUnqual = baseCType.replace(/\b(?:const|volatile|restrict)\b/g, '').replace(/\s+/g, ' ').trim();
      const indexBaseIsPointer = baseType?.kind === 'pointer' && baseCType && baseCType !== 'void *' && base?.kind === 'var'
        && basePointeeBytes === elemBytes
        && ((elemType !== 'float' && elemType !== 'double') || baseCTypeUnqual.startsWith(elemType))
        && (!elemType.startsWith('int') || baseCTypeUnqual.startsWith('int'));
      const elemBits = elemBytes * 8;
      const access = expr.index(base, index, scale, elemBits, origin(inst), { elemType });
      return { kind: 'index', key: loc.key, base, index, scale, expression: access, text: printExpression(access, 0, exprPrintOpts(state, { indexBaseIsPointer })) };
    }
    if (validScale && !state.preservePhase8Unknown && state.opts?.phase8Optimize !== true) {
      const effBytes = elemBytes > 0 ? elemBytes : 8;
      const elemType = memoryElementType(inst, effBytes, state.types);
      const baseText = printExpression(base, 0, exprPrintOpts(state));
      const idxText = printExpression(index, 0, exprPrintOpts(state));
      const offsetText = scale === 1 ? `(${idxText})` : `(${idxText}) * ${scale}`;
      const dispText = disp !== 0n ? (disp < 0n ? ` - ${(-disp).toString()}` : ` + ${disp.toString()}`) : '';
      const text = `*(${elemType} *)((uintptr_t)(${baseText}) + ${offsetText}${dispText})`;
      const access = expr.index(base, index, scale, effBytes * 8, origin(inst), { elemType });
      return { kind: 'index', key: loc.key, base, index, scale, expression: access, text };
    }
  }
  if (addr.base && !addr.index && !state.preservePhase8Unknown && state.opts?.phase8Optimize !== true) {
    const suppressStr = shouldSuppressRodataStringForMem(inst, loc, state.types, 8);
    const base = buildValue(addr.base, state, suppressStr ? { forAddress: true, suppressRodataString: true } : { forAddress: true });
    const effBytes = Number(addr.size || inst?.size || loc?.size || 8);
    const elemType = memoryElementType(inst, effBytes, state.types);
    const baseText = printExpression(base, 0, exprPrintOpts(state));
    const disp = addr.disp != null ? BigInt(addr.disp) : 0n;
    const text = disp !== 0n
      ? (disp < 0n
        ? `*(${elemType} *)((uintptr_t)(${baseText}) - ${(-disp).toString()})`
        : `*(${elemType} *)((uintptr_t)(${baseText}) + ${disp.toString()})`)
      : `*(${elemType} *)(uintptr_t)(${baseText})`;
    return { kind: 'deref', key: loc.key || `memory:${inst?.id || '?'}`, base, disp, text };
  }
  return { kind: 'unknown', key: loc.key || `memory:${inst?.id || '?'}`, name: 'memory_unknown', text: 'memory_unknown' };
}

function nzcvCondition(value, cond) {
  if (value == null) return null;
  const f = Number(value) & 15;
  const n=!!(f&8), z=!!(f&4), c=!!(f&2), v=!!(f&1);
  switch (cond) {
    case 'eq': return z; case 'ne': return !z;
    case 'cs': case 'hs': return c; case 'cc': case 'lo': return !c;
    case 'mi': return n; case 'pl': return !n; case 'vs': return v; case 'vc': return !v;
    case 'hi': return c && !z; case 'ls': return !c || z;
    case 'ge': return n === v; case 'lt': return n !== v;
    case 'gt': return !z && n === v; case 'le': return z || n !== v;
    case 'al': case 'nv': return true; default: return null;
  }
}

function normalizeFlagProducerSub(d) {
  if (!d) return null;
  if (d.op === 'cmp') {
    const s = String(d.extra?.innerOp ?? d.sub ?? 'sub').toLowerCase();
    if (s === 'sub' || s === 'subs' || s === 'cmp' || s === 'ccmp') return 'sub';
    if (s === 'add' || s === 'adds' || s === 'cmn' || s === 'ccmn') return 'add';
    if (s === 'and' || s === 'ands' || s === 'tst') return 'and';
    if (s === 'bic' || s === 'bics') return 'bic';
    if (s === 'fsub' || s === 'fcmp' || s === 'fcmpe' || s === 'fccmp' || s === 'fccmpe') return 'fsub';
    return s;
  }
  const op = String(d.op || '').toLowerCase();
  const sub = String(d.sub || '').toLowerCase();
  if (op === 'subs' || (op === 'bin' && (sub === 'subs' || sub === 'sub'))) return 'sub';
  if (op === 'adds' || (op === 'bin' && (sub === 'adds' || sub === 'add'))) return 'add';
  if (op === 'ands' || (op === 'bin' && (sub === 'ands' || sub === 'and'))) return 'and';
  if (op === 'bics' || (op === 'bin' && (sub === 'bics' || sub === 'bic'))) return 'bic';
  return null;
}

function isFallbackConditionExpr(e) {
  return e?.kind === 'var' && typeof e.name === 'string' && e.name.startsWith('condition_');
}

function compareFromFlags(flagValue, cond, state) {
  const d = flagValue?.def;
  if (!d) return expr.variable('condition_' + (cond || 'flags'), 1, false);
  const active = (state.flagCompareActive ??= new Set());
  const cycleKey = flagValue?.id != null ? `v:${flagValue.id}:${cond || ''}` : null;
  if (cycleKey && active.has(cycleKey)) {
    return expr.variable('condition_' + (cond || 'flags'), 1, false);
  }
  if (d.op === 'mov') {
    if (cycleKey) active.add(cycleKey);
    try { return compareFromFlags(valueOf(d.args?.[0]), cond, state); } finally { if (cycleKey) active.delete(cycleKey); }
  }
  if (d.op === 'phi') {
    if (cycleKey) active.add(cycleKey);
    try {
      const incoming = (d.args || []).map(valueOf).filter((arg) => arg && arg !== flagValue && (flagValue.id == null || arg.id !== flagValue.id));
      if (!incoming.length) return expr.variable('condition_' + (cond || 'flags'), 1, false);
      const lowered = [];
      for (const inc of incoming) {
        const cand = compareFromFlags(inc, cond, state);
        if (isFallbackConditionExpr(cand)) return expr.variable('condition_' + (cond || 'flags'), 1, false);
        lowered.push(cand);
      }
      if (lowered.length === 1) return lowered[0];
      if (lowered.length > 1) {
        const printOpts = exprPrintOpts(state);
        const firstText = printExpression(lowered[0], 0, printOpts);
        if (lowered.every((c) => printExpression(c, 0, printOpts) === firstText)) return lowered[0];
      }
      return expr.variable('condition_' + (cond || 'flags'), 1, false);
    } finally {
      if (cycleKey) active.delete(cycleKey);
    }
  }
  const producerSub = normalizeFlagProducerSub(d);
  if (!producerSub) return expr.variable('condition_' + (cond || 'flags'), 1, false);
  if (cycleKey) active.add(cycleKey);
  try {
    const selection = observeBuildSelection(flagValue, d, state, 'flag-condition');
    const expression = compareFromFlagsRaw(flagValue, cond, state, producerSub);
    recordCompatOperationSelection(flagValue, expression, compatOperationSelection(flagValue, state, [d], false), state);
    const observation = finishBuildSelection(expression, selection, state);
    if (observation) {
      const before = { source:mergeSource(origin(d, flagValue), ...(d.args || []).map(arg => {
        const value = valueOf(arg); return origin(value?.def, value);
      })) };
      const record = Object.freeze({ rule:'reconstruct-flag-condition', phase:'expression-build', valueId:null,
        before:`cmp:${d.sub || producerSub}:${cond || 'flags'}`, after:`expression:${expression.kind}`,
        evidence:Object.freeze({ kind:'observed-flag-reconstruction-not-equivalence',
          detail:'actual existing NZCV/conditional-compare display construction and visited inputs; not an independent flag, scalar, path or CFG equivalence proof' }),
        originHistory:buildOriginHistory(state, before, expression),
      });
      buildHistoryObservations.set(record, observation);
      reusableBuildHistoryRecords.add(record);
      (state.buildHistoryFrame.records ??= new Set()).add(record);
    }
    return expression;
  } finally {
    if (cycleKey) active.delete(cycleKey);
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

function resolveConditionalArg(ref, fallbackArg, state) {
  if (ref == null) return fallbackArg;
  if (typeof ref === 'object') return ref;
  if (valueOf(fallbackArg)?.id === ref) return fallbackArg;
  const found = lookupIrValueById(state?.ir, ref);
  return found ? { value: found, bits: found.bits } : fallbackArg;
}

function resolveConditionalGuard(ref, fallbackArg, state) {
  if (ref != null && typeof ref === 'object') {
    if (ref.def) return ref;
    if (ref.op) return { id: ref.dst?.id ?? null, def: ref };
    return valueOf(ref);
  }
  if (ref != null) {
    const fb = valueOf(fallbackArg);
    if (fb && fb.id === ref) return fb;
    const found = lookupIrValueById(state?.ir, ref);
    if (found) return found;
  }
  return valueOf(fallbackArg);
}

function compareFromFlagsRaw(flagValue, cond, state, producerSub = null) {
  const d = flagValue.def;
  const sub = producerSub || normalizeFlagProducerSub(d) || d.sub || 'sub';
  const lhsArg = d.extra?.conditional ? resolveConditionalArg(d.extra.innerLhs, d.args?.[0], state) : d.args?.[0];
  const rhsArg = d.extra?.conditional ? resolveConditionalArg(d.extra.innerRhs, d.args?.[1], state) : d.args?.[1];
  const a = buildArg(lhsArg, state);
  let b = buildArg(rhsArg, state);
  const cmpBits = Number(d.bits || a?.bits || b?.bits || 64);
  // AUDIT-R1-D-001: CMP W0,#256 still compares against 256 when W0's
  // recovered value is u8. Canonicalize to the producer width, not the
  // narrower source type, before structural min/max matching (#356).
  // Regression: tests/phase8/issue-8898-fp-compare-domain-preservation.test.mjs.
  if (b?.kind === 'const' && b.bits !== cmpBits && Number.isSafeInteger(cmpBits) && cmpBits > 0 && cmpBits <= 64) {
    b = expr.constant(BigInt.asUintN(cmpBits, b.value), cmpBits, false, b.source);
  }
  const effectiveSub = sub === 'bic' ? 'and' : sub;
  const effectiveB = sub === 'bic' ? expr.unary('not', b, cmpBits, false, origin(d)) : b;
  let normal;
  if (cond === 'al' || cond === 'nv') normal = expr.constant(1, 1, false, origin(d));
  else normal = buildNZCVConditionExpression(effectiveSub, cond, a, effectiveB, cmpBits, origin(d))
    || expr.intrinsic(`__arm64_nzcv_${effectiveSub || 'unknown'}_${cond || 'flags'}`, [a, effectiveB], 1, false, origin(d), { nzcvCondition:true });
  if (!d.extra?.conditional) return normal;
  const guardFlags = resolveConditionalGuard(d.extra.guardCmp, d.args?.[2], state);
  const guardCond = d.extra.guardCond ?? d.extra.cond;
  const gate = compareFromFlags(guardFlags, guardCond, state);
  const fallbackTruth = nzcvCondition(d.extra?.fallbackNzcv, cond);
  if (fallbackTruth === false) {
    return expr.binary('andand', gate, normal, 1, false, origin(d));
  }
  if (fallbackTruth === true) {
    return expr.binary('oror', expr.unary('lnot', gate, 1, false, origin(d)), normal, 1, false, origin(d));
  }
  const fallback = expr.variable('fallback_' + (cond || 'flags'), 1, false, origin(d));
  return expr.select(gate, normal, fallback, 1, false, origin(d));
}

function applyShift(base, shift) {
  if (!base || !shift?.op) return base;
  const bits = Number(base.bits || 64);
  const amount = expr.constant(BigInt(shift.amount || 0), bits, false, base.source);
  switch (shift.op) {
    case 'lsl': return expr.binary('shl', base, amount, bits, base.signed, base.source);
    case 'lsr': return expr.binary('lshr', base, amount, bits, false, base.source);
    case 'asr': return expr.binary('ashr', base, amount, bits, true, base.source);
    case 'uxtb': { const e=expr.unary('zext', expr.unary('trunc', base, 8, false, base.source), bits, false, base.source, { fromBits:8 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, false, base.source) : e; }
    case 'uxth': { const e=expr.unary('zext', expr.unary('trunc', base, 16, false, base.source), bits, false, base.source, { fromBits:16 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, false, base.source) : e; }
    case 'uxtw': { const e=expr.unary('zext', expr.unary('trunc', base, 32, false, base.source), bits, false, base.source, { fromBits:32 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, false, base.source) : e; }
    case 'sxtb': { const e=expr.unary('sext', expr.unary('trunc', base, 8, true, base.source), bits, true, base.source, { fromBits:8 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, true, base.source) : e; }
    case 'sxth': { const e=expr.unary('sext', expr.unary('trunc', base, 16, true, base.source), bits, true, base.source, { fromBits:16 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, true, base.source) : e; }
    case 'sxtw': { const e=expr.unary('sext', expr.unary('trunc', base, 32, true, base.source), bits, true, base.source, { fromBits:32 }); return Number(shift.amount || 0) ? expr.binary('shl', e, amount, bits, true, base.source) : e; }
    default: return base;
  }
}

function buildArg(arg, state, flags = {}) {
  if (!arg) return expr.unknown('missing-arg');
  let out = buildValue(valueOf(arg), state, flags);
  const operandBits = Number(arg.bits || 0);
  const valueBits = Number(out?.bits || valueOf(arg)?.bits || 0);
  if (operandBits > 0 && out?.kind === 'const') {
    // Constants have no inherent signedness at the machine level. Canonicalize
    // every operand-width constant, even when the SSA constant already happens
    // to have that width, so cmp #0 and wzr are structurally identical.
    out = expr.constant(BigInt.asUintN(operandBits, out.value), operandBits, false, out.source);
  } else if (operandBits > 0 && valueBits > operandBits) {
    out = expr.unary('trunc', out, operandBits, false, sourceOf(out), { fromBits:valueBits });
  }
  return applyShift(out, arg.shift);
}

function resolveSelectArmAddress(arm, rawArg, state, peerIsString) {
  if (!arm || arm.kind !== 'const' || arm.value === 0n) return arm;
  const v = valueOf(rawArg);
  const addrDerived = isAddressDerivedConstant(v, state);
  if (!addrDerived && !peerIsString) return arm;
  const literal = stringLiteralAt(arm.value, state);
  if (literal) {
    return expr.variable(literal, 64, false, arm.source, { address: arm.value, stringLiteral: true });
  }
  if (addrDerived) {
    const info = namedGlobalAddressInfo(state, arm.value);
    return expr.variable(info?.name ?? `&global_${BigInt(arm.value).toString(16).toUpperCase()}`, 64, false, arm.source, {
      address: arm.value,
      ...(info ? { globalAddressName: info.name, ...(info.isFunction ? { isFunctionAddress: true } : {}) } : {}),
    });
  }
  return arm;
}

function selectExpression(d, state) {
  let t = buildArg(d.args?.[0], state), f = buildArg(d.args?.[1], state);
  const flags = valueOf(d.args?.[2]);
  t = resolveSelectArmAddress(t, d.args?.[0], state, f?.stringLiteral === true);
  f = resolveSelectArmAddress(f, d.args?.[1], state, t?.stringLiteral === true);
  const condition = compareFromFlags(flags, d.cond, state);
  if (d.sub === 'inc') return expr.select(condition, t, expr.binary('add', f, expr.constant(1, f.bits), f.bits, f.signed), d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  if (d.sub === 'inv') return expr.select(condition, t, expr.unary('not', f, f.bits, f.signed), d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  if (d.sub === 'neg') return expr.select(condition, t, expr.unary('neg', f, f.bits, f.signed), d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  // CINC/CINV/CNEG aliases carry one source. The operation applies when the
  // alias condition is true; treating them as ordinary CS* false arms reverses semantics.
  if (d.sub === 'cinc') return expr.select(condition, expr.binary('add', t, expr.constant(1, t.bits), t.bits, t.signed), t, d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  if (d.sub === 'cinv') return expr.select(condition, expr.unary('not', t, t.bits, t.signed), t, d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  if (d.sub === 'cneg') return expr.select(condition, expr.unary('neg', t, t.bits, t.signed), t, d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
  if (d.sub === 'set' || d.sub === 'setm') return expr.select(condition, t, f, d.dst?.bits || 1, false, origin(d, d.dst));
  return expr.select(condition, t, f, d.dst?.bits || t.bits, signedFor(state, d.dst), origin(d, d.dst));
}

function branchCondition(inst, state) {
  const kind = inst?.extra?.kind || inst?.sub || '';
  const v = valueOf(inst?.args?.[0]);
  if (kind === 'cbz' || kind === 'cbnz') return expr.compare(kind === 'cbz' ? 'eq' : 'ne', expressionFor(v, state), expr.constant(0, v?.bits || 64), null, origin(inst));
  if (kind === 'tbz' || kind === 'tbnz') {
    const value = expressionFor(v, state);
    const bit = Number(inst.extra?.bit ?? 0);
    if (bit === Number(v?.bits || value.bits || 64) - 1) return expr.compare(kind === 'tbz' ? 'ge' : 'lt', value, expr.constant(0, v?.bits || value.bits || 64, true), true, origin(inst));
    const tested = expr.binary('and', expr.binary('lshr', value, expr.constant(bit, value.bits || 64), value.bits || 64, false), expr.constant(1, value.bits || 64), value.bits || 64, false);
    return expr.compare(kind === 'tbz' ? 'eq' : 'ne', tested, expr.constant(0, value.bits || 64), false, origin(inst));
  }
  return compareFromFlags(valueOf(inst?.args?.at?.(-1)), inst?.cond || inst?.extra?.cond, state);
}

function semanticBranchCondition(inst, state) {
  const kind = inst.extra?.kind || inst.sub || '';
  const direct = ['cbz', 'cbnz', 'tbz', 'tbnz'].includes(kind);
  if (direct) {
    const e = branchCondition(inst, state);
    const semantic = semanticExpressionConsumer({ expression:e, text:printExpression(e, 0, exprPrintOpts(state)), row:inst.row, address:inst.address, ir:inst.id },
      valueOf(inst.args?.[0]), inst, state, true);
    // A branch proposal exists even when no display rewrite fired. Observe its
    // actual construction without inventing a rewrite or equivalence record.
    return state.opts?.phase8PrepareRegionProof === true && !readExpressionHistoryConsumer(semantic, state.ir)
      ? bindObservedExpressionConsumer(semantic, valueOf(inst.args?.[0]), inst, state, Object.freeze([])) : semantic;
  }
  // Flag reconstruction consumes buildArg rather than expressionFor. Keep its
  // actual visited frame, never borrow/overwrite an unrelated SSA value proof.
  const flags = valueOf(inst.args?.at?.(-1)), parent = state.buildHistoryFrame, frame = { records:null };
  const selected = flags?.def?.op === 'cmp'
    ? observeBuildSelection(flags, inst, state, 'flag-branch', [], false) : null;
  state.buildHistoryFrame = frame;
  try {
    const e = branchCondition(inst, state);
    const semantic = { expression:e, text:printExpression(e, 0, exprPrintOpts(state)), row:inst.row, address:inst.address, ir:inst.id };
    recordCompatOperationSelection(flags, e, compatOperationSelection(flags, state, [inst], false), state);
    const built = [...(frame.records || [])].map(record => valueHistoryRecord(record, null));
    (state.rewriteProof ??= []).push(...built);
    const records = Object.freeze([...built, ...fieldProjectionRecords(semantic, state)]);
    const observation = finishBuildSelection(e, selected, state);
    if (!observation) return semantic;
    return bindObservedExpressionConsumer(semantic, flags, inst, state, records,
      { isCurrent:observation.matches, reason:'stale-flag-branch-history' });
  } finally { state.buildHistoryFrame = parent; }
}

function buildValue(v, state, flags = {}) {
  // Follow only dependencies actually visited by this existing builder. A
  // matching expression pointer/source is not evidence that a consumer used a
  // collapsed phi: unrelated values can legitimately share the same AST node.
  const parent = state.buildHistoryFrame, frame = { records:null };
  const key = exprMemoKey(v, flags);
  state.buildHistoryFrame = frame;
  try {
    const result = buildValueRaw(v, state, flags);
    const cached = state.buildHistories?.get(key);
    const records = frame.records ? Object.freeze([...frame.records]) : cached;
    if (records?.length) {
      if (state.expressionMemo.get(key) === result) (state.buildHistories ??= new Map()).set(key, records);
      if (parent) for (const record of records) (parent.records ??= new Set()).add(record);
    }
    return result;
  } finally { state.buildHistoryFrame = parent; }
}

function recordPhiCollapse(v, instruction, incoming, expression, state) {
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  if ((state.phiHistoryCount || 0) >= maximum) {
    consumerObservationBudget(state).reasons.add('phi-collapse-history-unavailable'); return;
  }
  const budget = consumerObservationBudget(state);
  let observation;
  try {
    if (budget.edges <= 0) throw new Error('phi-history-budget');
    // Observe the actual choice before polling a caller callback. A later
    // change cannot attach yesterday's selected input to today's phi edges.
    observation = captureConsumerIrData([instruction, incoming], state);
    budget.edges = Math.max(-1, budget.edges - observation.metrics.edges);
    if (budget.edges < 0 || state.opts?.shouldAbort?.() || !observation.matches()) throw new Error('phi-history-unavailable');
  } catch {
    budget.edges = 0; budget.reasons.add('phi-collapse-observation-unavailable'); return;
  }
  const before = { source:mergeSource(origin(instruction, v), ...incoming.map(node => node?.source),
    ...(instruction.incoming || []).map(item => origin(item.value?.def, item.value))) };
  const record = Object.freeze({ rule:'collapse-equal-incoming-phi', phase:'expression-build', valueId:v?.id ?? null,
    before:'phi:equal-incoming-expressions', after:`expression:${expression.kind}`,
    evidence:Object.freeze({ kind:'observed-phi-view-collapse-not-equivalence',
      detail:'actual legacy expression-builder selection; canonical phi/edges are retained, not independently proved eliminated' }),
    originHistory:buildOriginHistory(state, before, expression),
  });
  buildHistoryObservations.set(record, observation);
  reusableBuildHistoryRecords.add(record);
  (state.buildHistoryFrame.records ??= new Set()).add(record);
  state.phiHistoryCount = (state.phiHistoryCount || 0) + 1;
}

function reserveBuildSelection(state, kind, event = null) {
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 2048) : 2048;
  const requestedWitnesses = state.opts?.renderProvenanceBudget?.maxConsumerWitnesses;
  const witnessLimit = Number.isSafeInteger(requestedWitnesses) && requestedWitnesses >= 0
    ? Math.min(requestedWitnesses, MAX_EXPRESSION_CONSUMER_WITNESSES) : MAX_EXPRESSION_CONSUMER_WITNESSES;
  const budget = consumerObservationBudget(state);
  const shared = event?.stage === 'public-state-normalization';
  state.normalizationSelectionEvents ??= new WeakSet();
  const retained = shared && state.normalizationSelectionEvents.has(event);
  if (!retained && (state.buildSelectionHistoryCount || 0) >= maximum) {
    budget.reasons.add(`${kind}-selection-history-budget`); return false;
  }
  if ((state.buildSelectionWitnessCount || 0) >= witnessLimit) {
    budget.reasons.add(`${kind}-selection-witness-budget`); return false;
  }
  state.buildSelectionWitnessCount = (state.buildSelectionWitnessCount || 0) + 1;
  if (!retained) state.buildSelectionHistoryCount = (state.buildSelectionHistoryCount || 0) + 1;
  if (shared) state.normalizationSelectionEvents.add(event);
  return true;
}

function observeBuildSelection(value, instruction, state, kind = 'mov', related = [], reserve = true) {
  const budget = consumerObservationBudget(state);
  // Reserve before recursive input construction; nested selections cannot all see
  // the same last free record. Failed observations never refill this budget.
  // A branch consumer only observes roots; the actual CMP producer reserves its
  // transform slot. Both observations still spend the shared edge budget.
  if (reserve && !reserveBuildSelection(state, kind)) return null;
  try {
    if (budget.edges <= 0) throw new Error('build-selection-observation-budget');
    const values = state.ir.values, blocks = state.ir.blocks, flat = state.ir.instructions;
    const selIdx = getSelectionIndex(state.ir);
    let valueIndex = -1;
    if (value != null && values) {
      const cachedVi = selIdx?.valueIndex.get(value);
      valueIndex = cachedVi !== undefined && values[cachedVi] === value ? cachedVi : values.indexOf(value);
    }
    const locations = [instruction, ...related].map(selected => {
      const cachedBlock = blocks ? selIdx?.blockById.get(selected.block) : undefined;
      let block, blockIndex, listKey, instructions, instructionIndex;
      if (cachedBlock && blocks[cachedBlock.blockIndex] === cachedBlock.block && cachedBlock.block.index === selected.block) {
        block = cachedBlock.block;
        blockIndex = cachedBlock.blockIndex;
        const cachedPhiIdx = cachedBlock.phiIndex.get(selected);
        if (cachedPhiIdx !== undefined && block.phis?.[cachedPhiIdx] === selected) {
          listKey = 'phis';
          instructions = block.phis;
          instructionIndex = cachedPhiIdx;
        } else {
          const cachedInstIdx = cachedBlock.instIndex.get(selected);
          if (cachedInstIdx !== undefined && block.insts?.[cachedInstIdx] === selected) {
            listKey = 'insts';
            instructions = block.insts;
            instructionIndex = cachedInstIdx;
          } else {
            listKey = block?.phis?.includes(selected) ? 'phis' : 'insts';
            instructions = block?.[listKey];
            instructionIndex = instructions?.indexOf(selected);
          }
        }
      } else {
        block = blocks?.find(item => item.index === selected.block);
        blockIndex = blocks?.indexOf(block);
        listKey = block?.phis?.includes(selected) ? 'phis' : 'insts';
        instructions = block?.[listKey];
        instructionIndex = instructions?.indexOf(selected);
      }
      let flatIndex;
      if (flat != null) {
        const cachedFi = selIdx?.instIndex.get(selected);
        flatIndex = cachedFi !== undefined && flat[cachedFi] === selected ? cachedFi : flat.indexOf(selected);
      }
      if (value != null && !(valueIndex >= 0) || !(instructionIndex >= 0) || flat != null && !(flatIndex >= 0)) throw new Error('build-definition-unavailable');
      return { selected, block, blockIndex, blockId:block.index, listKey, instructions, instructionIndex, flatIndex };
    });
    // Snapshot BEFORE buildArg can invoke an input's symbol/type callback.
    // Exact roots/positions bind the observed definition, not just its ID.
    // Canonical construction already captured every value and definition
    // before callbacks. These exact root/slot checks select within that same
    // observed graph; retain its live matcher instead of recapturing overlapping
    // inputs for each MOV/precomputed/address selection. Output expressions and
    // consumer descriptors still get their own observations below.
    const shared = state.stateHistoryTransaction?.observation || state.constructionInputObservation;
    const captured = shared || captureConsumerIrData([value, instruction, ...related], state);
    budget.edges -= shared ? 0 : captured.metrics.edges;
    if (budget.edges < 0) throw new Error('build-selection-observation-budget');
    const own = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;
    const positionsMatch = () => own(state.ir, 'values') === values && (value == null || own(values, valueIndex) === value)
      && own(state.ir, 'blocks') === blocks && own(state.ir, 'instructions') === flat
      && locations.every(({ selected, block, blockIndex, blockId, listKey, instructions, instructionIndex, flatIndex }) =>
        own(blocks, blockIndex) === block && own(block, 'index') === blockId
        && own(block, listKey) === instructions && own(instructions, instructionIndex) === selected
        && (flat == null || own(flat, flatIndex) === selected));
    return Object.freeze({ kind, matches:() => positionsMatch() && captured.matches(),
      producerChecks:Object.freeze([positionsMatch, captured.matches]),
      sharedChecks:Object.freeze([captured.matches]) });
  } catch {
    budget.edges = 0; budget.reasons.add(`${kind}-selection-observation-unavailable`); return null;
  }
}

function finishBuildSelection(expression, selection, state) {
  if (!selection) return null;
  const budget = consumerObservationBudget(state);
  let observation;
  try {
    if (budget.edges <= 0) throw new Error('build-selection-observation-budget');
    // The same actual builder output can serve multiple observed selections.
    // Retain its original snapshot, not a cached truth value or a replacement
    // observation after mutation. Every finish/read still checks it live.
    state.buildOutputObservations ??= new WeakMap();
    // Raw call/void-return descriptors can have no expression object. They
    // remain valid ordinary data observations, not WeakMap keys.
    const cacheable = expression !== null && typeof expression === 'object';
    let output = cacheable ? state.buildOutputObservations.get(expression) : null;
    if (!output) {
      output = captureConsumerIrData([expression], state);
      budget.edges -= output.metrics.edges;
      if (cacheable) state.buildOutputObservations.set(expression, output);
    }
    const deferred = state.stateHistoryTransaction?.observation === selection;
    if (budget.edges < 0 || state.opts?.shouldAbort?.() || (!deferred && !selection.matches()) || !withoutValidationBatch(() => output.matches())) throw new Error('build-selection-unavailable');
    observation = Object.freeze({ matches:() => selection.matches() && output.matches(),
      sourceMatches:selection.matches, outputMatches:output.matches, consumerMatches:output.matches,
      producerChecks:selection.producerChecks || Object.freeze([selection.matches]),
      sharedChecks:selection.sharedChecks || Object.freeze([selection.matches]) });
  } catch {
    budget.edges = 0; budget.reasons.add(`${selection.kind}-selection-observation-unavailable`); return null;
  }
  return observation;
}

function recordMovSelection(value, instruction, expression, selection, state, flags, cast = null, operandBits = null) {
  const observation = finishBuildSelection(expression, selection, state);
  if (!observation) return;
  const input = valueOf(instruction.args?.[0]);
  const before = { source:mergeSource(origin(instruction, value), origin(input?.def, input), expression.source) };
  const record = Object.freeze({ rule:cast ? 'render-proof-mov-cast' : 'select-mov-operand', phase:'expression-build', valueId:value?.id ?? null,
    before:cast ? `mov:${cast}:${operandBits}->${value.bits}` : `mov:${flags.forAddress ? 'address' : 'value'}`, after:`expression:${expression.kind}`,
    evidence:Object.freeze({ kind:cast ? 'observed-explicit-mov-cast-not-equivalence' : 'observed-mov-view-selection-not-equivalence',
      detail:cast ? 'actual proof-preparation rendering of an explicit MOV cast through shared bounded scalar lowering; not a proof or copy/forwarding elimination'
        : 'actual legacy builder operand selection including existing operand-width/shift views; canonical MOV and memory facts remain, not independently proved copy elimination or forwarding' }),
    originHistory:buildOriginHistory(state, before, expression),
  });
  buildHistoryObservations.set(record, observation);
  reusableBuildHistoryRecords.add(record);
  (state.buildHistoryFrame.records ??= new Set()).add(record);
}

function recordAddressLoadSelection(value, instruction, store, expression, selection, state) {
  const observation = finishBuildSelection(expression, selection, state);
  if (!observation) return;
  const input = valueOf(store.args?.[0]);
  const before = { source:mergeSource(origin(instruction, value), origin(store), origin(input?.def, input), expression.source) };
  const record = Object.freeze({ rule:'select-address-load-store-operand', phase:'expression-build', valueId:value?.id ?? null,
    before:'load:address-reaching-store', after:`expression:${expression.kind}`,
    evidence:Object.freeze({ kind:'observed-address-load-selection-not-memory-equivalence',
      detail:'actual legacy address-mode reachingStore operand selection; canonical load/store and unknown access qualifiers remain, not independent memory forwarding or alias proof' }),
    originHistory:buildOriginHistory(state, before, expression),
  });
  buildHistoryObservations.set(record, observation);
  reusableBuildHistoryRecords.add(record);
  (state.buildHistoryFrame.records ??= new Set()).add(record);
}

function selectedValueOrigins(value, state) {
  const pending = [value], seen = new Set(), definitions = new Set(), sources = [], memoryChecks = [];
  const deterministic = state.opts?.deterministicTransforms === true;
  const readClock = typeof state.opts?.transformClock === 'function' ? state.opts.transformClock
    : () => globalThis.performance?.now ? globalThis.performance.now() : Date.now();
  const started = deterministic ? null : readClock();
  // Bound both unique definitions and queued edge visits. The old 250 ms
  // escape valve made observed producer histories depend on host load even in
  // deterministic measurement mode. These structural ceilings are stable and
  // keep the traversal finite on production inputs too.
  const maxWorkItems = 8192;
  let workItems = 0;
  let incomplete = false;
  const enqueue = value => {
    if (workItems + pending.length >= maxWorkItems) { incomplete = true; return false; }
    pending.push(value);
    return true;
  };
  const enqueueValues = (values, select = valueOf) => {
    for (const value of values || []) if (!enqueue(select(value))) return;
  };
  while (pending.length && seen.size < 512 && workItems < maxWorkItems) {
    if (!deterministic && readClock() - started >= 250) { incomplete = true; break; }
    const current = pending.pop();
    workItems++;
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const definition = current.def;
    sources.push(origin(definition, current));
    if (!definition) continue;
    definitions.add(definition);
    enqueueValues(definition.args);
    enqueueValues(definition.incoming, item => item?.value);
    enqueue(definition.addr?.base);
    enqueue(definition.addr?.index);
    enqueue(definition.loc?.base);
    if (definition.op === 'load') {
      const fact = definition.memoryForwarding;
      // The observed supplied constant/load origin needs no memory theorem.
      // Only an explicit exact-forwarding claim offers additional store roots;
      // absent/non-exact facts must not invent those roots or an upstream trace.
      if (fact?.status !== 'exact') continue;
      const isCurrent = () => isCanonicalExactMemoryForwarding(fact, canonicalMemoryForwardingContextForLoad(fact, definition,
        definition.memoryForwardingContext ?? definition.extra?.memoryForwardingContext));
      const width = Number(current.bits);
      if (!isCurrent() || current.constKind === 'float' || current.floatConst != null || current.float != null
        || current.const != null && (typeof current.const !== 'bigint' || !Number.isSafeInteger(width) || width <= 0 || width > 1024
          || current.const !== BigInt.asUintN(width, fact.value))) {
        incomplete = true; continue;
      }
      memoryChecks.push(isCurrent);
      // Only the existing proof issuer can supply store dependencies. A bare
      // reachingStore link is not a source certificate for a numeric constant.
      for (const id of fact.provenance.sourceEntityIds) {
        const matches = id === undefined
          ? (state.ir.instructions || []).filter(inst => inst.semanticNodeId === id || inst.sourceEntityId === id)
          : getInstsByEntityId(state.ir, id);
        if (matches.length !== 1) { incomplete = true; continue; }
        const store = matches[0];
        definitions.add(store); sources.push(origin(store));
        enqueueValues(store.args);
      }
    }
  }
  if (pending.length) incomplete = true;
  return { source:mergeSource(...sources), definitions:[...definitions], incomplete, memoryChecks };
}

function constantValueSelection(value, state, kind = 'precomputed') {
  // A literal has no selected-away computation. Other precomputed values do,
  // but this consumer must not invent which upstream folding passes ran.
  if (!value.def || value.def.op === 'const') return null;
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  if ((state.buildSelectionHistoryCount || 0) >= maximum || consumerObservationBudget(state).edges <= 0) {
    observeBuildSelection(value, value.def, state, kind); return null;
  }
  const origins = selectedValueOrigins(value, state);
  const observation = observeBuildSelection(value, value.def, state, kind,
    origins.definitions.filter(definition => definition !== value.def));
  if (origins.incomplete) consumerObservationBudget(state).reasons.add(`${kind}-source-history-incomplete`);
  return { origins, observation, kind };
}

function recordConstantValueSelection(value, expression, selected, state) {
  if (!selected) return;
  const observation = finishBuildSelection(expression, selected.observation, state);
  if (!observation) return;
  const history = buildOriginHistory(state, { source:selected.origins.source }, expression);
  const canonicalLoad = selected.kind === 'canonical-load';
  const record = Object.freeze({ rule:canonicalLoad ? 'select-canonical-load-constant' : 'select-precomputed-value', phase:'expression-build', valueId:value?.id ?? null,
    before:canonicalLoad ? 'load:canonical-numeric-forwarding' : `precomputed:${value.def.op}`, after:`expression:${expression.kind}`,
    evidence:Object.freeze({ kind:canonicalLoad ? 'observed-canonical-load-selection-not-new-memory-proof' : 'observed-precomputed-value-selection-not-equivalence',
      detail:canonicalLoad
        ? 'actual numeric constant selection admitted by the existing current canonical forwarding gate and its contributing sources; not an upstream pass trace or a new memory proof'
        : 'actual supplied constant selection and declared dependency sources; not an upstream folding trace, executed path, scalar equivalence or new memory proof' }),
    originHistory:selected.origins.incomplete ? Object.freeze({ ...history, truncated:true }) : history,
  });
  buildHistoryObservations.set(record, Object.freeze({ matches:() => observation.matches() && selected.origins.memoryChecks.every(current => current()) }));
  reusableBuildHistoryRecords.add(record);
  (state.buildHistoryFrame.records ??= new Set()).add(record);
}

function compatMemorySelection(value, state) {
  const instruction = value.def;
  const expected = projectedMemoryOperandTransitionExpected(state.ir, instruction);
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  // Do not repeatedly scan the sealed upstream graph after the downstream
  // cumulative observation/record allowance has already been exhausted.
  if (expected && ((state.buildSelectionHistoryCount || 0) >= maximum || consumerObservationBudget(state).edges <= 0)) {
    observeBuildSelection(value, instruction, state, 'compat-memory'); return null;
  }
  const transition = readSemanticViewPredecessor(state.ir, 'memoryOperand', instruction)
    || readFacadeProjectedMemoryOperandTransition(state.ir, instruction)
    || readProjectedMemoryOperandTransition(state.ir, instruction);
  if (!transition) {
    if (expected
      || instruction?.sub === 'memory-forward' || instruction?.extra?.originalMemoryOp === 'load') {
      consumerObservationBudget(state).reasons.add('compat-memory-transition-unavailable');
    }
    return null;
  }
  const related = [transition.store, transition.input.def, ...transition.beforeInputs.map(input => input.def)]
    .filter(instruction => instruction && instruction !== value.def);
  return { transition, observation:observeBuildSelection(value, instruction, state, 'compat-memory', [...new Set(related)]) };
}

function recordCompatMemorySelection(value, expression, selected, state) {
  if (!selected) return;
  const observation = finishBuildSelection(expression, selected.observation, state);
  if (!observation) return;
  const transition = selected.transition;
  if (!transition.isCurrent()) {
    consumerObservationBudget(state).reasons.add('compat-memory-transition-stale'); return;
  }
  const before = { source:mergeSource(origin(transition.source, value), origin(transition.store),
    origin(transition.input.def, transition.input), ...transition.beforeInputs.map(input => origin(input.def, input))) };
  const record = Object.freeze({ rule:'project-stack-load-to-operand', phase:'compatibility-projection', valueId:value?.id ?? null,
    before:'load:canonical-stack-operand', after:'mov:memory-forward',
    evidence:Object.freeze({ kind:'observed-compat-memory-transition-not-new-proof',
      detail:'actual compatibility LOAD-to-MOV operation admitted by the existing canonical stack operand-identity query; original access and store sources retained, not a new memory theorem' }),
    originHistory:buildOriginHistory(state, before, expression),
  });
  buildHistoryObservations.set(record, Object.freeze({ matches:() => observation.matches() && transition.isCurrent() }));
  reusableBuildHistoryRecords.add(record);
  (state.buildHistoryFrame.records ??= new Set()).add(record);
}

function compatOperationSelection(value, state, roots = [value?.def, value], followInputs = true) {
  const pending = [...roots], seen = new Set(), events = new Set(), selected = [];
  const observeSelected = () => {
    // One construction transaction can consume many events from the same
    // sealed producer graph. Capture their union before input callbacks, not
    // the same overlapping graph once per event. Record slots remain per event.
    const groups = new Map();
    for (const item of selected) {
      let group = groups.get(item.transition.isCurrent);
      if (!group) groups.set(item.transition.isCurrent, group = { items:[], roots:new Set() });
      group.items.push(item);
      group.roots.add(item.event.source);
      for (const definition of item.related) group.roots.add(definition);
    }
    for (const group of groups.values()) {
      const [source, ...related] = group.roots;
      const transaction = state.stateHistoryTransaction;
      const observation = transaction?.check === group.items[0].transition.isCurrent
        ? transaction.values.includes(value) ? transaction.observation : null
        : observeBuildSelection(value, source, state, 'compat-constant', related, false);
      for (const item of group.items) item.observation = observation;
    }
    return selected;
  };
  const stateCandidates = semanticViewStateCandidates(state.ir) || facadeStateTransitionCandidates(state.ir)
    || projectedStateTransitionCandidates(state.ir), checkedState = new Map();
  const readCandidate = record => {
    if (!record) return null;
    const checked = state.stateHistoryTransaction?.checks || checkedState;
    if (!checked.has(record.isCurrent)) checked.set(record.isCurrent, record.isCurrent());
    return checked.get(record.isCurrent) ? record : null;
  };
  const budget = consumerObservationBudget(state);
  while (pending.length && seen.size < 512) {
    const key = pending.pop();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const expectedProjection = projectedConstantTransitionExpected(state.ir, key);
    const expectedFacade = facadeConstantTransitionExpected(state.ir, key);
    const expectedState = projectedStateTransitionExpected(state.ir, key);
    const expectedPreserved = facadePreservedStateTransitionExpected(state.ir, key);
    const expectedLocation = facadeLocationTransitionExpected(state.ir, key);
    const expectedTypedResult = facadeTypedResultTransitionExpected(state.ir, key);
    const expectedStackEscape = facadeStackEscapeTransitionExpected(state.ir, key);
    const expectedAbiBinding = facadeAbiBindingExpected(state.ir, key);
    const expectedView = semanticViewTransitionExpected(state.ir, key);
    if (!expectedProjection && !expectedFacade && !expectedState && !expectedPreserved && !expectedLocation && !expectedTypedResult && !expectedStackEscape && !expectedAbiBinding && !expectedView) continue;
    if (budget.edges <= 0) {
      budget.reasons.add('compat-constant-selection-history-budget'); return observeSelected();
    }
    const transitions = [];
    for (const [expected, read, kind] of [[expectedProjection, (ir, key) => readCandidate(semanticViewPredecessorCandidate(ir, 'projectedConstant', key)
      || facadeProjectedConstantTransitionCandidate(ir, key) || projectedConstantTransitionCandidate(ir, key)), 'constant'],
      [expectedFacade, readViewCarried('facadeConstant', readFacadeConstantTransitions), 'constant'],
      [expectedState, (_, key) => readCandidate(stateCandidates?.get(key)), 'state'],
      [expectedPreserved, readViewCarried('preservedState', readFacadePreservedStateHistory), 'preserved-state'],
      [expectedLocation, readViewCarried('location', readFacadeLocationHistory), 'public-location'],
      [expectedTypedResult, readViewCarried('typedResult', readFacadeTypedResultHistory), 'typed-call-result'],
      [expectedStackEscape, readViewCarried('stackEscape', readFacadeStackEscapeHistory), 'stack-escape'],
      [expectedAbiBinding, readViewCarried('abiBinding', readFacadeAbiBindingHistory), 'abi-binding'],
      [expectedView, readSemanticViewHistory, 'committed-view']]) {
      if (!expected) continue;
      const transition = read(state.ir, key);
      if (transition) transitions.push(transition);
      else budget.reasons.add(`compat-${kind}-transition-unavailable`);
    }
    for (const transition of transitions) {
    const candidates = [...transition.events], queued = new Set(candidates);
    for (const event of candidates) {
      if (events.has(event)) continue;
      events.add(event);
      for (const cause of event.causes || []) if (!events.has(cause) && !queued.has(cause)) {
        if (queued.size >= 1024) { budget.reasons.add('compat-state-cause-budget'); return observeSelected(); }
        queued.add(cause); candidates.push(cause);
      }
      const source = event.source;
      // Source-less public-state operations have canonical product history,
      // not a fictitious expression consumer. The projection publishes them.
      if (!source && event.stage === 'public-state-normalization') continue;
      if (!source) { budget.reasons.add('compat-state-consumer-unavailable'); continue; }
      // Traverse actual recorded input definitions, not a guessed upstream pass
      // inferred from a supplied constant. Precomputed rendering need not visit
      // these expressions, but it still consumes their observed folding chain.
      // Ordering/version inputs are metadata dependencies, not scalar operands.
      // Their original references stay in this event, but their computations
      // must not be recursively attributed to the current expression.
      if (followInputs && event.stage !== 'public-state-normalization') pending.push(...event.inputs.flatMap(input => [input.definition, input.value]));
      if (budget.edges <= 0 || !reserveBuildSelection(state, 'compat-constant', event)) {
        budget.reasons.add('compat-constant-selection-history-budget'); return observeSelected();
      }
      const origins = event.op === 'load' && !['facade-public-location', 'facade-stack-escape'].includes(event.stage) ? selectedValueOrigins(event.output, state) : null;
      const related = [...new Set([...event.beforeInputs.map(input => input.def), ...(event.related || []), ...(origins?.definitions || [])])]
        .filter(definition => definition && definition !== source);
      if (origins?.incomplete) budget.reasons.add('compat-constant-source-history-incomplete');
      selected.push({ event, transition, origins, related });
    }
    }
  }
  if (pending.length) budget.reasons.add('compat-constant-dependency-budget');
  return observeSelected();
}

function recordCompatOperationSelection(value, expression, selected, state) {
  const records = [], pending = [], finished = new Map();
  for (const { event, transition, origins, observation:selection } of selected) {
    if (!finished.has(selection)) finished.set(selection, finishBuildSelection(expression, selection, state));
    const observation = finished.get(selection);
    if (!observation) continue;
    const source = mergeSource(origin(event.source, event.output), origin(value?.def, value), origins?.source,
      ...event.beforeInputs.map(input => origin(input.def, input)), ...(event.related || []).map(inst => origin(inst)));
    const history = buildOriginHistory(state, { source }, expression);
    const facade = event.stage === 'facade-exact-constants';
    const preserved = event.stage === 'facade-preserved-state';
    const location = event.stage === 'facade-public-location';
    const typedResult = event.stage === 'facade-typed-call-result';
    const stackEscape = event.stage === 'facade-stack-escape';
    const abiBinding = event.stage === 'facade-abi-binding';
    const view = event.stage === 'decompiler-committed-view';
    const stateOperation = !!event.kind;
    const identityText = identity => `${String(identity.reg)}:${String(identity.stateKey)}:${String(identity.version)}:${String(identity.compatDerived)}`;
    const record = Object.freeze({ rule:view || location || typedResult || stackEscape || abiBinding ? event.operation : preserved ? 'restore-abi-preserved-state' : stateOperation ? 'compact-public-state' : facade ? 'fold-facade-constant' : 'fold-compatibility-constant', phase:'compatibility-projection',
      valueId:value?.id ?? null,
      before:view ? `${event.operation}:${event.ordinal}:${event.beforeOp}:${event.beforeSub ?? ''}:value:${event.before?.id ?? 'none'}` : abiBinding ? `${event.stage}:${event.direction}:${event.ordinal}:arguments:${event.beforeArguments.map(arg => arg.value?.id).join(',')}` : stackEscape ? `${event.stage}:${event.ordinal}:store:${event.store.id}` : typedResult ? `${event.stage}:${event.ordinal}:${event.before?.id ?? 'no-public-result'}` : location ? `${event.stage}:${event.ordinal}:${event.before.key}` : preserved ? `${event.stage}:${event.ordinal}:value:${event.before.id}` : stateOperation ? `${event.kind}:${event.ordinal}:${event.path || 'identity'}:${event.identity ? identityText(event.before) : event.before.id}`
        : `${event.stage}:${event.round}:${event.ordinal}:${event.op}:${event.sub ?? ''}:${String(event.beforeConstant)}`,
      after:view ? `${event.afterOp}:${event.afterSub ?? ''}:value:${event.after?.id ?? 'none'}` : abiBinding ? `${event.direction}:${event.outcome}:arguments:${event.afterArguments.map(arg => arg.value?.id).join(',')}` : stackEscape ? `compatibility-clobber:call:${event.call.id}` : typedResult ? `call-result-view:${event.output.id}:${event.registerId}:${event.bits}` : location ? `location:${event.after.key}` : preserved ? `value:${event.after.id}:${event.evidence}` : stateOperation ? `${event.identity ? identityText(event.after) : event.after.id}` : `constant:${event.bits}:${String(event.afterConstant)}`,
      evidence:Object.freeze({ kind:view ? 'observed-committed-view-not-equivalence' : abiBinding ? 'observed-abi-argument-binding-not-new-abi-proof' : stackEscape ? 'observed-stack-escape-invalidation-not-new-memory-proof' : typedResult ? 'observed-typed-call-result-not-new-abi-proof' : location ? 'observed-public-location-restoration-not-new-memory-proof' : preserved ? 'observed-abi-state-restoration-not-equivalence' : stateOperation ? 'observed-state-compaction-not-equivalence'
        : facade ? 'observed-facade-constant-write-not-equivalence' : 'observed-compat-constant-write-not-equivalence',
        detail:view ? 'actual decompiler view replacement with original operands, stores, block selection and predecessor histories; not a new scalar, memory or ABI theorem'
          : abiBinding ? 'actual canonical ABI descriptors and ordered reaching-value selection replaced compatibility arguments; original control and value sources retained, not a new ABI theorem'
          : stackEscape ? 'actual compatibility store-link invalidation by the first intervening call with a stack-carrying argument; original store and canonical memory facts are retained, not re-proved'
          : typedResult ? 'actual typed result attachment from the selected canonical ABI adapter, anchored to the original CALL; compatibility value identity is not a new canonical SSA definition'
          : location ? 'actual public location reuse/replacement and map write with original address inputs and existing evidence; not a new alias, memory forwarding or field-layout theorem'
          : preserved ? 'actual facade operand restoration through the selected canonical ABI adapter, with original call-clobbered and reaching state sources; not a new ABI or scalar theorem'
          : stateOperation ? 'actual public-state shadow or reference replacement with original values and alias-producing operations; not an independent state, scalar, memory or CFG proof'
          : 'actual compatibility constant write and its original input facts, retained through the consuming expression; not a new scalar or memory theorem' }),
      originHistory:origins?.incomplete ? Object.freeze({ ...history, truncated:true }) : history,
    });
    const producerChecks = Object.freeze([transition.isCurrent, ...observation.producerChecks, ...(origins?.memoryChecks || [])]);
    buildHistoryObservations.set(record, Object.freeze({ matches:observation.outputMatches, producerChecks,
      sharedChecks:observation.sharedChecks }));
    compatOperationEvents.set(record, Object.freeze({ ir:state.ir, event }));
    reusableBuildHistoryRecords.add(record);
    pending.push({ record, producerChecks });
  }
  // All local finish callbacks have run. Outside canonical construction,
  // revalidate now; its private batch is checked at the construction boundary.
  // Neither result is cached across later consumer reads.
  const current = new Map();
  for (const { producerChecks } of pending) for (const check of producerChecks) if (!current.has(check)) {
    // Canonical construction holds these records privately until its final
    // validation, after ALL nested input callbacks. No intermediate result is
    // treated as a current producer certificate or published as rewrite proof.
    const transaction = state.stateHistoryTransaction;
    current.set(check, transaction?.checks.has(check) ? transaction.checks.get(check)
      : transaction?.observation?.matches === check ? transaction.initiallyCurrent : check());
  }
  for (const { record, producerChecks } of pending) {
    if (!producerChecks.every(check => current.get(check))) {
      consumerObservationBudget(state).reasons.add('compat-constant-transition-stale'); continue;
    }
    records.push(record);
    if (state.buildHistoryFrame) (state.buildHistoryFrame.records ??= new Set()).add(record);
  }
  return records;
}

function buildCanonicalExpressions(state) {
  const batch = semanticViewStateCandidates(state.ir) || facadeStateTransitionCandidates(state.ir) || projectedStateTransitionCandidates(state.ir);
  if (!batch) {
    const validation = createValidationBatch();
    let staleObservations = 0;
    try {
      validation.run(() => {
        for (const value of state.ir.values || []) buildValue(value, state);
      });
    } finally {
      staleObservations = validation.settle();
      if (staleObservations > 0 && state.buildHistories) {
        for (const [key, records] of state.buildHistories) {
          if (records.length > 0) {
            consumerObservationBudget(state).reasons.add('compat-state-construction-stale');
            state.buildHistories.set(key, Object.freeze([]));
          }
        }
      }
    }
    return state;
  }
  const transaction = { check:batch.isCurrent, initiallyCurrent:batch.isCurrent(), values:state.ir.values, observation:null };
  transaction.checks = new Map([[transaction.check, transaction.initiallyCurrent]]);
  const budget = consumerObservationBudget(state);
  if (transaction.initiallyCurrent) try {
    if (budget.edges <= 0) throw new Error('state-construction-budget');
    const values = state.ir.values, blocks = state.ir.blocks, instructions = state.ir.instructions;
    // Capture all initial construction inputs once, before any symbol/type/
    // cancellation callback. This is data observation, not producer resealing.
    const captured = captureConsumerIrData([values, blocks, instructions], state, true);
    budget.edges -= captured.metrics.edges;
    if (budget.edges < 0) throw new Error('state-construction-budget');
    const own = (key) => Object.getOwnPropertyDescriptor(state.ir, key)?.value;
    const valueMembers = new WeakSet(values), instructionMembers = new WeakSet(instructions);
    transaction.observation = Object.freeze({ kind:'compat-state', matches:() => own('values') === values
      && own('blocks') === blocks && own('instructions') === instructions && captured.matches(),
    contains:(value, instruction) => (value == null || valueMembers.has(value)) && (instruction == null || instructionMembers.has(instruction)) });
    // Keep the original data observation for later C-AST consumers too. It
    // never caches currentness: every selection and read rechecks this matcher,
    // and output descriptors/records are still separately observed.
    state.constructionInputObservation = transaction.observation;
  } catch {
    budget.edges = 0; budget.reasons.add('compat-state-construction-observation-unavailable');
  }
  state.stateHistoryTransaction = transaction;
  // One synchronous construction pass reuses a single freshness answer per
  // observation instead of re-walking the unchanged canonical graph for every
  // selection and consumer. The batch is bound to this pass execution only and
  // is settled below before any record is published; a net mutation during the
  // pass makes the whole construction stale and fails closed.
  const validation = createValidationBatch();
  let staleObservations = 0;
  try {
    validation.run(() => {
      for (const value of state.ir.values || []) buildValue(value, state);
    });
  } finally {
    delete state.stateHistoryTransaction;
    staleObservations = validation.settle();
    // The shared producer is checked once after construction, never carried
    // across this boundary. Consumer reads still perform their fresh checks.
    const stale = staleObservations > 0;
    const matches = new Map();
    for (const [check, initiallyCurrent] of transaction.checks) matches.set(check, !stale && initiallyCurrent && check());
    for (const [key, records] of state.buildHistories || []) {
      const retained = records.filter(record => {
        if (stale) return false;
        const observation = buildHistoryObservations.get(record);
        if (!observation?.producerChecks?.some(check => transaction.checks.has(check))) return true;
        for (const check of observation.producerChecks) {
          if (!matches.has(check)) matches.set(check, check());
          if (!matches.get(check)) return false;
        }
        if (!matches.has(observation.matches)) matches.set(observation.matches, observation.matches());
        return matches.get(observation.matches);
      });
      if (retained.length !== records.length) {
        consumerObservationBudget(state).reasons.add('compat-state-construction-stale');
        state.buildHistories.set(key, Object.freeze(retained));
      }
    }
  }
  return state;
}

function canonicalPhiName(v, state) {
  const inductionName = v?.id != null ? state.inductionNames?.get?.(v.id) : null;
  if (inductionName) return inductionName;
  const allocated = state.phiNames?.get(v.id);
  if (allocated) return allocated;
  return state.opts?.phase8Optimize === true ? `local_phi_${v.id}` : `phi_${v.id}`;
}

function buildValueRaw(v, state, flags = {}) {
  if (!v) return expr.variable('unknown', 64, null);
  const marker = state.opaquePhiDisposition && !state.phiNames?.has(v.id) ? opaquePhiPlaceholder(v) : null;
  if (marker) return expr.intrinsic(marker, [expr.constant(v.id, 32, false)], v.bits, signedFor(state, v),
    origin(v.def, v), { unresolvedMerge:true });
  const ordered = state.orderedMaterializations?.get(v.id);
  if (ordered && ordered.value === v && ordered.definition === v.def) {
    return expr.variable(ordered.name, v.bits || 64, signedFor(state, v), origin(v.def, v),
      { ssaId:v.id, orderedMemoryObservation:ordered.definition.op === 'load' });
  }
  const memoKey = exprMemoKey(v, flags);
  if (state.expressionMemo.has(memoKey)) return state.expressionMemo.get(memoKey);
  if (state.expressionActive.has(v.id)) {
    if (v.def?.op === 'phi') {
      return expr.variable(canonicalPhiName(v, state), v.bits || 64, signedFor(state, v), origin(v.def, v), {
        phi: true,
        ssaId: v.id,
        range: v.range ? { ...v.range } : null,
      });
    }
    state.expressionCycleHit = true;
    return expr.variable(argumentName(v, state), v.bits || 64, signedFor(state, v), origin(v.def, v), {
      ssaId: v.id,
      range: v.range ? { ...v.range } : null,
    });
  }
  const prevCycleHit = state.expressionCycleHit === true;
  state.expressionCycleHit = false;
  state.expressionActive.add(v.id);
  let out = null;
  const d = v.def;
  const compatSelection = compatMemorySelection(v, state);
  const compatOperations = compatOperationSelection(v, state);
  const defFloatConst = d?.op === 'const'
    ? (d.extra?.floatConst ?? (typeof d.extra?.float === 'number' ? d.extra.float : ((d.extra?.constKind === 'float' || d.extra?.float === true) ? (d.extra?.value ?? null) : null)))
    : null;
  const valFloatConst = v.floatConst ?? (typeof v.float === 'number' ? v.float : null) ?? defFloatConst;
  const isFloatConst = v.constKind === 'float'
    || v.floatConst != null
    || (typeof v.float === 'number' && v.const == null)
    || (d?.op === 'const' && (d.extra?.constKind === 'float' || d.extra?.floatConst != null || typeof d.extra?.float === 'number' || d.extra?.float === true));
  if (d?.extra?.scalarFpKnownBits && [32, 64].includes(v.bits) && typeof v.const === 'bigint') {
    const n = floatOfNormalBits(v.const, v.bits);
    out = n != null ? expr.floatConstant(n, v.bits, origin(d, v))
      : expr.intrinsic(`__hex_u${v.bits}_to_f${v.bits}`, [constNode(v)], v.bits, null, origin(d, v), { floating:true });
  }
  if (!out && isFloatConst && valFloatConst != null) {
    const selected = constantValueSelection(v, state);
    out = expr.floatConstant(valFloatConst, v.bits || 64, origin(d, v));
    recordConstantValueSelection(v, out, selected, state);
  }
  // Integer propagation knows the bits, not the floating value of an FMOV.
  const foldedConst = d?.extra?.scalarVectorView ? null : v.const ?? (d?.op === 'const' ? d.extra?.value ?? null : null);
  if (!out && foldedConst != null && d?.op !== 'addr') {
    const selected = constantValueSelection(v, state);
    const addressDerived = isAddressDerivedConstant(v, state);
    const literal = flags.suppressRodataString ? null : stringLiteralForValue(v, state, addressDerived);
    if (literal) {
      out = expr.variable(literal, 64, false, origin(d, v), { address: foldedConst, stringLiteral: true });
    } else if (addressDerived && BigInt(foldedConst) !== 0n) {
      const info = namedGlobalAddressInfo(state, foldedConst);
      out = expr.variable(info?.name ?? `&global_${BigInt(foldedConst).toString(16).toUpperCase()}`, 64, false, origin(d, v), {
        address: foldedConst,
        ...(info ? { globalAddressName: info.name, ...(info.isFunction ? { isFunctionAddress: true } : {}) } : {}),
      });
    } else {
      out = constNode(v, foldedConst);
    }
    recordConstantValueSelection(v, out, selected, state);
  }
  if (!out && (v.kind === 'arg' || !d)) out = expr.variable(argumentName(v, state), v.bits || 64, signedFor(state, v), origin(d, v), { ssaId: v.id, range: v.range ? { ...v.range } : null });
  if (!out && d) {
    if (d.op === 'const') out = isFloatConst
      ? expr.floatConstant(valFloatConst ?? v.const ?? d.extra?.value ?? 0, v.bits || 64, origin(d, v))
      : constNode(v, v.const ?? d.extra?.value ?? 0n);
    else if (d.op === 'mov') {
      const selection = observeBuildSelection(v, d, state);
      out = buildArg(d.args?.[0], state, flags);
      const operandBits = out.bits;
      const isFloatingMov = isFloatingPipelineValue(v, state)
        || isFloatingPipelineValue(valueOf(d.args?.[0]), state)
        || d.extra?.float === true
        || typeof d.extra?.float === 'number'
        || d.extra?.constKind === 'float'
        || d.extra?.attributes?.machineEffects?.operationMetadata?.purpose === 'arm64-fp-register-view'
        || d.extra?.attributes?.machineEffects?.operationMetadata?.purpose === 'arm64-fp-register-view-type'
        || isFloatingAstNode(out);
      // A width-changing MOV must retain its own observed endpoint in proof
      // preparation. Reusing the operand root loses the target width and can
      // alias unrelated consumers. Ordinary legacy rendering stays unchanged.
      const bitcopy = d.extra?.scalarFpBitcopy;
      if ((d.bits === 32 || d.bits === 64) && (bitcopy === 'toFloat' || bitcopy === 'toInteger')) {
        const width = d.bits;
        if (bitcopy === 'toInteger' && isMaterializedVectorBits(out, width, state)) {
          out = { ...out, source:mergeSource(out.source,origin(d,v)) };
        } else {
          const helper = bitcopy === 'toFloat' ? `__hex_u${width}_to_f${width}` : `__hex_f${width}_to_u${width}`;
          out = expr.intrinsic(helper, [out], width, bitcopy === 'toFloat' ? null : false, origin(d,v),
            { floating:bitcopy === 'toFloat' });
        }
      } else {
        const cast = (state.proofOnlyRewrites && !isFloatingMov) ? renderBitvectorCast(out,d.sub,v.bits) : null;
        if (cast) out = {...cast,source:mergeSource(cast.source,origin(d,v))};
        recordMovSelection(v, d, out, selection, state, flags, cast ? d.sub : null, cast ? operandBits : null);
      }
    }
    else if (d.op === 'bin') {
      if ((d.sub === 'add' || d.sub === 'sub') && isAddressDerivedConstant(v, state)) {
        const lv = valueOf(d.args?.[0]);
        const rv = valueOf(d.args?.[1]);
        const lc = resolveConstantAddressValue(lv);
        const rc = resolveConstantAddressValue(rv);
        if (lc != null && rc != null) {
          const foldedAddr = d.sub === 'add' ? BigInt(lc) + BigInt(rc) : BigInt(lc) - BigInt(rc);
          const literal = !flags.suppressRodataString ? stringLiteralAt(foldedAddr, state) : null;
          if (literal) {
            out = expr.variable(literal, 64, false, origin(d, v), { address: foldedAddr, stringLiteral: true });
          } else if (foldedAddr !== 0n) {
            const info = namedGlobalAddressInfo(state, foldedAddr);
            out = expr.variable(info?.name ?? `&global_${foldedAddr.toString(16).toUpperCase()}`, 64, false, origin(d, v), {
              address: foldedAddr,
              ...(info ? { globalAddressName: info.name, ...(info.isFunction ? { isFunctionAddress: true } : {}) } : {}),
            });
          }
        }
      }
      if (!out) {
      let a = buildArg(d.args?.[0], state), b = d.args?.[1] ? buildArg(d.args[1], state) : expr.constant(0, v.bits || 64);
      if (d.extra?.vectorFloatInputs) {
        a = vectorBitsOperand(a, d.extra.vectorFloatInputs[0], origin(d, v));
        b = vectorBitsOperand(b, d.extra.vectorFloatInputs[1], origin(d, v));
      }
      if (d.sub === 'add' || d.sub === 'sub') {
        const wrapGlobalPtr = (node) => (node?.kind === 'var' && typeof node.name === 'string' && node.name.startsWith('&global_'))
          ? expr.variable(`(uintptr_t)(${node.name})`, 64, false, node.source, { address: node.address })
          : node;
        a = wrapGlobalPtr(a);
        b = wrapGlobalPtr(b);
      }
      if (d.sub === 'bic') out = expr.binary('and', a, expr.unary('not', b, v.bits || b.bits || 64, b.signed), v.bits || 64, signedFor(state, v), origin(d, v));
      else if (d.sub === 'orn') out = expr.binary('or', a, expr.unary('not', b, v.bits || b.bits || 64, b.signed), v.bits || 64, signedFor(state, v), origin(d, v));
      else if (d.sub === 'eon') out = expr.unary('not', expr.binary('xor', a, b, v.bits || 64, signedFor(state, v)), v.bits || 64, signedFor(state, v), origin(d, v));
      else if (d.sub === 'ror') out = expr.intrinsic('ror', [a, b], v.bits || 64, false, origin(d, v));
      else if (d.sub === 'smull' || d.sub === 'umull') {
        out = expr.binary(d.sub, a, b, v.bits || 64, d.sub === 'smull', origin(d, v));
      } else out = expr.binary(d.sub, a, b, v.bits || 64, signedFor(state, v), origin(d, v));
      if (d.extra?.negate) out = expr.unary('neg', out, v.bits || 64, signedFor(state, v), origin(d, v));
      }
    } else if (d.op === 'un') {
      let a = buildArg(d.args?.[0], state);
      const sub = String(d.sub || '');
      const bitView = d.extra?.vectorFloatInputs?.[0];
      if (bitView) a = vectorBitsOperand(a, bitView, origin(d, v));
      const subLower = sub.toLowerCase();
      const extWidthMap = { b: 8, h: 16, w: 32, '8': 8, '16': 16, '32': 32 };
      if (subLower === 'is-zero' || subLower === 'is_zero') {
        out = expr.compare('eq', a, expr.constant(0, a.bits || 64, false, origin(d, v)), false, origin(d, v));
      } else if (subLower === 'is-nonzero' || subLower === 'is_nonzero') {
        out = expr.compare('ne', a, expr.constant(0, a.bits || 64, false, origin(d, v)), false, origin(d, v));
      } else if (/^sxt/i.test(sub)) {
        const suffix = subLower.slice(3);
        const fromBits = extWidthMap[suffix] || Number(suffix) || a.bits || 32;
        const dstBits = v.bits || 64;
        const narrowed = fromBits < (a.bits || 64) ? expr.unary('trunc', a, fromBits, true, origin(d, v)) : a;
        out = expr.unary('sext', narrowed, dstBits, true, origin(d, v), { fromBits });
      } else if (/^uxt/i.test(sub)) {
        const suffix = subLower.slice(3);
        const fromBits = extWidthMap[suffix] || Number(suffix) || a.bits || 32;
        const dstBits = v.bits || 64;
        const narrowed = fromBits < (a.bits || 64) ? expr.unary('trunc', a, fromBits, false, origin(d, v)) : a;
        out = expr.unary('zext', narrowed, dstBits, false, origin(d, v), { fromBits });
      } else if (sub === '__hex_arm64_x_to_w') {
        // REG-ARM64-WX-CAST (#10223): W reads and writes are plain unsigned
        // casts; opaque helper calls around every W operation hid the code.
        out = expr.unary('trunc', a, 32, false, origin(d, v), { fromBits: 64 });
      } else if (sub === '__hex_arm64_w_to_x') {
        const low = a.bits === 32 && a.signed === false ? a : expr.unary('trunc', a, 32, false, origin(d, v), { fromBits: 32 });
        out = expr.unary('zext', low, 64, false, origin(d, v), { fromBits: 32 });
} else {
        const srcBits = d.args?.[0]?.bits ?? valueOf(d.args?.[0])?.bits;
        const extra = srcBits != null ? { fromBits: Number(srcBits) } : {};
        out = expr.unary(sub, a, v.bits || d.bits || 64, signedFor(state, v), origin(d, v), extra);
      }
    } else if (d.op === 'mac') {
      const addend = buildArg(d.args?.[0], state);
      let a = buildArg(d.args?.[1], state), b = buildArg(d.args?.[2], state);
      if (d.extra?.widen === 'signed' || d.extra?.widen === 'unsigned') {
        const signed = d.extra.widen === 'signed';
        const op = signed ? 'sext' : 'zext';
        a = expr.unary(op, a, v.bits || 64, signed, origin(d, v), { fromBits:32 });
        b = expr.unary(op, b, v.bits || 64, signed, origin(d, v), { fromBits:32 });
      }
      const mult = expr.binary('mul', a, b, v.bits || 64, d.extra?.widen === 'unsigned' ? false : d.extra?.widen === 'signed' ? true : signedFor(state, v), origin(d, v));
      out = expr.binary(d.sub === 'msub' ? 'sub' : 'add', addend, mult, v.bits || 64, signedFor(state, v), origin(d, v));
    } else if (d.op === 'bfx') {
      const src=buildArg(d.args?.[0], state), lsb=Number(d.extra?.lsb ?? 0), width=Math.max(1, Number(d.extra?.width ?? v.bits ?? 64)), bits=Number(v.bits || 64);
      if (d.extra?.toward === 'left') {
        const maskValue=(1n << BigInt(Math.min(width, bits))) - 1n;
        let inserted=expr.binary('shl', expr.binary('and', src, expr.constant(maskValue, bits, false), bits, false), expr.constant(lsb, bits, false), bits, false, origin(d,v));
        if (d.extra?.signed) { const fieldBits=Math.min(bits, lsb + width); inserted=expr.unary('sext', expr.unary('trunc', inserted, fieldBits, true, origin(d,v)), bits, true, origin(d,v), { fromBits:fieldBits }); }
        out=inserted;
      } else if (d.extra?.signed === true || d.signed === true) {
        out = expr.intrinsic('__arm64_sbfx', [src, expr.constant(lsb, 64), expr.constant(width, 64)], bits, true, origin(d, v));
      } else out = expr.intrinsic('bit_extract', [src, expr.constant(lsb, 64), expr.constant(width, 64)], bits, false, origin(d, v));
    } else if (d.op === 'bfi') {
      const old=buildArg(d.args?.[0], state), src=buildArg(d.args?.[1], state), lsb=Number(d.extra?.lsb ?? 0), width=Math.max(1,Number(d.extra?.width ?? 16)), bits=Number(v.bits || 64);
      if (d.extra?.bitfieldKind === 'bfxil') {
        const maskValue=(1n << BigInt(Math.min(width,bits))) - 1n;
        const extracted=expr.binary('and', expr.binary('lshr', src, expr.constant(lsb,bits,false), bits, false), expr.constant(maskValue,bits,false), bits, false);
        const cleared=expr.binary('and', old, expr.constant(BigInt.asUintN(bits, ~maskValue),bits,false), bits, false);
        out=expr.binary('or', cleared, extracted, bits, signedFor(state,v), origin(d,v));
      } else if (d.extra?.bitfieldKind === 'bfi' && (bits === 32 || bits === 64)
          && Number.isSafeInteger(lsb) && Number.isSafeInteger(width) && lsb >= 0 && width > 0 && lsb + width <= bits) {
        const mask=(1n << BigInt(width)) - 1n;
        const field=expr.binary('and', src, expr.constant(mask,bits,false), bits, false);
        const inserted=lsb ? expr.binary('shl', field, expr.constant(lsb,bits,false), bits, false) : field;
        const kept=expr.binary('and', old, expr.constant(BigInt.asUintN(bits, ~(mask << BigInt(lsb))),bits,false), bits, false);
        out=expr.binary('or', kept, inserted, bits, false, origin(d,v));
      } else out=expr.intrinsic('bit_insert', [old,src,expr.constant(lsb,64),expr.constant(width,64)], bits, signedFor(state,v), origin(d,v));
    } else if (d.op === 'sel') out = selectExpression(d, state);
    else if (d.op === 'addr') {
      const address = v.const ?? d.extra?.value ?? d.extra?.target;
      const literal = (!flags.suppressRodataString && address != null) ? (stringLiteralForValue(v, state, true) || stringLiteralAt(address, state)) : null;
      if (literal) {
        out = expr.variable(literal, 64, false, origin(d, v), { address, stringLiteral: true });
      } else {
        const info = address != null ? namedGlobalAddressInfo(state, address) : null;
        const fallbackGlobal = `&global_${BigInt(address || 0).toString(16).toUpperCase()}`;
        out = expr.variable(info?.name ?? fallbackGlobal, 64, false, origin(d, v), {
          address,
          ...(info ? { globalAddressName: info.name, ...(info.isFunction ? { isFunctionAddress: true } : {}) } : {}),
        });
      }
    } else if (d.op === 'load') {
      const loc = memoryLocation(d, state);
      if (isCanonicalExactMemoryForwarding(d.memoryForwarding,
        canonicalMemoryForwardingContextForLoad(d.memoryForwarding, d,
          d.memoryForwardingContext ?? d.extra?.memoryForwardingContext))
        && d.memoryForwarding.value != null) {
        const selection = constantValueSelection(v, state, 'canonical-load');
        out = constNode(v, d.memoryForwarding.value);
        recordConstantValueSelection(v, out, selection, state);
      } else if (flags.forAddress && d.reachingStore && d.reachingStore !== d) {
        const store = d.reachingStore;
        const selection = observeBuildSelection(v, d, state, 'address-load', [store]);
        out = buildArg(store.args?.[0], state, flags);
        recordAddressLoadSelection(v, d, store, out, selection, state);
      } else {
        const loadSz = Number(d.loc?.size ?? d.size ?? loc.size ?? 0);
        const declaredSz = loc.kind === 'global' ? (state.mixedWidthNamedGlobals?.get?.(loc.name) ?? null) : null;
        // REG-NAMED-GLOBAL-STORAGE / A-NEW-2: narrow load from a widened
        // mixed-width global (`extern uint64`/`uint128`) must truncate to its
        // access width rather than reading all 64/128 bits.
        if (declaredSz != null && loadSz > 0 && loadSz < declaredSz) {
          const signed = d.signed === true;
          const narrowBits = loadSz * 8;
          const wideLoad = expr.load(loc, declaredSz * 8, origin(d, v), { signed: false, volatile: !!d.volatile });
          const narrowed = expr.unary('trunc', wideLoad, narrowBits, signed, origin(d, v));
          const dstBits = Number(v.bits || narrowBits);
          out = dstBits > narrowBits
            ? expr.unary(signed ? 'sext' : 'zext', narrowed, dstBits, signed, origin(d, v), { fromBits: narrowBits })
            : narrowed;
        } else {
          out = expr.load(loc, v.bits || Number((d.size || 8) * 8), origin(d, v), { signed: d.signed ?? signedFor(state, v), volatile: !!d.volatile });
        }
      }
    } else if (d.op === 'call') {
      const callResults = (state.callResultByInst ??= buildCallResultMap(state.ir, null, {
        symbolFor: state.opts?.symbolFor,
        callByRow: state.callByRow,
      }));
      const canonical = d.dst || callResults.get(d) || null;
      if (canonical && (v === canonical || isSameCallReturnFamily(v.reg, canonical.reg))) {
        out = expr.variable(`call_${canonical.id}`, v.bits || 64, signedFor(state, v), origin(d, v), { materializedCall: true });
      } else if (!state.preservePhase8Unknown && state.opts?.phase8Optimize !== true && canonical !== v && isCallClobberedValue(v)) {
        out = expr.constant(0n, v.bits || 64, false, origin(d, v));
      } else {
        out = expr.variable(`call_${v.id ?? d.id}`, v.bits || 64, signedFor(state, v), origin(d, v), { materializedCall: true });
      }
    } else if (d.op === 'phi') {
      const inductionName = v.id != null ? state.inductionNames?.get?.(v.id) : null;
      if (inductionName) {
        out = expr.variable(inductionName, v.bits || 64, signedFor(state, v), origin(d, v), { phi: true, ssaId: v.id, induction: true });
      } else {
        const nonSelf = (d.incoming || []).filter((x) => !(v.id != null && x?.value?.id === v.id));
        const incoming = nonSelf.map((x) => buildValue(x.value, state));
        const unique = new Map(incoming.map((x) => [structuralKey(x), x]));
        const phiName = canonicalPhiName(v, state);
        out = unique.size === 1
          ? incoming[0]
          : expr.variable(phiName, v.bits || 64, signedFor(state, v), origin(d, v), { phi: true, ssaId: v.id, incoming });
        if (unique.size === 1) recordPhiCollapse(v, d, incoming, out, state);
      }
    }
  }
  if (!out) out = expr.variable(argumentName(v, state), v.bits || 64, signedFor(state, v), origin(d, v), { ssaId: v.id, range: v.range ? { ...v.range } : null });
  recordCompatMemorySelection(v, out, compatSelection, state);
  recordCompatOperationSelection(v, out, compatOperations, state);
  state.expressionActive.delete(v.id);
  const hitCycle = state.expressionCycleHit === true;
  state.expressionCycleHit = prevCycleHit || hitCycle;
  if (!hitCycle) state.expressionMemo.set(memoKey, out);
  return out;
}

function rewriteAll(state, budget) {
  const engine = new RewriteEngine(DEFAULT_RULES, { ...budget, timeBudgetMs: Math.max(0, budget.timeBudgetMs), nodeBudget: Math.min(4096, budget.nodeBudget), onBudgetExceeded(reason) { if (reason === 'work-budget') { state.transformWorkBudgetExceeded = true; if (state.rewriteStats) state.rewriteStats.budgetExceeded = true; } } });
  state.expressions = new Map();
  state.expressionProofs = new Map();
  state.rewriteProof = [];
  state.rewriteStats = { applications: 0, budgetExceeded: false, byRule: {} };
  if (state.proofOnlyRewrites) {
    // Keep the ordinary builder's typed expression as the fallback. Optional
    // rule/idiom proposals are generated and verified by the existing async
    // Phase 8 path; their truthy local evidence cannot pre-apply them here.
    state.rewriteStats.deferred = 'phase8-proof-projection';
    for (const v of state.ir.values || []) {
      const root = buildValue(v, state);
      const records = Object.freeze((state.buildHistories?.get(`${v.id}:v`) || []).map(p => valueHistoryRecord(p, v.id)));
      state.expressions.set(v.id, root);
      state.expressionProofs.set(v.id, { expression:root, records });
      state.rewriteProof.push(...records);
    }
    state.rewriteProof = [...new Set(state.rewriteProof)];
    return state;
  }
  const idiomMemo = new Map();
  for (const v of state.ir.values || []) {
    let root = buildValue(v, state);
    const idiomRecords = [];
    root = walkIdiom(root, state, idiomRecords, idiomMemo);
    // `deterministicTransforms` is an opt-in measurement mode: it removes the
    // rewrite engine's wall-clock cutoff so the fixed point depends only on the
    // input and the rules. Work bounds still apply. Production leaves it unset.
    const r = engine.rewrite(root, { state, deterministicTransforms: state.opts?.deterministicTransforms === true });
    state.expressions.set(v.id, r.root);
    const built = state.buildHistories?.get(`${v.id}:v`) || [];
    const records = Object.freeze([...built, ...idiomRecords, ...r.proof].map(p => valueHistoryRecord(p, v.id)));
    state.rewriteProof.push(...records);
    state.expressionProofs.set(v.id, { expression:r.root, records });
    state.rewriteStats.applications += r.stats.applications;
    state.rewriteStats.budgetExceeded ||= r.stats.budgetExceeded;
    for (const [k, n] of Object.entries(r.stats.byRule)) state.rewriteStats.byRule[k] = (state.rewriteStats.byRule[k] || 0) + n;
  }
  state.rewriteProof = [...new Set(state.rewriteProof)];
  // A truncated rewrite is a truncated result. Before this, `rewriteStats.budgetExceeded`
  // could be true while the pipeline still reported `degraded: false`, so a consumer
  // reading the pipeline's own completeness flag was told the output was complete
  // when it was not. Budget truncation is a completeness state, and it has to
  // propagate to the one place consumers look.
  if (state.rewriteStats.budgetExceeded) state.degraded = true;
  return state;
}

function walkIdiom(n, state, records, memo = new Map()) {
  if (!n) return n;
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  const cached = memo.get(n);
  if (cached !== undefined) {
    if (cached.records.length) {
      for (const rec of cached.records) {
        if ((state.idiomHistoryCount || 0) >= maximum || state.opts?.shouldAbort?.()) {
          consumerObservationBudget(state).reasons.add('idiom-history-unavailable');
          break;
        }
        records.push(rec);
        state.idiomHistoryCount = (state.idiomHistoryCount || 0) + 1;
      }
    }
    return cached.node;
  }
  const localRecords = [];
  const mapped = mapChildren(n, child => walkIdiom(child, state, localRecords, memo));
  const recovered = recoverArm64ClangIdiom(mapped);
  if (recovered !== mapped) {
    if ((state.idiomHistoryCount || 0) >= maximum || state.opts?.shouldAbort?.()) {
      consumerObservationBudget(state).reasons.add('idiom-history-unavailable');
    } else {
      // This is an observed legacy display transformation, not an independently
      // verified rewrite. Shape labels are descriptive, never semantic IDs or
      // equivalence certificates. The existing consumer owns the actual edge.
      localRecords.push(Object.freeze({ rule:`recognize-${recovered.name}`, phase:'idiom',
        before:`${mapped.kind}:${mapped.op}`, after:`${recovered.kind}:${recovered.name}`,
        evidence:Object.freeze({ kind:'legacy-idiom-recognition-not-equivalence',
          detail:'actual existing recognizer application; no independent equivalence proof is claimed' }),
        originHistory:buildOriginHistory(state, mapped, recovered),
      }));
      state.idiomHistoryCount = (state.idiomHistoryCount || 0) + 1;
    }
  }
  memo.set(n, { node: recovered, records: localRecords });
  if (localRecords.length) records.push(...localRecords);
  return recovered;
}

// Dominance walk shared by the reaching-definition queries. Prefer the
// precomputed dominator sets, then fall back to walking immediate dominators.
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

const IR_QUERY_INDEX = new WeakMap();
const EMPTY_LIST = Object.freeze([]);

function getIrQueryIndex(ir) {
  if (!ir || typeof ir !== 'object') return null;
  const insts = ir.instructions || EMPTY_LIST;
  const values = ir.values || EMPTY_LIST;
  const blocks = ir.blocks || EMPTY_LIST;
  const idom = ir.idom ?? null;
  const cached = IR_QUERY_INDEX.get(ir);
  if (cached
      && cached.instsRef === insts && cached.instLen === insts.length
      && cached.valuesRef === values && cached.valLen === values.length
      && cached.blocksRef === blocks && cached.blockLen === blocks.length
      && cached.idomRef === idom) {
    return cached;
  }
  const instsByRow = new Map();
  const instIndex = new Map();
  const memByLocKey = new Map();
  const callInsts = [];
  const retInsts = [];
  for (let i = 0; i < insts.length; i++) {
    const inst = insts[i];
    if (!inst) continue;
    if (!instIndex.has(inst)) instIndex.set(inst, i);
    const row = inst.row;
    let byRow = instsByRow.get(row);
    if (!byRow) { byRow = []; instsByRow.set(row, byRow); }
    byRow.push(inst);
    const op = inst.op;
    if (op === 'load' || op === 'store') {
      const key = inst.loc?.key;
      if (key != null) {
        let memList = memByLocKey.get(key);
        if (!memList) { memList = []; memByLocKey.set(key, memList); }
        memList.push(inst);
      }
    } else if (op === 'call') {
      callInsts.push(inst);
    } else if (op === 'ret') {
      retInsts.push(inst);
    }
  }
  const entry = {
    instsRef: insts,
    instLen: insts.length,
    valuesRef: values,
    valLen: values.length,
    blocksRef: blocks,
    blockLen: blocks.length,
    idomRef: idom,
    instsByRow,
    instIndex,
    memByLocKey,
    callInsts,
    retInsts,
    valuesByReg: null,
    selectionIndex: null,
    instsByEntityId: null,
    domDepth: new Int32Array(blocks.length).fill(-1),
    domDepthExtra: null,
    reachabilityBits: new Array(blocks.length).fill(null),
  };
  IR_QUERY_INDEX.set(ir, entry);
  return entry;
}

function getSelectionIndex(ir) {
  const idx = getIrQueryIndex(ir);
  if (!idx) return null;
  if (!idx.selectionIndex) {
    const valueIndex = new Map();
    const values = idx.valuesRef;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (v != null && !valueIndex.has(v)) valueIndex.set(v, i);
    }
    const blockById = new Map();
    const blocks = idx.blocksRef;
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if (!b || blockById.has(b.index)) continue;
      const phiIndex = new Map();
      const phis = b.phis;
      if (Array.isArray(phis)) {
        for (let j = 0; j < phis.length; j += 1) {
          if (phis[j] != null && !phiIndex.has(phis[j])) phiIndex.set(phis[j], j);
        }
      }
      const instIndex = new Map();
      const insts = b.insts;
      if (Array.isArray(insts)) {
        for (let j = 0; j < insts.length; j += 1) {
          if (insts[j] != null && !instIndex.has(insts[j])) instIndex.set(insts[j], j);
        }
      }
      blockById.set(b.index, { block: b, blockIndex: i, phiIndex, instIndex });
    }
    idx.selectionIndex = { valueIndex, blockById, instIndex: idx.instIndex };
  }
  return idx.selectionIndex;
}

function getInstsByEntityId(ir, id) {
  const idx = getIrQueryIndex(ir);
  if (!idx) return EMPTY_LIST;
  if (!idx.instsByEntityId) {
    const map = new Map();
    const insts = idx.instsRef;
    for (let i = 0; i < insts.length; i += 1) {
      const inst = insts[i];
      if (!inst) continue;
      const semId = inst.semanticNodeId;
      const srcId = inst.sourceEntityId;
      if (semId !== undefined) {
        let list = map.get(semId);
        if (!list) { list = []; map.set(semId, list); }
        list.push(inst);
      }
      if (srcId !== undefined && srcId !== semId) {
        let list = map.get(srcId);
        if (!list) { list = []; map.set(srcId, list); }
        list.push(inst);
      }
    }
    idx.instsByEntityId = map;
  }
  return idx.instsByEntityId.get(id) || EMPTY_LIST;
}

function getValuesByReg(ir, reg, isAArch64 = true) {
  const idx = getIrQueryIndex(ir);
  if (!idx) return EMPTY_LIST;
  const cacheKey = isAArch64 ? 'valuesByRegAArch64' : 'valuesByRegGeneric';
  if (!idx[cacheKey]) {
    const map = new Map();
    const values = idx.valuesRef;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (!v || !v.reg || !v.def) continue;
      const canon = canonicalPipelineRegister(v.reg, isAArch64);
      let list = map.get(canon);
      if (!list) { list = []; map.set(canon, list); }
      list.push(v);
    }
    idx[cacheKey] = map;
  }
  const canonQuery = canonicalPipelineRegister(reg, isAArch64);
  return idx[cacheKey].get(canonQuery) || EMPTY_LIST;
}

function blockCanReachFallback(ir, from, to) {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    const current = stack.pop();
    const successors = ir.blocks?.[current]?.succ ?? ir.blocks?.[current]?.successors ?? [];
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

function blockCanReach(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  const idx = getIrQueryIndex(ir);
  const n = idx ? idx.blockLen : 0;
  if (idx && Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < n && to >= 0 && to < n) {
    let bits = idx.reachabilityBits[from];
    if (!bits) {
      const words = (n + 31) >>> 5;
      bits = new Uint32Array(words);
      bits[from >>> 5] |= 1 << (from & 31);
      const stack = [from];
      const blocks = idx.blocksRef;
      let hasNonStandard = false;
      while (stack.length) {
        const current = stack.pop();
        const successors = blocks[current]?.succ ?? blocks[current]?.successors ?? [];
        for (let i = 0; i < successors.length; i++) {
          const edge = successors[i];
          const next = edge && typeof edge === 'object' ? (edge.to ?? edge.block ?? edge.id) : edge;
          if (next == null) continue;
          if (!Number.isInteger(next) || next < 0 || next >= n) { hasNonStandard = true; continue; }
          const word = next >>> 5;
          const mask = 1 << (next & 31);
          if (bits[word] & mask) continue;
          bits[word] |= mask;
          stack.push(next);
        }
      }
      if (hasNonStandard) return blockCanReachFallback(ir, from, to);
      idx.reachabilityBits[from] = bits;
    }
    return (bits[to >>> 5] & (1 << (to & 31))) !== 0;
  }
  return blockCanReachFallback(ir, from, to);
}

function defBlockDepth(ir, block) {
  const idx = getIrQueryIndex(ir);
  if (idx) {
    if (Number.isInteger(block) && block >= 0 && block < idx.blockLen) {
      const cached = idx.domDepth[block];
      if (cached >= 0) return cached;
    } else if (idx.domDepthExtra?.has(block)) {
      return idx.domDepthExtra.get(block);
    }
  }
  let depth = 0, cur = block, guard = 0;
  while (cur != null && cur >= 0 && guard++ <= (ir.blocks?.length || 0) + 1) {
    depth++;
    cur = ir.idom?.[cur] ?? ir.blocks?.[cur]?.idom ?? -1;
  }
  if (idx) {
    if (Number.isInteger(block) && block >= 0 && block < idx.blockLen) idx.domDepth[block] = depth;
    else (idx.domDepthExtra ??= new Map()).set(block, depth);
  }
  return depth;
}

function definitionCanReachUse(ir, definition, atInst) {
  if (definition.block === atInst.block) {
    return definition.row != null && atInst.row != null && definition.row < atInst.row;
  }
  return blockCanReach(ir, definition.block, atInst.block);
}

function definitionMayOverrideCandidate(ir, definition, candidateDefinition) {
  if (!candidateDefinition) return true;
  if (definition.block === candidateDefinition.block) {
    if (definition.row == null || candidateDefinition.row == null) return false;
    return definition.row > candidateDefinition.row;
  }
  return blockCanReach(ir, candidateDefinition.block, definition.block);
}

// CFG-aware reaching definition for a physical register. Same-block defs must
// precede the use; foreign-block defs qualify only when their block dominates
// the use. A branch-local write after the selected candidate makes the merge
// ambiguous unless a later same-block definition overwrites it on every path.
function reachingRegisterValue(ir, atInst, reg, optsOrIsAArch64 = undefined) {
  if (!ir || !atInst || !reg) return null;
  const isAArch64 = typeof optsOrIsAArch64 === 'boolean'
    ? optsOrIsAArch64
    : isAArch64PipelineContext(ir, optsOrIsAArch64);
  const canonReg = canonicalPipelineRegister(reg, isAArch64);
  let best = ir.args?.get?.(reg) || null;
  if (!best && ir.args?.entries) {
    for (const [argReg, argVal] of ir.args.entries()) {
      if (canonicalPipelineRegister(argReg, isAArch64) === canonReg) { best = argVal; break; }
    }
  }
  let bestDepth = -1, bestRow = -Infinity, bestSameBlock = false;
  const candidates = getValuesByReg(ir, reg, isAArch64);
  for (let i = 0; i < candidates.length; i++) {
    const v = candidates[i];
    const d = v.def;
    if (!d || d === atInst) continue;
    if (d.block === atInst.block) {
      if (d.op === 'phi') continue;
      if (d.row == null || atInst.row == null || d.row >= atInst.row) continue;
      if (!bestSameBlock || d.row > bestRow) {
        best = v;
        bestRow = d.row;
        bestSameBlock = true;
      }
      continue;
    }
    if (bestSameBlock || !defBlockDominates(ir, d.block, atInst.block)) continue;
    const depth = defBlockDepth(ir, d.block);
    if (depth > bestDepth || (depth === bestDepth && (d.row ?? -Infinity) > bestRow)) {
      best = v;
      bestDepth = depth;
      bestRow = d.row ?? -Infinity;
    }
  }
  if (bestSameBlock) return best?.clobbered ? null : best;

  const blockPhis = ir.blocks?.[atInst.block]?.phis;
  if (Array.isArray(blockPhis)) {
    for (const phi of blockPhis) {
      const dst = phi?.dst;
      if (dst && canonicalPipelineRegister(dst.reg, isAArch64) === canonReg) {
        return dst.clobbered ? null : dst;
      }
    }
  }

  if (best?.clobbered) return null;
  const candidateDefinition = best?.def ?? null;
  for (let i = 0; i < candidates.length; i++) {
    const v = candidates[i];
    if (v === best) continue;
    const d = v.def;
    if (!d || d === atInst || !definitionCanReachUse(ir, d, atInst)) continue;
    if (definitionMayOverrideCandidate(ir, d, candidateDefinition)) return null;
  }
  return best;
}

function expressionFor(v, state) {
  const existing = state.expressions?.get(v?.id);
  if (existing) {
    // Mandatory finalization can reuse the actual raw builder cache after the
    // optional rewrite pass hit its deadline. Carry that builder's observed
    // history too; a cached expression alone is not a rewrite/consumer proof.
    // Never replace a proof from an executed pass or admit a lookalike root.
    if (!state.expressionProofs?.has(v?.id) && state.expressionMemo.get(`${v?.id}:v`) === existing) {
      const built = state.buildHistories?.get(`${v?.id}:v`) || [];
      const records = Object.freeze(built.map(record => valueHistoryRecord(record, v?.id ?? null)));
      (state.expressionProofs ??= new Map()).set(v?.id, { expression:existing, records });
      (state.rewriteProof ??= []).push(...records);
    }
    return existing;
  }
  // The mandatory representation fallback also executes the recognizer when
  // optional passes did not run. Retain those actual events and their current
  // consumer instead of treating a degraded pipeline as history-free.
  const history = [], builtRoot = buildValue(v, state);
  const root = state.proofOnlyRewrites ? builtRoot : walkIdiom(builtRoot, state, history);
  const built = state.buildHistories?.get(`${v?.id}:v`) || [];
  const records = Object.freeze([...built, ...history].map(record => valueHistoryRecord(record, v?.id ?? null)));
  (state.rewriteProof ??= []).push(...records);
  (state.expressionProofs ??= new Map()).set(v?.id, { expression:root, records });
  if (v?.id != null) (state.expressions ??= new Map()).set(v.id, root);
  return root;
}
// A read-modify-write claim is only sound when the selected operator operand is
// directly the load of the canonical location being overwritten. A nested load
// proves only a dependency, not that the outer operator is a compound update.
function readsSameLocation(node, location, key = location?.key) {
  return !!node && key != null && node.kind === 'load' && node.location?.key === key;
}
/*
 * The compound-store spelling below is a display selection over one actual
 * memory observation: the operator operand must be the canonical load of the
 * location being written. When the initial emitter had to preserve that
 * observation past a barrier it names the load and the reference carries its
 * SSA identity (orderedMemoryObservation). A copied name, another SSA value,
 * another location, or an observation this store cannot legally share (an
 * aliasing write, call or unknown effect in between) stays an assignment.
 */
function observesStoreLocation(node, location, state) {
  if (!node || location?.key == null) return false;
  if (node.kind === 'load') return node.location?.key === location.key;
  if (node.orderedMemoryObservation !== true || !Number.isSafeInteger(node.ssaId)) return false;
  const ordered = state.orderedMaterializations?.get(node.ssaId);
  if (!ordered || ordered.name == null || ordered.name !== node.name) return false;
  if (!ordered.value || ordered.value.def !== ordered.definition) return false;
  if (ordered.definition?.op !== 'load') return false;
  return memoryLocation(ordered.definition, state).key === location.key;
}
function observationReachesStore(load, store, state) {
  const insts = state.ir?.blocks?.[store.block]?.insts || state.ir?.instructions || [];
  const from = insts.indexOf(load), to = insts.indexOf(store);
  if (from < 0 || to < 0 || from >= to) return false;
  for (let index = from + 1; index < to; index++) {
    const inst = insts[index];
    if (!inst) return false;
    if (inst.op === 'call' || inst.op === 'unknown' || inst.op === 'clobber') return false;
    if (inst.op === 'store' && mayAliasProvenance(inst.loc, store.loc)) return false;
  }
  return true;
}
function observationHasSingleSsaConsumer(observation) {
  const uses = observation?.value?.uses;
  if (!Array.isArray(uses)) return false;
  return uses.filter((use) => use !== observation.definition && !use?.clobbered).length === 1;
}
function compoundStoreLeftOperand(node, location, store, state) {
  if (!observesStoreLocation(node, location, state)) return false;
  if (node.kind === 'load') return true;
  // The named observation was taken earlier in the machine program; it may only
  // stand in for the store's own read when nothing could have rewritten it.
  const ordered = state.orderedMaterializations.get(node.ssaId);
  if (!observationReachesStore(ordered.definition, store, state)) return false;
  // Compound spelling subsumes the captured read only if that SSA observation
  // has no consumer beyond the RMW dependency. With another direct consumer,
  // the observation is also materialized as its own output assignment; spelling
  // the store as ++/+= would therefore imply a second memory read that the
  // machine program never performed.
  if (!observationHasSingleSsaConsumer(ordered)) return false;
  // The initial emitter is the spelling authority. Its read/modify/write
  // admission also rejects a MOV/copy between the computed value and the store
  // and reversed operand orders; the collapsed expression cannot see those, so
  // without this check the C AST would spell compound assignments the initial
  // renderer refused (and its provenance history disagrees with the display).
  return readSemanticStoreCompoundAdmission(state.ir, store) != null;
}
function sameLocationRmwOperand(expression, location, ops, side = 'any') {
  if (side === 'left') return readsSameLocation(expression.left, location) ? expression.right : null;
  if (readsSameLocation(expression.left, location)) return expression.right;
  if (readsSameLocation(expression.right, location)) return expression.left;
  return null;
}
function returnRegisterForState(state) {
  const type=String(state.opts?.returnType || state.opts?.functionPrototype?.returnType || state.opts?.prototype?.returnType || state.prototype?.returnType || '').toLowerCase();
  if (!type || type === 'void') return null;
  try {
    return state.opts?.abiAdapter?.returnRegister?.({
      returnType:type,
      functionPrototype:state.opts?.functionPrototype || state.opts?.prototype || state.prototype || null,
    }) ?? null;
  } catch { return null; }
}
function returnValueAt(inst, state, priorSelection = null) {
  const explicit=valueOf(inst?.args?.[0]);
  if (explicit) return explicit;
  const reg=returnRegisterForState(state);
  return (reg ? reachingRegisterValue(state.ir, inst, reg, state.opts) : null) ?? priorSelection;
}

function semanticFacts(state, result) {
  const facts = { inputs: [], outputs: [], stores: [], calls: [], conditions: [], evidence: [], warnings: [] };
  const modelCallsByRow = new Map();
  for (const c of state.model?.calls || []) {
    if (c && !modelCallsByRow.has(c.row)) modelCallsByRow.set(c.row, c);
  }
  for (const [reg, v] of state.ir.args || []) {
    if ((v.uses || []).length) facts.inputs.push({ name: argumentName(v, state), reg, type: typeFor(state, v), valueId: v.id });
  }
  for (const inst of state.ir.instructions || []) {
    if (inst.op === 'store') {
      const location = memoryLocation(inst, state), value = valueOf(inst.args?.[0]);
      const raw = expressionFor(value, state);
      const expression = inst.extra?.vectorStoreFloatBits ? vectorBitsOperand(raw, inst.extra.vectorStoreFloatBits, origin(inst, value)) : raw;
      const store = { location, lhsText: location.text, expression, source: origin(inst, inst.dst, 'Memory SSA store') };
      const clampSub = expression?.kind === 'intrinsic' && expression.name === 'max' && expression.args?.[1]?.kind === 'const' && expression.args[1].value === 0n && expression.args[0]?.kind === 'binary' && expression.args[0].op === 'sub' ? expression.args[0] : null;
      const clampOperand = clampSub && readsSameLocation(clampSub.left, location) ? clampSub.right : null;
      if (clampOperand != null) {
        store.readModifyWrite = { kind: 'clamp-zero-sub', operand: printExpression(clampOperand, 0, exprPrintOpts(state)) };
      } else if (expression?.kind === 'binary' && expression.op === 'add') {
        const operand = sameLocationRmwOperand(expression, location, ['add']);
        if (operand != null) store.readModifyWrite = { kind: 'add', operand: printExpression(operand, 0, exprPrintOpts(state)) };
      }
      facts.stores.push(store); facts.outputs.push({ name: location.text, type: state.types?.locations?.get?.(inst.loc?.key) || null });
      facts.evidence.push({ row: inst.row, address: inst.address, ir: inst.id, reason: 'Memory SSA store' });
    } else if (inst.op === 'call') {
      const modelCall = modelCallsByRow.get(inst.row) || null;
      const name = modelCall?.name || inst.extra?.name || (inst.extra?.target != null ? state.opts?.symbolFor?.(inst.extra.target) : null) || 'unknown_call';
      const runtime = /objc_msgSend/.test(name) ? 'objc' : /^_?swift_/.test(name) ? 'swift' : null;
      facts.calls.push({ name, runtime, row: inst.row, address: inst.address, ir: inst.id });
    } else if (inst.op === 'cbr') {
      facts.conditions.push(semanticBranchCondition(inst, state));
    } else if (inst.op === 'ret') {
      const rv = returnValueAt(inst, state);
      if (rv) facts.outputs.push({ name: 'return', type: typeFor(state, rv), expression: expressionFor(rv, state) });
    }
  }
  facts.warnings.push(...(result.warnings || []));
  return facts;
}

/*
 * Hide only a stack slot proven to be machine-level return preservation across
 * a call. MemorySSA must identify one exact store and one exact reaching load;
 * that load must feed the function return, and no call argument may depend on
 * the spill address base. This keeps ordinary locals/address-taken slots
 * visible while avoiding an invalid duplicate `var_* = expr; return expr;`.
 */
function loadUsesOnlyFeedReturn(loadValue, ret) {
  if (!loadValue) return false;
  const pending = [loadValue];
  const seen = new Set();
  while (pending.length) {
    if (seen.size >= 64) return false;
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    for (const use of current.uses || []) {
      if (!use || use.clobbered) continue;
      if (use === ret) continue;
      if (use.dst && (use.op === 'mov' || use.op === 'cast' || use.op === 'phi' || use.op === 'un' || use.op === 'bin')) {
        pending.push(use.dst);
        continue;
      }
      return false;
    }
  }
  return true;
}

function isElidableReturnSpillStore(store, state) {
  if (!store || store.op !== 'store' || store.loc?.kind !== 'stack' || !store.loc?.key) return false;
  if (hasEscapedStackFrame(state)) return false;
  const idx = getIrQueryIndex(state.ir);
  const sameLocationMemory = idx?.memByLocKey.get(store.loc.key) || EMPTY_LIST;
  const storeDefinitionId = store.memDef?.definitionId ?? store.extra?.memoryDefinitionId ?? null;
  const loads = sameLocationMemory.filter((inst) => {
    if (inst.op !== 'load') return false;
    if (inst.reachingStore === store) return true;
    if (!isCanonicalExactMemoryForwarding(inst.memoryForwarding,
      canonicalMemoryForwardingContextForLoad(inst.memoryForwarding, inst,
        inst.memoryForwardingContext ?? inst.extra?.memoryForwardingContext))) return false;
    return storeDefinitionId != null
      && inst.memoryForwarding.contributingDefinitionIds.includes(String(storeDefinitionId));
  });
  if (loads.length !== 1 || sameLocationMemory.some((inst) => inst.op === 'store' && inst !== store)) return false;
  const load = loads[0];
  if (store.row == null || load.row == null || !load.dst) return false;
  if (store.block != null && load.block != null) {
    if (store.block === load.block) {
      if (Number(load.row) <= Number(store.row)) return false;
    } else if (!defBlockDominates(state.ir, store.block, load.block)) {
      return false;
    }
  } else if (Number(load.row) <= Number(store.row)) {
    return false;
  }

  const calls = (idx?.callInsts || EMPTY_LIST).filter((inst) => {
    if (inst.row == null) return false;
    if (store.block != null && load.block != null && inst.block != null) {
      if (store.block === load.block) {
        return inst.block === store.block
          && Number(inst.row) > Number(store.row)
          && Number(inst.row) < Number(load.row);
      }
      if (inst.block === store.block && Number(inst.row) <= Number(store.row)) return false;
      if (inst.block === load.block && Number(inst.row) >= Number(load.row)) return false;
      return blockCanReach(state.ir, store.block, inst.block)
        && blockCanReach(state.ir, inst.block, load.block);
    }
    return Number(inst.row) > Number(store.row) && Number(inst.row) < Number(load.row);
  });
  if (!calls.length) return false;

  const addressBaseId = store.addr?.base?.id ?? null;
  if (addressBaseId != null) {
    const addressBase = new Set([addressBaseId]);
    // An incomplete walk cannot prove the spill address is absent from a call.
    if (calls.some((call) => (call.args || []).some((arg) =>
      valueDependsOnAny(arg?.value, addressBase, { shouldAbort:state.opts?.shouldAbort }) !== false))) return false;
  }

  const loadIds = new Set([load.dst.id]);
  const storedValue = valueOf(store.args?.[0]);
  if (!storedValue) return false;
  const storedKey = structuralKey(expressionFor(storedValue, state));
  if (!storedKey) return false;

  for (const ret of idx?.retInsts || EMPTY_LIST) {
    if (ret.row == null) continue;
    if (load.block != null && ret.block != null) {
      if (load.block === ret.block) {
        if (Number(ret.row) <= Number(load.row)) continue;
      } else if (!defBlockDominates(state.ir, load.block, ret.block)) {
        continue;
      }
    } else if (Number(ret.row) <= Number(load.row)) {
      continue;
    }
    const returned = returnValueAt(ret, state);
    if (!returned || valueDependsOnAny(returned, loadIds, { shouldAbort:state.opts?.shouldAbort }) !== true) continue;
    if (!loadUsesOnlyFeedReturn(load.dst, ret)) continue;
    if (structuralKey(expressionFor(returned, state)) === storedKey) return { ret, returned, load, storedValue };
  }
  return false;
}

function compoundStoreObservationRoots(expression, location) {
  // Expression trees can legitimately exceed the generic nested-data depth
  // limit even though their total graph is small and already printable. Seed
  // every actual AST vertex as a graph root so the bounded observer measures
  // root distance instead of an arbitrary recursive path through the tree.
  // Canonical instruction/value inputs are covered by the construction graph
  // observation when available; node/edge/expanded-work/deadline limits remain
  // enforced for these producer-owned render objects.
  const roots = [location];
  const pending = [expression], seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    if (roots.length >= PROJECTION_LIMITS.nodes) throw new TypeError('compound-store-expression-node-budget');
    seen.add(current);
    roots.push(current);
    pending.push(...children(current));
  }
  return roots;
}

function compoundStoreHistory(instruction, value, expression, location, form, state) {
  const budget = consumerObservationBudget(state);
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  if ((state.compoundStoreHistoryCount || 0) >= maximum) {
    budget.reasons.add('compound-store-history-budget'); return null;
  }
  // This is the actual text-rendering branch, not the readModifyWrite analysis
  // fact or a memory-equivalence proof. The repeated load and the arithmetic
  // remain semantic inputs even when their spelling is implicit in ++ or +=.
  const source = mergeSource(origin(instruction, value), expression.source,
    location.expression?.source, location.base?.source, location.index?.source);
  const record = Object.freeze({ rule:'render-compound-store', phase:'render', valueId:value?.id ?? null,
    before:'store:assignment', after:`store:${form}`,
    evidence:Object.freeze({ kind:'observed-store-spelling-not-memory-equivalence',
      detail:'actual C AST store spelling; no atomicity, alias, overflow or memory-equivalence proof is issued' }),
    originHistory:buildOriginHistory(state, { source }, { source }),
  });
  (state.rewriteProof ??= []).push(record);
  state.compoundStoreHistoryCount = (state.compoundStoreHistoryCount || 0) + 1;
  const ir = state.ir, instructions = ir.instructions;
  const indexedPosition = getIrQueryIndex(ir)?.instIndex.get(instruction);
  const position = indexedPosition != null && instructions[indexedPosition] === instruction
    ? indexedPosition : instructions.indexOf(instruction);
  let observation = null;
  try {
    if (budget.edges <= 0 || position < 0) throw new Error('store-render-observation-budget');
    // Observe the selected inputs before invoking a caller's abort hook. A
    // callback must not bind yesterday's spelling to today's changed operands.
    const shared = state.constructionInputObservation?.contains(value, instruction) ? state.constructionInputObservation : null;
    const roots = compoundStoreObservationRoots(expression, location);
    if (!shared) roots.unshift(instruction, value);
    const captured = captureConsumerIrData(roots, state, true);
    budget.edges -= captured.metrics.edges;
    if (budget.edges < 0 || state.opts?.shouldAbort?.() || !captured.matches() || shared && !shared.matches()) {
      throw new Error('store-render-observation-unavailable');
    }
    observation = Object.freeze({ matches:() => captured.matches() && (!shared || shared.matches()) });
  } catch {
    observation = null; budget.edges = 0; budget.reasons.add('compound-store-observation-unavailable');
  }
  return { records:Object.freeze([record]), isCurrent:() => Object.getOwnPropertyDescriptor(ir, 'instructions')?.value === instructions
    && Object.getOwnPropertyDescriptor(instructions, position)?.value === instruction && observation?.matches() === true };
}

function initialStoreExpansion(initialStore, instruction, value, expression, location, state) {
  const requested = state.opts?.renderProvenanceBudget?.maxTransformRecords;
  const maximum = Number.isSafeInteger(requested) && requested >= 0 ? Math.min(requested, 1024) : 1024;
  if ((state.initialStoreExpansionCount || 0) >= maximum) {
    consumerObservationBudget(state).reasons.add('initial-store-expansion-history-budget'); return [];
  }
  const source = mergeSource(initialStore.records[0].originHistory.after, origin(instruction, value), expression.source,
    location.expression?.source, location.base?.source, location.index?.source);
  const record = Object.freeze({ rule:initialStore.spelling.form === 'assignment' ? 'replace-initial-store-expression' : 'expand-initial-store-spelling', phase:'c-ast-render', valueId:value?.id ?? null,
    before:`store:${initialStore.spelling.form}`, after:'store:assignment',
    evidence:Object.freeze({ kind:'observed-store-spelling-not-memory-equivalence',
      detail:'actual owned initial-line to C AST assignment transition; no memory equivalence proof' }),
    originHistory:buildOriginHistory(state, { source }, { source }),
  });
  (state.rewriteProof ??= []).push(record);
  state.initialStoreExpansionCount = (state.initialStoreExpansionCount || 0) + 1;
  return [record];
}

function isPhiCopyLine(line) {
  const evidence = line?.source?.evidence;
  if (Array.isArray(evidence) && evidence.some((e) => e?.reason === 'phi-out-of-ssa' || e?.reason === 'phi-edge')) {
    return true;
  }
  const text = String(line?.text || '').trim();
  return /^phi_[A-Za-z0-9_]+\s*=/.test(text);
}

function resolveStoreForLine(line, insts, initialStore) {
  if (isPhiCopyLine(line)) return null;
  if (initialStore?.instruction?.op === 'store') return initialStore.instruction;
  const sourceIr = line?.source?.ir;
  if (Array.isArray(sourceIr) && sourceIr.length) {
    const idSet = new Set(sourceIr);
    const matching = insts.filter((i) => i?.op === 'store' && i.id != null && idSet.has(i.id));
    return matching.length === 1 ? matching[0] : null;
  }
  if (sourceIr != null && !Array.isArray(sourceIr)) {
    const matching = insts.filter((i) => i?.op === 'store' && i.id != null && i.id === sourceIr);
    return matching.length === 1 ? matching[0] : null;
  }
  if (line?.source == null) {
    const stores = insts.filter((i) => i?.op === 'store');
    if (stores.length === 1 && !/^(?:return|goto)\b/.test(String(line?.text || '').trim())) {
      return stores[0];
    }
  }
  return null;
}

function knownStatementForLine(line, state, lineIndex, initialStore = null, initialStatement = null) {
  if (line?.row == null || line.kind !== 'stmt' || isPhiCopyLine(line)) return null;
  // Guard (REG-LANDING-PAD-ENTRY-REGS): no edge enters a landing pad in the
  // Semantic IR, so its register reads resolve to the function's arguments. In
  // sub_1007E011C the pad's `str w8, [x0, #8]` (x0 loaded in the pad) came out
  // as `*(uint32_t *)(a1 + 8) = load_734 - 1`. Expected: the pad's own text,
  // `*(uint32 *)(x0 + 8) = ...`.
  // Regression: tests/decompiler/landing-pad-registers.test.mjs
  if (line.unwindOnly === true) return null;
  const insts = getIrQueryIndex(state.ir)?.instsByRow.get(line.row) || EMPTY_LIST;
  const store = resolveStoreForLine(line, insts, initialStore);
  if (store) {
    const elision = isElidableReturnSpillStore(store, state);
    if (elision) {
      const hasVisibleStatement = String(line.text || '').trim().length > 0;
      const maximum = Number.isSafeInteger(state.opts?.renderProvenanceBudget?.maxTransformRecords)
        ? Math.max(0, Math.min(1024, state.opts.renderProvenanceBudget.maxTransformRecords)) : 1024;
      if (hasVisibleStatement && (state.renderElisionCount || 0) < maximum) {
        const expression = expressionFor(elision.returned, state);
        const record = Object.freeze({ rule:'suppress-return-spill-statement', phase:'render',
          evidence:Object.freeze({ kind:'memoryssa-return-spill', detail:'existing C AST producer suppressed this return-preservation spill statement' }),
          originHistory:buildOriginHistory(state, { source:mergeSource(line.source, origin(store, elision.storedValue), origin(elision.load)) }, expression),
          renderedRemoval:Object.freeze({ scope:'pre-transform-render', operation:'suppress', lineIndex, kind:line.kind || 'null' }),
        });
        state.renderElisions ??= new Map();
        const records = state.renderElisions.get(elision.ret.id) || [];
        state.renderElisions.set(elision.ret.id, [...records, record]);
        (state.rewriteProof ??= []).push(record);
        state.renderElisionCount = (state.renderElisionCount || 0) + 1;
      } else if (hasVisibleStatement) {
        state.expressionBindingBudget ??= { consumers:0, edges:0, reasons:new Set() };
        state.expressionBindingBudget.reasons.add('render-removal-history-budget');
      }
      return {
        text:'',
        semantic:{ op:'elided-return-spill', ir:store.id },
        source:sourceOf({ ir:store.id, value:valueOf(store.args?.[0]), reason:'memoryssa-return-spill' }),
      };
    }
    const location = memoryLocation(store, state), value = valueOf(store.args?.[0]);
    const raw = expressionFor(value, state);
    const e = store.extra?.vectorStoreFloatBits ? vectorBitsOperand(raw, store.extra.vectorStoreFloatBits, origin(store, value)) : raw;
    const declaredMixedSz = store.loc?.kind === 'global' ? (state.mixedWidthNamedGlobals?.get?.(location.name) ?? null) : null;
    const storeSz = Number(store.loc?.size ?? store.size ?? 0);
    // REG-NAMED-GLOBAL-STORAGE / U26 / U28: narrow stores to a widened global
    // must use `uint8` or a `may_alias` typedef (`__hex_alias_u16`/`u32`/`u64`)
    // to remain strict-aliasing safe under GCC/Clang -O2.
    const storeNarrowTy = declaredMixedSz != null && storeSz > 0 && storeSz < declaredMixedSz
      ? ({ 1: 'uint8', 2: '__hex_alias_u16', 4: '__hex_alias_u32', 8: '__hex_alias_u64' })[storeSz] ?? null
      : null;
    const storeLhs = storeNarrowTy ? `*(${storeNarrowTy} *)&${location.text}` : location.text;
    let text = `${storeLhs} = ${printExpression(e, 0, exprPrintOpts(state))};`, rendered = null, form = 'assignment';
    if (!storeNarrowTy && e?.kind === 'binary' && ['add','sub','mul'].includes(e.op) && compoundStoreLeftOperand(e.left, location, store, state)) {
      const rhs = printExpression(e.right, 0, exprPrintOpts(state));
      if (e.op === 'add' && e.right?.kind === 'const' && e.right.value === 1n) {
        if (location.kind === 'deref') { text = `${location.text} += 1;`; form = 'add-assignment'; }
        else { text = `${location.text}++;`; form = 'post-increment'; }
      } else if (e.op === 'sub' && e.right?.kind === 'const' && e.right.value === 1n) {
        if (location.kind === 'deref') { text = `${location.text} -= 1;`; form = 'sub-assignment'; }
        else { text = `${location.text}--;`; form = 'post-decrement'; }
      }
      else { text = `${location.text} ${{add:'+=',sub:'-=',mul:'*='}[e.op]} ${rhs};`; form = `${e.op}-assignment`; }
      rendered = compoundStoreHistory(store, value, e, location, form, state);
    }
    if (initialStore?.instruction === store) {
      const current = rendered;
      const expanded = form === 'assignment' && initialStore.spelling.text !== text
        ? initialStoreExpansion(initialStore, store, value, e, location, state) : [];
      rendered = { records:Object.freeze([...(current?.records || []), ...initialStore.records, ...expanded]),
        isCurrent:() => (!current || current.isCurrent()) && initialStore.isCurrent() };
    }
    const storeLocation = storeNarrowTy ? { ...location, text: storeLhs } : location;
    return { text, semantic: semanticExpressionConsumer({ op: 'store', location: storeLocation, expression: e, ir: store.id }, value, store, state, false, rendered),
      source: mergeSource(line.source, e?.source, origin(store, store.dst)), storeSpelling:{ form, valueId:value?.id ?? null } };
  }
  const ret = insts.find((i) => i.op === 'ret');
  if (ret && /^return\b/.test(String(line.text || ''))) {
    const rv = returnValueAt(ret, state, initialStatement?.instruction === ret ? initialStatement.selectedReturnValue : null);
    if (rv) { const e = expressionFor(rv, state); return { text: `return ${printExpression(e, 0, exprPrintOpts(state))};`, semantic: semanticExpressionConsumer({ op: 'return', expression: e, ir: ret.id }, rv, ret, state, false,
      initialStatement?.instruction === ret ? initialStatement : null), source: mergeSource(line.source, e?.source, origin(ret, rv)) }; }
  }
  return null;
}

function provenVirtualSlotForCall(instruction, state) {
  if (instruction?.op !== 'call') return null;
  const temporaryId = instruction.extra?.attributes?.machineControlEffect?.target?.temporaryId;
  const compatibilityCall = typeof temporaryId === 'string' && /(?:^|:)read-[a-z][0-9]+:/i.test(temporaryId);
  const receiverArg = instruction.args?.[compatibilityCall ? 0 : 1];
  const receiver = valueOf(receiverArg) ?? receiverArg ?? null;
  const slot = currentCppVirtualSlot(state.opts, state.ir, instruction, receiver);
  return slot?.virtualSlotKnown === true && Number.isSafeInteger(slot.slotIndex) && slot.slotIndex >= 0
    ? slot : null;
}

function explicitProvenCppFieldOffsets(text, state) {
  // Same route split as memoryLocation: only the provenance-recording product
  // route re-spells a binary-grounded receiver offset as `field_0x..`; the
  // retention route keeps the seed's `field_XX` spelling.
  if (state.opts?.renderProvenance !== true) return text;
  if (typeof text !== 'string' || !text.includes('this->field_')) return text;
  const receiver = currentCppReceiver(state.opts, state.ir);
  const receiverValue = receiver && state.ir.values?.find?.((value) => String(value?.id) === String(receiver.canonicalValueId));
  if (!receiverValue) return text;
  const source = state.opts?.cxxEvidence?.members;
  const members = Array.isArray(source) ? source : source instanceof Map ? [...source.values()] : [];
  const offsets = new Set();
  for (const member of members) {
    let offset;
    try { offset = BigInt(member?.offsetBytes); } catch { continue; }
    if (currentCppMember(state.opts, state.ir, receiverValue, offset)?.accessProven === true) {
      offsets.add(offset.toString());
    }
  }
  if (!offsets.size) return text;
  return text.replace(/\bthis->field_([0-9A-F]+)\b/g, (spelling, digits) => {
    let offset;
    try { offset = BigInt('0x' + digits); } catch { return spelling; }
    return offsets.has(offset.toString()) ? `this->field_0x${offset.toString(16).toUpperCase()}` : spelling;
  });
}

function beginConditionalRegionCopy(result, state) {
  const proofRequested = state.opts?.phase8PrepareProof === true
    || state.opts?.phase8PrepareRegionProof === true
    || resolveDecompilerProfile(state.opts?.profile).name !== 'fast';
  if (!proofRequested) return null;
  try {
    const original = readSemanticConditionalRegions(result);
    if (original?.completeness !== 'complete' || result.ir !== state.ir) return null;
    const requested = state.opts?.phase8RegionCarrierBudget;
    const cap = (value, maximum) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : maximum;
    const limits = { regions:cap(requested?.maxRegions, 256), nodes:cap(requested?.maxNodes, 10000),
      references:cap(requested?.maxReferences, 40000), edges:cap(requested?.maxEdges, PROJECTION_LIMITS.edges) };
    if (original.regions.length > limits.regions || result.lines.length > limits.nodes || !limits.edges) return null;
    return { original, limits, copies:new Map(), failed:false };
  } catch { return null; }
}

function finishConditionalRegionCopy(copy, result, program, state) {
  if (!copy || copy.failed) return;
  try {
    let remaining = copy.limits.references;
    const copied = original => {
      if (--remaining < 0) throw new Error('conditional-region-copy-budget');
      if (!copy.copies.has(original)) throw new Error('conditional-region-copy-missing');
      return copy.copies.get(original);
    };
    const regions = copy.original.regions.map(original => Object.freeze({
      original, record:original.record,
      header:copied(original.header), separator:original.separator === null ? null : copied(original.separator),
      close:copied(original.close), nodes:Object.freeze(original.nodes.map(copied)),
      arms:Object.freeze(original.arms.map(arm => Object.freeze({
        original:arm, role:arm.role, nodes:Object.freeze(arm.nodes.map(copied)),
      }))),
    }));
    // One observation covers the complete ordered body and every mutable node
    // field, including source and semantic descriptors. Nested regions reuse
    // the actual producer's copy map; no text/row matching can issue a carrier.
    const output = captureConsumerIrData([program], state);
    if (output.metrics.edges > copy.limits.edges) return;
    const history = Object.freeze({ version:1, scope:'original-to-copied-conditional-regions',
      completeness:'complete', transformAuthorization:false, conditionValidation:'required',
      regions:Object.freeze(regions) });
    const isCurrent = () => !state.opts?.shouldAbort?.()
      && readSemanticConditionalRegions(result) === copy.original && output.matches();
    if (isCurrent()) copiedConditionalRegions.set(program, Object.freeze({ ir:state.ir, history, isCurrent }));
  } catch { /* Incomplete/cancelled observations cannot issue a copied carrier. */ }
}

function cAstFromLines(result, state) {
  const body = [];
  const regionCopy = beginConditionalRegionCopy(result, state);
  const initialControls = readSemanticControlRenderHistory(result);
  if (initialControls) {
    state.rewriteProof.push(...initialControls.records);
    for (const reason of initialControls.reasons) consumerObservationBudget(state).reasons.add(reason);
  } else if (result.semanticControlRenderHistory) consumerObservationBudget(state).reasons.add('initial-control-history-unavailable');
  const initialStatements = readSemanticStatementRenderHistory(result);
  if (initialStatements) {
    state.rewriteProof.push(...initialStatements.records);
    for (const reason of initialStatements.reasons) consumerObservationBudget(state).reasons.add(reason);
  } else if (result.semanticStatementRenderHistory) consumerObservationBudget(state).reasons.add('initial-statement-history-unavailable');
  const initialStores = readSemanticStoreRenderHistory(result);
  if (initialStores) {
    state.rewriteProof.push(...initialStores.records);
    for (const reason of initialStores.reasons) consumerObservationBudget(state).reasons.add(reason);
  } else if (result.semanticStoreRenderHistory) consumerObservationBudget(state).reasons.add('initial-store-history-unavailable');
  const switchHistory = readSwitchRenderHistory(result);
  if (switchHistory) {
    state.rewriteProof.push(...switchHistory.records);
    for (const reason of switchHistory.reasons) consumerObservationBudget(state).reasons.add(reason);
  } else if (result.switchRenderHistory) consumerObservationBudget(state).reasons.add('switch-history-unavailable');
  for (const line of result.lines || []) {
    const initialStore = initialStores && readSemanticStoreLineHistory(line, state.ir);
    const initialStatement = initialStatements && readSemanticStatementLineHistory(line, state.ir);
    const initialControl = initialControls && readSemanticControlLineHistory(line, state.ir);
    const known = knownStatementForLine(line, state, body.length, initialStore, initialStatement);
    const carried = line.source || { address: line.addr, row: line.row };
    const source = known?.source || sourceOf({
      ...carried,
      evidence: [...(carried.evidence || []), ...(line.note ? [{ reason: line.note }] : [])],
    });
    let semantic = known?.semantic || null;
    const switched = switchHistory && readSwitchLineHistory(line, state.ir);
    if (switched && !known) semantic = { op:'switch-render', expression:null, ir:null };
    const node = { kind: line.kind || 'raw', indent: line.indent || 0, text: known?.text ?? line.text ?? '', source, semantic, ...(typeof line.block === 'number' ? { block: line.block } : {}) };
    const originalText = node.text;
    node.text = explicitProvenCppFieldOffsets(node.text, state);
    const initial = initialStatement || initialControl;
    const virtualSlot = initialStatement?.instruction
      ? provenVirtualSlotForCall(initialStatement.instruction, state)
      : null;
    if (virtualSlot && node.text.trim() && !/\bvirtual_slot_[0-9]+\b/.test(node.text)) {
      node.text = `${node.text} /* virtual_slot_${virtualSlot.slotIndex} */`;
    }
    if (initial && !known && !switched) {
      // This exact line was emitted by the earlier CALL/RET producer. A null
      // expression is intentional: do not manufacture a scalar AST for it.
      const instruction = initial.instruction;
      semantic = node.semantic = { op:initialControl ? 'control-render' : `${instruction.op}-render`, expression:null, ir:instruction?.id ?? null };
      const selected = compatOperationSelection(null, state, instruction ? [instruction] : [], false);
      const operations = recordCompatOperationSelection(null, null, selected, state);
      state.rewriteProof.push(...operations);
      const records = Object.freeze([...initial.records, ...operations]);
      const budget = consumerObservationBudget(state);
      try {
        const output = captureConsumerIrData([node], state);
        budget.edges -= output.metrics.edges;
        const rendered = { isCurrent:() => initial.isCurrent() && output.matches() };
        bindObservedExpressionConsumer(semantic, null, instruction, state, records, rendered);
        if (initialControl) {
          const consumer = readExpressionHistoryConsumer(semantic, state.ir);
          if (consumer) {
            // The consumer already observed this exact descriptor, records and
            // canonical inputs. Reuse that observation instead of traversing
            // and charging the same graph again for the owned text handoff.
            const inputsCurrent = expressionHistoryInputs.get(consumer);
            if (!inputsCurrent) throw new Error('initial-control-consumer-inputs-unavailable');
            // Only the actual Phase8 condition replacement may refresh its
            // output-node observation. This retained check never forgets the
            // original emitter, canonical inputs or semantic descriptor.
            initialControlConsumers.set(consumer, Object.freeze({
              instruction, line, node,
              conditionInverted:initial.selection?.invert === true,
              isCurrent:() => initial.isCurrent() && inputsCurrent(),
            }));
          }
        }
      } catch { budget.edges = 0; budget.reasons.add('initial-statement-consumer-unavailable'); }
    }
    bindStoreSpelling(node, known, state);
    if (switched && !known) {
      const budget = consumerObservationBudget(state);
      try {
        if (budget.consumers <= 0 || budget.edges <= 0) throw new Error('switch-consumer-budget');
        budget.consumers--;
        const observation = captureConsumerIrData([node], state);
        budget.edges -= observation.metrics.edges;
        if (budget.edges < 0) throw new Error('switch-consumer-budget');
        expressionHistoryConsumers.set(semantic, Object.freeze({ ...switched,
          expression:null, op:semantic.op, instructionId:null, location:undefined,
          isCurrent:() => switched.isCurrent() && observation.matches(),
        }));
      } catch { budget.edges = 0; budget.reasons.add('switch-consumer-unavailable'); }
    }
    if (initialStatement?.resultBinding && initialStatement.instruction?.op === 'call') {
      const consumer = readExpressionHistoryConsumer(node.semantic, state.ir), binding = initialStatement.resultBinding;
      const budget = consumerObservationBudget(state);
      try {
        const expectedOriginal = `${binding.name} = ${binding.callText}`;
        const lhsPrefix = `${binding.name} = `;
        const matchesAnnotated = originalText === expectedOriginal && node.text.startsWith(lhsPrefix);
        if (!consumer || budget.edges <= 0 || (node.text !== expectedOriginal && !matchesAnnotated)) {
          throw new Error('call-result-spelling-unavailable');
        }
        const effectiveCallText = node.text === expectedOriginal
          ? binding.callText
          : node.text.slice(lhsPrefix.length);
        const observation = captureConsumerIrData([node], state);
        budget.edges -= observation.metrics.edges;
        if (budget.edges < 0) throw new Error('call-result-spelling-budget');
        callResultSpellingProducers.set(node, Object.freeze({ ir:state.ir, consumer, observation, ...binding, callText: effectiveCallText }));
      } catch { budget.reasons.add('call-result-spelling-unavailable'); }
    }
    body.push(node);
    if (regionCopy && !regionCopy.failed) {
      if (regionCopy.copies.has(line) || regionCopy.copies.size >= regionCopy.limits.nodes) regionCopy.failed = true;
      else regionCopy.copies.set(line, node);
    }
  }
  const program = { kind: 'CProgram', body, source: mergeSource(...body.map((x) => x.source)) };
  finishConditionalRegionCopy(regionCopy, result, program, state);
  if (state.projectionIrObserver) projectionDataObservers.set(program, state.projectionIrObserver);
  return program;
}

function validatedRewriteAll(state, budget) {
  const validation = createValidationBatch();
  let out = state;
  validation.run(() => { out = rewriteAll(state, budget); });
  if (validation.settle() > 0) consumerObservationBudget(state).reasons.add('semantic-rewrite-validation-stale');
  return out;
}

function validatedSemanticFacts(state, result) {
  const validation = createValidationBatch();
  let facts = null;
  validation.run(() => { facts = semanticFacts(state, result); });
  if (validation.settle() > 0) consumerObservationBudget(state).reasons.add('semantic-facts-validation-stale');
  return facts;
}

function validatedSemanticAstOf(state, facts) {
  const validation = createValidationBatch();
  let ast = null;
  validation.run(() => { ast = semanticAstOf(state, facts); });
  if (validation.settle() > 0) ast = semanticAstOf(state, facts);
  return ast;
}

function validatedCAstFromLines(result, state) {
  // C-AST construction binds many output nodes to the same producer
  // histories. Those histories are read-only during this synchronous section,
  // so reuse exact validation answers here and recheck every reused answer
  // before returning. This helper is used by both the optional pass and the
  // mandatory fallback: FAST commonly exhausts the optional pass budget before
  // C-AST construction, and leaving the fallback unbatched kept the tail cost.
  const validation = createValidationBatch();
  let cAst = null;
  validation.run(() => { cAst = cAstFromLines(result, state); });
  if (validation.settle() > 0) consumerObservationBudget(state).reasons.add('c-ast-validation-stale');
  return cAst;
}

function semanticAstOf(state, facts) {
  return {
    kind: 'SemanticFunction',
    values: [...state.expressions.entries()].map(([valueId, expression]) => ({ kind: 'SemanticValue', valueId, expression, type: state.types?.values?.get?.(valueId) || null, source: expression.source })),
    stores: facts.stores.map((s) => ({ kind: 'SemanticStore', ...s })),
    calls: facts.calls.map((c) => ({ kind: 'SemanticCall', ...c })),
    conditions: facts.conditions.map((c) => {
      const condition = { kind:'SemanticCondition', ...c };
      const binding = readExpressionHistoryConsumer(c, state.ir);
      if (binding) expressionHistoryConsumers.set(condition, binding);
      return condition;
    }),
    inputs: facts.inputs,
    outputs: facts.outputs,
  };
}

function metricsOf(result, state, printed) {
  const text = printed.text;
  const exprMetrics = [...state.expressions.values()].map(expressionReadability);
  return {
    rawAssemblyFallbacks: (text.match(/__asm\(/g) || []).length,
    gotos: (text.match(/\bgoto\b/g) || []).length,
    temporaries: (text.match(/\b(?:v|tmp|call_)\d+\b/g) || []).length,
    redundantCasts: exprMetrics.reduce((a, x) => a + x.casts, 0),
    rewrittenExpressions: state.rewriteStats?.applications || 0,
    rewriteBudgetExceeded: !!state.rewriteStats?.budgetExceeded,
    structured: result.coverage?.mode === 'structured',
    sourceMappedNodes: printed.mapping.length,
    passElapsedMs: state.passElapsedMs || 0,
  };
}

/**
 * The weakest completeness any stage of the pipeline reached.
 *
 * `complete` here means every stage ran to its own fixed point. `partial` means
 * at least one stage stopped early — the output is still valid, but it is not
 * the canonical output for this input and must not be compared as if it were.
 */
function pipelineCompleteness(state) {
  if (state.degraded) return 'partial';
  if (state.rewriteStats?.budgetExceeded) return 'partial';
  if (state.passDeadlineExceeded) return 'partial';
  const ledger = state.phase8;
  if (ledger && (!ledger.published || ledger.completeness !== 'complete')) return 'partial';
  return 'complete';
}

const representationStages = new WeakMap();

// The wrapper reuses this already-executed interactive stage after recovery.
// It is not serialized as public result metadata or recomputed for rendering.
export function readRepresentationStage(result) {
  const entry = representationStages.get(result);
  return entry?.ir === result?.ir ? entry.stage : null;
}

export function enhanceSemanticDecompilation(result, model, rawOpts = {}) {
  if (!result?.semantic || !result.ir) return result;
  const opts = applyDecompilerProfile(rawOpts);
  let orderedMaterializations;
  let localDeclarations;
  {
    const initValidation = createValidationBatch();
    initValidation.run(() => {
      orderedMaterializations = readSemanticOrderedMaterializations(result, result.ir) || new Map();
      localDeclarations = new Map((result.lines || []).map(node => readSemanticLocalDeclaration(node, result.ir))
        .filter(Boolean).map(owner => [owner.key, owner]));
    });
    if (initValidation.settle() > 0) {
      orderedMaterializations = readSemanticOrderedMaterializations(result, result.ir) || new Map();
      localDeclarations = new Map((result.lines || []).map(node => readSemanticLocalDeclaration(node, result.ir))
        .filter(Boolean).map(owner => [owner.key, owner]));
    }
  }
  const preservePhase8Unknown = opts.phase8Optimize === true || result?.ctx?.phase8Optimize === true;
  const inductionNames = new Map();
  if (result?.ctx?.emittedInductionNames instanceof Map) {
    for (const [id, name] of result.ctx.emittedInductionNames) {
      if (id != null && name) inductionNames.set(id, name);
    }
  } else if (Array.isArray(result?.ctx?.inductions)) {
    const lineTexts = (result.lines || []).map((l) => String(l?.text || ''));
    for (const iv of result.ctx.inductions) {
      if (iv?.value?.id != null && iv?.name) {
        const esc = iv.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const forRe = new RegExp(`^for\\s*\\([^;]*\\b${esc}\\s*=`);
        if (lineTexts.some((t) => forRe.test(t.trim()))) {
          inductionNames.set(iv.value.id, iv.name);
        }
      }
    }
  }
  const state = {
    ir: result.ir, model, opts, types: result.types || null,
    preservePhase8Unknown,
    inductionNames,
    phiNames: readSemanticPhiNames(result, result.ir),
    opaquePhiDisposition: readUnresolvedPhiDisposition(result, result.ir),
    orderedMaterializations,
    localDeclarations,
    declPointerVarNames: extractDeclaredPointerVarNames(result.lines),
    proofOnlyRewrites:opts.phase8ProofOnlyRewrites === true,
    expressionMemo: new Map(), expressionActive: new Set(),
    warnings: [],
    renderedGlobalLedger: createRenderedGlobalLedger(),
    reservedGlobalNames: (() => {
      const reserved = new Set();
      const sigText = String(result?.signature || (result?.lines || []).find((l) => l?.kind === 'sig')?.text || '');
      const fnM = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(sigText);
      if (fnM) reserved.add(fnM[1]);
      const openP = sigText.indexOf('(');
      const closeP = sigText.lastIndexOf(')');
      if (openP >= 0 && closeP > openP) {
        for (const part of sigText.slice(openP + 1, closeP).split(',')) {
          const pm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*$/.exec(part.trim());
          if (pm && pm[1] !== 'void') reserved.add(pm[1]);
        }
      }
      for (const decl of localDeclarations?.values?.() || []) {
        if (decl?.name) reserved.add(decl.name);
      }
      return reserved;
    })(),
    forceUnnamedGlobals: rawOpts._forceUnnamedGlobals instanceof Set ? rawOpts._forceUnnamedGlobals : null,
    forceUnnamedValueGlobals: rawOpts._forceUnnamedValueGlobals instanceof Set ? rawOpts._forceUnnamedValueGlobals : null,
    mixedWidthNamedGlobals: rawOpts._mixedWidthNamedGlobals instanceof Map
      ? rawOpts._mixedWidthNamedGlobals
      : new Map(
        (result?.ctx?.renderedGlobals || [])
          .filter((g) => g?.mixedSize && g?.name && !/^global_[0-9A-F]+$/.test(g.name))
          .map((g) => [g.name, mixedWidthStorageBytes(g.maxSize)]),
      ),
  };
  // PR #10074 (tests/phase8/provenance/address-load-selection-history.test.mjs
  // "a symbol callback inside the selected store operand cannot bind changed
  // input views"): the named-global conflict re-render below starts a fresh
  // state on the same IR. When the first pass saw an observed input change
  // under a symbol/type callback (a stale/unavailable observation), that
  // mutation has already happened, so the re-render's fresh snapshots would
  // certify the perturbed graph as `producer-bound`. Inherit the first pass's
  // incompleteness and, for perturbation reasons, bind no new histories.
  const priorBindingReasons = rawOpts._priorExpressionBindingReasons;
  if (Array.isArray(priorBindingReasons) && priorBindingReasons.length) {
    const budget = consumerObservationBudget(state);
    for (const reason of priorBindingReasons) budget.reasons.add(reason);
    if (priorBindingReasons.some((reason) => /-(?:unavailable|stale)$/.test(String(reason)))) {
      budget.consumers = 0;
      budget.edges = 0;
    }
  }
  // Phase 8 runs as its own stage with its own declared budget, before the
  // representation passes. It observes canonical semantic facts and publishes a
  // frozen ledger or publishes nothing; it never mutates `state` beyond
  // attaching that ledger. Keeping it out of the PassManager deadline is not a
  // detail: sharing the rewrite allowance measurably changed the rewrite fixed
  // point on budget-saturated functions, which would make a no-op stage a
  // quality regression (P8-1 substrate contract).
  // Optimizer stages are opt-in. The interactive path publishes canonical facts
  // only; a caller that wants constants, ranges and the rest asks for them and
  // gets a budget sized for the work rather than an interactive allowance that
  // would make publication depend on how fast the machine is that day.
  const phase8Optimize = opts.phase8Optimize === true;
  const phase8Budget = {
    stages: phase8Optimize ? PHASE8_ALL_STAGES : PHASE8_INTERACTIVE_STAGES,
    ...(opts.phase8TimeBudgetMs != null ? { timeBudgetMs: Number(opts.phase8TimeBudgetMs) } : {}),
    ...(opts.phase8WorkBudget != null ? { maxWorkItems: opts.phase8WorkBudget } : {}),
    shouldAbort: opts.shouldAbort,
  };
  const phase8 = runPhase8Stage(
    { ir: state.ir, types: state.types, opts },
    phase8Budget,
  );
  state.phase8 = phase8.ledger;
  state.phase8Timings = phase8.timings;
  state.phase8ElapsedMs = phase8.elapsedMs;

  const manager = new PassManager([
    { name: 'high-variable-recovery', shallowStateOnly: true, run(s) { s.highVariables = recoverHighVariables(s.ir, s.types, opts); return s; } },
    { name: 'prototype-recovery', shallowStateOnly: true, run(s) { s.prototype = recoverFunctionPrototype(s.ir, s.types, opts); return s; } },
    { name: 'aggregate-layout-recovery', shallowStateOnly: true, run(s) { s.aggregateLayouts = recoverAggregateLayouts(s.ir, s.types, opts); return s; } },
    { name: 'canonical-expression-build', run:buildCanonicalExpressions },
    { name: 'semantic-rewrite', run: validatedRewriteAll },
    { name: 'semantic-facts', readOnlyKeys: ['rewriteStats'], run(s) { s.facts = validatedSemanticFacts(s, result); return s; } },
    { name: 'typed-semantic-ast', shallowStateOnly: true, run(s) { s.semanticAst = validatedSemanticAstOf(s, s.facts); return s; } },
    { name: 'c-ast', readOnlyKeys: ['facts', 'semanticAst', 'rewriteStats'], run(s) { s.cAst = validatedCAstFromLines(result, s); return s; } },
    { name: 'pretty-print', shallowStateOnly: true, run(s) { s.printed = printProgram(s.cAst, { columnWidth: opts.columnWidth || opts.prettyColumnWidth || 88 }); return s; } },
  ], {
    timeBudgetMs: Number(opts.decompilerTimeBudgetMs ?? opts.transformSafetyCeilingMs ?? 250),
    deadline: opts.transformDeadline,
    deadlineReason: opts.transformDeadlineReason,
    clock: opts.transformClock,
    nodeBudget: Number(opts.decompilerNodeBudget ?? 12000),
    maxIterations: Number(opts.decompilerIterationCap ?? 16),
    readOnlyKeys: [
      'highVariables',
      'prototype',
      'aggregateLayouts',
      'orderedMaterializations',
      'localDeclarations',
      'declPointerVarNames',
      'phase8',
      'phase8Timings',
      'passMetrics',
    ],
    readOnlyRoots: (() => {
      const roots = new Set([state.ir, state.model, state.types, state.opts].filter(Boolean));
      const ir = state.ir;
      if (ir && typeof ir === 'object') {
        for (const k of ['blocks', 'values', 'instructions', 'args', 'locations', 'byRow', 'stackSlots', 'loops', 'defUse', 'compat']) {
          if (ir[k] && typeof ir[k] === 'object') roots.add(ir[k]);
        }
        if (Array.isArray(ir.blocks)) for (const b of ir.blocks) if (b && typeof b === 'object') roots.add(b);
        if (Array.isArray(ir.values)) for (const v of ir.values) if (v && typeof v === 'object') roots.add(v);
        if (Array.isArray(ir.instructions)) for (const inst of ir.instructions) if (inst && typeof inst === 'object') roots.add(inst);
      }
      if (state.model && typeof state.model === 'object') {
        for (const k of ['calls', 'blocks', 'instructions', 'rows']) {
          if (state.model[k] && typeof state.model[k] === 'object') roots.add(state.model[k]);
        }
      }
      if (state.types && typeof state.types === 'object') {
        for (const k of ['values', 'locations', 'params', 'returns']) {
          if (state.types[k] && typeof state.types[k] === 'object') roots.add(state.types[k]);
        }
      }
      return roots;
    })(),
  });
  const advanced = manager.run(state);
  // Budgets are a degradation boundary, not a validity boundary. If a large function
  // exhausts the optional pass budget, finish the mandatory representation layers
  // once without additional fixed-point work so callers always receive a coherent AST.
  if (!advanced.expressions) {
    const expressions = new Map();
    const idByText = new Map((advanced.ir?.values || []).filter((v) => v?.id != null).map((v) => [String(v.id), v.id]));
    for (const [key, value] of advanced.expressionMemo.entries()) {
      const text = String(key);
      if (!text.endsWith(':v')) continue;
      const rawId = text.slice(0, -2);
      const parsed = rawId !== '' ? Number(rawId) : Number.NaN;
      const valueId = idByText.has(rawId) ? idByText.get(rawId) : (Number.isFinite(parsed) && String(parsed) === rawId ? parsed : rawId);
      expressions.set(valueId, value);
    }
    advanced.expressions = expressions;
  }
  advanced.rewriteProof ||= [];
  advanced.rewriteStats ||= { iterations: 0, applications: 0, budgetExceeded: true, elapsedMs: 0, byRule: {} };
  advanced.highVariables ||= recoverHighVariables(advanced.ir, advanced.types, opts);
  advanced.prototype ||= recoverFunctionPrototype(advanced.ir, advanced.types, opts);
  advanced.aggregateLayouts ||= recoverAggregateLayouts(advanced.ir, advanced.types, opts);
  advanced.facts ||= validatedSemanticFacts(advanced, result);
  advanced.semanticAst ||= validatedSemanticAstOf(advanced, advanced.facts);
  advanced.cAst ||= validatedCAstFromLines(result, advanced);
  advanced.printed ||= printProgram(advanced.cAst, { columnWidth: opts.columnWidth || opts.prettyColumnWidth || 88 });
  const explanation = explainSemanticFacts(advanced.facts, result.summary);
  // Collect ONLY global values & addresses that actually survive in the final
  // emitted `advanced.cAst.body` (never speculative `buildValueRaw` nodes).
  const emittedLedger = createRenderedGlobalLedger();
  const keptLineText = [];
  const walkLocation = (loc, seen) => {
    if (!loc || typeof loc !== 'object' || seen.has(loc)) return;
    seen.add(loc);
    if (loc.kind === 'global' && loc.name && loc.address != null) {
      recordRenderedGlobalValue(emittedLedger, loc.name, loc.address, loc.size || 0);
    }
    if (loc.base) walkExpr(loc.base, seen);
    if (loc.index) walkExpr(loc.index, seen);
    if (loc.expression) walkExpr(loc.expression, seen);
  };
  const walkExpr = (node, seen) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (node.kind === 'var' && node.globalAddressName && node.address != null) {
      if (node.isFunctionAddress) recordRenderedFunctionAddress(emittedLedger, node.globalAddressName, node.address);
      else recordRenderedGlobalAddress(emittedLedger, node.globalAddressName, node.address);
    } else if (node.kind === 'load' && node.location) {
      walkLocation(node.location, seen);
    }
    for (const child of children(node)) walkExpr(child, seen);
  };
  for (const bodyNode of advanced.cAst?.body || []) {
    const op = bodyNode?.semantic?.op;
    if (op === 'store' || op === 'return' || op === 'elided-return-spill') {
      const seen = new WeakSet();
      if (bodyNode.semantic.location) walkLocation(bodyNode.semantic.location, seen);
      if (bodyNode.semantic.expression) walkExpr(bodyNode.semantic.expression, seen);
    } else if (bodyNode?.kind === 'stmt' || bodyNode?.kind === 'ctrl') {
      const t = String(bodyNode?.text || '');
      if (t) keptLineText.push(t);
    }
  }
  const keptIdents = keptLineText.length
    ? new Set(keptLineText.join('\n').match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [])
    : new Set();
  for (const e of result?.ctx?.renderedGlobals || []) {
    if (!e?.name || !keptIdents.has(e.name)) continue;
    if (e.address == null) continue;
    if (rawOpts._forceUnnamedGlobals instanceof Set && rawOpts._forceUnnamedGlobals.has(e.address)) continue;
    if (rawOpts._forceUnnamedValueGlobals instanceof Set && rawOpts._forceUnnamedValueGlobals.has(e.address)) continue;
    if (e.mixedSize) {
      const maxSz = mixedWidthStorageBytes(e.maxSize);
      recordRenderedGlobalValue(emittedLedger, e.name, e.address, maxSz > 1 ? 1 : maxSz);
      recordRenderedGlobalValue(emittedLedger, e.name, e.address, maxSz);
    } else {
      recordRenderedGlobalValue(emittedLedger, e.name, e.address, e.size || 0);
    }
  }
  for (const e of result?.ctx?.renderedGlobalAddresses || []) {
    if (!e?.name || !keptIdents.has(e.name)) continue;
    if (e.address == null) continue;
    if (rawOpts._forceUnnamedGlobals instanceof Set && rawOpts._forceUnnamedGlobals.has(e.address)) continue;
    recordRenderedGlobalAddress(emittedLedger, e.name, e.address);
  }
  for (const e of result?.ctx?.renderedFunctionAddresses || []) {
    if (!e?.name || !keptIdents.has(e.name)) continue;
    if (e.address == null) continue;
    if (rawOpts._forceUnnamedGlobals instanceof Set && rawOpts._forceUnnamedGlobals.has(e.address)) continue;
    recordRenderedFunctionAddress(emittedLedger, e.name, e.address);
  }
  if (!(rawOpts._forceUnnamedGlobals instanceof Set) && !(rawOpts._forceUnnamedValueGlobals instanceof Set) && !(rawOpts._mixedWidthNamedGlobals instanceof Map)) {
    const forceUnnamedBoth = new Set(emittedLedger.conflictAddresses || []);
    const forceUnnamedValues = new Set();
    const mixedNamed = new Map();
    for (const [gName, entry] of emittedLedger.values) {
      if (entry?.conflict && entry.addresses) {
        for (const a of entry.addresses) forceUnnamedBoth.add(a);
      } else if (!/^global_[0-9A-F]+$/.test(gName) && entry?.sizes?.size > 1) {
        const maxSz = Math.max(...entry.sizes);
        mixedNamed.set(gName, mixedWidthStorageBytes(maxSz));
      }
    }
    for (const [gName, addr] of emittedLedger.addresses) {
      const valEntry = emittedLedger.values.get(gName);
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
        forceUnnamedValues.add(addr);
        mixedNamed.delete(gName);
      }
    }
    let needsMixedRerender = false;
    for (const [gName, sz] of mixedNamed) {
      if (state.mixedWidthNamedGlobals.get(gName) !== sz) { needsMixedRerender = true; break; }
    }
    if (forceUnnamedBoth.size || forceUnnamedValues.size || needsMixedRerender) {
      const priorReasons = [...(advanced.expressionBindingBudget?.reasons ?? [])];
      return enhanceSemanticDecompilation(result, model, {
        ...rawOpts,
        ...(priorReasons.length ? { _priorExpressionBindingReasons: priorReasons } : {}),
        ...(forceUnnamedBoth.size ? { _forceUnnamedGlobals: forceUnnamedBoth } : {}),
        ...(forceUnnamedValues.size ? { _forceUnnamedValueGlobals: forceUnnamedValues } : {}),
        ...(mixedNamed.size ? { _mixedWidthNamedGlobals: mixedNamed } : {}),
      });
    }
  }
  const lines = advanced.cAst.body.map((n) => ({ kind: n.kind, indent: n.indent, text: n.text, row: n.source.rows[0] ?? null, addr: n.source.addresses[0] ?? null, note: null, source: n.source, ...(typeof n.block === 'number' ? { block: n.block } : {}) }));
  const enhanced = {
    ...result,
    lines,
    pseudocode: advanced.printed.text,
    semanticAst: advanced.semanticAst,
    cAst: advanced.cAst,
    semanticFacts: advanced.facts,
    // A selected-away operation may have no surviving AST source. Retain its
    // observed origins on the actual consumer's output span, not on every line
    // sharing an input. Keep the expression/load identity and sources intact.
    sourceMap: consumerSourceMap(advanced),
    highVariables: advanced.highVariables,
    prototype: advanced.prototype,
    aggregateLayouts: advanced.aggregateLayouts,
    rewriteProof: [...new Set(advanced.rewriteProof)],
    expressionHistoryBinding:Object.freeze({
      scope:'producer-consumer-observations',
      completeness:advanced.expressionBindingBudget?.reasons.size ? 'incomplete' : 'complete',
      reasons:Object.freeze([...(advanced.expressionBindingBudget?.reasons ?? [])]),
    }),
    rewriteStats: advanced.rewriteStats,
    passMetrics: advanced.passMetrics,
    // Phase 8's frozen ledger. It is published or withheld as a whole; a missing
    // ledger is an explicit unknown, never an implied "nothing to optimize".
    phase8: advanced.phase8 ?? null,
    summary: explanation.summary,
    importantInputs: explanation.importantInputs,
    importantOutputs: explanation.importantOutputs,
    sideEffects: explanation.sideEffects,
    conditions: explanation.conditions,
    evidence: [...(result.evidence || []), ...(advanced.facts?.evidence || [])],
    warnings: [...new Set([...(result.warnings || []), ...(advanced.warnings || []), ...(advanced.rewriteStats?.budgetExceeded ? ['Decompiler rewrite budget reached; output was conservatively degraded.'] : [])])],
    metrics: metricsOf(result, advanced, advanced.printed),
    ctx: { ...(result.ctx || {}), ...publishRenderedGlobals(emittedLedger), decompilerPipeline: {
      phases: advanced.passMetrics,
      degraded: !!advanced.degraded,
      // One completeness answer, weakest-wins across every source that can
      // truncate: the pass deadline, the rewrite budget, and Phase 8's own
      // ledger. Separate flags that disagree are how a consumer ends up
      // trusting an incomplete result.
      completeness: pipelineCompleteness(advanced),
      rewriteStats: advanced.rewriteStats,
      phase8: advanced.phase8 ?? null,
      phase8Timings: advanced.phase8Timings ?? null,
      phase8ElapsedMs: advanced.phase8ElapsedMs ?? null,
    } },
  };
  representationStages.set(enhanced, { ir:enhanced.ir, stage:phase8 });
  return enhanced;
}

export function buildExpressionForTesting(value, state) {
  const s = { expressionMemo: new Map(), expressionActive: new Set(), opts: {}, types: { values: new Map() }, highVariables: null, ...state };
  return buildValue(value, s);
}

export function reachingRegisterValueForTesting(ir, atInst, reg, optsOrIsAArch64 = undefined) {
  return reachingRegisterValue(ir, atInst, reg, optsOrIsAArch64);
}

export function directSameLocationLoadForTesting(node, location) {
  return readsSameLocation(node, location);
}
