import { mergeOriginSets } from '../../core/identity/origin.js';
import {
  V1_OP, V1_VK, sourceInstructionIds, bytesForBits, classifyCallWithAbi, safeBigInt, unique,
  legacyPublicStateIdentity, addUse, attachArgs, defaultUnknownInstruction, baseInstruction, targetAddress,
} from './semantic-ir-v2-to-v1-core.js';
import { projectLegacyAddress } from './semantic-ir-v2-to-v1-address.js';
import { SEMANTIC_CONTROL_TARGET_COUNTS, dataArityContract } from '../ir/nodes.js';

const MALFORMED_UNDEFINED_RESULT = Object.freeze({
  class:'malformed', mask:'unknown-mask', reason:'malformed-descriptor',
});

function undefinedResultAttribute(attributes) {
  if (attributes == null || typeof attributes !== 'object') return null;
  let machineEffectsProperty;
  try { machineEffectsProperty = Object.getOwnPropertyDescriptor(attributes, 'machineEffects'); }
  catch { return MALFORMED_UNDEFINED_RESULT; }
  if (machineEffectsProperty == null) return null;
  if (!Object.hasOwn(machineEffectsProperty, 'value')) return MALFORMED_UNDEFINED_RESULT;
  const machineEffects = machineEffectsProperty.value;
  if (machineEffects == null || typeof machineEffects !== 'object') return null;
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(machineEffects, 'undefinedResult'); }
  catch { return MALFORMED_UNDEFINED_RESULT; }
  if (descriptor == null) return null;
  if (!Object.hasOwn(descriptor, 'value') || descriptor.value == null) return MALFORMED_UNDEFINED_RESULT;
  return descriptor.value;
}

const STRICT_FLOAT_LITERAL = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;


function inputArityMismatch(node) {
  const contract = dataArityContract(node.kind, node.operator);
  if (!contract) return false;
  const [min, max] = contract.inputs;
  if (node.inputs.length > (max == null ? Number.POSITIVE_INFINITY : max)) return true;
  return node.completeness === 'complete' && node.inputs.length < min;
}

function finiteFloatValue(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value;
  }
  if (typeof value !== 'string' || !STRICT_FLOAT_LITERAL.test(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const significand = value.split(/[eE]/, 1)[0];
  if (number === 0 && /[1-9]/.test(significand)) return null;
  return number;
}

function bitPatternBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value !== 'string' || !/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}

function supportedFloatFormat(format, widthBits) {
  if (![16, 32, 64].includes(widthBits) || typeof format !== 'string') return false;
  return format === 'ieee754' || format === `ieee754-binary${widthBits}`;
}

function decodeFloatBitPattern(bitPattern, widthBits, format) {
  if (!supportedFloatFormat(format, widthBits)) return null;
  const bits = bitPatternBigInt(bitPattern);
  if (bits == null || bits < 0n || bits >= (1n << BigInt(widthBits))) return null;
  if (widthBits === 64 || widthBits === 32) {
    const buffer = new ArrayBuffer(widthBits / 8);
    const view = new DataView(buffer);
    if (widthBits === 64) {
      view.setBigUint64(0, bits, true);
      return finiteFloatValue(view.getFloat64(0, true));
    }
    view.setUint32(0, Number(bits), true);
    return finiteFloatValue(view.getFloat32(0, true));
  }

  const sign = (bits & 0x8000n) === 0n ? 1 : -1;
  const exponent = Number((bits >> 10n) & 0x1fn);
  const fraction = Number(bits & 0x3ffn);
  if (exponent === 0x1f) return null;
  if (exponent === 0) return finiteFloatValue(sign < 0 ? (fraction === 0 ? -0 : -fraction * 2 ** -24) : fraction * 2 ** -24);
  return finiteFloatValue(sign * (1 + fraction / 2 ** 10) * 2 ** (exponent - 15));
}

function canonicalFloatPayload(raw, constKind) {
  const widthBits = raw.widthBits;
  const format = raw.format;
  if (!Number.isSafeInteger(widthBits) || !supportedFloatFormat(format, widthBits)) {
    return { value: null, float: null, constKind: null };
  }

  const hasSemanticValue = raw.semanticValue != null;
  const hasBitPattern = raw.bitPattern != null;
  const semanticValue = hasSemanticValue ? finiteFloatValue(raw.semanticValue) : null;
  const bitPatternValue = hasBitPattern ? decodeFloatBitPattern(raw.bitPattern, widthBits, format) : null;
  if (hasSemanticValue && hasBitPattern) {
    if (semanticValue == null || bitPatternValue == null || !Object.is(semanticValue, bitPatternValue)) {
      return { value: null, float: null, constKind: null };
    }
    return { value: null, float: semanticValue, constKind: constKind ?? 'float' };
  }
  if (hasSemanticValue && semanticValue != null) {
    return { value: null, float: semanticValue, constKind: constKind ?? 'float' };
  }
  if (hasBitPattern && bitPatternValue != null) {
    return { value: null, float: bitPatternValue, constKind: constKind ?? 'float' };
  }
  return { value: null, float: null, constKind: null };
}

function constantPayload(node, machineType = null) {
  const attrs = node?.attributes || {};
  const metadata = node?.metadata || {};
  const operation = attrs.machineEffects?.operationMetadata || {};
  const constKind = attrs.constKind ?? metadata.constKind ?? null;
  const isFloat = machineType?.kind === 'float' || constKind === 'float';
  const raw = attrs.value ?? attrs.constant ?? attrs.address
    ?? operation.value ?? operation.constant ?? operation.address
    ?? metadata.value ?? metadata.constant ?? metadata.address;
  if (raw == null) return { value: null, float: null, constKind: null };
  if (raw?.kind === 'float' && typeof raw === 'object' && !Array.isArray(raw)) {
    return canonicalFloatPayload(raw, constKind);
  }
  const integer = safeBigInt(raw);
  if (integer != null && !isFloat) return { value: integer, float: null, constKind };
  const number = finiteFloatValue(raw);
  // An integer-valued float such as 2^53 is valid when the canonical type says
  // float, even though JavaScript cannot use it as an exact integer identity.
  if (number != null
      && (!Number.isInteger(number) || Number.isSafeInteger(number) || isFloat)) {
    return { value: null, float: number, constKind: constKind ?? 'float' };
  }
  return { value: null, float: null, constKind: null };
}

function operationMetadata(node) { return node?.attributes?.machineEffects?.operationMetadata ?? {}; }
function bundleMetadata(node) { return node?.attributes?.machineEffects?.bundleMetadata ?? {}; }
function machineControl(node) { return node?.attributes?.machineControlEffect ?? null; }

function conditionCode(node) {
  const attrs = node?.attributes || {};
  const op = operationMetadata(node);
  const bundle = bundleMetadata(node);
  return attrs.conditionCode ?? op.conditionCode ?? op.condition ?? bundle.conditionCode ?? bundle.condition ?? null;
}

function exactPredicateToken(value) {
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase();
  return token || null;
}

function comparisonPredicate(node) {
  const attrs = node?.attributes || {};
  const op = operationMetadata(node);
  const direct = attrs.predicate ?? op.predicate ?? attrs.comparison ?? null;
  if (direct != null) return exactPredicateToken(direct);
  const text = String(node?.operator ?? '').toLowerCase();
  const parts = text.split(/[.:/]/);
  return parts.length > 1 ? parts.at(-1) : null;
}

function comparisonSignedness(node) {
  const attrs = node?.attributes || {};
  const op = operationMetadata(node);
  return attrs.signed ?? op.signed ?? null;
}

function conditionFromCompare(node) {
  const predicate = comparisonPredicate(node);
  const signed = comparisonSignedness(node);
  if (predicate === 'eq' || predicate === '==' || predicate === 'equal') return 'eq';
  if (predicate === 'ne' || predicate === '!=' || predicate === 'not-equal') return 'ne';
  if (['lt','<','slt','ult'].includes(predicate)) return predicate === 'ult' || signed === false ? 'lo' : signed === true || predicate === 'slt' ? 'lt' : null;
  if (['le','<=','sle','ule'].includes(predicate)) return predicate === 'ule' || signed === false ? 'ls' : signed === true || predicate === 'sle' ? 'le' : null;
  if (['gt','>','sgt','ugt'].includes(predicate)) return predicate === 'ugt' || signed === false ? 'hi' : signed === true || predicate === 'sgt' ? 'gt' : null;
  if (['ge','>=','sge','uge'].includes(predicate)) return predicate === 'uge' || signed === false ? 'hs' : signed === true || predicate === 'sge' ? 'ge' : null;
  return null;
}

function constForValue(valueId, context) {
  const producer = context.producerByValueId.get(valueId) ?? null;
  const machineType = producer?.outputs?.[0] == null
    ? null
    : context.valuesById.get(producer.outputs[0])?.machineType ?? null;
  return producer?.kind === 'const' ? constantPayload(producer, machineType).value : null;
}

function sameComparisonOperand(leftId, rightId, context) {
  if (leftId === rightId) return true;
  const left = constForValue(leftId, context);
  const right = constForValue(rightId, context);
  // Lowering can emit the immediate separately for the result and flag DAGs.
  // Distinct dynamic values are not equivalent merely because they render alike.
  return left != null && right != null && left === right
    && context.valuesById.get(leftId)?.bits === context.valuesById.get(rightId)?.bits
    && Number.isInteger(context.valuesById.get(leftId)?.bits);
}

const COMPARISON_CARRIER_MAX_DEPTH = 128;

function comparisonCarrier(valueId, context, active = new Set(), depth = 0) {
  if (!valueId || depth > COMPARISON_CARRIER_MAX_DEPTH || active.has(valueId)) return null;
  const memo = context.comparisonCarrierMemo || (context.comparisonCarrierMemo = new Map());
  if (memo.has(valueId)) return memo.get(valueId);
  active.add(valueId);
  const producer = context.producerByValueId.get(valueId) ?? null;
  let result = null;
  if (producer) {
    const direct = context.comparisonCarrierByNodeId.get(producer.id) ?? null;
    if (direct) result = { value: direct, compareNode: producer };
    else if (producer.kind === 'intrinsic'
        && ['x86.flags.add', 'x86.flags.sub', 'x86.flags.cmp'].includes(producer.operator)
        && producer.inputs?.length === 3 && producer.outputs?.length === 6
        && operationMetadata(producer).carryInput === false
        && operationMetadata(producer).semanticModel === 'intel-x86-add-sub-flags/v1') {
      // Preserve the existing exact x86 non-carry display carrier, but follow
      // only this flag producer's numeric result. Never search arbitrary old
      // comparisons through opaque intrinsics, ADC/SBB, or conditional flags.
      const numeric = context.producerByValueId.get(producer.inputs[2]);
      const comparison = numeric && context.comparisonCarrierByNodeId.get(numeric.id);
      const operation = producer.operator === 'x86.flags.add' ? 'add' : 'sub';
      if (comparison && numeric.kind === 'binary' && numeric.operator === operation
          && numeric.inputs?.length === 2
          && sameComparisonOperand(numeric.inputs[0], producer.inputs[0], context)
          && sameComparisonOperand(numeric.inputs[1], producer.inputs[1], context)
          && producer.outputs.every(id => context.valuesById.get(id)?.bits === 1)) {
        result = { value: comparison, compareNode: numeric };
      }
    } else if (producer.kind === 'select') {
      const bundle = bundleMetadata(producer);
      const cc = conditionCode(producer);
      if (producer.inputs?.length === 3
          && (bundle.operation === 'ccmp' || bundle.operation === 'ccmn')
          && cc != null && bundle.fallbackNzcv != null) {
        // Preserve the conditional-compare carrier produced by the ccmp/ccmn
        // inner add-with-carry compare (whose OP.CMP carries conditional
        // metadata) rather than returning null or borrowing the older guard.
        const inner = comparisonCarrier(producer.inputs[1], context, active, depth + 1);
        if (inner?.value) result = inner;
      } else {
        // Other conditional selects (e.g., FCCMP, CSEL) must not borrow an
        // older unconditional display CMP.
        result = null;
      }
    } else if (producer.kind === 'intrinsic'
        && !['extract-bit','is-zero','not-bool','and-bool','or-bool','equal-bool'].includes(producer.operator)) {
      // An opaque producer does not mean its incoming comparison.
      // In particular, dynamic carry and FCCMP results must not borrow an
      // older unconditional display CMP.
      result = null;
    } else if (producer.kind === 'state-read') {
      const localCarrier = context.stateReadComparisonCarrierByValueId?.get(valueId) ?? null;
      if (localCarrier?.value) {
        result = localCarrier;
      } else {
        const use = context.stateProjection.readUseByNodeId.get(producer.id) ?? null;
        const reaching = use == null ? null : context.stateProjection.definitionByValueId.get(use.valueId) ?? null;
        const sourceValueId = reaching?.proof?.sourceSemanticValueId ?? null;
        if (sourceValueId) result = comparisonCarrier(sourceValueId, context, active, depth + 1);
      }
    } else {
      const candidates = [];
      for (const inputId of producer.inputs || []) {
        const candidate = comparisonCarrier(inputId, context, active, depth + 1);
        if (candidate) candidates.push(candidate);
      }
      const uniqueById = new Map(candidates.map((candidate) => [candidate.value.id, candidate]));
      if (uniqueById.size === 1) result = uniqueById.values().next().value;
    }
  }
  active.delete(valueId);
  if (active.size === 0 || result !== null) memo.set(valueId, result);
  return result;
}

function zeroCondition(valueId, context) {
  const producer = context.producerByValueId.get(valueId) ?? null;
  if (producer?.kind === 'intrinsic' && producer.operator === 'is-zero' && producer.inputs?.length === 1) {
    return { kind: 'cbz', testedValueId: producer.inputs[0], producer };
  }
  // AArch64 TBNZ lifts its control condition to the tested bit itself: the
  // semantic condition value IS `extract-bit(value, bit)`, so the branch is
  // taken exactly when that value is nonzero. TBZ is already covered above by
  // its `is-zero(extract-bit(...))` shape. Rendering the very same value as a
  // `!= 0` predicate is the identity of this node, not an inference about the
  // producer, so no flag source is assumed here.
  if (producer?.kind === 'intrinsic' && producer.operator === 'extract-bit' && producer.inputs?.length === 1) {
    return { kind: 'cbnz', testedValueId: valueId, producer };
  }
  if (producer?.kind === 'intrinsic' && producer.operator === 'not-bool' && producer.inputs?.length === 1) {
    const nested = context.producerByValueId.get(producer.inputs[0]) ?? null;
    if (nested?.kind === 'intrinsic' && nested.operator === 'is-zero' && nested.inputs?.length === 1) {
      return { kind: 'cbnz', testedValueId: nested.inputs[0], producer };
    }
  }
  return null;
}

function semanticReadWithinPreservedLowBits(node, preservedLowBits, context) {
  if (!Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) return false;
  const outId = node.outputs?.[0] ?? null;
  const readBits = outId == null ? null : context.valuesById.get(outId)?.bits ?? null;
  if (Number.isSafeInteger(readBits) && readBits > 0 && readBits <= preservedLowBits) return true;
  const consumers = outId == null ? null : context.consumersByValueId?.get(outId) ?? null;
  if (!Array.isArray(consumers) || consumers.length === 0) return false;
  return consumers.every((consumer) => {
    if (!consumer || consumer.kind !== 'extract') return false;
    if (!Array.isArray(consumer.inputs) || consumer.inputs.length !== 1 || consumer.inputs[0] !== outId) return false;
    const consumerAttrs = consumer.attributes || {};
    const consumerMeta = operationMetadata(consumer);
    const lsb = consumerAttrs.lsb ?? consumerAttrs.offset ?? consumerMeta.lsb ?? consumerMeta.bit ?? null;
    const width = consumerAttrs.width ?? consumerAttrs.fieldWidth ?? consumerMeta.width
      ?? consumerMeta.widthBits ?? consumerMeta.fieldWidth
      ?? context.valuesById.get(consumer.outputs?.[0])?.bits ?? null;
    return Number.isSafeInteger(lsb) && lsb >= 0
      && Number.isSafeInteger(width) && width > 0
      && lsb + width <= preservedLowBits;
  });
}

function localPhysicalStateSource(node, context) {
  const identity = legacyPublicStateIdentity(node.variable);
  if (!identity) return null;
  const current = context.physicalStateCurrent?.get(identity) ?? null;
  if (!current) return null;
  if (current.preservedLowBits != null && !semanticReadWithinPreservedLowBits(node, current.preservedLowBits, context)) {
    return null;
  }
  const readBits = context.valuesById.get(node.outputs?.[0])?.bits ?? null;
  const sourceValueId = current.sourceSemanticValueId ?? null;
  const source = sourceValueId == null ? null : context.valuesById.get(sourceValueId) ?? null;
  if (source && source.bits === readBits) return source;
  const producer = sourceValueId == null ? null : context.producerByValueId.get(sourceValueId) ?? null;
  if (producer?.kind === 'zext' && producer.inputs?.length === 1) {
    const inner = context.valuesById.get(producer.inputs[0]) ?? null;
    const fromBits = Number(producer.attributes?.fromBits ?? operationMetadata(producer).fromBits ?? inner?.bits ?? 0) || null;
    const toBits = Number(producer.attributes?.toBits ?? operationMetadata(producer).toBits ?? source?.bits ?? 0) || null;
    if (inner && readBits != null && fromBits === readBits && toBits === source?.bits) return inner;
  }
  if (current.value?.bits === readBits) return current.value;
  return null;
}

function recordPhysicalStateWrite(node, destination, context) {
  const identity = legacyPublicStateIdentity(node.variable);
  if (!identity || !context.physicalStateCurrent) return;
  context.physicalStateCurrent.set(identity, {
    value: destination,
    sourceSemanticValueId: node.inputs?.[0] ?? null,
    origin: node.origin,
  });
}

function preservePartialPhysicalState(identity, partial, context) {
  if (!identity || !partial || !context.physicalStateCurrent) return;
  const preservedLowBits = Number(partial.preservedLowBits);
  if (!Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) {
    clearPhysicalState({ key: identity }, context);
    return;
  }
  const current = context.physicalStateCurrent.get(identity);
  if (!current) return;
  const nextPreservedLowBits = current.preservedLowBits == null
    ? preservedLowBits
    : Math.min(current.preservedLowBits, preservedLowBits);
  context.physicalStateCurrent.set(identity, {
    ...current,
    preservedLowBits: nextPreservedLowBits,
    partialVectorClobber: partial,
  });
}

function clearPhysicalState(variable, context) {
  const identity = legacyPublicStateIdentity(variable);
  if (identity && context.physicalStateCurrent) {
    context.physicalStateCurrent.delete(identity);
    if (identity === 'nzcv') {
      for (const flagId of ['NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']) {
        context.physicalStateCurrent.delete(flagId);
      }
    }
  }
}

export function addWithCarryOperands(node, context) {
  const intrinsic = node.intrinsic;
  if (node.operator !== 'add-with-carry' || node.inputs?.length !== 3 || node.outputs?.length !== 3
      || intrinsic?.inputs?.length !== 3 || intrinsic.outputs?.length !== 3
      || intrinsic.inputs.some((id, index) => id !== node.inputs[index])
      || intrinsic.outputs.some((id, index) => id !== node.outputs[index])
      || intrinsic.determinism !== 'deterministic' || intrinsic.stateReads?.length !== 0
      || intrinsic.stateWrites?.length !== 0 || intrinsic.controlEffects?.length !== 0
      || intrinsic.memoryRead?.scope !== 'none' || intrinsic.memoryWrite?.scope !== 'none') return null;
  const metadata = operationMetadata(node);
  const subtract = metadata.subtract === true;
  const carry = constForValue(node.inputs[2], context);
  // An explicit constant carry of 0/1 uses the plain arithmetic form when
  // matching the subtraction direction. A dynamic incoming NZCV.C value (or
  // non-plain constant carry) is projected through the pure zero-extended carry
  // sequence (exact-dynamic-add-with-carry-intrinsic). Any unmodelled or non-0/1
  // constant fails closed.
  if (carry != null && carry !== 0n && carry !== 1n) return null;
  const plainArithmetic = carry != null && carry === (subtract ? 1n : 0n);
  let rhsId = node.inputs[1];
  if (subtract) {
    const rhsProducer = context.producerByValueId.get(rhsId) ?? null;
    if (rhsProducer?.kind !== 'unary' || rhsProducer.operator !== 'not' || rhsProducer.inputs?.length !== 1) return null;
    rhsId = rhsProducer.inputs[0];
  }
  const lhs = context.valuesById.get(node.inputs[0]) ?? null;
  const rhs = context.valuesById.get(rhsId) ?? null;
  const carryInput = context.valuesById.get(node.inputs[2]);
  const canonicalRhs = context.valuesById.get(node.inputs[1]);
  const result = context.valuesById.get(node.outputs[0]);
  if (!lhs || !rhs || !result || !canonicalRhs || !Number.isSafeInteger(result.bits)
      || result.bits < 1 || result.bits > 64 || canonicalRhs.bits !== result.bits
      || lhs.bits !== rhs.bits || lhs.bits !== result.bits
      || carryInput?.bits !== 1 || context.valuesById.get(node.outputs[1])?.bits !== 1
      || context.valuesById.get(node.outputs[2])?.bits !== 1) return null;
  return { lhs, rhs, canonicalRhs, carryInput, subtract, plainArithmetic };
}

function hasRegisterStateWriteForValue(valueId, context) {
  if (context.registerStateWriteValueIds) return context.registerStateWriteValueIds.has(valueId);
  return context.ir.nodes.some((candidate) => candidate.kind === 'state-write'
    && candidate.inputs?.[0] === valueId
    && candidate.variable?.physicalIdentity?.kind === 'register');
}

function valueIsConsumedByOtherNode(valueId, node, context) {
  if (context.firstConsumerNodeByValueId) {
    const first = context.firstConsumerNodeByValueId.get(valueId);
    return first != null && (first !== node.id || context.multiConsumerNodeValueIds?.has(valueId));
  }
  return context.ir.nodes.some((candidate) => candidate.id !== node.id && candidate.inputs?.includes(valueId));
}

// A deterministic value projection is only a faithful stand-in for the
// intrinsic when the intrinsic declares no effects beyond its value
// computation. Any declared state/memory/control effect must take the
// conservative intrinsic path so clobbers, memory barriers and physical
// state invalidation are preserved instead of silently discarded (#5386).
const SCALAR_FP_VIEW_RE = /^[sd](?:[0-9]|[12][0-9]|3[01])$/i;
const ANY_FP_REG_RE = /^[bhsdqv](?:[0-9]|[12][0-9]|3[01])$/i;

function isScalarFpRegisterName(name) {
  return typeof name === 'string' && SCALAR_FP_VIEW_RE.test(name.trim());
}

function isAnyFpRegisterName(name) {
  return typeof name === 'string' && ANY_FP_REG_RE.test(name.trim());
}

function isFpStateVariable(variable) {
  if (!variable || typeof variable !== 'object') return false;
  const regId = variable.physicalIdentity?.registerId ?? legacyPublicStateIdentity(variable);
  return isAnyFpRegisterName(regId);
}

const frozenNodeConsumersCache = new WeakMap();
function consumersMapForContext(context) {
  if (context.consumersByValueId) return context.consumersByValueId;
  const nodes = context.ir?.nodes;
  if (!Array.isArray(nodes)) return null;
  const frozen = Object.isFrozen(nodes);
  if (frozen) {
    const cached = frozenNodeConsumersCache.get(nodes);
    if (cached) return cached;
  }
  const index = new Map();
  for (let i = 0; i < nodes.length; i += 1) {
    const candidate = nodes[i];
    const inputs = candidate?.inputs;
    if (!Array.isArray(inputs) || inputs.length === 0) continue;
    let seenInputs = null;
    for (let j = 0; j < inputs.length; j += 1) {
      const inputId = inputs[j];
      if (j > 0) {
        if (seenInputs === null) {
          if (inputId === inputs[0]) continue;
          if (inputs.length > 2) { seenInputs = new Set([inputs[0], inputId]); }
        } else {
          if (seenInputs.has(inputId)) continue;
          seenInputs.add(inputId);
        }
      }
      let list = index.get(inputId);
      if (!list) { list = []; index.set(inputId, list); }
      list.push(candidate);
    }
  }
  if (frozen) frozenNodeConsumersCache.set(nodes, index);
  return index;
}

function valueWritesToScalarFpReg(valueId, context, maxDepth = 3) {
  if (valueId == null || !context) return false;
  const consumersByValueId = consumersMapForContext(context);
  if (!consumersByValueId) return false;
  const visited = new Set();
  const queue = [{ id: valueId, depth: 0 }];
  let head = 0;
  while (head < queue.length) {
    const { id, depth } = queue[head++];
    if (id == null || visited.has(id) || depth > maxDepth) continue;
    visited.add(id);
    const consumers = consumersByValueId.get(id);
    if (!consumers) continue;
    for (let i = 0; i < consumers.length; i += 1) {
      const consumer = consumers[i];
      if (!consumer) continue;
      if (consumer.kind === 'state-write') {
        const meta = operationMetadata(consumer);
        const view = meta.architecturalViewWritten ?? meta.architecturalViewWrite ?? meta.view ?? null;
        if (isScalarFpRegisterName(view) || isFpStateVariable(consumer.variable)) return true;
        continue;
      }
      if (consumer.kind === 'zext' || consumer.kind === 'copy' || consumer.kind === 'bitcast') {
        for (const outId of consumer.outputs || []) queue.push({ id: outId, depth: depth + 1 });
      }
    }
  }
  return false;
}

function valueReadsFromScalarFpReg(valueId, context, maxDepth = 3) {
  if (valueId == null || !context) return false;
  let curId = valueId;
  const visited = new Set();
  for (let depth = 0; depth <= maxDepth && curId != null && !visited.has(curId); depth++) {
    visited.add(curId);
    const producer = context.producerByValueId?.get(curId) ?? null;
    if (!producer) break;
    if (producer.kind === 'state-read') {
      const meta = operationMetadata(producer);
      const view = meta.architecturalViewRead ?? meta.view ?? null;
      if (isScalarFpRegisterName(view) || isFpStateVariable(producer.variable)) return true;
      break;
    }
    if ((producer.kind === 'trunc' || producer.kind === 'copy' || producer.kind === 'bitcast') && producer.inputs?.length === 1) {
      const meta = operationMetadata(producer);
      if (meta.purpose === 'arm64-fp-register-view') return true;
      curId = producer.inputs[0];
      continue;
    }
    break;
  }
  return false;
}

function constBitvectorForBitcopy(valueId, inputValue, context, widthBits) {
  const direct = constForValue(valueId, context);
  if (direct != null) return direct;
  if (inputValue?.const != null) return safeBigInt(inputValue.const);
  let curId = valueId;
  let narrowestBits = null;
  const visited = new Set();
  for (let depth = 0; depth < 4 && curId != null && !visited.has(curId); depth++) {
    visited.add(curId);
    const producer = context.producerByValueId?.get(curId) ?? null;
    if (!producer) break;
    if (producer.kind === 'const') {
      let val = constForValue(curId, context);
      if (val != null) {
        if (narrowestBits != null) val = BigInt.asUintN(narrowestBits, val);
        return widthBits ? BigInt.asUintN(widthBits, val) : val;
      }
      break;
    }
    if ((producer.kind === 'trunc' || producer.kind === 'zext' || producer.kind === 'copy' || producer.kind === 'bitcast')
        && producer.inputs?.length === 1) {
      if (producer.kind === 'trunc') {
        const outBits = Number(context.valuesById?.get(curId)?.machineType?.widthBits ?? 0);
        if (Number.isSafeInteger(outBits) && outBits > 0) {
          narrowestBits = narrowestBits == null ? outBits : Math.min(narrowestBits, outBits);
        }
      }
      curId = producer.inputs[0];
      continue;
    }
    break;
  }
  return null;
}

function projectArm64FpBitcopy(node, context, inst, setBasic, primaryOutput, inputValues) {
  if (node.operator !== 'arm64.fp.bitcopy' || inputValues.length !== 1) return false;
  const opMeta = operationMetadata(node);
  const bundle = bundleMetadata(node);
  const inputVal = inputValues[0];
  const widthBits = Number(primaryOutput?.bits ?? inputVal?.bits ?? bundle.widthBits ?? 0) || null;
  const dstView = opMeta.architecturalViewWritten ?? opMeta.architecturalViewWrite ?? opMeta.view ?? null;
  const srcView = opMeta.architecturalViewRead ?? null;
  const dstIsFp = opMeta.dstClass === 'fp'
    || primaryOutput?.machineType?.kind === 'float'
    || isAnyFpRegisterName(primaryOutput?.reg)
    || isScalarFpRegisterName(dstView)
    || valueWritesToScalarFpReg(node.outputs?.[0], context);
  const srcIsFp = opMeta.srcClass === 'fp'
    || inputVal?.machineType?.kind === 'float'
    || isAnyFpRegisterName(inputVal?.reg)
    || isScalarFpRegisterName(srcView)
    || valueReadsFromScalarFpReg(node.inputs?.[0], context);

  if (dstIsFp && (widthBits === 32 || widthBits === 64)) {
    const rawConst = constBitvectorForBitcopy(node.inputs?.[0], inputVal, context, widthBits);
    if (rawConst != null) {
      const masked = BigInt.asUintN(widthBits, rawConst);
      const decoded = decodeFloatBitPattern(masked, widthBits, 'ieee754');
      if (decoded != null) {
        setBasic(V1_OP.CONST, null, []);
        inst.bits = widthBits;
        inst.extra.value = null;
        inst.extra.float = decoded;
        inst.extra.constKind = 'float';
        inst.extra.compatSource = 'exact-arm64-fp-bitcopy-const';
        if (primaryOutput) {
          primaryOutput.float = decoded;
          primaryOutput.floatConst = decoded;
          primaryOutput.constKind = 'float';
        }
        return true;
      }
    }
  }

  setBasic(V1_OP.MOV, 'fmov', inputValues.slice(0, 1));
  if (widthBits) inst.bits = widthBits;
  inst.extra.float = true;
  if (srcIsFp && dstIsFp) {
    inst.extra.compatSource = 'exact-arm64-fp-bitcopy-mov';
  } else {
    inst.extra.bitcopy = true;
    if (srcIsFp !== dstIsFp && (widthBits === 32 || widthBits === 64)) {
      inst.extra.scalarFpBitcopy = srcIsFp ? 'toInteger' : 'toFloat';
    }
    inst.extra.compatSource = 'exact-arm64-fp-bitcopy-transfer';
  }
  return true;
}

function intrinsicDeclaresSideEffects(intrinsic) {
  if (!intrinsic || typeof intrinsic !== 'object') return true;
  if (intrinsic.determinism !== 'deterministic') return true;
  if ((intrinsic.stateReads?.length ?? 0) > 0) return true;
  if ((intrinsic.stateWrites?.length ?? 0) > 0) return true;
  if (intrinsic.memoryRead?.scope != null && intrinsic.memoryRead.scope !== 'none') return true;
  if (intrinsic.memoryWrite?.scope != null && intrinsic.memoryWrite.scope !== 'none') return true;
  if ((intrinsic.controlEffects?.length ?? 0) > 0) return true;
  return false;
}

function deterministicIntrinsicProjection(node, context, inst, setBasic, primaryOutput, inputValues) {
  if (intrinsicDeclaresSideEffects(node.intrinsic)) return false;
  const op = node.operator;
  if (op === 'not-bool') { setBasic(V1_OP.UN, 'not'); return true; }
  if (op === 'and-bool') { setBasic(V1_OP.BIN, 'and'); return true; }
  if (op === 'or-bool') { setBasic(V1_OP.BIN, 'or'); return true; }
  if (op === 'equal-bool') { setBasic(V1_OP.BIN, 'eq'); return true; }
  if (op === 'is-zero') { setBasic(V1_OP.UN, 'is-zero'); return true; }
  if (op === 'extract-bit' && inputValues.length >= 1) {
    setBasic(V1_OP.BFX, 'extract');
    const bit = operationMetadata(node).bit;
    inst.extra.lsb = typeof bit === 'number' && Number.isSafeInteger(bit) && bit >= 0 ? bit : null;
    inst.extra.width = 1;
    inst.extra.signed = false;
    return true;
  }
  if (op === 'arm64.fp.clear-sign-bit' && inputValues.length === 1) {
    setBasic(V1_OP.UN, 'fabs');
    inst.extra.float = true;
    inst.extra.compatSource = 'exact-arm64-scalar-fp-bitwise';
    return true;
  }
  if (op === 'arm64.fp.toggle-sign-bit' && inputValues.length === 1) {
    setBasic(V1_OP.UN, 'fneg');
    inst.extra.float = true;
    inst.extra.compatSource = 'exact-arm64-scalar-fp-bitwise';
    return true;
  }
  if (op === 'arm64.fp.bitcopy' && inputValues.length === 1) {
    return projectArm64FpBitcopy(node, context, inst, setBasic, primaryOutput, inputValues);
  }
  if (inputValues.length >= 1) {
    const metadata = operationMetadata(node);
    const alias = typeof metadata.alias === 'string' ? metadata.alias.toLowerCase() : null;
    if (alias === 'ubfx' || alias === 'sbfx') {
      const lsb = metadata.immr;
      const imms = metadata.imms;
      const fieldWidth = Number.isSafeInteger(lsb) && Number.isSafeInteger(imms) && imms >= lsb ? imms - lsb + 1 : null;
      const outputBits = primaryOutput?.bits;
      if (!Number.isSafeInteger(lsb) || lsb < 0 || !Number.isSafeInteger(imms) || !Number.isSafeInteger(fieldWidth) || fieldWidth <= 0
          || !Number.isSafeInteger(outputBits) || outputBits <= 0 || lsb + fieldWidth > outputBits) return false;
      setBasic(V1_OP.BFX, 'extract');
      inst.extra.lsb = lsb;
      inst.extra.width = fieldWidth;
      inst.extra.signed = alias === 'sbfx';
      inst.extra.bitfieldKind = alias;
      inst.extra.compatSource = 'exact-machine-bitfield-metadata';
      return true;
    }
    if (alias === 'ubfiz' || alias === 'sbfiz') {
      const immr = metadata.immr;
      const imms = metadata.imms;
      const outputBits = primaryOutput?.bits;
      if (!Number.isSafeInteger(immr) || immr < 0 || !Number.isSafeInteger(imms) || imms < 0
          || !Number.isSafeInteger(outputBits) || outputBits <= 0 || immr >= outputBits) return false;
      const lsb = (outputBits - immr) % outputBits;
      const fieldWidth = imms + 1;
      if (!Number.isSafeInteger(fieldWidth) || fieldWidth <= 0 || lsb + fieldWidth > outputBits) return false;
      setBasic(V1_OP.BFX, 'extract');
      inst.extra.lsb = lsb;
      inst.extra.width = fieldWidth;
      inst.extra.signed = alias === 'sbfiz';
      inst.extra.toward = 'left';
      inst.extra.bitfieldKind = alias;
      inst.extra.compatSource = 'exact-machine-bitfield-metadata';
      return true;
    }
  }
  if (op === 'a64-bfm' && inputValues.length === 2) {
    const { alias, immr, imms, wmask } = operationMetadata(node);
    const bits = primaryOutput?.bits;
    if (alias !== 'bfi' || (bits !== 32 && bits !== 64) ||
        !inputValues.every(v => v.bits === bits) ||
        !Number.isSafeInteger(immr) || !Number.isSafeInteger(imms) ||
        immr <= 0 || immr >= bits || imms < 0 || imms >= immr) return false;
    const lsb = bits - immr, width = imms + 1;
    if (safeBigInt(wmask) !== ((1n << BigInt(width)) - 1n) << BigInt(lsb)) return false;
    setBasic(V1_OP.BFI, 'insert');
    inst.extra.lsb = lsb;
    inst.extra.width = width;
    inst.extra.bitfieldKind = alias;
    inst.extra.compatSource = 'exact-machine-bitfield-metadata';
    return true;
  }
  if (op === 'insert-bits' && inputValues.length >= 2) {
    setBasic(V1_OP.BFI, 'insert');
    const metadata = operationMetadata(node);
    const rawLsb = metadata.lsb;
    const rawWidth = metadata.fieldWidth ?? metadata.width;
    inst.extra.lsb = typeof rawLsb === 'number' && Number.isSafeInteger(rawLsb) && rawLsb >= 0 ? rawLsb : null;
    inst.extra.width = typeof rawWidth === 'number' && Number.isSafeInteger(rawWidth) && rawWidth > 0 ? rawWidth : null;
    inst.extra.bitfieldKind = 'bfi';
    return inst.extra.lsb != null && inst.extra.width != null;
  }
  void context; void primaryOutput;
  return false;
}

const ARM64_SCALAR_FP_BINARY_OPS = Object.freeze(Object.assign(Object.create(null), {
  'arm64.fp.fadd': 'fadd',
  'arm64.fp.fsub': 'fsub',
  'arm64.fp.fmul': 'fmul',
  'arm64.fp.fdiv': 'fdiv',
}));

const ARM64_SCALAR_FP_UNARY_OPS = Object.freeze(Object.assign(Object.create(null), {
  'arm64.fp.scvtf': 'scvtf',
  'arm64.fp.ucvtf': 'ucvtf',
  'arm64.fp.fcvtzs': 'fcvtzs',
  'arm64.fp.fcvtzu': 'fcvtzu',
  'arm64.fp.fcvtps': 'fcvtps',
  'arm64.fp.fcvtms': 'fcvtms',
  'arm64.fp.fcvtns': 'fcvtns',
  'arm64.fp.fcvtas': 'fcvtas',
  'arm64.fp.fcvtpu': 'fcvtpu',
  'arm64.fp.fcvtmu': 'fcvtmu',
  'arm64.fp.fcvtnu': 'fcvtnu',
  'arm64.fp.fcvtau': 'fcvtau',
  'arm64.fp.frinta': 'frinta',
  'arm64.fp.frintm': 'frintm',
  'arm64.fp.frintn': 'frintn',
  'arm64.fp.frintp': 'frintp',
  'arm64.fp.frintz': 'frintz',
  'arm64.fp.fcvt': 'fcvt',
  'arm64.fp.fsqrt': 'fsqrt',
}));

const ARM64_SCALAR_FP_TO_SIGNED_INT = new Set(['fcvtzs', 'fcvtps', 'fcvtms', 'fcvtns', 'fcvtas']);
const ARM64_SCALAR_FP_TO_UNSIGNED_INT = new Set(['fcvtzu', 'fcvtpu', 'fcvtmu', 'fcvtnu', 'fcvtau']);

function projectLegacyAddressWithTruncView(addressValueId, memory, context) {
  const direct = projectLegacyAddress(addressValueId, memory, context);
  if (direct.precise) return direct;
  const baseProducerMap = context.producerByValueId;
  const truncAwareProducers = {
    get(valueId) {
      const producer = baseProducerMap.get(valueId);
      if (producer?.kind === 'trunc' && producer.inputs?.length === 1) {
        const inner = baseProducerMap.get(producer.inputs[0]);
        if (!inner || inner.kind === 'state-read' || inner.kind === 'copy' || inner.kind === 'bitcast') {
          return null;
        }
      }
      return producer;
    },
  };
  const retried = projectLegacyAddress(addressValueId, memory, { ...context, producerByValueId: truncAwareProducers });
  return retried.precise ? retried : direct;
}

function projectVectorBits(node, context, inst, setBasic, inputValues, outputValues, prefix) {
  // REG-ARM64-EOR3: preserve the vector dataflow feeding and consuming
  // three-way XOR. A CLOBBER here leaves a register with no definition.
  const intrinsic = node.intrinsic;
  if (!context.vectorXor || !intrinsic || intrinsic.determinism !== 'deterministic' ||
      outputValues.length !== 1 || node.outputs.length !== 1 || node.inputs.length !== inputValues.length ||
      intrinsic.inputs?.length !== node.inputs.length || intrinsic.outputs?.length !== 1 ||
      intrinsic.inputs.some((id, i) => id !== node.inputs[i]) || intrinsic.outputs[0] !== node.outputs[0] ||
      intrinsic.memoryRead?.scope !== 'none' || intrinsic.memoryWrite?.scope !== 'none' ||
      intrinsic.controlEffects?.length !== 0) return false;
  const meta = operationMetadata(node);
  const op = meta.vectorBitOp;
  const bits = outputValues[0]?.bits;
  const byteVector = (bits === 128 || bits === 64) && meta.vectorWidthBits === bits;
  if (op === 'xor' && byteVector && inputValues.length === 2 && inputValues.every(v => v.bits === bits)) {
    setBasic(V1_OP.BIN, 'xor');
  } else if (op === 'extract-bytes' && byteVector && inputValues.length === 3 &&
      inputValues[0].bits === bits && inputValues[1].bits === bits &&
      Number.isInteger(meta.byteOffset) && meta.byteOffset >= 0 && meta.byteOffset * 8 < bits &&
      constForValue(node.inputs[2], context) === BigInt(meta.byteOffset)) {
    // EXT Vd,Vn,Vm,#0 is Vn; never shift the second source by its width.
    const shift = meta.byteOffset * 8;
    if (!shift) setBasic(V1_OP.MOV, null, [inputValues[0]]);
    else {
      const emit = createDerivedEmitter(node, context, bits, prefix, 'vector-bits', 'vector-ext');
      const amount = (name, n) => {
        const v = emit(name, V1_OP.CONST, null, [], undefined, { value:BigInt(n) });
        v.const = BigInt(n);
        return v;
      };
      const low = emit('low', V1_OP.BIN, 'lshr', [inputValues[0], amount('right', shift)]);
      const high = emit('high', V1_OP.BIN, 'shl', [inputValues[1], amount('left', bits - shift)]);
      setBasic(V1_OP.BIN, 'or', [low, high]);
    }
  } else if (op === 'insert-lane' && bits === 128 && inputValues.length === 2 &&
      inputValues[0].bits === 128 && inputValues[1].bits === 32 && meta.sourceLane === null &&
      meta.laneWidthBits === 8 && meta.destinationLane === 0) {
    setBasic(V1_OP.BFI, 'insert');
    inst.extra.lsb = 0;
    inst.extra.width = 8;
  } else if (op === 'splat-immediate' && inputValues.length === 1 && bits === 128 &&
      !meta.shift && constForValue(node.inputs[0], context) === 0n) {
    setBasic(V1_OP.CONST, null, []);
    inst.extra.value = 0n;
    outputValues[0].const = 0n;
  } else return false;
  inst.extra.intrinsic = intrinsic;
  inst.extra.compatSource = 'vector-bits';
  for (const state of intrinsic.stateWrites || []) clearPhysicalState(state, context);
  return true;
}

// Ordinary AdvSIMD signed lane extraction has already selected the lane in
// the machine IR. Reapply neither the lane index nor the physical register.
function projectIntegerLaneArithmetic(node, context, inst, setBasic, inputs, outputs) {
  const id = node.operator;
  const signedMove = id === 'arm64.simd.smov.lane-extract';
  const plainMove = id === 'arm64.simd.mov.lane-extract' || id === 'arm64.simd.umov.lane-extract';
  if (!signedMove && !plainMove && id !== 'arm64.simd.neg') return false;
  const fx = node.intrinsic, meta = operationMetadata(node), machine = node.attributes?.machineEffects;
  if (machine?.architectureId !== 'arm64' || machine.operationKind !== 'intrinsic' ||
      node.attributes.machineIntrinsicId !== id || fx?.determinism !== 'deterministic' ||
      fx.memoryRead?.scope !== 'none' || fx.memoryWrite?.scope !== 'none' || fx.controlEffects?.length !== 0 ||
      inputs.length !== 1 || outputs.length !== 1 || node.inputs.length !== 1 || node.outputs.length !== 1 ||
      fx.inputs?.length !== 1 || fx.outputs?.length !== 1 || fx.inputs[0] !== node.inputs[0] ||
      fx.outputs[0] !== node.outputs[0]) return false;
  const src = inputs[0], dst = outputs[0], lane = meta.laneWidthBits, width = dst.bits;
  if (signedMove || plainMove) {
    if (src.bits !== lane || meta.destinationWidthBits !== width ||
        src.machineType?.kind !== 'bitvector' || dst.machineType?.kind !== 'bitvector' ||
        !Number.isInteger(meta.sourceLane) || meta.sourceLane < 0 || meta.sourceLane >= 128 / lane) return false;
    if (signedMove) {
      if (meta.extension !== 'sign' ||
          !(width === 64 && [8,16,32].includes(lane) || width === 32 && [8,16].includes(lane))) return false;
      setBasic(V1_OP.UN, `__hex_smov_${lane}_${width}`);
    } else {
      if (meta.extension !== 'zero-or-bitcopy' ||
          !(width === 64 && lane === 64 || width === 32 && [8,16,32].includes(lane))) return false;
      setBasic(V1_OP.UN, `__hex_umov_${lane}_${width}`);
    }
  } else {
    if (![64,128].includes(width) || src.bits !== width || ![8,16,32,64].includes(lane) ||
        meta.laneCount !== width / lane || meta.sourceElementKind !== 'bitvector' ||
        meta.resultElementKind !== 'bitvector' || meta.destinationSemantics !== 'replace' ||
        meta.saturation !== false || meta.floating !== false || meta.laneSemantics !== 'fixed-width') return false;
    setBasic(V1_OP.UN, `__hex_neg_lanes_${width}_${lane}`);
  }
  inst.extra.compatSource = 'signed-vector-lanes';
  inst.extra.intrinsic = fx;
  for (const state of fx.stateWrites || []) clearPhysicalState(state,context);
  return true;
}

function scalarFpIntrinsicProjection(node, context, inst, setBasic, inputValues, outputValues = [], representedExtraValueIds = null) {
  const intrinsic = node.intrinsic;
  if (!intrinsic || typeof intrinsic !== 'object') return false;
  if (intrinsic.memoryRead?.scope != null && intrinsic.memoryRead.scope !== 'none') return false;
  if (intrinsic.memoryWrite?.scope != null && intrinsic.memoryWrite.scope !== 'none') return false;
  if ((intrinsic.controlEffects?.length ?? 0) > 0) return false;

  const suppressSecondaryFpsr = (index = 1) => {
    if (!representedExtraValueIds || outputValues.length <= index) return;
    const secondary = outputValues[index];
    if (secondary?.semanticValueId != null && secondary.bits === 32) {
      secondary.kind = 'undef';
      secondary.compatOmitted = 'projected-arm64-scalar-fp-fpsr';
      representedExtraValueIds.add(secondary.semanticValueId);
    }
  };

  const op = node.operator;
  if (op === 'arm64.fp.bitcopy' && inputValues.length === 1) {
    if (projectArm64FpBitcopy(node, context, inst, setBasic, outputValues[0] ?? null, inputValues)) {
      inst.extra.intrinsic = intrinsic;
      for (const state of intrinsic.stateWrites || []) clearPhysicalState(state, context);
      return true;
    }
  }
  if (op === 'arm64.simd.movi' && inputValues.length === 1) {
    const shift = operationMetadata(node).shift;
    const imm = constForValue(node.inputs?.[0], context) ?? inputValues[0]?.const ?? null;
    if (imm === 0n && (!shift || shift.op === 'lsl')) {
      const primaryOutput = outputValues[0] ?? null;
      setBasic(V1_OP.CONST, null, []);
      inst.extra.value = null;
      inst.extra.float = 0;
      inst.extra.constKind = 'float';
      inst.extra.intrinsic = intrinsic;
      inst.extra.compatSource = 'exact-arm64-simd-zero-splat';
      if (primaryOutput) {
        primaryOutput.float = 0;
        primaryOutput.floatConst = 0;
        primaryOutput.constKind = 'float';
      }
      for (const state of intrinsic.stateWrites || []) clearPhysicalState(state, context);
      return true;
    }
  }

  const binSub = typeof op === 'string' && Object.hasOwn(ARM64_SCALAR_FP_BINARY_OPS, op) ? ARM64_SCALAR_FP_BINARY_OPS[op] : null;
  if (binSub && inputValues.length === 4) {
    setBasic(V1_OP.BIN, binSub, inputValues.slice(0, 2));
    inst.extra.float = true;
    inst.extra.intrinsic = intrinsic;
    inst.extra.compatSource = 'exact-arm64-scalar-fp-intrinsic';
    suppressSecondaryFpsr();
    for (const state of intrinsic.stateWrites || []) clearPhysicalState(state, context);
    return true;
  }

  const unSub = typeof op === 'string' && Object.hasOwn(ARM64_SCALAR_FP_UNARY_OPS, op) ? ARM64_SCALAR_FP_UNARY_OPS[op] : null;
  if (unSub && inputValues.length === 3) {
    const primaryOutput = outputValues[0] ?? null;
    setBasic(V1_OP.UN, unSub, inputValues.slice(0, 1));
    inst.bits = primaryOutput?.bits ?? inst.bits;
    inst.extra.float = true;
    inst.extra.sourceBits = inputValues[0]?.bits ?? null;
    inst.extra.targetBits = primaryOutput?.bits ?? null;
    if (ARM64_SCALAR_FP_TO_SIGNED_INT.has(unSub)) {
      inst.extra.signed = true;
      if (primaryOutput) primaryOutput.signed = true;
    } else if (ARM64_SCALAR_FP_TO_UNSIGNED_INT.has(unSub)) {
      inst.extra.signed = false;
      if (primaryOutput) primaryOutput.signed = false;
    } else if (unSub === 'scvtf') {
      inst.extra.signed = true;
    } else if (unSub === 'ucvtf') {
      inst.extra.signed = false;
    }
    inst.extra.intrinsic = intrinsic;
    inst.extra.compatSource = 'exact-arm64-scalar-fp-intrinsic';
    suppressSecondaryFpsr();
    for (const state of intrinsic.stateWrites || []) clearPhysicalState(state, context);
    return true;
  }

  if ((op === 'arm64.fp.fcmp' || op === 'arm64.fp.fcmpe') && inputValues.length === 4) {
    const args = inputValues.slice(0, 2);
    setBasic(V1_OP.CMP, 'fsub', args);
    inst.bits = Math.max(1, ...args.map((value) => value.bits || 1));
    inst.extra.float = true;
    inst.extra.signalingNaN = op === 'arm64.fp.fcmpe';
    inst.extra.comparison = 'semantic-flag-result';
    inst.extra.intrinsic = intrinsic;
    inst.extra.compatSource = 'exact-arm64-scalar-fp-intrinsic';
    const hasSplitNzcvFlags = outputValues.length === 5
      && outputValues.slice(0, 4).every((value) => value?.bits === 1)
      && outputValues[4]?.bits === 32;
    if (hasSplitNzcvFlags && representedExtraValueIds) {
      for (const extraFlag of outputValues.slice(1, 4)) {
        if (extraFlag?.semanticValueId != null) {
          extraFlag.kind = 'undef';
          extraFlag.compatOmitted = 'projected-arm64-scalar-fp-nzcv-flag';
          representedExtraValueIds.add(extraFlag.semanticValueId);
        }
      }
      suppressSecondaryFpsr(4);
    } else {
      suppressSecondaryFpsr();
    }
    const fcmpCarrier = context.comparisonCarrierByNodeId?.get(node.id) ?? outputValues[0] ?? null;
    const fcmpFlagIdentities = new Set(['nzcv', 'NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']);
    let carrierRecorded = false;
    for (const state of intrinsic.stateWrites || []) {
      const identity = legacyPublicStateIdentity(state);
      if (fcmpFlagIdentities.has(identity) && fcmpCarrier && context.physicalStateCurrent) {
        if (!carrierRecorded) {
          const entry = {
            value: fcmpCarrier,
            sourceSemanticValueId: node.outputs?.[0] ?? null,
            compareNode: node,
            origin: node.origin,
            isComparisonCarrier: true,
          };
          for (const flagId of fcmpFlagIdentities) {
            context.physicalStateCurrent.set(flagId, entry);
          }
          carrierRecorded = true;
        }
      } else {
        clearPhysicalState(state, context);
      }
    }
    return true;
  }

  return false;
}

function appendComparisonInstruction(node, context, inst, carrier, args, sub, row, blockIndex) {
  if (!carrier || !args.length) return null;
  const cmp = baseInstruction(node, blockIndex, row, context.options);
  cmp.op = V1_OP.CMP;
  cmp.sub = sub;
  cmp.dst = carrier;
  attachArgs(cmp, args);
  cmp.bits = Math.max(1, ...args.map((value) => value.bits || 1));
  cmp.extra = {
    semanticNodeId: node.id,
    widthBits: cmp.bits,
    comparison: 'semantic-flag-result',
    semanticComparisonCarrier: true,
    sourceSemanticValueIds: node.outputs?.slice() ?? [],
    attributes: node.attributes || {},
    completeness: node.completeness,
  };
  carrier.def = cmp;
  return cmp;
}

// Typed intermediate operations share the original instruction and origin.
function createDerivedEmitter(node, context, width, instructions, compatSource = 'exact-add-with-carry-result', family = 'add-with-carry') {
  const temporary = (suffix) => {
    const values = context.values;
    const value = {
      id: values.length, vid: values.length + 1, kind: 'def', reg: null, stateKey: null,
      version: 0, bits: width, def: null, uses: [], const: null, range: null,
      signed: null, nullable: null, type: null, label: `${family}:${node.id}:${suffix}`,
      semanticValueId: null, semanticSsaValueId: null, sourceEntityId: node.id,
      machineType: { kind: 'bitvector', widthBits: width }, origin: node.origin,
      compatDerived: `${family}-result`,
    };
    values.push(value);
    return value;
  };
  const emit = (suffix, op, sub, args, dst = temporary(suffix), extra = {}) => {
    const inst = baseInstruction(node, context.blockIndex, context.row, context.options);
    inst.semanticNodeId = `${node.id}:${family}:${suffix}`;
    inst.op = op; inst.sub = sub; inst.dst = dst; inst.bits = dst.bits;
    attachArgs(inst, args);
    inst.extra = { semanticNodeId: node.id, widthBits: dst.bits,
      attributes: node.attributes || {}, completeness: node.completeness,
      compatSource, ...extra };
    dst.def = inst;
    instructions.push(inst);
    return dst;
  };
  return emit;
}

/** Expand the secondary results of the canonical add-with-carry intrinsic.
 * The input on the right is the actual canonical addend (already inverted for
 * subtraction), not a mnemonic-derived operand. For every incoming carry bit,
 * carry-out is msb((a & b) | ((a | b) & ~sum)); signed overflow is
 * msb(~(a ^ b) & (a ^ sum)). This is only a pure BV lowering, not an authority
 * for state writes, conditional execution, exceptions, or transform adoption.
 */
function appendAddWithCarryResults(node, context, sum, outputs, instructions, represented) {
  const [a, b] = node.inputs.map(id => context.valuesById.get(id));
  const width = sum?.bits;
  if (!sum || !a || !b || !Number.isInteger(width) || width < 1 || width > 64
      || a.bits !== width || b.bits !== width || outputs[1]?.bits !== 1 || outputs[2]?.bits !== 1) return;
  const needed = outputs.slice(1, 3).map(value => context.canonicalValueUseIds.has(value.semanticValueId));
  for (let i = 0; i < 2; i++) {
    if (needed[i]) continue;
    // Retain the source identity, but do not execute work for a result with no
    // canonical consumer. A later request for this omitted value is explicitly
    // undefined in this projection, never a new unconstrained argument.
    outputs[i + 1].kind = 'undef';
    outputs[i + 1].compatOmitted = 'unused-add-with-carry-result';
    represented.add(outputs[i + 1].semanticValueId);
  }
  if (!needed.some(Boolean)) return;
  const emit = createDerivedEmitter(node, context, width, instructions);
  if (needed[0]) {
    const both = emit('both', V1_OP.BIN, 'and', [a, b]);
    const either = emit('either', V1_OP.BIN, 'or', [a, b]);
    const invertedSum = emit('inverted-sum', V1_OP.UN, 'not', [sum]);
    const propagated = emit('propagated', V1_OP.BIN, 'and', [either, invertedSum]);
    const carries = emit('carries', V1_OP.BIN, 'or', [both, propagated]);
    emit('carry-out', V1_OP.BFX, 'extract', [carries], outputs[1],
      { lsb: width - 1, width: 1, signed: false, bitfieldKind: 'ubfx' });
    represented.add(outputs[1].semanticValueId);
  }
  if (needed[1]) {
    const signDifference = emit('sign-difference', V1_OP.BIN, 'xor', [a, b]);
    const sameSigns = emit('same-signs', V1_OP.UN, 'not', [signDifference]);
    const resultDifference = emit('result-difference', V1_OP.BIN, 'xor', [a, sum]);
    const overflow = emit('overflow-bits', V1_OP.BIN, 'and', [sameSigns, resultDifference]);
    emit('overflow', V1_OP.BFX, 'extract', [overflow], outputs[2],
      { lsb: width - 1, width: 1, signed: false, bitfieldKind: 'ubfx' });
    represented.add(outputs[2].semanticValueId);
  }
}

export function projectNode(node, context) {
  const {
    blockIndex, row, valuesById, ir, nodeById, blockBySemanticId, options,
    stateProjection, comparisonCarrierByNodeId,
  } = context;
  const inst = baseInstruction(node, blockIndex, row, options);
  const inputValues = node.inputs.map((id) => valuesById.get(id)).filter(Boolean);
  const outputValues = node.outputs.map((id) => valuesById.get(id)).filter(Boolean);
  const primaryOutput = outputValues[0] ?? null;
  const attrs = node.attributes || {};
  const opMeta = operationMetadata(node);
  const widthBits = primaryOutput?.bits ?? inputValues[0]?.bits ?? 64;
  const representedExtraValueIds = new Set();
  const extraInstructions = [], prefixInstructions = [];
  const setBasic = (op, sub = null, args = inputValues, destination = primaryOutput) => {
    inst.op = op; inst.sub = sub; inst.dst = destination;
    attachArgs(inst, args);
    inst.extra = { semanticNodeId: node.id, widthBits, attributes: attrs, completeness: node.completeness };
  };

  const undefinedResult = undefinedResultAttribute(attrs);
  if (undefinedResult != null && node.kind !== 'intrinsic') {
    const isMemoryRead = node.kind === 'load';
    const unknown = defaultUnknownInstruction(node, blockIndex, row, options, {
      reason:`architecturally-undefined-result:${undefinedResult.reason ?? 'unspecified'}`,
      unknownCategories:isMemoryRead ? ['memory','value'] : ['value'],
      undefinedResult,
    });
    Object.assign(inst, unknown, {
      semanticNodeId:node.id,
      sourceEntityId:node.id,
      sourceEffectIds:node.sourceEffectIds.slice(),
      instructionId:sourceInstructionIds(node.origin)[0] ?? null,
      sourceInstructionIds:sourceInstructionIds(node.origin),
      origin:node.origin,
    });
    inst.dst = primaryOutput;
    attachArgs(inst, inputValues);
    if (node.kind === 'intrinsic' && node.intrinsic) {
      inst.extra.intrinsic = node.intrinsic;
      inst.intrinsicId = attrs.intrinsicId ?? node.operator ?? node.id;
      if (Array.isArray(node.intrinsic.stateWrites) && node.intrinsic.stateWrites.length > 0) {
        inst.clobbers = node.intrinsic.stateWrites.map((state) => legacyPublicStateIdentity(state) ?? state.key);
        for (const state of node.intrinsic.stateWrites) clearPhysicalState(state, context);
      }
      if (node.intrinsic.memoryWrite?.scope && node.intrinsic.memoryWrite.scope !== 'none') {
        inst.memoryBarrier = true;
      }
    }
    if (isMemoryRead) {
      inst.memoryAccess = node.memory;
      inst.memoryBarrier = true;
    }
    if (primaryOutput && primaryOutput.def == null) primaryOutput.def = inst;
    return [inst];
  }

  if (inputArityMismatch(node)) {
    const unknown = defaultUnknownInstruction(node, blockIndex, row, options, {
      reason: 'semantic-ir-v2-input-arity-not-representable-in-v1',
      unknownCategories: ['value'],
      canonicalInputValueIds: node.inputs.slice(),
    });
    Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
    inst.dst = primaryOutput;
    attachArgs(inst, inputValues);
    if (primaryOutput && primaryOutput.def == null) primaryOutput.def = inst;
    return [inst];
  }

  switch (node.kind) {
    case 'const': {
      const c = constantPayload(node, primaryOutput?.machineType);
      setBasic(V1_OP.CONST, null, []);
      inst.extra.value = c.value;
      if (c.float != null) { inst.extra.float = c.float; inst.extra.constKind = c.constKind || 'float'; }
      const constBundleOp = bundleMetadata(node).operation;
      const isAddressConst = c.value != null && c.float == null && (
        ((constBundleOp === 'adrp' || constBundleOp === 'adr') && (primaryOutput?.bits ?? widthBits) === 64)
        || attrs.address != null
        || opMeta.address != null
        || node.metadata?.address != null
        || attrs.addressDerived === true
        || opMeta.addressDerived === true
      );
      if (isAddressConst) {
        inst.extra = { ...(inst.extra || {}), addressDerived: true };
      }
      if (primaryOutput && c.value != null) {
        const constBits = primaryOutput.bits || 64;
        if (Number.isSafeInteger(constBits) && constBits > 0 && constBits <= 4096) {
          primaryOutput.const = BigInt.asUintN(constBits, c.value);
        }
      }
      if (primaryOutput && c.float != null) { primaryOutput.float = c.float; primaryOutput.floatConst = c.float; primaryOutput.constKind = c.constKind || 'float'; }
      break;
    }
    case 'copy': case 'bitcast':
      setBasic(V1_OP.MOV, null);
      inst.extra.castKind = node.kind;
      break;
    case 'unary':
      setBasic(V1_OP.UN, node.operator || attrs.operator || 'unknown');
      break;
    case 'binary': {
      setBasic(V1_OP.BIN, node.operator || attrs.operator || 'unknown');
      const carrier = comparisonCarrierByNodeId.get(node.id) ?? null;
      if (carrier) {
        const resultValueId = node.outputs?.[0] ?? null;
        const resultIsWritten = resultValueId != null && hasRegisterStateWriteForValue(resultValueId, context);
        const resultIsConsumed = resultValueId != null && valueIsConsumedByOtherNode(resultValueId, node, context);
        if (!resultIsWritten && !resultIsConsumed) {
          inst.op = V1_OP.CMP;
          inst.dst = carrier;
          inst.bits = Math.max(1, ...inputValues.map((value) => value.bits || 1));
          inst.extra.comparison = 'semantic-flag-result';
          inst.extra.semanticComparisonCarrier = true;
          carrier.def = inst;
        } else {
          const cmp = appendComparisonInstruction(node, context, inst, carrier, inputValues, inst.sub, row, blockIndex);
          if (cmp) extraInstructions.push(cmp);
        }
      }
      break;
    }
    case 'compare': {
      const sub = opMeta.sub ?? (opMeta.float || attrs.float ? 'fsub' : 'sub');
      setBasic(V1_OP.CMP, sub);
      inst.extra.comparison = comparisonPredicate(node) ?? node.operator ?? null;
      inst.extra.signed = comparisonSignedness(node);
      inst.extra.float = attrs.float === true || opMeta.float === true || inputValues.some((value) => value.machineType?.kind === 'float');
      inst.bits = Math.max(1, ...inputValues.map((value) => value.bits || 1));
      break;
    }
    case 'select': {
      const selected = inputValues.length >= 3 ? inputValues.slice(1, 3) : inputValues.slice(0, 2);
      setBasic(V1_OP.SEL, 'sel', selected);
      const conditionValueId = inputValues.length >= 3 ? node.inputs[0] : null;
      const conditionValue = conditionValueId == null ? null : valuesById.get(conditionValueId) ?? null;
      const carrier = conditionValueId == null ? null : comparisonCarrier(conditionValueId, context);
      inst.cond = conditionCode(node) ?? (carrier?.compareNode?.kind === 'compare' ? conditionFromCompare(carrier.compareNode) : null);
      if (conditionValue) {
        inst.conditionValue = conditionValue;
        addUse(conditionValue, inst);
        inst.extra.conditionValueId = conditionValueId;
      }
      if (carrier?.value) {
        inst.args.push({ value: carrier.value, bits: carrier.value.bits || 1 });
        addUse(carrier.value, inst);
        inst.extra.conditionCarrierValueId = carrier.value.semanticValueId ?? carrier.value.semanticSsaValueId ?? carrier.value.id;
      }
      break;
    }
    case 'zext': {
      // AArch64 W-write is a hardware boundary, not a type hint. Legacy MOV
      // elision otherwise loses the modulo-32 result when the next X use is
      // inlined (e.g. add w0,...; add x0,...).
      if (context.laneGpMove && attrs.machineEffects?.architectureId === 'arm64' &&
          (opMeta.writePolicy === 'zero-extend-w-write' || opMeta.reason === 'a64-w-register-write-zeroes-upper-32') &&
          node.inputs.length === 1 && node.outputs.length === 1 &&
          opMeta.fromBits === 32 && opMeta.toBits === 64 && inputValues[0]?.bits === 32 && primaryOutput?.bits === 64) {
        setBasic(V1_OP.UN, '__hex_arm64_w_to_x');
        break;
      }
      setBasic(V1_OP.MOV, 'zext');
      inst.extra.castKind = 'zext';
      inst.extra.sourceBits = Number(attrs.fromBits ?? opMeta.fromBits ?? inputValues[0]?.bits ?? 0) || null;
      inst.extra.targetBits = Number(attrs.toBits ?? opMeta.toBits ?? primaryOutput?.bits ?? 0) || null;
      break;
    }
    case 'trunc': {
      // A W consumer reads only the low half of a prior X result. Truncating
      // after its operation instead is wrong for right shifts and compares.
      if (context.laneGpMove && attrs.machineEffects?.architectureId === 'arm64' &&
          opMeta.reason === 'a64-w-register-read-is-low-32-of-physical-x' &&
          node.inputs.length === 1 && node.outputs.length === 1 &&
          opMeta.fromBits === 64 && opMeta.toBits === 32 && inputValues[0]?.bits === 64 && primaryOutput?.bits === 32) {
        setBasic(V1_OP.UN, '__hex_arm64_x_to_w');
        break;
      }
      setBasic(V1_OP.MOV, 'trunc');
      inst.extra.castKind = 'trunc';
      inst.extra.sourceBits = Number(attrs.fromBits ?? opMeta.fromBits ?? inputValues[0]?.bits ?? 0) || null;
      inst.extra.targetBits = Number(attrs.toBits ?? opMeta.toBits ?? primaryOutput?.bits ?? 0) || null;
      inst.extra.compatSource = 'exact-truncation';
      break;
    }
    case 'sext':
      setBasic(V1_OP.UN, node.kind);
      inst.extra.sourceBits = Number(attrs.fromBits ?? opMeta.fromBits ?? inputValues[0]?.bits ?? 0) || null;
      inst.extra.targetBits = Number(attrs.toBits ?? opMeta.toBits ?? primaryOutput?.bits ?? 0) || null;
      break;
    case 'extract':
      // AdvSIMD extracts index * laneWidth, not bit zero. The legacy
      // bit_extract helper accepts only uint64: a high lane needs the full
      // vector. Retain arbitrary-width extracts on the old path.
      if (attrs.machineValueOpcode === 'extract-lane' && attrs.machineEffects?.architectureId === 'arm64' &&
          inputValues.length === 1 && inputValues[0].bits === 128 && opMeta.sourceWidthBits === 128 &&
          primaryOutput?.machineType?.kind === 'bitvector' &&
          [8,16,32,64].includes(opMeta.laneWidthBits) && primaryOutput?.bits === opMeta.laneWidthBits &&
          Number.isInteger(opMeta.laneIndex) && opMeta.laneIndex >= 0 && opMeta.laneIndex < 128 / opMeta.laneWidthBits) {
        setBasic(V1_OP.UN, `__hex_lane_${opMeta.laneWidthBits}_${opMeta.laneIndex}`);
        break;
      }
      setBasic(V1_OP.BFX, 'extract');
      inst.extra.lsb = attrs.lsb ?? attrs.offset ?? opMeta.lsb ?? opMeta.bit ?? null;
      inst.extra.width = attrs.width ?? attrs.fieldWidth ?? opMeta.width ?? opMeta.fieldWidth ?? primaryOutput?.bits ?? null;
      inst.extra.signed = attrs.signed === true || opMeta.signed === true;
      break;
    case 'insert':
      setBasic(V1_OP.BFI, 'insert');
      inst.extra.lsb = attrs.lsb ?? attrs.offset ?? opMeta.lsb ?? null;
      inst.extra.width = attrs.width ?? attrs.fieldWidth ?? opMeta.width ?? opMeta.fieldWidth ?? null;
      inst.extra.bitfieldKind = attrs.bitfieldKind ?? opMeta.bitfieldKind ?? 'bfi';
      break;
    case 'concat': {
      const unknown = defaultUnknownInstruction(node, blockIndex, row, options, { reason: 'semantic-ir-v2-concat-not-representable-in-v1' });
      Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
      inst.dst = primaryOutput; attachArgs(inst, inputValues); break;
    }
    case 'state-read': {
      const readIdentity = legacyPublicStateIdentity(node.variable);
      const activeCarrier = readIdentity ? context.physicalStateCurrent?.get(readIdentity) : null;
      if (activeCarrier?.isComparisonCarrier && activeCarrier.value && node.outputs?.[0] != null) {
        context.stateReadComparisonCarrierByValueId?.set(node.outputs[0], {
          value: activeCarrier.value,
          compareNode: activeCarrier.compareNode ?? null,
        });
      }
      const use = stateProjection.readUseByNodeId.get(node.id) ?? null;
      const canonical = use == null ? null : valuesById.get(use.valueId) ?? null;
      const local = localPhysicalStateSource(node, context);
      // A call-clobber SSA value covers the whole physical cell, while a
      // Win64 call preserves its low lanes. Use the block-local preserved
      // definition only when the existing consumer-range check admits it.
      const preserved = canonical?.kind === V1_VK.UNDEF
        && activeCarrier?.preservedLowBits != null && local != null;
      const preservedValue = preserved && activeCarrier.value?.bits === local.bits
        ? activeCarrier.value : local;
      const reaching = preserved ? preservedValue : canonical ?? local;
      setBasic(V1_OP.MOV, null, reaching ? [reaching] : []);
      inst.extra.stateRead = node.variable;
      inst.extra.publicStateIdentity = legacyPublicStateIdentity(node.variable);
      inst.extra.reachingStateSsaValueId = use?.valueId ?? null;
      inst.extra.stateReadProof = use?.proof ?? null;
      inst.extra.localPhysicalViewProjection = (canonical == null || preserved) && local != null;
      if (preserved) {
        inst.extra.abiPreservedState = true;
        inst.extra.abiPreservedStateEvidence = 'canonical-abi-partial-vector-preserved';
        // #9993: keep the admitted low-lane width with the evidence so
        // consumers and regressions can verify which lanes were preserved.
        inst.extra.abiPreservedLowBits = activeCarrier.preservedLowBits;
      }
      if (!reaching) inst.extra.entryStateRead = true;
      break;
    }
    case 'state-write': {
      const definition = stateProjection.writeDefinitionByNodeId.get(node.id) ?? null;
      const source = inputValues[0] ?? null;
      const destination = definition == null ? null : valuesById.get(definition.valueId) ?? null;
      const provenAssignment = definition?.kind === 'definition'
        && definition.proof?.sourceSemanticValueId === node.inputs?.[0]
        && source != null && destination != null;
      if (provenAssignment) {
        setBasic(V1_OP.MOV, null, [source], destination);
        inst.extra.stateWrite = node.variable;
        inst.extra.publicStateIdentity = legacyPublicStateIdentity(node.variable);
        inst.extra.stateSsaDefinitionId = definition.definitionId;
        inst.extra.stateWriteProof = definition.proof ?? null;
        destination.def = inst;
        recordPhysicalStateWrite(node, destination, context);
      } else {
        setBasic(V1_OP.CLOBBER, null, inputValues, null);
        const identity = legacyPublicStateIdentity(node.variable);
        inst.clobbers = identity ? [identity] : [];
        inst.extra.clobbers = inst.clobbers.slice();
        inst.extra.stateWrite = node.variable;
        inst.extra.publicStateIdentity = identity;
        inst.extra.reason = 'semantic-state-write-assignment-not-proven';
        clearPhysicalState(node.variable, context);
      }
      break;
    }
    case 'address': {
      const c = constantPayload(node);
      if (c.value != null) {
        setBasic(V1_OP.ADDR, node.operator || 'address', []);
        inst.extra.value = c.value;
        inst.extra = { ...(inst.extra || {}), addressDerived: true };
        if (primaryOutput) {
          const addrBits = primaryOutput.bits || 64;
          if (Number.isSafeInteger(addrBits) && addrBits > 0 && addrBits <= 4096) {
            primaryOutput.const = BigInt.asUintN(addrBits, c.value);
          }
        }
      } else if (['add', 'sub'].includes(node.operator) && inputValues.length === 2
        && inputValues.every(value => value.bits === primaryOutput?.bits)) {
        // The canonical address already contains the shift/extension nodes.
        // Preserve both operands; MOV would silently discard the index in SCCP.
        setBasic(V1_OP.BIN, node.operator);
        inst.extra.addressSemantic = true;
      } else {
        setBasic(V1_OP.UNKNOWN, 'address');
        inst.extra.addressSemantic = true;
        inst.extra.reason = 'canonical-address-operation-not-projected';
      }
      break;
    }
    case 'load': {
      inst.op = V1_OP.LOAD; inst.sub = null; inst.dst = primaryOutput;
      const addressValueId = node.memory.addressExpr.valueId;
      const addressValue = valuesById.get(addressValueId) ?? null;
      const nonAddressInputs = inputValues.filter((value) => value !== addressValue);
      attachArgs(inst, nonAddressInputs);
      if (addressValue) addUse(addressValue, inst);
      inst.addr = projectLegacyAddressWithTruncView(addressValueId, node.memory, context);
      const exactAddressDisplacement = safeBigInt(opMeta.addressing?.addressDisplacement);
      const isPairLoad = opMeta.pair === true || bundleMetadata(node).transfer === 'pair' || opMeta.pairIndex != null;
      const hasDistinctLoadDisp = inst.addr.disp != null && inst.addr.disp !== 0n && inst.addr.disp !== exactAddressDisplacement;
      if (inst.addr.precise && inst.addr.index == null && exactAddressDisplacement != null
          && !isPairLoad && !hasDistinctLoadDisp) {
        inst.addr.disp = exactAddressDisplacement;
        inst.addr.compatDisplacementEvidence = 'machine-effects-addressing-metadata';
      }
      if (inst.addr.base && inst.addr.base !== addressValue) addUse(inst.addr.base, inst);
      if (inst.addr.index) addUse(inst.addr.index, inst);
      const loadWidthBits = Number(node.memory.widthBits || 0);
      const isScalarFpLoad = (loadWidthBits === 32 || loadWidthBits === 64) && (
        attrs.float === true
        || opMeta.float === true
        || bundleMetadata(node).float === true
        || primaryOutput?.machineType?.kind === 'float'
        || isScalarFpRegisterName(primaryOutput?.reg)
        || isScalarFpRegisterName(opMeta.architecturalViewWritten ?? opMeta.architecturalViewWrite ?? opMeta.view)
        || valueWritesToScalarFpReg(node.outputs?.[0], context)
      );
      inst.extra = { semanticNodeId: node.id, size: bytesForBits(node.memory.widthBits), widthBits: node.memory.widthBits,
        signed: attrs.signed === true || opMeta.signed === true, memoryAccess: node.memory, completeness: node.completeness, attributes: attrs,
        addressPrecise: inst.addr.precise, addressOrigin: inst.addr.origin,
        ...(isScalarFpLoad ? { float: true } : {}) };
      break;
    }
    case 'store': {
      inst.op = V1_OP.STORE; inst.sub = null; inst.dst = null;
      const addressValueId = node.memory.addressExpr.valueId;
      const addressValue = valuesById.get(addressValueId) ?? null;
      let skippedAddressValue = false;
      const stored = inputValues.filter((value) => {
        if (!skippedAddressValue && value === addressValue) {
          skippedAddressValue = true;
          return false;
        }
        return true;
      });
      attachArgs(inst, stored);
      if (addressValue) addUse(addressValue, inst);
      inst.addr = projectLegacyAddressWithTruncView(addressValueId, node.memory, context);
      const exactAddressDisplacement = safeBigInt(opMeta.addressing?.addressDisplacement);
      const isPairStore = opMeta.pair === true || bundleMetadata(node).transfer === 'pair' || opMeta.pairIndex != null;
      const hasDistinctStoreDisp = inst.addr.disp != null && inst.addr.disp !== 0n && inst.addr.disp !== exactAddressDisplacement;
      if (inst.addr.precise && inst.addr.index == null && exactAddressDisplacement != null
          && !isPairStore && !hasDistinctStoreDisp) {
        inst.addr.disp = exactAddressDisplacement;
        inst.addr.compatDisplacementEvidence = 'machine-effects-addressing-metadata';
      }
      if (inst.addr.base && inst.addr.base !== addressValue) addUse(inst.addr.base, inst);
      if (inst.addr.index) addUse(inst.addr.index, inst);
      const storeWidthBits = Number(node.memory.widthBits || 0);
      let skippedAddressId = false;
      const storedValueIds = (node.inputs || []).filter((id) => {
        if (!skippedAddressId && id === addressValueId) {
          skippedAddressId = true;
          return false;
        }
        return true;
      });
      const isScalarFpStore = (storeWidthBits === 32 || storeWidthBits === 64) && (
        attrs.float === true
        || opMeta.float === true
        || bundleMetadata(node).float === true
        || isScalarFpRegisterName(opMeta.architecturalViewRead ?? opMeta.view)
        || stored.some((value) => value?.machineType?.kind === 'float' || isScalarFpRegisterName(value?.reg))
        || storedValueIds.some((id) => valueReadsFromScalarFpReg(id, context))
      );
      inst.extra = { semanticNodeId: node.id, size: bytesForBits(node.memory.widthBits), widthBits: node.memory.widthBits,
        memoryAccess: node.memory, completeness: node.completeness, attributes: attrs,
        addressPrecise: inst.addr.precise, addressOrigin: inst.addr.origin,
        ...(isScalarFpStore ? { float: true } : {}) };
      break;
    }
    case 'call': {
      inst.op = V1_OP.CALL; inst.sub = null; inst.dst = primaryOutput;
      const callArgs = node.call.arguments.map((id) => valuesById.get(id)).filter(Boolean);
      attachArgs(inst, callArgs);
      for (const id of node.call.targetValueIds) {
        const value = valuesById.get(id); if (value) addUse(value, inst);
      }
      const targetValues = node.call.targetValueIds.map((id) => valuesById.get(id)).filter(Boolean);
      const directValue = targetValues.find((value) => value.const != null);
      const directTarget = directValue?.const ?? null;
      const machineTarget = machineControl(node)?.target;
      const symbolicTarget = machineTarget?.kind === 'symbolic-code-reference'
        && typeof machineTarget.name === 'string'
        && /^[A-Za-z_.$][A-Za-z0-9_.$@]{0,255}$/.test(machineTarget.name)
        ? machineTarget.name : null;
      const abi = classifyCallWithAbi(node, ir, valuesById, options);
      inst.extra = {
        attributes: attrs,
        semanticNodeId: node.id,
        target: directTarget,
        ...(symbolicTarget ? { name:symbolicTarget, symbolicTarget } : {}),
        targetValueIds: node.call.targetValueIds.slice(),
        targetEntityIds: node.call.targetEntityIds.slice(),
        indirect: directTarget == null && symbolicTarget == null,
        callArguments: abi.callArguments,
        stackArguments: abi.stackArguments,
        stackArgsUnknown: abi.stackArgsUnknown,
        stackArgsMayContainPointers: abi.stackArgsMayContainPointers,
        argumentEvidence: abi.argumentEvidence,
        clobbers: unique([...abi.clobbers, ...node.call.stateWrites.map((state) => legacyPublicStateIdentity(state) ?? state.key)]),
        partialVectorClobbers: Array.isArray(abi.partialVectorClobbers) ? abi.partialVectorClobbers : [],
        unknownRegisters: abi.adapterStatus !== 'used' && node.call.completeness !== 'complete',
        memoryRead: node.call.memoryRead,
        memoryWrite: node.call.memoryWrite,
        noreturn: node.call.noreturn,
        mayThrow: node.call.mayThrow,
        summarySource: node.call.summarySource,
        returnValueIds: node.call.returns.slice(),
        returnLocations: abi.returnLocations,
        returnPieces: abi.returnPieces,
        returnAggregate: abi.returnAggregate,
        returnIndirect: abi.returnIndirect,
        returnHiddenResultPointer: abi.returnHiddenResultPointer,
        callCompleteness: node.call.completeness,
        unknownEffects: node.call.unknownEffects,
        abiAdapterStatus: abi.adapterStatus,
        abiId: abi.abiId,
        abiSemanticVersion: abi.abiSemanticVersion,
        abiSemanticIdentity: abi.abiSemanticIdentity,
        abiIdentity: abi.abiIdentity,
        abiProvenance: abi.abiProvenance,
        abiInvalidation: abi.abiInvalidation,
        abiCompleteness: abi.completeness,
        abiPartial: abi.partial,
      };
      inst.callArguments = abi.callArguments;
      inst.stackArguments = abi.stackArguments;
      inst.stackArgsUnknown = abi.stackArgsUnknown;
      inst.stackArgsMayContainPointers = abi.stackArgsMayContainPointers;
      inst.argumentEvidence = abi.argumentEvidence;
      inst.clobbers = inst.extra.clobbers;
      inst.partialVectorClobbers = inst.extra.partialVectorClobbers;
      if (abi.returnReg != null) inst.returnReg = abi.returnReg;
      if (abi.returnBits != null) inst.returnBits = abi.returnBits;
      if (abi.returnEvidence != null) inst.returnEvidence = abi.returnEvidence;
      if (node.call.memoryWrite.scope !== 'none' || node.call.completeness !== 'complete') inst.memoryBarrier = true;
      const explicitStateWrites = new Set();
      for (const state of node.call.stateWrites || []) {
        const stateId = legacyPublicStateIdentity(state);
        if (stateId) explicitStateWrites.add(stateId);
        clearPhysicalState(state, context);
      }
      // #10045: preserve explicit write provenance for the subsequent
      // facade restoration pass; ABI preservation is not stronger evidence.
      // Regression: x86-abi-type-clobber.test.mjs.
      inst.extra.explicitStateWrites = [...explicitStateWrites];
      const partialByPhysicalId = new Map();
      for (const entry of inst.extra.partialVectorClobbers || []) {
        if (entry?.physicalId && Number.isSafeInteger(entry.preservedLowBits) && entry.preservedLowBits > 0) {
          const prev = partialByPhysicalId.get(entry.physicalId);
          partialByPhysicalId.set(entry.physicalId, prev == null
            ? entry
            : { ...entry, preservedLowBits: Math.min(prev.preservedLowBits, entry.preservedLowBits) });
        }
      }
      for (const clobber of inst.clobbers || []) {
        const partial = !explicitStateWrites.has(clobber) ? partialByPhysicalId.get(clobber) : null;
        if (partial) preservePartialPhysicalState(clobber, partial, context);
        else clearPhysicalState({ key: clobber }, context);
      }
      break;
    }
    case 'return':
      setBasic(V1_OP.RET, null);
      inst.returnValueIds = node.inputs.slice();
      if (node.metadata?.returnControlTarget) {
        inst.extra.returnControlTarget = node.metadata.returnControlTarget;
        if (node.metadata.returnControlTarget.state === 'resolved') {
          inst.extra.returnControlTargetValueId = node.metadata.returnControlTarget.valueId;
          inst.returnTargetValue = valuesById.get(node.metadata.returnControlTarget.valueId);
          if (inst.returnTargetValue) addUse(inst.returnTargetValue, inst);
        }
      }
      break;
    case 'branch': {
      if (node.targets.length !== SEMANTIC_CONTROL_TARGET_COUNTS.branch || node.inputs.length !== 0) {
        const reason = node.targets.length !== SEMANTIC_CONTROL_TARGET_COUNTS.branch
          ? 'semantic-ir-v2-control-target-cardinality-not-representable-in-v1'
          : 'semantic-ir-v2-control-input-cardinality-not-representable-in-v1';
        const unknown = defaultUnknownInstruction(node, blockIndex, row, options, {
          reason,
          unknownCategories: ['control'],
          surplusTargets: node.targets.slice(),
          controlInputs: node.inputs.slice(),
        });
        Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
        attachArgs(inst, inputValues);
        break;
      }
      setBasic(V1_OP.BR, null);
      const targetBlockId = node.targets[0] ?? null;
      inst.extra.targetBlockId = targetBlockId;
      inst.extra.targetBlock = targetBlockId == null ? null : blockBySemanticId.get(targetBlockId)?.index ?? null;
      inst.extra.target = targetBlockId == null ? null : targetAddress(targetBlockId, blockBySemanticId, nodeById, options);
      inst.extra.indirect = inst.extra.target == null && targetBlockId == null;
      break;
    }
    case 'conditional-branch': {
      if (node.targets.length !== SEMANTIC_CONTROL_TARGET_COUNTS['conditional-branch'] || node.inputs.length !== 1) {
        const reason = node.targets.length !== SEMANTIC_CONTROL_TARGET_COUNTS['conditional-branch']
          ? 'semantic-ir-v2-control-target-cardinality-not-representable-in-v1'
          : 'semantic-ir-v2-control-input-cardinality-not-representable-in-v1';
        const unknown = defaultUnknownInstruction(node, blockIndex, row, options, {
          reason,
          unknownCategories: ['control'],
          surplusTargets: node.targets.slice(),
          controlInputs: node.inputs.slice(),
        });
        Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
        attachArgs(inst, inputValues);
        break;
      }
      const conditionValueId = node.inputs[0] ?? null;
      const semanticConditionValue = conditionValueId == null ? null : valuesById.get(conditionValueId) ?? null;
      const zero = conditionValueId == null ? null : zeroCondition(conditionValueId, context);
      const carrier = zero ? null : comparisonCarrier(conditionValueId, context);
      const branchArgs = [];
      let kind = 'semantic-condition';
      if (zero) {
        const tested = valuesById.get(zero.testedValueId) ?? null;
        if (tested) branchArgs.push(tested);
        kind = zero.kind;
      } else if (carrier?.value) {
        branchArgs.push(carrier.value);
        kind = 'cond';
      } else if (semanticConditionValue) branchArgs.push(semanticConditionValue);
      setBasic(V1_OP.CBR, null, branchArgs);
      const [taken, fallthrough] = node.targets;
      inst.cond = zero ? null : (conditionCode(node) ?? (carrier?.compareNode?.kind === 'compare' ? conditionFromCompare(carrier.compareNode) : null));
      inst.conditionValue = semanticConditionValue;
      if (semanticConditionValue && !branchArgs.includes(semanticConditionValue)) addUse(semanticConditionValue, inst);
      inst.extra.kind = kind;
      inst.extra.conditionValueId = conditionValueId;
      inst.extra.conditionCarrierValueId = carrier?.value ? (carrier.value.semanticValueId ?? carrier.value.semanticSsaValueId ?? carrier.value.id) : null;
      inst.extra.targetBlockId = taken ?? null;
      inst.extra.fallthroughBlockId = fallthrough ?? null;
      inst.extra.targetBlock = taken == null ? null : blockBySemanticId.get(taken)?.index ?? null;
      inst.extra.fallthroughBlock = fallthrough == null ? null : blockBySemanticId.get(fallthrough)?.index ?? null;
      inst.extra.target = taken == null ? null : targetAddress(taken, blockBySemanticId, nodeById, options);
      inst.extra.fallthrough = fallthrough == null ? null : targetAddress(fallthrough, blockBySemanticId, nodeById, options);
      inst.extra.machineControlEffect = machineControl(node);
      break;
    }
    case 'switch': {
      const unknown = defaultUnknownInstruction(node, blockIndex, row, options, {
        reason: 'semantic-ir-v2-switch-not-representable-in-v1', unknownCategories: ['control'], switchTargets: node.targets.slice(),
      });
      Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
      attachArgs(inst, inputValues);
      break;
    }
    case 'trap': {
      const unknown = defaultUnknownInstruction(node, blockIndex, row, options, { reason: attrs.reason ?? 'semantic-ir-v2-trap', unknownCategories: ['control', 'faults'] });
      Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
      attachArgs(inst, inputValues);
      break;
    }
    case 'barrier': {
      const unknown = defaultUnknownInstruction(node, blockIndex, row, options, { reason: 'semantic-ir-v2-memory-barrier', unknownCategories: ['memory'] });
      Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin, memoryBarrier: true });
      attachArgs(inst, inputValues);
      break;
    }
    case 'intrinsic': {
      const carrier = comparisonCarrierByNodeId.get(node.id) ?? null;
      const addSub = (undefinedResult != null || intrinsicDeclaresSideEffects(node.intrinsic)) ? null : addWithCarryOperands(node, context);
      if (addSub) {
        const resultValueId = node.outputs?.[0] ?? null;
        const resultIsWritten = resultValueId != null && hasRegisterStateWriteForValue(resultValueId, context);
        const resultIsConsumed = resultValueId != null && valueIsConsumedByOtherNode(resultValueId, node, context);
        const args = [addSub.lhs, addSub.rhs];
        if (!addSub.plainArithmetic) {
          // Exact a + canonical_addend + zero_extend(C). The subtraction
          // addend is already complemented by canonical MachineEffects.
          // Both pure prerequisites execute before the named numeric result.
          const emit = createDerivedEmitter(node, context, primaryOutput.bits,
            prefixInstructions, 'exact-add-with-carry-input');
          const wideCarry = emit('carry-input', V1_OP.MOV, 'zext', [addSub.carryInput], undefined,
            { sourceBits:1, targetBits:primaryOutput.bits });
          const partial = emit('partial-sum', V1_OP.BIN, 'add', [addSub.lhs, addSub.canonicalRhs]);
          setBasic(V1_OP.BIN, 'add', [partial, wideCarry]);
          inst.extra.compatSource = 'exact-dynamic-add-with-carry-intrinsic';
        } else
        // N/Z consumers still use the numeric result even when the ISA discards
        // the destination register (CMP/CMN). A display carrier has another ID.
        if (carrier && !resultIsWritten && !resultIsConsumed && outputValues.length < 3) {
          setBasic(V1_OP.CMP, addSub.subtract ? 'sub' : 'add', args, carrier);
          inst.bits = Math.max(1, ...args.map((value) => value.bits || 1));
          inst.extra.comparison = 'semantic-flag-result';
          inst.extra.semanticComparisonCarrier = true;
          carrier.def = inst;
        } else {
          setBasic(V1_OP.BIN, addSub.subtract ? 'sub' : 'add', args);
          inst.extra.compatSource = 'exact-add-with-carry-intrinsic';
          if (carrier) {
            const cmp = appendComparisonInstruction(node, context, inst, carrier, args, addSub.subtract ? 'sub' : 'add', row, blockIndex);
            if (cmp) extraInstructions.push(cmp);
          }
        }
        appendAddWithCarryResults(node, context, primaryOutput, outputValues,
          extraInstructions, representedExtraValueIds);
      } else if (undefinedResult != null
          || (!deterministicIntrinsicProjection(node, context, inst, setBasic, primaryOutput, inputValues)
              && !projectVectorBits(node, context, inst, setBasic, inputValues, outputValues, prefixInstructions)
              && !projectIntegerLaneArithmetic(node, context, inst, setBasic, inputValues, outputValues)
              && !scalarFpIntrinsicProjection(node, context, inst, setBasic, inputValues, outputValues, representedExtraValueIds))) {
        setBasic(V1_OP.CLOBBER, null);
        inst.extra.intrinsic = node.intrinsic;
        inst.intrinsicId = attrs.intrinsicId ?? node.operator ?? node.id;
        inst.clobbers = node.intrinsic.stateWrites.map((state) => legacyPublicStateIdentity(state) ?? state.key);
        if (node.intrinsic.memoryWrite.scope !== 'none') inst.memoryBarrier = true;
        for (const state of node.intrinsic.stateWrites || []) clearPhysicalState(state, context);
      }
      break;
    }
    default: {
      const unknown = defaultUnknownInstruction(node, blockIndex, row, options);
      Object.assign(inst, unknown, { semanticNodeId: node.id, sourceEntityId: node.id, sourceEffectIds: node.sourceEffectIds.slice(), instructionId: sourceInstructionIds(node.origin)[0] ?? null, sourceInstructionIds: sourceInstructionIds(node.origin), origin: node.origin });
      inst.dst = primaryOutput;
      attachArgs(inst, inputValues);
      if (node.kind === 'unknown-memory-effect') inst.memoryBarrier = true;
      if (node.kind === 'unknown-state-write' || node.kind === 'incomplete') {
        if (node.variable != null) clearPhysicalState(node.variable, context);
        else context.physicalStateCurrent?.clear();
      }
      break;
    }
  }

  const bundle = bundleMetadata(node);
  if (undefinedResult != null) inst.extra = { ...(inst.extra || {}), undefinedResult };
  const conditionalCompare = conditionCode(node);
  if (conditionalCompare != null && bundle.fallbackNzcv != null) {
    const nodeInsnIds = new Set(sourceInstructionIds(node.origin));
    let guardCarrier = null;
    if (nodeInsnIds.size > 0 && Array.isArray(ir?.nodes)) {
      for (const sibling of ir.nodes) {
        if (sibling.kind !== 'select' || sibling.inputs?.length !== 3) continue;
        const sibIds = sourceInstructionIds(sibling.origin);
        if (!sibIds.some((id) => nodeInsnIds.has(id))) continue;
        guardCarrier = comparisonCarrier(sibling.inputs[0], context);
        if (guardCarrier?.value) break;
      }
    }
    const defaultInnerOp = bundle.operation === 'ccmn' ? 'cmn' : 'cmp';
    for (const candidate of [inst, ...extraInstructions]) {
      if (candidate.op !== V1_OP.CMP) continue;
      const innerLhs = candidate.args?.[0]?.value?.id ?? null;
      const innerRhs = candidate.args?.[1]?.value?.id ?? null;
      candidate.cond = conditionalCompare;
      candidate.extra.conditional = true;
      candidate.extra.cond = conditionalCompare;
      candidate.extra.guardCond = conditionalCompare;
      candidate.extra.guardCmp = guardCarrier?.value?.id ?? null;
      candidate.extra.innerOp = candidate.sub === 'add' ? 'cmn' : defaultInnerOp;
      candidate.extra.innerLhs = innerLhs;
      candidate.extra.innerRhs = innerRhs;
      candidate.extra.fallbackNzcv = Number(bundle.fallbackNzcv);
      if (guardCarrier?.value && candidate.args.length === 2) {
        candidate.args.push({ value: guardCarrier.value, bits: guardCarrier.value.bits || 1 });
        addUse(guardCarrier.value, candidate);
      }
    }
  }
  if (primaryOutput && primaryOutput.def == null && inst.dst === primaryOutput) primaryOutput.def = inst;
  for (const extra of extraInstructions) if (extra.dst && extra.dst.def == null) extra.dst.def = extra;
  const extras = [];
  for (const extraOutput of outputValues.slice(1)) {
    if (representedExtraValueIds.has(extraOutput.semanticValueId)) {
      continue;
    }
    const extra = defaultUnknownInstruction(node, blockIndex, row, options, {
      reason: 'semantic-ir-v2-extra-output-not-representable-in-v1',
      unknownCategories: ['value'],
      semanticOutputValueId: extraOutput.semanticValueId,
    });
    extra.dst = extraOutput;
    extra.semanticNodeId = `${node.id}:extra:${extraOutput.semanticValueId}`;
    extra.sourceEntityId = node.id;
    extra.sourceEffectIds = node.sourceEffectIds.slice();
    extra.instructionId = sourceInstructionIds(node.origin)[0] ?? null;
    extra.sourceInstructionIds = sourceInstructionIds(node.origin);
    extra.origin = mergeOriginSets(node.origin, extraOutput.origin);
    extraOutput.def = extra;
    extras.push(extra);
  }
  return [...prefixInstructions, inst, ...extraInstructions, ...extras];
}
