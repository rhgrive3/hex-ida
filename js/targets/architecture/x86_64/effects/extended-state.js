import {
  createBitVectorValue, createMachineEffectBundle, createMachineOperation, createRegisterValue,
} from '../../../../semantics/effects/index.js';
import { X87_FAMILIES, baseFamily, exactBase, vexInfo, evexInfo, vectorIndex } from './extended-state-helpers.js';
import { liftVzero, liftEmms, liftX87, lift3DNow } from './extended-state-x87.js';
import { liftEvex, classifyEvexCategory } from './extended-state-evex.js';

export function dispatchX86ExtendedStateEffects(instruction, context = {}, provenanceSource = instruction) {
  const family = String(instruction?.instructionFamily || '').toLowerCase(), base = baseFamily(family);
  if (X87_FAMILIES.has(base)) {
    const result = liftX87(instruction, context, family, provenanceSource);
    if (result != null) return { ownerId: 'fp', result };
  }
  if (family === 'emms' || family === 'femms') {
    const result = liftEmms(instruction, context);
    if (result != null) return { ownerId: 'simd', result };
  }
  if (family === 'vzeroall' || family === 'vzeroupper') {
    const result = liftVzero(instruction, context, family);
    if (result != null) return { ownerId: 'simd', result };
  }
  if (String(instruction?.detail?.prefixes?.vector?.kind || '').toLowerCase() === 'evex') {
    const result = liftEvex(instruction, context, family, provenanceSource);
    if (result != null) {
      const ownerId = classifyEvexCategory(family);
      return { ownerId, result };
    }
  }
  const d3now = lift3DNow(instruction, context);
  if (d3now != null) return { ownerId: 'simd', result: d3now };
  return null;
}

export function liftX86ExtendedStateEffects(instruction, context = {}, provenanceSource = instruction) {
  const dispatch = dispatchX86ExtendedStateEffects(instruction, context, provenanceSource);
  return dispatch?.result ?? null;
}

function bundleWritesRegister(bundle, registerId) {
  const target = String(registerId).toLowerCase();
  for (const operation of bundle.operations || []) {
    if (operation.kind === 'register-write' && String(operation.register?.registerId || '').toLowerCase() === target) {
      return true;
    }
    if (operation.kind === 'intrinsic') {
      const written = operation.effectSummary?.registersWritten || [];
      if (written.some((id) => String(id).toLowerCase() === target)) return true;
    }
  }
  return false;
}

export function integrateX86ExtendedStateAliases(instruction, bundle, context = {}) {
  if (!exactBase(bundle)) return bundle;
  const family = String(instruction?.instructionFamily || '').toLowerCase();
  if (!family.startsWith('v')) return bundle;
  const vex = vexInfo(instruction);
  const evex = vex ? null : evexInfo(instruction);
  if (!vex && !evex) return bundle;
  const destination = instruction?.detail?.operands?.[0];
  const index = vectorIndex(destination);
  const maxIndex = evex ? 31 : 15;
  if (index == null || index < 0 || index > maxIndex) return bundle;
  // ZMM destination already writes the full 512-bit state directly.
  if (Number(destination?.widthBits || 0) >= 512) return bundle;
  const lowPhysicalId = `ymm${index}`;
  const highPhysicalId = `zmmh${index}`;
  // A leading vector operand is not necessarily a destination (for example
  // VUCOMISS/VCOMISS only update flags). MAXVL zeroing is architectural only
  // when the instruction actually writes the corresponding XMM/YMM view.
  if (!bundleWritesRegister(bundle, lowPhysicalId) && !bundleWritesRegister(bundle, `xmm${index}`)) return bundle;
  if (bundleWritesRegister(bundle, highPhysicalId)) return bundle;
  const writePolicy = evex ? 'evex-zero-upper-maxvl' : 'vex-zero-upper-maxvl';
  const operation = createMachineOperation({
    id: `${bundle.instructionId}:effect:${bundle.operations.length + 1}`,
    kind: 'register-write',
    register: createRegisterValue(highPhysicalId, 256, { view: `zmm${index}` }),
    value: createBitVectorValue(256, 0n),
    metadata: {
      sourceInstructionFamily: family,
      originInstructionId: bundle.instructionId,
      view: `zmm${index}`,
      writePolicy,
      maxVlBits: 512,
    },
  }, context.machineEffectsOptions ?? context.options ?? {});
  return createMachineEffectBundle({
    instructionId: bundle.instructionId,
    architectureId: bundle.architectureId,
    mode: bundle.mode,
    operations: [...bundle.operations, operation],
    controlEffect: bundle.controlEffect,
    possibleFaults: bundle.possibleFaults,
    origin: bundle.origin,
    completeness: bundle.completeness,
    ...(bundle.unknownEffects ? { unknownEffects: bundle.unknownEffects } : {}),
    ...(bundle.statePreservation ? { statePreservation: bundle.statePreservation } : {}),
    metadata: {
      ...(bundle.metadata || {}),
      maxVlAliasModeled: true,
      maxVlBits: 512,
      vexUpperState: 'bits-VL-through-511-zero',
    },
  }, context.machineEffectsOptions ?? context.options ?? {});
}
