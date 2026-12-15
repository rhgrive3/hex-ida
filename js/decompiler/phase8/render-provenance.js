import { createValidationBatch } from '../../core/identity/live-data.js';
import { sourceOf } from '../ast/nodes.js';
import { compatOperationEventCandidate } from '../pipeline-core.js';
import { renderProvenanceRecord, MAX_EXPRESSION_CONSUMER_WITNESSES } from './contract.js';
import { readLineExpressionHistory } from './projection.js';
import { readSwitchLineHistory, readSwitchRenderHistory } from '../switch.js';
import { readSemanticSuppressionHistory, readSemanticStoreLineHistory, readSemanticStoreRenderHistory,
  readSemanticStatementLineHistory, readSemanticStatementRenderHistory,
  readSemanticControlLineHistory, readSemanticControlRenderHistory } from '../semantic-core.js';
import { readProjectedStateNormalization, projectedStateNormalizationExpected } from '../../semantics/compat/semantic-ir-v2-to-v1.js';
import { readFacadeStateNormalization, readFacadePreservedStateHistory as readOriginalPreservedStateHistory, facadePreservedStateTransitionExpected,
  readFacadeLocationHistory as readOriginalLocationHistory, facadeLocationTransitionExpected,
  readFacadeTypedResultHistory as readOriginalTypedResultHistory, facadeTypedResultTransitionExpected,
  readFacadeStackEscapeHistory as readOriginalStackEscapeHistory, facadeStackEscapeTransitionExpected, FACADE_STACK_ESCAPE_EVIDENCE,
  readFacadeAbiBindingHistory as readOriginalAbiBindingHistory, facadeAbiBindingExpected } from '../../ir-core.js';
import { semanticViewStateCandidates, readSemanticViewPredecessor, readSemanticViewHistory,
  semanticViewTransitionExpected } from '../semantic-views.js';

const carried = (channel, read) => ir => readSemanticViewPredecessor(ir, channel) || read(ir);
const readFacadePreservedStateHistory = carried('preservedState', readOriginalPreservedStateHistory);
const readFacadeLocationHistory = carried('location', readOriginalLocationHistory);
const readFacadeTypedResultHistory = carried('typedResult', readOriginalTypedResultHistory);
const readFacadeStackEscapeHistory = carried('stackEscape', readOriginalStackEscapeHistory);
const readFacadeAbiBindingHistory = carried('abiBinding', readOriginalAbiBindingHistory);

const EN_COLLATOR = new Intl.Collator('en');
const PUBLIC_STATE_RULES = Object.freeze(['suppress-unused-entry-state', 'reorder-public-state-slot', 'renumber-public-state-version']);

// Both representations remain inspectable. A normalization attached to its
// actual expression consumer is still a separate witness, not a missing event.
export function renderPublicStateNormalizations(map) {
  return Object.freeze((map?.ledger || []).flatMap(renderRecordWitnesses).flatMap(record => record.kind === 'public-state-normalization'
    ? [record] : record.kind === 'normalized-state-expression' && record.publicNormalization
      ? [record.publicNormalization] : []));
}
// A group is storage for one exact producer event, not the union of its
// consumers' sources. Individual witnesses remain independently navigable.
export function renderRecordWitnesses(record) {
  return record?.kind === 'state-consumer-group' && Array.isArray(record.consumerWitnesses)
    ? record.consumerWitnesses : [record];
}
export function renderExpressionWitnesses(map) {
  return Object.freeze((map?.ledger || []).flatMap(renderRecordWitnesses).filter(record => record?.originHistory)
    .sort((left, right) => (left.sourceRecordIndex ?? Infinity) - (right.sourceRecordIndex ?? Infinity)));
}
const readPublicStateNormalization = ir => {
  const batch = semanticViewStateCandidates(ir);
  return batch ? batch.isCurrent() ? batch.normalization : null
    : readFacadeStateNormalization(ir) || readProjectedStateNormalization(ir);
};

function readRenderedHistory(line, ir) {
  return readLineExpressionHistory(line, ir) || readSwitchLineHistory(line, ir)?.records
    || readSemanticStoreLineHistory(line, ir)?.records || readSemanticStatementLineHistory(line, ir)?.records
    || readSemanticControlLineHistory(line, ir)?.records || null;
}

export const RENDER_PROVENANCE_VERSION = 1;
// The locked native nested-loop product has at least 1247 distinct expression
// events even after repeated consumers are accounted for separately. This is
// the final combined ledger, not the per-builder event/ABI-candidate budget.
export const DEFAULT_RENDER_TRANSFORM_RECORDS = 2048;

const DEFAULT_BUDGET = Object.freeze({
  maxEntities:4096,
  // Full native state histories expose 525 distinct origins on the counted
  // loop return (the older, partial history fit below 512). Retain headroom for
  // these real mappings; explicit smaller caller budgets still truncate.
  maxOriginsPerEntity:1024,
  maxTransformRecords:DEFAULT_RENDER_TRANSFORM_RECORDS,
  maxConsumerWitnesses:MAX_EXPRESSION_CONSUMER_WITNESSES,
});

const VALIDATION_ENTITY_STATES_LIMIT = 32;

const ORIGIN_KINDS = Object.freeze(['addresses', 'rows', 'ir', 'ssaDefs', 'ssaUses']);

/**
 * HEX-C4-03: some rendered lines carry no semantic claim at all — the function
 * signature, brace scaffolding, and goto labels are projections of structure,
 * not of instructions. They are classified explicitly as `structural` so the
 * hard-zero provenance-loss gate stays meaningful for lines that DO claim
 * semantics. Classification is intentionally narrow: anything outside these
 * exact shapes with no evidence fails closed as provenance loss.
 */
function structuralRole(kind, text) {
  // Semantic-local declarations are presentation scaffolding emitted from the
  // recovered local table. They have no source instruction of their own; the
  // reads and writes that make them live remain represented by sourced
  // statement entities. Treating the declaration line as a semantic claim
  // would report provenance loss for every recovered local.
  if (kind === 'sig' || kind === 'decl') return true;
  if (kind === 'ctrl') {
    const value = String(text ?? '').trim();
    return value === '{' || value === '}'
      || value === '} else {' || value === 'else {' || value === 'do {'
      || /^loc_\w+:$/.test(value);
  }
  return false;
}

function fail(code) { throw new TypeError(code); }

function nonEmptyString(value, code) {
  if (typeof value !== 'string' || value.length === 0) fail(code);
  return value;
}

function validateBudget(budget) {
  if (budget == null) return DEFAULT_BUDGET;
  if (typeof budget !== 'object' || Array.isArray(budget)) fail('phase8-render-provenance-budget-invalid');
  const resolved = { ...DEFAULT_BUDGET };
  for (const key of Object.keys(DEFAULT_BUDGET)) {
    const value = budget[key];
    if (value == null) continue;
    if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) fail('phase8-render-provenance-budget-invalid');
    if (key === 'maxConsumerWitnesses' && Number(value) > MAX_EXPRESSION_CONSUMER_WITNESSES) fail('phase8-render-provenance-budget-invalid');
    resolved[key] = Number(value);
  }
  return Object.freeze(resolved);
}

function canonicalScalar(value) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && value.length > 0) return value;
  if (value == null) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : String(value);
}

function canonicalList(values, sortNumeric) {
  const seen = new Set();
  const out = [];
  for (const value of values ?? []) {
    const canonical = canonicalScalar(value);
    if (canonical == null) continue;
    const key = String(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(canonical);
  }
  out.sort((left, right) => {
    if (sortNumeric && typeof left === 'number' && typeof right === 'number') return left - right;
    return EN_COLLATOR.compare(String(left), String(right));
  });
  return out;
}

// Entity/reverse-map identities remain JSON-safe, while the transform ledger
// retains typed address identity for audit and replay checks.
function addressAsBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

function sortLedgerAddresses(out) {
  const dedup = new Map();
  for (let i = 0; i < out.length; i += 1) {
    const value = out[i];
    const key = String(value);
    const prev = dedup.get(key);
    if (prev === undefined || (typeof value === 'bigint' && typeof prev !== 'bigint')) {
      dedup.set(key, value);
    }
  }
  const unique = [...dedup.values()];
  unique.sort((left, right) => {
    const lb = addressAsBigInt(left);
    const rb = addressAsBigInt(right);
    if (lb !== null && rb !== null) return lb < rb ? -1 : lb > rb ? 1 : 0;
    if (lb !== null) return -1;
    if (rb !== null) return 1;
    return EN_COLLATOR.compare(String(left), String(right));
  });
  return unique;
}

function canonicalLedgerAddresses(values) {
  return sortLedgerAddresses(sourceOf({ addresses:values }).addresses);
}

function canonicalOrigins(raw) {
  const typed = sourceOf(raw);
  return {
    rows: canonicalList(typed.rows, true),
    // Keep addresses typed while records/entities are being associated. The
    // transform ledger is an audit/replay boundary and sourceOf intentionally
    // rejects stringified addresses; converting BigInt here used to erase the
    // producer address on the next typed normalization. Public entity origins
    // are JSON-safe'd only in freezeOrigins below.
    // `typed` is already a fresh canonical source tuple, so avoid routing
    // addresses through sourceOf a second time merely to sort them.
    addresses: sortLedgerAddresses(typed.addresses),
    ir: canonicalList(typed.ir, false),
    ssaRefs: [
      ...canonicalList(typed.ssaDefs.map((value) => `def:${value}`), false),
      ...canonicalList(typed.ssaUses.map((value) => `use:${value}`), false),
    ].sort(EN_COLLATOR.compare),
  };
}

function originKey(kind, value) {
  return `${kind}:${String(value)}`;
}

function entityOriginEntries(origins) {
  return [
    ...origins.rows.map((value) => ['row', value]),
    ...origins.addresses.map((value) => ['addr', value]),
    ...origins.ir.map((value) => ['ir', value]),
    ...origins.ssaRefs.map((value) => ['ssa', value]),
  ];
}

function originKeySet(origins) {
  return new Set(entityOriginEntries(origins).map(([kind, value]) => originKey(kind, value)));
}

const NON_FEEDING_RECORD_KINDS = new Set([
  'display-suppression', 'public-state-normalization', 'abi-state-restoration',
  'public-location-restoration', 'typed-call-result', 'stack-escape-invalidation',
  'abi-argument-binding',
]);
const BOUND_ONLY_RECORD_KINDS = new Set(['solver-constant', 'solver-scalar', 'proved-scalar-cse']);

function recordFeedDescriptor(record) {
  // These records can never become a rendered producer, so do not normalize
  // origins that the entity association loop will never inspect or merge.
  if (NON_FEEDING_RECORD_KINDS.has(record.kind)) return Object.freeze({ mode:'never' });
  const origins = canonicalOrigins(record?.origin ?? {});
  const originKeys = originKeySet(origins);
  if (record.originHistory || BOUND_ONLY_RECORD_KINDS.has(record.kind)) {
    return Object.freeze({ mode:'bound', origins, originKeys });
  }
  return Object.freeze({ mode:'origin', origins, originKeys });
}

function recordFeedsEntity(descriptor, entityOriginKeys, bound) {
  if (descriptor.mode === 'never') return false;
  if (descriptor.mode === 'bound') return bound;
  for (const key of descriptor.originKeys) if (entityOriginKeys.has(key)) return true;
  return false;
}


function mergeOriginParts(parts) {
  if (parts.length === 1) return parts[0];
  const rows = [], addresses = [], ir = [], ssaRefs = [];
  for (const origins of parts) {
    rows.push(...origins.rows);
    addresses.push(...origins.addresses);
    ir.push(...origins.ir);
    ssaRefs.push(...origins.ssaRefs);
  }
  return {
    rows:canonicalList(rows, true),
    addresses:canonicalLedgerAddresses(addresses),
    ir:canonicalList(ir, false),
    ssaRefs:canonicalList(ssaRefs, false),
  };
}

function minHeapPush(heap, value) {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (heap[parent] <= value) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = value;
}

function minHeapPop(heap) {
  if (!heap.length) return null;
  const first = heap[0];
  const last = heap.pop();
  if (!heap.length) return first;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && heap[right] < heap[left] ? right : left;
    if (heap[child] >= last) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = last;
  return first;
}

function emptyOrigins() {
  return { rows:[], addresses:[], ir:[], ssaRefs:[] };
}

function originsTotalSize(origins) {
  return origins.rows.length + origins.addresses.length + origins.ir.length + origins.ssaRefs.length;
}

function truncateOrigins(origins, cap) {
  const truncated = emptyOrigins();
  let remaining = cap;
  for (const [kind, values] of [['rows', origins.rows], ['addresses', origins.addresses], ['ir', origins.ir], ['ssaRefs', origins.ssaRefs]]) {
    const taken = values.slice(0, Math.max(remaining, 0));
    truncated[kind] = taken;
    remaining -= taken.length;
  }
  return truncated;
}

function freezeOrigins(origins) {
  return Object.freeze({
    rows:Object.freeze(origins.rows),
    addresses:Object.freeze(canonicalList(origins.addresses, false)),
    ir:Object.freeze(origins.ir),
    ssaRefs:Object.freeze(origins.ssaRefs),
  });
}

function expressionHistoryRecord(record, cap) {
  const removal = record.renderedRemoval;
  if (removal && (removal.scope !== 'pre-transform-render' || !['remove', 'suppress'].includes(removal.operation)
      || !Number.isSafeInteger(removal.lineIndex) || removal.lineIndex < 0
      || typeof removal.kind !== 'string' || !removal.kind || removal.kind.length > 128)) {
    fail('phase8-render-removal-invalid');
  }
  const before = canonicalOrigins(record.originHistory.before);
  const after = canonicalOrigins(record.originHistory.after);
  const truncated = record.originHistory.truncated === true || originsTotalSize(before) > cap || originsTotalSize(after) > cap;
  const consumed = [...originKeySet(truncateOrigins(before, cap))];
  const produced = [...originKeySet(truncateOrigins(after, cap))];
  const producedSet = new Set(produced);
  const boundedBefore = truncateOrigins(before, cap), boundedAfter = truncateOrigins(after, cap);
  const refs = [...boundedBefore.ssaRefs, ...boundedAfter.ssaRefs];
  return renderProvenanceRecord({
    kind:'expression-rewrite',
    proof:nonEmptyString(typeof record.evidence === 'string' ? record.evidence : record.evidence?.kind,
      'phase8-expression-proof-kind-required'),
    rule:nonEmptyString(record.rule, 'phase8-expression-rule-required'),
    phase:record.phase,
    before:record.before,
    after:record.after,
    valueId:record.valueId ?? null,
    ...(removal ? { renderedRemoval:Object.freeze({ scope:removal.scope, operation:removal.operation,
      lineIndex:removal.lineIndex, kind:removal.kind }) } : {}),
    targets:consumed,
    // These origins feed a line only through an observed producer binding.
    origin:{
      rows:canonicalList([...boundedBefore.rows, ...boundedAfter.rows], true),
      addresses:canonicalLedgerAddresses([...boundedBefore.addresses, ...boundedAfter.addresses]),
      ir:canonicalList([...boundedBefore.ir, ...boundedAfter.ir], false),
      ssaDefs:canonicalList(refs.filter(ref => ref.startsWith('def:')).map(ref => ref.slice(4)), false),
      ssaUses:canonicalList(refs.filter(ref => ref.startsWith('use:')).map(ref => ref.slice(4)), false),
    },
    originHistory:Object.freeze({
      scope:'replacement-expression-source',
      consumedRefs:Object.freeze(consumed),
      producedRefs:Object.freeze(produced),
      // A truncated after-set cannot prove that an origin was removed.
      elidedRefs:Object.freeze(truncated ? [] : consumed.filter(ref => !producedSet.has(ref))),
      completeness:truncated ? 'incomplete' : 'complete',
    }),
    renderedBinding:'unresolved',
  });
}

function publicStateRecord(event, cap) {
  const values = [...new Set([event.output, ...event.beforeInputs].filter(Boolean))];
  const definitions = [...new Set([event.source, ...values.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:values.map(value => value.id), ssaUses:[] });
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || values.length > cap;
  const identity = value => Object.freeze(Object.fromEntries(Object.entries(value).map(([key, value]) => [key, canonicalScalar(value)])));
  const consumedRefs = Object.freeze(values.slice(0, cap).map(value => `ssa:def:${value.id}`));
  return { truncated, record:renderProvenanceRecord({ kind:'public-state-normalization',
    proof:'observed-public-state-normalization-not-equivalence', rule:event.kind,
    targets:consumedRefs, origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    publicStateTransition:Object.freeze({ scope:'compatibility-public-state', ordinal:event.ordinal,
      before:event.identity ? identity(event.before) : event.before.id,
      after:event.identity ? identity(event.after) : event.after.id,
      slot:event.identity ? null : event.key,
      consumedRefs, producedRefs:Object.freeze([`ssa:def:${event.output.id}`]),
      completeness:truncated ? 'incomplete' : 'complete', canonicalValuesRetained:true }),
  }) };
}

function preservedStateRecord(event, cap) {
  const values = [...new Set([event.output, event.before, event.after, ...event.beforeInputs])];
  const definitions = [...new Set([event.source, event.call, ...values.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:values.map(value => value.id), ssaUses:[] });
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || values.length > cap;
  const ref = value => `ssa:def:${value.id}`;
  const consumedRefs = Object.freeze(values.slice(0, cap).map(ref));
  return { truncated, record:renderProvenanceRecord({ kind:'abi-state-restoration', rule:'restore-abi-preserved-state',
    proof:'observed-abi-state-restoration-not-equivalence', targets:consumedRefs,
    origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    abiStateTransition:Object.freeze({ scope:'compatibility-abi-state', ordinal:event.ordinal,
      abiId:event.abiId, registerId:event.registerId, evidence:event.evidence, callRef:`ir:${event.call.id}`,
      beforeRef:ref(event.before), afterRef:ref(event.after), argumentIndex:0,
      consumedRefs, producedRefs:Object.freeze([ref(event.output)]), canonicalValuesRetained:true,
      completeness:truncated ? 'incomplete' : 'complete' }),
  }) };
}

function publicLocationRecord(event, cap) {
  const values = [...new Set([event.output, ...event.beforeInputs].filter(Boolean))];
  const definitions = [...new Set([event.source, ...event.related, ...values.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:values.map(value => value.id), ssaUses:[] });
  const refs = [...definitions.map(inst => `ir:${inst.id}`), ...values.map(value => `ssa:def:${value.id}`)];
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || refs.length > cap;
  const consumedRefs = Object.freeze(refs.slice(0, cap));
  const identity = location => Object.freeze(Object.fromEntries(Object.entries(location)
    .map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value])));
  return { truncated, record:renderProvenanceRecord({ kind:'public-location-restoration', rule:event.operation,
    proof:'observed-public-location-restoration-not-new-memory-proof', targets:consumedRefs,
    origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    publicLocationTransition:Object.freeze({ scope:'compatibility-public-location', ordinal:event.ordinal,
      before:identity(event.before), after:identity(event.after), mapKey:event.mapKey,
      mapWrite:event.mapWrite, mapBeforePresent:event.mapBeforePresent, displacedMapKey:event.mapBefore?.key ?? null,
      consumedRefs, producedRefs:Object.freeze([`ir:${event.source.id}`]), canonicalValuesRetained:true,
      completeness:truncated ? 'incomplete' : 'complete' }),
  }) };
}

function typedCallResultRecord(event, cap) {
  const definitions = [...new Set([event.source, ...event.beforeInputs.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:event.beforeInputs.map(value => value.id), ssaUses:[] });
  const refs = [...definitions.map(inst => `ir:${inst.id}`), ...event.beforeInputs.map(value => `ssa:def:${value.id}`)];
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || refs.length > cap;
  const consumedRefs = Object.freeze(refs.slice(0, cap));
  return { truncated, record:renderProvenanceRecord({ kind:'typed-call-result', rule:event.operation,
    proof:'observed-typed-call-result-not-new-abi-proof', targets:consumedRefs,
    origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    typedCallResultTransition:Object.freeze({ scope:'compatibility-typed-call-result', ordinal:event.ordinal,
      abiId:event.abiId, registerId:event.registerId, bits:event.bits, evidence:event.evidence,
      before:event.before, after:event.after, removedFields:event.removedFields,
      consumedRefs, producedRefs:Object.freeze([`ir:${event.source.id}`]), canonicalValuesRetained:true,
      newCanonicalValue:false, completeness:truncated ? 'incomplete' : 'complete' }),
  }) };
}

function stackEscapeRecord(event, cap) {
  const values = [...new Set([event.output, ...event.beforeInputs].filter(Boolean))];
  const definitions = [...new Set([event.source, event.store, event.call, ...event.related, ...values.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:values.map(value => value.id), ssaUses:[] });
  const refs = [...definitions.map(inst => `ir:${inst.id}`), ...values.map(value => `ssa:def:${value.id}`)];
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || refs.length > cap;
  const consumedRefs = Object.freeze(refs.slice(0, cap));
  return { truncated, record:renderProvenanceRecord({ kind:'stack-escape-invalidation', rule:event.operation,
    proof:'observed-stack-escape-invalidation-not-new-memory-proof', targets:consumedRefs,
    origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    stackEscapeTransition:Object.freeze({ scope:'compatibility-stack-escape', ordinal:event.ordinal,
      before:event.before, after:event.after, storeRef:`ir:${event.store.id}`, callRef:`ir:${event.call.id}`,
      argumentRef:`ssa:def:${event.input.id}`, argumentIndex:event.argumentIndex,
      stackProof:Object.freeze({ must:event.proof.must === true, may:event.proof.may === true,
        offset:event.proof.offset == null ? null : String(event.proof.offset), via:event.proof.via ?? null }),
      consumedRefs, producedRefs:Object.freeze([`ir:${event.source.id}`]), canonicalValuesRetained:true,
      canonicalMemoryUnchanged:true, completeness:truncated ? 'incomplete' : 'complete' }),
  }) };
}

function abiBindingRecord(event, cap) {
  const values = event.beforeInputs, definitions = [...new Set([event.source, ...values.map(value => value.def)].filter(Boolean))];
  const full = canonicalOrigins({ addresses:definitions.map(inst => inst.address), rows:definitions.map(inst => inst.row),
    ir:definitions.map(inst => inst.id), ssaDefs:values.map(value => value.id), ssaUses:[] });
  const refs = [...definitions.map(inst => `ir:${inst.id}`), ...values.map(value => `ssa:def:${value.id}`)];
  const bounded = truncateOrigins(full, cap), truncated = originsTotalSize(full) > cap || refs.length > cap || event.selections.length > cap;
  const consumedRefs = Object.freeze(refs.slice(0, cap));
  const argRefs = args => Object.freeze(args.slice(0, cap).map(arg => `ssa:def:${arg.value.id}`));
  return { truncated, record:renderProvenanceRecord({ kind:'abi-argument-binding', rule:event.operation,
    proof:'observed-abi-argument-binding-not-new-abi-proof', targets:consumedRefs,
    origin:{ addresses:bounded.addresses, rows:bounded.rows, ir:bounded.ir,
      ssaDefs:bounded.ssaRefs.map(ref => ref.slice(4)), ssaUses:[] },
    abiBindingTransition:Object.freeze({ scope:'compatibility-abi-binding', direction:event.direction, ordinal:event.ordinal, outcome:event.outcome,
      beforeRefs:argRefs(event.beforeArguments), afterRefs:argRefs(event.afterArguments),
      selections:Object.freeze(event.selections.slice(0, cap).map(item => Object.freeze({ index:item.index, reg:item.reg, bits:item.bits,
        outcome:item.outcome, valueRef:item.value ? `ssa:def:${item.value.id}` : null,
        possible:typeof item.descriptor?.possible === 'boolean' ? item.descriptor.possible : null,
        exact:typeof item.descriptor?.exact === 'boolean' ? item.descriptor.exact : null,
        mustUse:typeof item.descriptor?.mustUse === 'boolean' ? item.descriptor.mustUse : null,
        candidateRefs:Object.freeze(item.candidates.slice(0, cap).map(candidate => `ssa:def:${candidate.value.id}`)) }))),
      consumedRefs, producedRefs:Object.freeze([`ir:${event.source.id}`]), canonicalValuesRetained:true,
      newCanonicalValue:false, completeness:truncated ? 'incomplete' : 'complete' }),
  }) };
}

export function buildRenderProvenance({ result, snapshotId = null, budget = null, shouldAbort = null } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail('phase8-render-provenance-result-required');
  if (!Array.isArray(result.lines)) fail('phase8-render-provenance-result-required');
  if (snapshotId != null && (typeof snapshotId !== 'string' || snapshotId.length === 0)) fail('phase8-render-provenance-snapshot-required');
  const resolvedBudget = validateBudget(budget);
  if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
  const validation = createValidationBatch();
  let output;
  let recheckLive = null;
  validation.run(() => {
    output = buildRenderProvenanceCore({
      result,
      snapshotId,
      resolvedBudget,
      shouldAbort,
      onCaptureRecheck: (fn) => { recheckLive = fn; },
    });
  });
  if (output?.completeness === 'cancelled' || output?.reasons?.includes('cancelled')) return output;
  // Run live-data stale checks outside the initial validation batch (inside a
  // fresh batch so neither this batch nor any outer batch can shadow live
  // answers, while still deduplicating shared observations across boundLines).
  let extraReasons = [];
  if (typeof recheckLive === 'function') {
    const recheckBatch = createValidationBatch();
    recheckBatch.run(() => { extraReasons = recheckLive(); });
  }
  if (extraReasons.length > 0) {
    const mergedReasons = [...new Set([
      ...(output?.reasons || []),
      ...extraReasons,
    ])];
    return Object.freeze({
      ...output,
      completeness: 'incomplete',
      reasons: Object.freeze(mergedReasons),
    });
  }
  return output;
}

function buildRenderProvenanceCore({ result, snapshotId, resolvedBudget, shouldAbort, onCaptureRecheck }) {

  const reasons = new Set();
  const publicState = readPublicStateNormalization(result.ir);
  const preservedState = readFacadePreservedStateHistory(result.ir);
  const publicLocation = readFacadeLocationHistory(result.ir);
  const typedResult = readFacadeTypedResultHistory(result.ir);
  const stackEscape = readFacadeStackEscapeHistory(result.ir);
  const abiBinding = readFacadeAbiBindingHistory(result.ir);
  const committedViews = readSemanticViewHistory(result.ir);
  if (semanticViewTransitionExpected(result.ir) && !committedViews) reasons.add('unavailable-committed-view-history');
  if (committedViews?.completeness === 'incomplete') reasons.add('incomplete-committed-view-history');
  if (facadeAbiBindingExpected(result.ir) && !abiBinding) reasons.add('unavailable-abi-binding-history');
  if (abiBinding?.completeness === 'incomplete') reasons.add('incomplete-abi-binding-history');
  if (facadeStackEscapeTransitionExpected(result.ir) && !stackEscape) reasons.add('unavailable-stack-escape-history');
  if (stackEscape?.completeness === 'incomplete') reasons.add('incomplete-stack-escape-history');
  if (facadeTypedResultTransitionExpected(result.ir) && !typedResult) reasons.add('unavailable-typed-call-result-history');
  if (typedResult?.completeness === 'incomplete') reasons.add('incomplete-typed-call-result-history');
  if (facadeLocationTransitionExpected(result.ir) && !publicLocation) reasons.add('unavailable-public-location-history');
  if (publicLocation?.completeness === 'incomplete') reasons.add('incomplete-public-location-history');
  if (facadePreservedStateTransitionExpected(result.ir) && !preservedState) reasons.add('unavailable-abi-state-history');
  if (preservedState?.completeness === 'incomplete') reasons.add('incomplete-abi-state-history');
  if (projectedStateNormalizationExpected(result.ir) && !publicState) reasons.add('unavailable-public-state-history');
  if (publicState?.completeness === 'incomplete') reasons.add('incomplete-public-state-history');
  const suppressions = readSemanticSuppressionHistory(result);
  if (result.semanticSuppressionHistory?.completeness === 'incomplete') reasons.add('incomplete-semantic-suppression-history');
  if ((result.semanticSuppressionHistory || result.ctx?.suppressed?.length) && !suppressions) {
    reasons.add('unavailable-semantic-suppression-history');
  }
  if (result.expressionHistoryBinding?.completeness === 'incomplete') reasons.add('incomplete-expression-binding');
  const switches = readSwitchRenderHistory(result);
  if (result.switchRenderHistory?.completeness === 'incomplete') reasons.add('incomplete-switch-history');
  if (result.switchRenderHistory && !switches && !result.cAst) reasons.add('unavailable-switch-history');
  const initialStores = readSemanticStoreRenderHistory(result);
  if (result.semanticStoreRenderHistory?.completeness === 'incomplete') reasons.add('incomplete-initial-store-history');
  if (result.semanticStoreRenderHistory && !initialStores && !result.cAst) reasons.add('unavailable-initial-store-history');
  const initialStatements = readSemanticStatementRenderHistory(result);
  if (result.semanticStatementRenderHistory?.completeness === 'incomplete') reasons.add('incomplete-initial-statement-history');
  if (result.semanticStatementRenderHistory && !initialStatements && !result.cAst) reasons.add('unavailable-initial-statement-history');
  const initialControls = readSemanticControlRenderHistory(result);
  if (result.semanticControlRenderHistory?.completeness === 'incomplete') reasons.add('incomplete-initial-control-history');
  if (result.semanticControlRenderHistory && !initialControls && !result.cAst) reasons.add('unavailable-initial-control-history');
  if (result.phase8Projection?.history?.completeness === 'incomplete') {
    reasons.add('incomplete-projection-history');
    // Preserve bounded diagnostics at the public map boundary. Reasons can
    // only explain an already-incomplete result; they never authorize a bind.
    const details = result.phase8Projection.history.reasons;
    if (Array.isArray(details)) for (let index = 0; index < Math.min(details.length, 32); index++) {
      const reason = Object.getOwnPropertyDescriptor(details, index)?.value;
      if (typeof reason === 'string' && /^[a-z][a-z0-9-]{0,95}$/.test(reason)) reasons.add(reason);
    }
  }
  const truncatedScopes = [];
  let entitiesTruncated = 0;
  let ledgerTruncated = 0;

  const rewritten = Array.isArray(result.rewriteProof) ? result.rewriteProof : [];
  const expressionRecords = [...new Set([...rewritten, ...(switches?.records || []), ...(initialStores?.records || []),
    ...(initialStatements?.records || []), ...(initialControls?.records || [])])];
  const projection = result.phase8Projection;
  const rawRecords = Array.isArray(projection?.history?.transforms) ? projection.history.transforms
    : Array.isArray(projection?.transforms) ? projection.transforms : [];
  const suppressionRecords = suppressions?.records ?? [];
  const publicStateEvents = publicState?.events || [];
  const preservedStateEvents = preservedState?.events || [];
  const publicLocationEvents = publicLocation?.events || [];
  const typedResultEvents = typedResult?.events || [];
  const stackEscapeEvents = stackEscape?.events || [];
  const abiBindingEvents = abiBinding?.events || [];
  const sourceRecordCount = expressionRecords.length + rawRecords.length + suppressionRecords.length + publicStateEvents.length + preservedStateEvents.length + publicLocationEvents.length + typedResultEvents.length + stackEscapeEvents.length + abiBindingEvents.length;
  let rawRecordCount = sourceRecordCount;
  const unattachedPublicState = new Set(publicStateEvents);
  const normalizationEvents = new Set(publicStateEvents), expressionGroups = new Map();
  let groupedExpressionWitnesses = 0, attachedPublicStateNormalizations = 0, expressionConsumerWitnesses = 0;
  const ledgerRecords = [];
  for (const record of suppressionRecords.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    ledgerRecords.push(renderProvenanceRecord(record));
  }
  const historyProducers = new Map();
  let unavailableExpressionHistory = 0;
  for (const [sourceRecordIndex, record] of expressionRecords.slice(0, resolvedBudget.maxConsumerWitnesses).entries()) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    if (!record?.originHistory?.before || !record?.originHistory?.after) {
      unavailableExpressionHistory++;
      continue;
    }
    const event = compatOperationEventCandidate(record, result.ir);
    const group = normalizationEvents.has(event) ? expressionGroups.get(event) : null;
    if (!group && ledgerRecords.length >= resolvedBudget.maxTransformRecords) continue;
    let normalized = Object.freeze({ ...expressionHistoryRecord(record, resolvedBudget.maxOriginsPerEntity), sourceRecordIndex });
    if (unattachedPublicState.has(event)) {
      const normalization = publicStateRecord(event, resolvedBudget.maxOriginsPerEntity);
      // Never infer correspondence from an ordinal, text, equal origins or a
      // public flag. This exact private event already supplied this consumer.
      // Its separate normalization witness must also be fully represented by
      // the consumer's original inputs; otherwise retain the standalone record.
      const refs = [...originKeySet(canonicalOrigins(normalization.record.origin))];
      if (!normalization.truncated && refs.length && refs.every(ref => normalized.originHistory.consumedRefs.includes(ref))) {
        normalized = Object.freeze({ ...normalized, kind:'normalized-state-expression',
          publicNormalization:Object.freeze({ ...normalization.record,
            producedRefs:Object.freeze([]), removedRefs:Object.freeze([]) }) });
        unattachedPublicState.delete(event);
        rawRecordCount--;
        attachedPublicStateNormalizations++;
      }
    }
    expressionConsumerWitnesses++;
    if (group) {
      group.witnesses.push(normalized);
      if (group.witnesses.length === 2) ledgerRecords[group.index] = renderProvenanceRecord({
        kind:'state-consumer-group', proof:'observed-state-event-with-distinct-consumers', rule:normalized.rule,
        phase:normalized.phase, before:normalized.before, after:normalized.after, valueId:null,
        origin:{}, targets:[], consumerWitnesses:group.witnesses,
      });
      groupedExpressionWitnesses++; rawRecordCount--;
    } else {
      if (normalizationEvents.has(event)) expressionGroups.set(event, { index:ledgerRecords.length, witnesses:[normalized] });
      ledgerRecords.push(normalized);
    }
    historyProducers.set(normalized, record);
    if (normalized.originHistory.completeness !== 'complete') {
      truncatedScopes.push('expression-history-origins');
      reasons.add('truncated');
    }
  }
  for (const group of expressionGroups.values()) Object.freeze(group.witnesses);
  if (unavailableExpressionHistory) reasons.add('missing-expression-history');
  for (const record of rawRecords.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (record?.kind === 'state-consumer-group' || Object.hasOwn(record ?? {}, 'consumerWitnesses')) {
      reasons.add('unissued-state-consumer-group'); continue;
    }
    if (record?.kind === 'abi-argument-binding' || record?.abiBindingTransition) {
      reasons.add('unissued-abi-binding-history'); continue;
    }
    if (record?.kind === 'stack-escape-invalidation' || record?.stackEscapeTransition) {
      reasons.add('unissued-stack-escape-history'); continue;
    }
    if (record?.kind === 'typed-call-result' || record?.typedCallResultTransition) {
      reasons.add('unissued-typed-call-result-history'); continue;
    }
    if (record?.kind === 'public-location-restoration' || record?.publicLocationTransition) {
      reasons.add('unissued-public-location-history'); continue;
    }
    if (record?.kind === 'abi-state-restoration' || record?.abiStateTransition) {
      reasons.add('unissued-abi-state-history'); continue;
    }
    if (record?.kind === 'public-state-normalization' || record?.publicStateTransition
        || record?.kind === 'normalized-state-expression' || Object.hasOwn(record ?? {}, 'publicNormalization')) {
      reasons.add('unissued-public-state-history'); continue;
    }
    if (record?.kind === 'display-suppression' || record?.suppressedRender) {
      reasons.add('unissued-semantic-suppression-history'); continue;
    }
    const normalized = renderProvenanceRecord(record);
    ledgerRecords.push(normalized);
    if (['solver-constant','solver-scalar','proved-scalar-cse'].includes(record.kind)) historyProducers.set(normalized,record);
  }
  // Preserve the existing ledger's budget priority; append this newly observed
  // class without displacing previously retained omission/expression records.
  for (const event of [...unattachedPublicState].slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = publicStateRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('public-state-origins'); }
  }
  for (const event of preservedStateEvents.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = preservedStateRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('abi-state-origins'); }
  }
  for (const event of publicLocationEvents.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = publicLocationRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('public-location-origins'); }
  }
  for (const event of typedResultEvents.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = typedCallResultRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('typed-call-result-origins'); }
  }
  for (const event of stackEscapeEvents.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = stackEscapeRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('stack-escape-origins'); }
  }
  for (const event of abiBindingEvents.slice(0, Math.max(0, resolvedBudget.maxTransformRecords - ledgerRecords.length))) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const normalized = abiBindingRecord(event, resolvedBudget.maxOriginsPerEntity);
    ledgerRecords.push(normalized.record);
    if (normalized.truncated) { reasons.add('truncated'); truncatedScopes.push('abi-binding-origins'); }
  }
  if (rawRecordCount > ledgerRecords.length + unavailableExpressionHistory) {
    ledgerTruncated = rawRecordCount - ledgerRecords.length - unavailableExpressionHistory;
    truncatedScopes.push('ledger');
    reasons.add('truncated');
  }

  const entities = {};
  const reverse = new Map();
  const recordWitnesses = ledgerRecords.map(renderRecordWitnesses);
  const witnessFeedDescriptors = new Map();
  const originFeedIndex = new Map(), boundFeedIndex = new Map();
  for (let recordIndex = 0; recordIndex < recordWitnesses.length; recordIndex += 1) {
    for (const witness of recordWitnesses[recordIndex]) {
      const descriptor = recordFeedDescriptor(witness);
      witnessFeedDescriptors.set(witness, descriptor);
      if (descriptor.mode === 'origin') {
        for (const key of descriptor.originKeys) {
          if (!originFeedIndex.has(key)) originFeedIndex.set(key, []);
          originFeedIndex.get(key).push(recordIndex);
        }
      } else if (descriptor.mode === 'bound') {
        const producer = historyProducers.get(witness);
        if (producer != null) {
          if (!boundFeedIndex.has(producer)) boundFeedIndex.set(producer, []);
          boundFeedIndex.get(producer).push(recordIndex);
        }
      }
    }
  }
  const entityRefsByRecord = ledgerRecords.map(() => new Set());
  const entityRefsByWitness = new Map(recordWitnesses.flat().map(record => [record, new Set()]));
  const boundLines = [];
  const lineCount = Math.min(result.lines.length, resolvedBudget.maxEntities);
  if (result.lines.length > lineCount) {
    entitiesTruncated = result.lines.length - lineCount;
    truncatedScopes.push('entities');
    reasons.add('truncated');
  }

  for (let index = 0; index < lineCount; index += 1) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) return cancelledMap(resolvedBudget);
    const line = result.lines[index];
    if (!line || typeof line !== 'object' || Array.isArray(line)) fail('phase8-render-provenance-entity-source-invalid');
    const entityKey = `L${index}:${line.kind ?? 'null'}`;
    const raw = sourceOf(line.source || (switches ? { address:line.addr, row:line.row } : null));
    const binding = readRenderedHistory(line, result.ir);
    const boundRecords = new Set(binding ?? []);
    if (binding) boundLines.push([line, binding]);
    let origins = canonicalOrigins(raw);
    const originParts = [origins];
    const entityOriginKeys = originKeySet(origins);
    const pending = [], queued = new Set();
    let currentRecordIndex = -1;
    const queueRecord = recordIndex => {
      if (recordIndex <= currentRecordIndex || queued.has(recordIndex)) return;
      queued.add(recordIndex);
      minHeapPush(pending, recordIndex);
    };
    const queueOriginKey = key => {
      for (const recordIndex of originFeedIndex.get(key) ?? []) queueRecord(recordIndex);
    };
    for (const key of entityOriginKeys) queueOriginKey(key);
    for (const producer of boundRecords) {
      for (const recordIndex of boundFeedIndex.get(producer) ?? []) queueRecord(recordIndex);
    }

    const recordRefs = [];
    while (pending.length) {
      const recordIndex = minHeapPop(pending);
      currentRecordIndex = recordIndex;
      let feeds = false;
      for (const witness of recordWitnesses[recordIndex]) {
        const descriptor = witnessFeedDescriptors.get(witness);
        if (!recordFeedsEntity(descriptor, entityOriginKeys, boundRecords.has(historyProducers.get(witness)))) continue;
        feeds = true;
        entityRefsByWitness.get(witness).add(entityKey);
        originParts.push(descriptor.origins);
        // The old sequential pass only makes newly acquired identities visible
        // to later records. Queue exactly those later records; never revisit an
        // earlier record that already failed its feed test.
        for (const key of descriptor.originKeys) if (!entityOriginKeys.has(key)) {
          entityOriginKeys.add(key);
          queueOriginKey(key);
        }
      }
      if (!feeds) continue;
      recordRefs.push(recordIndex);
      entityRefsByRecord[recordIndex].add(entityKey);
    }
    origins = mergeOriginParts(originParts);

    const entityReasons = [];
    let complete = originsTotalSize(origins) > 0;
    let role = 'semantic';
    let originsTruncated = false;
    if (originsTotalSize(origins) > resolvedBudget.maxOriginsPerEntity) {
      origins = truncateOrigins(origins, resolvedBudget.maxOriginsPerEntity);
      entityReasons.push('truncated');
      truncatedScopes.push('origins');
      reasons.add('truncated');
      complete = false;
      originsTruncated = true;
    }
    if (!complete && structuralRole(line.kind, line.text)) {
      role = 'structural';
      // #9993 B258: the display role does not imply complete provenance
      // when origin information was cut to the configured budget.
      if (!originsTruncated) complete = true;
    }
    if (!complete) {
      entityReasons.push('provenance-loss');
      reasons.add('provenance-loss');
    }

    entities[entityKey] = Object.freeze({
      entityKey,
      lineIndex:index,
      kind:line.kind ?? null,
      role,
      origins:freezeOrigins(origins),
      complete,
      reasons:Object.freeze(entityReasons),
      recordRefs:Object.freeze(recordRefs),
    });
    for (const [kind, value] of entityOriginEntries(origins)) {
      const key = originKey(kind, value);
      if (!reverse.has(key)) reverse.set(key, new Set());
      reverse.get(key).add(entityKey);
    }
  }

  const reverseObject = {};
  for (const key of [...reverse.keys()].sort(EN_COLLATOR.compare)) {
    reverseObject[key] = Object.freeze([...reverse.get(key)].sort(EN_COLLATOR.compare));
  }

  const publishRecord = (record, recordIndex, entityRefs) => {
    const typedOrigin = sourceOf(record.origin);
    return Object.freeze({
    ...record,
    ...(record.originHistory ? { renderedBinding:entityRefs.size ? 'producer-bound' : 'unresolved' } : {}),
    origin:Object.freeze({
      // Expression histories are public/query payloads and retain serializable
      // decimal address identities. Association already happened above using
      // the typed internal record, so stringify only after the typed boundary.
      addresses:Object.freeze(record.originHistory
        ? canonicalList(typedOrigin.addresses, false)
        : canonicalLedgerAddresses(typedOrigin.addresses)),
      rows:Object.freeze(canonicalList(typedOrigin.rows, true)),
      ir:Object.freeze(canonicalList(typedOrigin.ir, false)),
      ssaDefs:Object.freeze(canonicalList(typedOrigin.ssaDefs, false)),
      ssaUses:Object.freeze(canonicalList(typedOrigin.ssaUses, false)),
    }),
    producedRefs:Object.freeze([...entityRefs].sort(EN_COLLATOR.compare)),
    // Transform-local render tombstones never identify a current line or a
    // canonical semantic entity. Public copied metadata cannot bind one.
    removedRefs:Object.freeze(record.renderedRemoval && entityRefs.size
      ? [`before:${recordIndex}:L${record.renderedRemoval.lineIndex}:${record.renderedRemoval.kind}`] : []),
    version:RENDER_PROVENANCE_VERSION,
    });
  };
  const ledger = ledgerRecords.map((record, recordIndex) => publishRecord(record.kind === 'state-consumer-group'
    ? { ...record, consumerWitnesses:Object.freeze(record.consumerWitnesses.map(witness =>
      publishRecord(witness, recordIndex, entityRefsByWitness.get(witness)))) } : record,
  recordIndex, entityRefsByRecord[recordIndex]));

  // Canonical origin -> transform record. Kept separate from origin -> line:
  // an elided source can have a history even when no rendered consumer is known.
  const transformReverse = {};
  for (let index = 0; index < ledger.length; index++) {
    const record = ledger[index];
    const refs = renderRecordWitnesses(record).flatMap(witness => witness.originHistory
      ? [...witness.originHistory.consumedRefs, ...witness.originHistory.producedRefs]
      : [...originKeySet(canonicalOrigins(witness.origin))]);
    for (const ref of new Set(refs)) (transformReverse[ref] ??= []).push(index);
  }
  for (const refs of Object.values(transformReverse)) Object.freeze(refs);

  let completeness = 'complete';
  const collectStaleReasons = () => {
    const staleReasons = [];
    if (publicState && readPublicStateNormalization(result.ir) !== publicState) staleReasons.push('stale-public-state-history');
    if (preservedState && readFacadePreservedStateHistory(result.ir) !== preservedState) staleReasons.push('stale-abi-state-history');
    if (publicLocation && readFacadeLocationHistory(result.ir) !== publicLocation) staleReasons.push('stale-public-location-history');
    if (typedResult && readFacadeTypedResultHistory(result.ir) !== typedResult) staleReasons.push('stale-typed-call-result-history');
    if (stackEscape && readFacadeStackEscapeHistory(result.ir) !== stackEscape) staleReasons.push('stale-stack-escape-history');
    if (abiBinding && readFacadeAbiBindingHistory(result.ir) !== abiBinding) staleReasons.push('stale-abi-binding-history');
    if (committedViews && readSemanticViewHistory(result.ir) !== committedViews) staleReasons.push('stale-committed-view-history');
    if (suppressions && readSemanticSuppressionHistory(result) !== suppressions) staleReasons.push('stale-semantic-suppression-history');
    if (boundLines.some(([line, binding]) => readRenderedHistory(line, result.ir) !== binding)) {
      staleReasons.push('stale-expression-binding');
    }
    if ((switches && readSwitchRenderHistory(result) !== switches)
        || (initialStores && readSemanticStoreRenderHistory(result) !== initialStores)
        || (initialStatements && readSemanticStatementRenderHistory(result) !== initialStatements)
        || (initialControls && readSemanticControlRenderHistory(result) !== initialControls)) {
      staleReasons.push('stale-render-provenance-observation');
    }
    return staleReasons;
  };
  if (typeof onCaptureRecheck === 'function') {
    onCaptureRecheck(collectStaleReasons);
  } else {
    for (const r of collectStaleReasons()) reasons.add(r);
  }
  if (snapshotId == null) {
    reasons.add('missing-snapshot');
  }
  if (reasons.size > 0) completeness = 'incomplete';

  const provenanceLoss = Object.values(entities).filter((entity) => !entity.complete).length;
  const structuralEntities = Object.values(entities).filter((entity) => entity.role === 'structural').length;
  return Object.freeze({
    version:RENDER_PROVENANCE_VERSION,
    snapshotId,
    entities:Object.freeze(entities),
    reverse:Object.freeze(reverseObject),
    transformReverse:Object.freeze(transformReverse),
    ledger:Object.freeze(ledger),
    transformCount:rawRecordCount,
    budget:Object.freeze({
      ...resolvedBudget,
      truncated:truncatedScopes.length > 0,
      truncatedScopes:Object.freeze(truncatedScopes),
    }),
    completeness,
    reasons:Object.freeze([...reasons]),
    counts:Object.freeze({
      entities:Object.keys(entities).length,
      entitiesTruncated,
      transformRecords:rawRecordCount,
      ...(sourceRecordCount !== rawRecordCount ? { sourceRecordWitnesses:sourceRecordCount,
        attachedPublicStateNormalizations, groupedExpressionWitnesses } : {}),
      expressionConsumerWitnesses,
      ledgerTruncated,
      provenanceLoss,
      structuralEntities,
      unavailableExpressionHistory,
    }),
  });
}

function cancelledMap(resolvedBudget) {
  return Object.freeze({
    version:RENDER_PROVENANCE_VERSION,
    snapshotId:null,
    entities:Object.freeze({}),
    reverse:Object.freeze({}),
    transformReverse:Object.freeze({}),
    ledger:Object.freeze([]),
    transformCount:0,
    budget:Object.freeze({ ...resolvedBudget, truncated:false, truncatedScopes:Object.freeze([]) }),
    completeness:'incomplete',
    reasons:Object.freeze(['cancelled']),
    counts:Object.freeze({
      entities:0,
      entitiesTruncated:0,
      transformRecords:0,
      ledgerTruncated:0,
      provenanceLoss:0,
      structuralEntities:0,
    }),
  });
}

function frozenEntityRecordRefIndex(entities) {
  if (!Object.isFrozen(entities)) return null;
  const byRecord = new Map();
  for (const entity of Object.values(entities)) {
    if (!entity || typeof entity !== 'object' || !Object.isFrozen(entity)) return null;
    const keyDescriptor = Object.getOwnPropertyDescriptor(entity, 'entityKey');
    const refsDescriptor = Object.getOwnPropertyDescriptor(entity, 'recordRefs');
    if (!keyDescriptor || !Object.hasOwn(keyDescriptor, 'value')
        || !refsDescriptor || !Object.hasOwn(refsDescriptor, 'value')
        || !Array.isArray(refsDescriptor.value) || !Object.isFrozen(refsDescriptor.value)) return null;
    for (const recordIndex of refsDescriptor.value) {
      let refs = byRecord.get(recordIndex);
      if (!refs) byRecord.set(recordIndex, refs = []);
      refs.push(keyDescriptor.value);
    }
  }
  return byRecord;
}

export function validateRenderProvenance(provenanceMap, { snapshotId = null, shouldAbort = null } = {}) {
  if (!provenanceMap || typeof provenanceMap !== 'object' || Array.isArray(provenanceMap)) fail('phase8-render-provenance-map-invalid');
  if (provenanceMap.version !== RENDER_PROVENANCE_VERSION) fail('phase8-render-provenance-map-version-invalid');
  if (!provenanceMap.entities || typeof provenanceMap.entities !== 'object' || Array.isArray(provenanceMap.entities)) fail('phase8-render-provenance-map-invalid');
  if (!Array.isArray(provenanceMap.ledger)) fail('phase8-render-provenance-map-invalid');

  const reasons = new Set(Array.isArray(provenanceMap.reasons) ? provenanceMap.reasons : []);
  if (provenanceMap.reasons != null && !Array.isArray(provenanceMap.reasons)) reasons.add('invalid-reasons');
  if (typeof shouldAbort === 'function' && shouldAbort() === true) reasons.add('cancelled');
  const validationRecords = [], witnessOwners = new Map();
  let groupedWitnesses = 0, witnessCount = 0;
  const witnessLimit = provenanceMap.budget?.maxConsumerWitnesses ?? MAX_EXPRESSION_CONSUMER_WITNESSES;
  // Canonical provenance maps are deeply immutable. Index their record -> entity
  // relation once instead of rescanning every entity for every consumer group.
  // Keep the exact legacy reads/cancellation timing for mutable or callback-driven
  // validation, where externally visible mutation or accessors could matter.
  const entityRefsByRecord = typeof shouldAbort === 'function' ? null : frozenEntityRecordRefIndex(provenanceMap.entities);
  for (const [index, record] of reasons.has('cancelled') ? [] : provenanceMap.ledger.entries()) {
    if (typeof shouldAbort === 'function' && shouldAbort() === true) { reasons.add('cancelled'); break; }
    if (record?.kind !== 'state-consumer-group' && !Object.hasOwn(record ?? {}, 'consumerWitnesses')) {
      validationRecords.push(record); witnessOwners.set(record,index); continue;
    }
    const witnesses = record.consumerWitnesses;
    const bounded = Array.isArray(witnesses) && witnesses.length >= 2
      && witnesses.length <= MAX_EXPRESSION_CONSUMER_WITNESSES
      && witnessCount + witnesses.length <= witnessLimit;
    if (!bounded) { reasons.add('invalid-state-consumer-group'); continue; }
    witnessCount += witnesses.length; groupedWitnesses += witnesses.length - 1;
    const refs = new Set(), ordinals = new Set();
    let valid = record.kind === 'state-consumer-group' && record.proof === 'observed-state-event-with-distinct-consumers'
      && record.rule === 'compact-public-state' && record.phase === 'compatibility-projection'
      && record.valueId === null && record.version === RENDER_PROVENANCE_VERSION
      && typeof record.before === 'string' && PUBLIC_STATE_RULES.some(rule => record.before.startsWith(rule + ':'))
      && typeof record.after === 'string' && !Object.hasOwn(record,'originHistory')
      && !Object.hasOwn(record,'publicNormalization') && !Object.hasOwn(record,'renderedRemoval')
      && Array.isArray(record.targets) && !record.targets.length
      && Array.isArray(record.removedRefs) && !record.removedRefs.length
      && record.origin && ORIGIN_KINDS.every(key => Array.isArray(record.origin[key]) && !record.origin[key].length);
    for (const witness of witnesses) {
      valid &&= !!witness && ['expression-rewrite','normalized-state-expression'].includes(witness.kind)
        && !Object.hasOwn(witness,'consumerWitnesses') && !witness.renderedRemoval
        && witness.version === RENDER_PROVENANCE_VERSION && witness.originHistory?.scope === 'replacement-expression-source'
        && witness.proof === 'observed-state-compaction-not-equivalence'
        && ['rule','phase','before','after'].every(key => witness[key] === record[key])
        && Number.isSafeInteger(witness.sourceRecordIndex) && witness.sourceRecordIndex >= 0
        && witness.sourceRecordIndex < MAX_EXPRESSION_CONSUMER_WITNESSES && !ordinals.has(witness.sourceRecordIndex)
        && witness.origin && ORIGIN_KINDS.every(key => Array.isArray(witness.origin[key]))
        && Array.isArray(witness.producedRefs) && Array.isArray(witness.removedRefs) && !witness.removedRefs.length;
      ordinals.add(witness?.sourceRecordIndex);
      for (const ref of Array.isArray(witness?.producedRefs) ? witness.producedRefs : []) {
        refs.add(ref);
        if (!provenanceMap.entities[ref]?.recordRefs?.includes(index)) valid = false;
      }
      validationRecords.push(witness); witnessOwners.set(witness,index);
    }
    valid &&= Array.isArray(record.producedRefs) && record.producedRefs.length === refs.size
      && record.producedRefs.every(ref => refs.has(ref));
    if (entityRefsByRecord) {
      for (const entityKey of entityRefsByRecord.get(index) ?? []) if (!refs.has(entityKey)) valid = false;
    } else {
      for (const entity of Object.values(provenanceMap.entities)) {
        if (entity?.recordRefs?.includes(index) && !refs.has(entity.entityKey)) valid = false;
      }
    }
    if (!valid) reasons.add('invalid-state-consumer-group');
  }
  if (snapshotId != null) {
    if (provenanceMap.snapshotId == null) reasons.add('missing-snapshot');
    else if (provenanceMap.snapshotId !== snapshotId) reasons.add('stale-snapshot');
  }
  let validationCancelled = reasons.has('cancelled');
  if (!validationCancelled) {
    for (const record of validationRecords) {
      if (typeof shouldAbort === 'function' && shouldAbort() === true) {
        reasons.add('cancelled'); validationCancelled = true; break;
      }
      if (record?.kind === 'normalized-state-expression' || Object.hasOwn(record ?? {}, 'publicNormalization')) {
        const witness = record.publicNormalization;
        const flat = witness?.kind === 'public-state-normalization' && !Object.hasOwn(witness, 'publicNormalization')
          && witness.origin && ['addresses','rows','ir','ssaDefs','ssaUses'].every(key => Array.isArray(witness.origin[key]));
        const refs = flat ? [...originKeySet(canonicalOrigins(witness.origin))] : [];
        const inputs = record.originHistory?.consumedRefs;
        if (record.kind !== 'normalized-state-expression' || record.rule !== 'compact-public-state'
          || record.proof !== 'observed-state-compaction-not-equivalence' || !flat
          || typeof record.before !== 'string' || !record.before.startsWith(`${witness.rule}:${witness.publicStateTransition?.ordinal}:`)
          || witness.publicStateTransition?.completeness !== 'complete'
          || !Array.isArray(inputs) || !refs.length || refs.some(ref => !inputs.includes(ref))
          || validateRenderProvenance({ version:RENDER_PROVENANCE_VERSION, entities:{}, ledger:[witness], reasons:[] }).state !== 'complete') {
          reasons.add('invalid-attached-public-state-history');
        }
      }
      if (record?.kind === 'display-suppression' || record?.suppressedRender) {
        const omission = record.suppressedRender;
        if (record.kind !== 'display-suppression' || record.proof !== 'observed-display-event-not-semantic-equivalence'
            || !['omit-mechanical-stack-spill', 'omit-runtime-noise-call'].includes(record.rule)
            || omission?.scope !== 'initial-semantic-render' || omission.operation !== 'omit'
            || typeof omission.reason !== 'string' || !omission.reason
            || record.originHistory || record.renderedRemoval
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-semantic-suppression-history');
      }
      if (record?.kind === 'public-state-normalization' || record?.publicStateTransition) {
        const transition = record.publicStateTransition;
        const slot = record.rule === 'reorder-public-state-slot';
        const identityKeys = ['reg', 'stateKey', 'version', 'compatPublicIdentity', 'compatDerived'];
        const validIdentity = identity => identity && typeof identity === 'object' && !Array.isArray(identity)
          && Object.keys(identity).length === identityKeys.length && identityKeys.every(key => Object.hasOwn(identity, key)
            && (identity[key] === null || (key === 'version' ? Number.isSafeInteger(identity[key]) && identity[key] >= 0 : typeof identity[key] === 'string')));
        const validValueId = value => Number.isSafeInteger(value) && value >= 0 || typeof value === 'string' && value.length > 0;
        if (record.kind !== 'public-state-normalization' || record.proof !== 'observed-public-state-normalization-not-equivalence'
            || !PUBLIC_STATE_RULES.includes(record.rule) || transition?.scope !== 'compatibility-public-state'
            || transition.canonicalValuesRetained !== true || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0
            || !['complete', 'incomplete'].includes(transition.completeness)
            || ['consumedRefs', 'producedRefs'].some(key => !Array.isArray(transition[key]) || !transition[key].length
              || transition[key].some(ref => typeof ref !== 'string' || !/^ssa:def:.+/.test(ref))
              || new Set(transition[key]).size !== transition[key].length)
            || transition.producedRefs.length !== 1 || !transition.consumedRefs.includes(transition.producedRefs[0])
            || (slot ? !Number.isSafeInteger(transition.slot) || transition.slot < 0
              || !validValueId(transition.before) || !validValueId(transition.after) || transition.before === transition.after
              : transition.slot !== null || !validIdentity(transition.before) || !validIdentity(transition.after))
            || (!slot && record.rule === 'renumber-public-state-version' && (transition.before.version === transition.after.version
              || identityKeys.filter(key => key !== 'version').some(key => transition.before[key] !== transition.after[key])))
            || (record.rule === 'suppress-unused-entry-state' && (typeof transition.before.reg !== 'string' || !transition.before.reg
              || transition.after.reg !== null || transition.after.stateKey !== null || transition.after.version !== 0
              || transition.after.compatDerived !== 'unused-entry-state-shadow'))
            || record.originHistory || record.renderedRemoval || record.suppressedRender
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-public-state-history');
      }
      if (record?.kind === 'abi-state-restoration' || record?.abiStateTransition) {
        const transition = record.abiStateTransition;
        const validRef = ref => typeof ref === 'string' && /^ssa:def:.+/.test(ref);
        if (record.kind !== 'abi-state-restoration' || record.rule !== 'restore-abi-preserved-state'
            || record.proof !== 'observed-abi-state-restoration-not-equivalence' || transition?.scope !== 'compatibility-abi-state'
            || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0 || transition.argumentIndex !== 0
            || transition.canonicalValuesRetained !== true || !['complete', 'incomplete'].includes(transition.completeness)
            || ['abiId', 'registerId', 'evidence'].some(key => typeof transition[key] !== 'string' || !transition[key])
            || typeof transition.callRef !== 'string' || !/^ir:.+/.test(transition.callRef)
            || !validRef(transition.beforeRef) || !validRef(transition.afterRef) || transition.beforeRef === transition.afterRef
            || ['consumedRefs', 'producedRefs'].some(key => !Array.isArray(transition[key]) || !transition[key].length
              || transition[key].some(ref => !validRef(ref)) || new Set(transition[key]).size !== transition[key].length)
            || transition.producedRefs.length !== 1 || !transition.consumedRefs.includes(transition.producedRefs[0])
            || (transition.completeness === 'complete' && (!transition.consumedRefs.includes(transition.beforeRef)
              || !transition.consumedRefs.includes(transition.afterRef)))
            || record.originHistory || record.renderedRemoval || record.suppressedRender || record.publicStateTransition
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-abi-state-history');
      }
      if (record?.kind === 'public-location-restoration' || record?.publicLocationTransition) {
        const transition = record.publicLocationTransition;
        const rules = ['reuse-stack-location', 'replace-stack-location', 'replace-field-location'];
        const validIdentity = value => value && typeof value === 'object' && !Array.isArray(value)
          && Object.keys(value).length === 8
          && ['key', 'kind', 'disp', 'size', 'baseId', 'regionId', 'aliasUncertain', 'compatibilityShapeOnly'].every(key => Object.hasOwn(value, key))
          && ['key', 'kind', 'regionId'].every(key => value[key] === null || typeof value[key] === 'string')
          && ['disp', 'size', 'baseId'].every(key => value[key] === null || typeof value[key] === 'string' || Number.isSafeInteger(value[key]))
          && typeof value.aliasUncertain === 'boolean' && typeof value.compatibilityShapeOnly === 'boolean';
        if (record.kind !== 'public-location-restoration' || !rules.includes(record.rule)
            || record.proof !== 'observed-public-location-restoration-not-new-memory-proof'
            || transition?.scope !== 'compatibility-public-location' || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0
            || !validIdentity(transition.before) || !validIdentity(transition.after)
            || !['unknown', 'stack'].includes(transition.before.kind)
            || transition.after.kind !== (record.rule === 'replace-field-location' ? 'field' : 'stack')
            || typeof transition.mapKey !== 'string' || transition.after.key !== transition.mapKey
            || transition.mapWrite !== (record.rule !== 'reuse-stack-location') || typeof transition.mapBeforePresent !== 'boolean'
            || (transition.displacedMapKey !== null && typeof transition.displacedMapKey !== 'string')
            || (record.rule === 'replace-field-location' && (!transition.after.aliasUncertain || !transition.after.compatibilityShapeOnly))
            || transition.canonicalValuesRetained !== true || !['complete', 'incomplete'].includes(transition.completeness)
            || ['consumedRefs', 'producedRefs'].some(key => !Array.isArray(transition[key]) || !transition[key].length
              || transition[key].some(ref => typeof ref !== 'string' || !/^(ir|ssa:def):.+/.test(ref))
              || new Set(transition[key]).size !== transition[key].length)
            || transition.producedRefs.length !== 1 || !transition.producedRefs[0].startsWith('ir:')
            || !transition.consumedRefs.includes(transition.producedRefs[0])
            || record.originHistory || record.renderedRemoval || record.suppressedRender || record.publicStateTransition || record.abiStateTransition
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-public-location-history');
      }
      if (record?.kind === 'typed-call-result' || record?.typedCallResultTransition) {
        const transition = record.typedCallResultTransition;
        const validIdentity = value => value && typeof value === 'object' && !Array.isArray(value)
          && Object.keys(value).length === 8
          && ['id', 'kind', 'reg', 'bits', 'sourceEntityId', 'compatDerived', 'unknown', 'compatibilityShapeOnly'].every(key => Object.hasOwn(value, key))
          && Number.isSafeInteger(value.id) && value.id >= 0
          && typeof value.kind === 'string' && (value.reg === null || typeof value.reg === 'string')
          && (value.bits === null || Number.isSafeInteger(value.bits) && value.bits > 0)
          && ['sourceEntityId', 'compatDerived'].every(key => value[key] === null || typeof value[key] === 'string')
          && typeof value.unknown === 'boolean' && typeof value.compatibilityShapeOnly === 'boolean';
        if (record.kind !== 'typed-call-result' || !['attach-new-typed-call-result', 'attach-existing-typed-call-result'].includes(record.rule)
            || record.proof !== 'observed-typed-call-result-not-new-abi-proof'
            || transition?.scope !== 'compatibility-typed-call-result' || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0
            || !['abiId', 'registerId', 'evidence'].every(key => typeof transition[key] === 'string' && transition[key])
            || !Number.isSafeInteger(transition.bits) || transition.bits <= 0
            || (record.rule === 'attach-new-typed-call-result' ? transition.before !== null : !validIdentity(transition.before))
            || !validIdentity(transition.after) || transition.after.reg !== transition.registerId || transition.after.bits !== transition.bits
            || transition.after.compatDerived !== 'typed-abi-call-result' || !transition.after.unknown
            || transition.canonicalValuesRetained !== true || transition.newCanonicalValue !== false
            || !['complete', 'incomplete'].includes(transition.completeness)
            || !Array.isArray(transition.removedFields) || transition.removedFields.some(key => !['undefined', 'clobbered'].includes(key))
            || new Set(transition.removedFields).size !== transition.removedFields.length
            || ['consumedRefs', 'producedRefs'].some(key => !Array.isArray(transition[key]) || !transition[key].length
              || transition[key].some(ref => typeof ref !== 'string' || !/^(ir|ssa:def):.+/.test(ref))
              || new Set(transition[key]).size !== transition[key].length)
            || transition.producedRefs.length !== 1 || !transition.producedRefs[0].startsWith('ir:')
            || !transition.consumedRefs.includes(transition.producedRefs[0])
            || record.originHistory || record.renderedRemoval || record.suppressedRender || record.publicStateTransition || record.abiStateTransition || record.publicLocationTransition
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-typed-call-result-history');
      }
      if (record?.kind === 'stack-escape-invalidation' || record?.stackEscapeTransition) {
        const transition = record.stackEscapeTransition;
        const validMemory = memory => memory && typeof memory === 'object' && !Array.isArray(memory)
          && Object.keys(memory).length === 7
          && ['kind', 'definitionId', 'regionId', 'clobberingInstructionId', 'previousDefinitionId', 'compatibilityDerived', 'evidence'].every(key => Object.hasOwn(memory, key))
          && ['kind', 'regionId', 'evidence'].every(key => memory[key] === null || typeof memory[key] === 'string')
          && ['definitionId', 'clobberingInstructionId', 'previousDefinitionId'].every(key => memory[key] === null || typeof memory[key] === 'string' || Number.isSafeInteger(memory[key]))
          && typeof memory.compatibilityDerived === 'boolean';
        const proof = transition?.stackProof;
        if (record.kind !== 'stack-escape-invalidation' || record.rule !== 'invalidate-escaped-stack-forwarding'
            || record.proof !== 'observed-stack-escape-invalidation-not-new-memory-proof'
            || transition?.scope !== 'compatibility-stack-escape' || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0
            || !validMemory(transition.before) || !validMemory(transition.after)
            || transition.after.kind !== 'clobber' || !transition.after.compatibilityDerived || transition.after.definitionId !== null
            || transition.after.previousDefinitionId !== transition.before.definitionId
            || transition.before.regionId !== null && transition.after.regionId !== transition.before.regionId
            || transition.after.evidence !== FACADE_STACK_ESCAPE_EVIDENCE
            || !Number.isSafeInteger(transition.argumentIndex) || transition.argumentIndex < 0
            || typeof transition.storeRef !== 'string' || !/^ir:.+/.test(transition.storeRef)
            || typeof transition.callRef !== 'string' || !/^ir:.+/.test(transition.callRef)
            || transition.callRef !== `ir:${transition.after.clobberingInstructionId}`
            || typeof transition.argumentRef !== 'string' || !/^ssa:def:.+/.test(transition.argumentRef)
            || !proof || Object.keys(proof).length !== 4 || typeof proof.must !== 'boolean' || typeof proof.may !== 'boolean'
            || (!proof.must && !proof.may) || (proof.offset !== null && (typeof proof.offset !== 'string' || !/^-?\d+$/.test(proof.offset)))
            || (proof.via !== null && typeof proof.via !== 'string')
            || transition.canonicalValuesRetained !== true || transition.canonicalMemoryUnchanged !== true
            || !['complete', 'incomplete'].includes(transition.completeness)
            || ['consumedRefs', 'producedRefs'].some(key => !Array.isArray(transition[key]) || !transition[key].length
              || transition[key].some(ref => typeof ref !== 'string' || !/^(ir|ssa:def):.+/.test(ref))
              || new Set(transition[key]).size !== transition[key].length)
            || transition.producedRefs.length !== 1 || !transition.producedRefs[0].startsWith('ir:')
            || !transition.consumedRefs.includes(transition.producedRefs[0])
            || transition.completeness === 'complete' && ![transition.storeRef, transition.callRef, transition.argumentRef].every(ref => transition.consumedRefs.includes(ref))
            || record.originHistory || record.renderedRemoval || record.suppressedRender || record.publicStateTransition || record.abiStateTransition || record.publicLocationTransition || record.typedCallResultTransition
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-stack-escape-history');
      }
      if (record?.kind === 'abi-argument-binding' || record?.abiBindingTransition) {
        const transition = record.abiBindingTransition;
        const ref = value => typeof value === 'string' && /^ssa:def:.+/.test(value);
        const refs = values => Array.isArray(values) && values.length <= 512 && values.every(ref);
        const selections = transition?.selections;
        if (record.kind !== 'abi-argument-binding' || transition?.scope !== 'compatibility-abi-binding'
            || !['call', 'return'].includes(transition.direction)
            || record.rule !== (transition.direction === 'call' ? 'attach-canonical-call-arguments' : 'attach-canonical-function-return')
            || record.proof !== 'observed-abi-argument-binding-not-new-abi-proof'
            || !Number.isSafeInteger(transition.ordinal) || transition.ordinal < 0
            || !(transition.direction === 'call' ? ['bound', 'empty'] : ['bound', 'no-scalar-location', 'no-reaching-value']).includes(transition.outcome)
            || !refs(transition.beforeRefs) || !refs(transition.afterRefs)
            || new Set(transition.afterRefs).size !== transition.afterRefs.length
            || transition.direction === 'return' && transition.afterRefs.length > 1
            || (transition.outcome === 'bound') !== (transition.afterRefs.length > 0)
            || !Array.isArray(selections) || selections.length > 512 || selections.some((item, index) => !item
              || !Number.isSafeInteger(item.index) || item.index < 0 || index > 0 && selections[index - 1].index >= item.index
              || (item.reg !== null && typeof item.reg !== 'string') || (item.bits !== null && (!Number.isSafeInteger(item.bits) || item.bits <= 0))
              || !['selected', 'duplicate-value', 'no-register', 'no-reaching-value'].includes(item.outcome)
              || ['possible', 'exact', 'mustUse'].some(key => item[key] !== null && typeof item[key] !== 'boolean')
              || !refs(item.candidateRefs) || new Set(item.candidateRefs).size !== item.candidateRefs.length
              || (item.valueRef !== null && !ref(item.valueRef))
              || (['selected', 'duplicate-value'].includes(item.outcome) ? !item.valueRef || item.candidateRefs[0] !== item.valueRef : item.valueRef !== null)
              || item.outcome === 'no-register' && (item.reg !== null && item.reg !== '' || item.candidateRefs.length))
            || transition.canonicalValuesRetained !== true || transition.newCanonicalValue !== false
            || !['complete', 'incomplete'].includes(transition.completeness)
            || !Array.isArray(transition.consumedRefs) || !transition.consumedRefs.length
            || transition.consumedRefs.some(value => typeof value !== 'string' || !/^(ir|ssa:def):.+/.test(value))
            || new Set(transition.consumedRefs).size !== transition.consumedRefs.length
            || !Array.isArray(transition.producedRefs) || transition.producedRefs.length !== 1
            || typeof transition.producedRefs[0] !== 'string' || !/^ir:.+/.test(transition.producedRefs[0])
            || !transition.consumedRefs.includes(transition.producedRefs[0])
            || transition.completeness === 'complete' && ([...transition.beforeRefs, ...transition.afterRefs, ...selections.flatMap(item => item.candidateRefs)].some(value => !transition.consumedRefs.includes(value))
              || JSON.stringify(selections.filter(item => item.outcome === 'selected').map(item => item.valueRef)) !== JSON.stringify(transition.afterRefs))
            || record.originHistory || record.renderedRemoval || record.suppressedRender || record.publicStateTransition || record.abiStateTransition || record.publicLocationTransition || record.typedCallResultTransition || record.stackEscapeTransition
            || !Array.isArray(record.producedRefs) || record.producedRefs.length
            || !Array.isArray(record.removedRefs) || record.removedRefs.length) reasons.add('invalid-abi-binding-history');
      }
      const history = record?.originHistory;
      if (!history) continue;
      const removal = record.renderedRemoval;
      if (removal) {
        const valid = removal.scope === 'pre-transform-render' && ['remove', 'suppress'].includes(removal.operation)
          && Number.isSafeInteger(removal.lineIndex) && removal.lineIndex >= 0
          && typeof removal.kind === 'string' && removal.kind.length > 0 && removal.kind.length <= 128;
        const expected = valid && record.renderedBinding === 'producer-bound'
          ? [`before:${witnessOwners.get(record)}:L${removal.lineIndex}:${removal.kind}`] : [];
        if (!valid || !Array.isArray(record.removedRefs) || record.removedRefs.length !== expected.length
            || expected.some((ref, index) => record.removedRefs[index] !== ref || Object.hasOwn(provenanceMap.entities, ref))) {
          reasons.add('invalid-render-removal');
        }
      } else if (record.removedRefs?.length) reasons.add('invalid-render-removal');
      const fields = ['consumedRefs', 'producedRefs', 'elidedRefs'];
      if (history.scope !== 'replacement-expression-source'
          || !['complete', 'incomplete'].includes(history.completeness)
          || !['unresolved', 'producer-bound'].includes(record.renderedBinding)
          || fields.some(field => !Array.isArray(history[field])
            || history[field].some(ref => typeof ref !== 'string' || !/^(row|addr|ir|ssa):.+/.test(ref))
            || new Set(history[field]).size !== history[field].length)) {
        reasons.add('invalid-expression-history');
        continue;
      }
      if (history.completeness !== 'complete') reasons.add('incomplete-expression-history');
      if (!Array.isArray(record.producedRefs)
          || (record.renderedBinding === 'producer-bound') !== (record.producedRefs.length > 0)
          || record.producedRefs.some(ref => !provenanceMap.entities[ref]?.recordRefs?.includes(witnessOwners.get(record)))) {
        reasons.add('inconsistent-expression-binding');
      }
      const expected = history.completeness === 'complete'
        ? history.consumedRefs.filter(ref => !history.producedRefs.includes(ref)) : [];
      if (expected.length !== history.elidedRefs.length || expected.some(ref => !history.elidedRefs.includes(ref))) {
        reasons.add('inconsistent-expression-history');
      }
    }
  }
  if (!validationCancelled) {
    for (const entity of Object.values(provenanceMap.entities)) {
      if (typeof shouldAbort === 'function' && shouldAbort() === true) {
        reasons.add('cancelled');
        validationCancelled = true;
        break;
      }
      if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
        reasons.add('invalid-entity');
        continue;
      }
      if (entity.origins != null && (typeof entity.origins !== 'object' || !Array.isArray(entity.origins.addresses))) {
        reasons.add('invalid-entity-origins');
      }
      if (entity.reasons != null && !Array.isArray(entity.reasons)) {
        reasons.add('invalid-entity-reasons');
      }
      if (entity.complete === false) {
        reasons.add('provenance-loss');
        if (Array.isArray(entity.reasons)) {
          for (const reason of entity.reasons) reasons.add(reason);
        }
      }
    }
  }
  if (provenanceMap.budget?.truncated === true) reasons.add('truncated');
  const attached = validationRecords.filter(record => record?.kind === 'normalized-state-expression').length;
  if (attached || groupedWitnesses || provenanceMap.counts?.attachedPublicStateNormalizations != null) {
    const counts = provenanceMap.counts;
    if (counts?.attachedPublicStateNormalizations !== attached
      || !Number.isSafeInteger(counts?.sourceRecordWitnesses) || !Number.isSafeInteger(counts?.transformRecords)
      || counts.sourceRecordWitnesses !== counts.transformRecords + attached + groupedWitnesses) reasons.add('invalid-attached-public-state-count');
  }
  if (groupedWitnesses || provenanceMap.counts?.groupedExpressionWitnesses != null) {
    if (provenanceMap.counts?.groupedExpressionWitnesses !== groupedWitnesses) reasons.add('invalid-state-consumer-count');
  }
  if (!validationCancelled && provenanceMap.counts?.expressionConsumerWitnesses != null) {
    const consumers = validationRecords.filter(record => Number.isSafeInteger(record?.sourceRecordIndex));
    if (consumers.length !== provenanceMap.counts.expressionConsumerWitnesses || consumers.length > witnessLimit
        || new Set(consumers.map(record => record.sourceRecordIndex)).size !== consumers.length) reasons.add('invalid-state-consumer-count');
  }

  const entityEntries = Object.values(provenanceMap.entities);
  const entityStates = validationCancelled ? [] : entityEntries.slice(0, VALIDATION_ENTITY_STATES_LIMIT).map((entity) => Object.freeze({
    entityKey:entity && typeof entity === 'object' ? (entity.entityKey ?? null) : null,
    complete:entity && typeof entity === 'object' ? entity.complete === true : false,
    reasons:Object.freeze(Array.isArray(entity?.reasons) ? [...entity.reasons] : []),
  }));

  return Object.freeze({
    state:reasons.size === 0 ? 'complete' : 'incomplete',
    entityStates:Object.freeze(entityStates),
    entityStatesTruncated:validationCancelled ? entityEntries.length : Math.max(entityEntries.length - entityStates.length, 0),
    reasons:Object.freeze([...reasons]),
    counts:Object.freeze({
      entities:entityEntries.length,
      transformRecords:Array.isArray(provenanceMap.ledger) ? provenanceMap.ledger.length : 0,
      provenanceLoss:provenanceMap.counts?.provenanceLoss
        ?? entityEntries.filter((entity) => entity?.complete === false).length,
      ...(provenanceMap.counts ?? {}),
    }),
  });
}
