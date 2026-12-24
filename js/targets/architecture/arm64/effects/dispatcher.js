import { arm64DecodedEncodingWord, hasArm64EncodingWordEvidence } from '../encoding-word.js';
import { decorateArm64BtiGuardedPageEffects } from './bti-guard-state.js';
import { liftArm64ControlEffects } from './control.js';
import { adrTargetOperandValue, canonicalAddressValue, canonicalArm64InstructionAddress, canonicalArm64TargetAddress, createArm64EffectContext, directTargetOf, immediateOf, instructionMnemonic, numericOtherTargetValue } from './common.js';
import { liftArm64FlagEffects } from './flags.js';
import { liftArm64FpEffects } from './fp.js';
import { liftArm64IntegerEffects } from './integer.js';
import { liftArm64MemoryEffects } from './memory.js';
import { liftArm64SimdEffects } from './simd.js';
import { liftArm64SystemEffects } from './system.js';

export const ARM64_MACHINE_EFFECTS_SEMANTIC_VERSION = '9';

const ARM64_EFFECT_FAMILIES = Object.freeze([
  Object.freeze({ id:'flags', lift:liftArm64FlagEffects }),
  Object.freeze({ id:'control', lift:liftArm64ControlEffects }),
  Object.freeze({ id:'memory', lift:liftArm64MemoryEffects }),
  Object.freeze({ id:'simd', lift:liftArm64SimdEffects }),
  Object.freeze({ id:'fp', lift:liftArm64FpEffects }),
  Object.freeze({ id:'integer', lift:liftArm64IntegerEffects }),
  Object.freeze({ id:'system', lift:liftArm64SystemEffects }),
]);

const ARM64_ADD_SUB_IMMEDIATE_MNEMONICS = Object.freeze(new Set(['add','adds','sub','subs']));
const ARM64_ADD_SUB_ALIAS_MNEMONICS = Object.freeze(new Set(['neg','negs','ngc','ngcs']));
const ARM64_CARRY_MNEMONICS = Object.freeze(new Set(['adc','adcs','sbc','sbcs']));
const ARM64_NGC_MNEMONICS = Object.freeze(new Set(['ngc','ngcs']));
const ARM64_ADD_SUB_FAMILY_MNEMONICS = Object.freeze(new Set([
  ...ARM64_ADD_SUB_IMMEDIATE_MNEMONICS,
  ...ARM64_CARRY_MNEMONICS,
  ...ARM64_ADD_SUB_ALIAS_MNEMONICS,
]));
const ARM64_FLAG_IMMEDIATE_MNEMONICS = Object.freeze(new Set(['cmp','cmn','ccmp','ccmn']));
const ARM64_LOGICAL_IMMEDIATE_MNEMONICS = Object.freeze(new Set(['and','ands','orr','eor','tst']));
const ARM64_LOGICAL_REGISTER_ONLY_MNEMONICS = Object.freeze(new Set(['bic','bics','orn','eon']));
const ARM64_LOGICAL_SHIFT_KINDS = Object.freeze(new Set(['lsl','lsr','asr','ror']));
const ARM64_LITERAL_MEMORY_MNEMONICS = Object.freeze(new Set(['ldr','ldrsw','prfm']));
const ARM64_MULDIV_4OP_MNEMONICS = Object.freeze(new Set(['madd','msub','smaddl','smsubl','umaddl','umsubl']));
const ARM64_MULDIV_SAME_WIDTH_MNEMONICS = Object.freeze(new Set(['mul','mneg','sdiv','udiv','madd','msub']));
const ARM64_MULDIV_LONG_3OP_MNEMONICS = Object.freeze(new Set(['smull','umull','smnegl','umnegl']));
const ARM64_MULDIV_HIGH_MNEMONICS = Object.freeze(new Set(['smulh','umulh']));
const ARM64_MULTIPLY_DIVIDE_MNEMONICS = Object.freeze(new Set([
  'mul','mneg','smull','umull','smulh','umulh','sdiv','udiv',
  'madd','msub','smaddl','smsubl','umaddl','umsubl','smnegl','umnegl',
]));
const ARM64_CONDITIONAL_TWO_SOURCE = Object.freeze(new Set(['csel','csinc','csinv','csneg']));
const ARM64_CONDITIONAL_ONE_SOURCE = Object.freeze(new Set(['cinc','cneg','cinv']));
const ARM64_UNARY_REGISTER_MNEMONICS = Object.freeze(new Set([
  'sxtb','sxth','sxtw','uxtb','uxth','uxtw','clz','rbit','rev','rev16','rev32','abs',
]));
const ARM64_SHIFT_IMMEDIATE_MNEMONICS = Object.freeze(new Set(['lsl','lsr','asr','ror']));
const ARM64_SHIFT_MNEMONICS = Object.freeze(new Set(['lsl','lslv','lsr','lsrv','asr','asrv','ror','rorv']));
const ARM64_VARIABLE_SHIFT_MNEMONICS = Object.freeze(new Set(['lslv','lsrv','asrv','rorv']));
const ARM64_BITFIELD_4OP_MNEMONICS = Object.freeze(new Set(['ubfm','sbfm','bfm','ubfx','sbfx','ubfiz','sbfiz','bfxil','bfi']));
const ARM64_BITFIELD_MNEMONICS = Object.freeze(new Set(['ubfm','sbfm','bfm','ubfx','sbfx','ubfiz','sbfiz','bfxil','bfi','bfc']));

function validImm12WithOptionalLsl12(op) {
  if (op?.k !== 'imm') return true;
  if (op.extend != null) return false;
  const immediate = immediateOf(op);
  if (immediate == null || immediate < 0n || immediate > 0xfffn) return false;
  if (op.shift == null) return true;
  return typeof op.shift.op === 'string'
    && op.shift.op.toLowerCase() === 'lsl'
    && typeof op.shift.amount === 'number'
    && Number.isInteger(op.shift.amount)
    && (op.shift.amount === 0 || op.shift.amount === 12);
}

function rotateRightElement(value, amount, widthBits) {
  const width = BigInt(widthBits);
  const shift = BigInt(amount % widthBits);
  const mask = (1n << width) - 1n;
  if (shift === 0n) return value & mask;
  return ((value >> shift) | (value << (width - shift))) & mask;
}

function replicateElement(value, elementBits, widthBits) {
  let result = 0n;
  for (let offset = 0; offset < widthBits; offset += elementBits) result |= value << BigInt(offset);
  return BigInt.asUintN(widthBits, result);
}

function buildLogicalImmediateMasks(widthBits) {
  const masks = new Set();
  for (let elementBits = 2; elementBits <= widthBits; elementBits *= 2) {
    for (let ones = 1; ones < elementBits; ones++) {
      const base = (1n << BigInt(ones)) - 1n;
      for (let rotation = 0; rotation < elementBits; rotation++) {
        masks.add(replicateElement(rotateRightElement(base, rotation, elementBits), elementBits, widthBits));
      }
    }
  }
  return masks;
}

let logicalMasks32 = null;
let logicalMasks64 = null;

function getLogicalImmediateMasks(widthBits) {
  if (widthBits === 32) {
    if (logicalMasks32 === null) logicalMasks32 = buildLogicalImmediateMasks(32);
    return logicalMasks32;
  }
  if (logicalMasks64 === null) logicalMasks64 = buildLogicalImmediateMasks(64);
  return logicalMasks64;
}

function logicalImmediateEncodable(op, widthBits) {
  if (op?.k !== 'imm' || (widthBits !== 32 && widthBits !== 64) || op.shift != null || op.extend != null) return false;
  const immediate = immediateOf(op);
  if (immediate == null) return false;
  return getLogicalImmediateMasks(widthBits).has(BigInt.asUintN(widthBits, immediate));
}

function singleWideMoveEncodable(pattern, widthBits) {
  const value = BigInt.asUintN(widthBits, pattern);
  const widthMask = (1n << BigInt(widthBits)) - 1n;
  for (let shift = 0; shift < widthBits; shift += 16) {
    const laneMask = 0xffffn << BigInt(shift);
    if ((value & (widthMask ^ laneMask)) === 0n) return true;
    const inverted = (~value) & widthMask;
    if ((inverted & (widthMask ^ laneMask)) === 0n) return true;
  }
  return false;
}

function movImmediateEncodable(op, widthBits) {
  if (op?.k !== 'imm' || (widthBits !== 32 && widthBits !== 64) || op.shift != null || op.extend != null) return false;
  const immediate = immediateOf(op);
  if (immediate == null) return false;
  const pattern = BigInt.asUintN(widthBits, immediate);
  return singleWideMoveEncodable(pattern, widthBits) || getLogicalImmediateMasks(widthBits).has(pattern);
}

function asBigIntOrNull(value) {
  return canonicalAddressValue(value);
}

function isGpOrZrRegister(operand) {
  if (operand?.k !== 'reg' || typeof operand.cls !== 'string') return false;
  const cls = operand.cls.toLowerCase();
  return cls === 'gp' || cls === 'zr';
}

function isPlainGpSource(operand) {
  return isGpOrZrRegister(operand) && operand.shift == null && operand.extend == null;
}

function structuredRegisterWidth(operand) {
  const bits = operand?.bits;
  return typeof bits === 'number' && Number.isInteger(bits) && (bits === 32 || bits === 64) ? bits : 0;
}

function isPlainGpSourceOfWidth(operand, widthBits) {
  return isPlainGpSource(operand) && structuredRegisterWidth(operand) === widthBits;
}

function isGpSourceOfWidth(operand, widthBits) {
  return isGpOrZrRegister(operand) && structuredRegisterWidth(operand) === widthBits;
}

function isLogicalShiftedGpSource(operand, widthBits) {
  if (!isGpOrZrRegister(operand) || structuredRegisterWidth(operand) !== widthBits || operand.extend != null) return false;
  if (operand.shift == null) return true;
  if (typeof operand.shift.op !== 'string') return false;
  const kind = operand.shift.op.toLowerCase();
  const amount = operand.shift.amount ?? 0;
  return ARM64_LOGICAL_SHIFT_KINDS.has(kind)
    && typeof amount === 'number' && Number.isInteger(amount) && amount >= 0 && amount < widthBits;
}

function addSubImmediateEncodingFailure(instruction, mnemonic) {
  if (!ARM64_ADD_SUB_FAMILY_MNEMONICS.has(mnemonic)) return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) return null;
  const alias = ARM64_ADD_SUB_ALIAS_MNEMONICS.has(mnemonic);
  const expectedOperandCount = alias ? 2 : 3;
  if (ops.length !== expectedOperandCount) return `arm64-${mnemonic}-operand-shape-unencodable`;
  const lhs = alias ? null : ops[1];
  const rhs = alias ? ops[1] : ops[2];
  if (rhs?.k === 'imm' && !ARM64_ADD_SUB_IMMEDIATE_MNEMONICS.has(mnemonic)) return `arm64-${mnemonic}-immediate-form-unencodable`;
  const widthBits = structuredRegisterWidth(ops[0]);
  if (ARM64_CARRY_MNEMONICS.has(mnemonic)) {
    if (!isGpSourceOfWidth(lhs, widthBits) || !isGpSourceOfWidth(rhs, widthBits)) return `arm64-${mnemonic}-register-width-unencodable`;
    if (!isPlainGpSource(lhs) || !isPlainGpSource(rhs)) return `arm64-${mnemonic}-register-modifier-unencodable`;
  } else if (alias && !isGpSourceOfWidth(rhs, widthBits)) {
    return `arm64-${mnemonic}-register-width-unencodable`;
  } else if (ARM64_NGC_MNEMONICS.has(mnemonic) && !isPlainGpSource(rhs)) {
    return `arm64-${mnemonic}-register-modifier-unencodable`;
  }
  if (lhs?.k === 'imm') return `arm64-${mnemonic}-lhs-immediate-unencodable`;
  if (rhs?.k === 'reg' && String(rhs.shift?.op || '').toLowerCase() === 'ror') return `arm64-${mnemonic}-ror-shift-unencodable`;
  if (rhs?.k !== 'imm') return null;
  if (!validImm12WithOptionalLsl12(rhs)) {
    const immediate = immediateOf(rhs);
    if (immediate == null || immediate < 0n || immediate > 0xfffn) return `arm64-${mnemonic}-immediate-out-of-range`;
    return `arm64-${mnemonic}-immediate-shift-unencodable`;
  }
  return null;
}

function flagEncodingFailure(instruction, mnemonic) {
  if (!ARM64_FLAG_IMMEDIATE_MNEMONICS.has(mnemonic)) return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) return null;
  const rhs = ops[1];
  if (rhs?.k !== 'imm') return null;
  if (mnemonic === 'cmp' || mnemonic === 'cmn') {
    if (!validImm12WithOptionalLsl12(rhs)) {
      const immediate = immediateOf(rhs);
      if (immediate == null || immediate < 0n || immediate > 0xfffn) return `arm64-${mnemonic}-immediate-out-of-range`;
      return `arm64-${mnemonic}-immediate-shift-unencodable`;
    }
    return null;
  }
  const immediate = immediateOf(rhs);
  if (immediate == null || immediate < 0n || immediate > 31n) return `arm64-${mnemonic}-immediate-out-of-range`;
  if (rhs.shift != null) return `arm64-${mnemonic}-immediate-shift-unencodable`;
  return null;
}

function logicalEncodingFailure(instruction, mnemonic) {
  const isImmediateCapable = ARM64_LOGICAL_IMMEDIATE_MNEMONICS.has(mnemonic);
  const isRegisterOnly = ARM64_LOGICAL_REGISTER_ONLY_MNEMONICS.has(mnemonic) || mnemonic === 'mvn';
  if (!isImmediateCapable && !isRegisterOnly) return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) {
    if (mnemonic === 'tst' && ops[0]?.k !== 'reg') return 'arm64-tst-lhs-register-required';
    return null;
  }
  const expectedOperandCount = mnemonic === 'mvn' || mnemonic === 'tst' ? 2 : 3;
  if (ops.length !== expectedOperandCount) {
    if (mnemonic === 'tst' && ops.length < expectedOperandCount) return 'arm64-tst-rhs-register-required';
    return `arm64-${mnemonic}-operand-shape-unencodable`;
  }
  const widthBits = structuredRegisterWidth(ops[0]);
  if (widthBits !== 32 && widthBits !== 64) return `arm64-${mnemonic}-width-unencodable`;

  if (mnemonic === 'mvn') {
    return isLogicalShiftedGpSource(ops[1], widthBits) ? null : 'arm64-mvn-source-register-required';
  }

  const lhs = mnemonic === 'tst' ? ops[0] : ops[1];
  const rhs = mnemonic === 'tst' ? ops[1] : ops[2];
  if (!isPlainGpSourceOfWidth(lhs, widthBits)) return `arm64-${mnemonic}-lhs-register-required`;

  if (rhs?.k === 'imm') {
    if (!isImmediateCapable || !logicalImmediateEncodable(rhs, widthBits)) return `arm64-${mnemonic}-logical-immediate-unencodable`;
    return null;
  }
  return isLogicalShiftedGpSource(rhs, widthBits) ? null : `arm64-${mnemonic}-rhs-register-required`;
}

function multiplyDivideEncodingFailure(instruction, mnemonic) {
  if (!ARM64_MULTIPLY_DIVIDE_MNEMONICS.has(mnemonic)) return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) return null;
  const expectedOperandCount = ARM64_MULDIV_4OP_MNEMONICS.has(mnemonic) ? 4 : 3;
  if (ops.length !== expectedOperandCount) return `arm64-${mnemonic}-operand-shape-unencodable`;
  const destinationBits = structuredRegisterWidth(ops[0]);
  if (ARM64_MULDIV_SAME_WIDTH_MNEMONICS.has(mnemonic)) {
    for (let index = 1; index < ops.length; index++) {
      if (!isPlainGpSourceOfWidth(ops[index], destinationBits)) return `arm64-${mnemonic}-source-register-required`;
    }
    return null;
  }
  if (destinationBits !== 64) return `arm64-${mnemonic}-source-register-required`;
  if (ARM64_MULDIV_LONG_3OP_MNEMONICS.has(mnemonic)) {
    if (!isPlainGpSourceOfWidth(ops[1], 32) || !isPlainGpSourceOfWidth(ops[2], 32)) return `arm64-${mnemonic}-source-register-required`;
    return null;
  }
  if (ARM64_MULDIV_HIGH_MNEMONICS.has(mnemonic)) {
    if (!isPlainGpSourceOfWidth(ops[1], 64) || !isPlainGpSourceOfWidth(ops[2], 64)) return `arm64-${mnemonic}-source-register-required`;
    return null;
  }
  if (!isPlainGpSourceOfWidth(ops[1], 32) || !isPlainGpSourceOfWidth(ops[2], 32) || !isPlainGpSourceOfWidth(ops[3], 64)) {
    return `arm64-${mnemonic}-source-register-required`;
  }
  return null;
}

function modifierFreeImmediate(op) {
  return op?.k === 'imm' && op.shift == null && op.extend == null;
}

function scalarImmediateModifierEncodingFailure(mnemonic, ops) {
  if (ARM64_SHIFT_IMMEDIATE_MNEMONICS.has(mnemonic) && ops[2]?.k === 'imm' && !modifierFreeImmediate(ops[2])) {
    return `arm64-${mnemonic}-immediate-modifier-unencodable`;
  }
  if (mnemonic === 'extr' && !modifierFreeImmediate(ops[3])) return 'arm64-extr-immediate-modifier-unencodable';
  if (ARM64_BITFIELD_4OP_MNEMONICS.has(mnemonic)
    && (!modifierFreeImmediate(ops[2]) || !modifierFreeImmediate(ops[3]))) {
    return `arm64-${mnemonic}-immediate-modifier-unencodable`;
  }
  if (mnemonic === 'bfc' && (!modifierFreeImmediate(ops[1]) || !modifierFreeImmediate(ops[2]))) {
    return 'arm64-bfc-immediate-modifier-unencodable';
  }
  return null;
}

function bitfieldRegisterShapeEncodingFailure(mnemonic, ops) {
  if (!ARM64_BITFIELD_MNEMONICS.has(mnemonic)) return null;
  const destination = ops[0];
  const widthBits = Number(destination?.bits || 0);
  if (!isGpOrZrRegister(destination) || (widthBits !== 32 && widthBits !== 64)
    || destination.shift != null || destination.extend != null) {
    return `arm64-${mnemonic}-destination-register-unencodable`;
  }
  if (mnemonic === 'bfc') return null;
  return isPlainGpSourceOfWidth(ops[1], widthBits)
    ? null
    : `arm64-${mnemonic}-source-register-unencodable`;
}

function registerOnlyIntegerEncodingFailure(instruction, mnemonic) {
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  const immediateFailure = scalarImmediateModifierEncodingFailure(mnemonic, ops);
  if (immediateFailure) return immediateFailure;
  const bitfieldFailure = bitfieldRegisterShapeEncodingFailure(mnemonic, ops);
  if (bitfieldFailure) return bitfieldFailure;
  if (!isGpOrZrRegister(ops[0])) return null;
  const widthBits = structuredRegisterWidth(ops[0]);
  if (mnemonic === 'extr' || ARM64_CONDITIONAL_TWO_SOURCE.has(mnemonic)) {
    if (!isPlainGpSourceOfWidth(ops[1], widthBits) || !isPlainGpSourceOfWidth(ops[2], widthBits)) {
      return `arm64-${mnemonic}-source-register-required`;
    }
  } else if (ARM64_CONDITIONAL_ONE_SOURCE.has(mnemonic)) {
    if (!isPlainGpSourceOfWidth(ops[1], widthBits)) return `arm64-${mnemonic}-source-register-required`;
  } else if (ARM64_UNARY_REGISTER_MNEMONICS.has(mnemonic)) {
    if (!isPlainGpSource(ops[1])) return `arm64-${mnemonic}-source-register-required`;
  }
  if (!ARM64_SHIFT_MNEMONICS.has(mnemonic)) return null;
  if (!isPlainGpSourceOfWidth(ops[1], widthBits)) return `arm64-${mnemonic}-source-register-required`;
  if (ARM64_VARIABLE_SHIFT_MNEMONICS.has(mnemonic) && !isPlainGpSourceOfWidth(ops[2], widthBits)) return `arm64-${mnemonic}-shift-register-required`;
  return null;
}

function moveEncodingFailure(instruction, mnemonic) {
  if (mnemonic !== 'mov') return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) return null;
  const source = ops[1];
  if (source?.k !== 'imm') return null;
  const widthBits = structuredRegisterWidth(ops[0]);
  return movImmediateEncodable(source, widthBits) ? null : 'arm64-mov-immediate-unencodable';
}

function prefetchOperandShapeEncodingFailure(instruction, mnemonic) {
  if (mnemonic !== 'prfm' && mnemonic !== 'prfum') return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  const hasPrintedSpecifier = ops[0]?.k === 'other';
  const addressIndex = hasPrintedSpecifier ? 1 : 0;
  if (ops.length !== addressIndex + 1) return `arm64-${mnemonic}-operand-shape-unencodable`;
  const address = ops[addressIndex];
  if (address?.k === 'mem' || address?.kind === 'memory') return null;
  if (mnemonic === 'prfm' && (address?.k === 'imm' || address?.kind === 'immediate')) return null;
  return `arm64-${mnemonic}-operand-shape-unencodable`;
}

function literalMemoryEncodingFailure(instruction, mnemonic) {
  if (!ARM64_LITERAL_MEMORY_MNEMONICS.has(mnemonic)) return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (ops.some((op) => op?.k === 'mem' || op?.kind === 'memory')) return null;
  const immediate = ops.find((op) => op?.k === 'imm' || op?.kind === 'immediate');
  const target = asBigIntOrNull(instruction?.pcRelTarget ?? instruction?.literalTarget ?? immediateOf(immediate));
  if (target == null) return null;
  const address = canonicalArm64InstructionAddress(instruction?.address);
  if (address == null) return `arm64-${mnemonic}-literal-address-unavailable-for-encoding`;
  if ((target & 3n) !== 0n) return `arm64-${mnemonic}-literal-target-misaligned-encoding`;
  // Literal PC-relative offsets are SignExtend(imm19:'00', 64) added to the
  // 64-bit PC: valid encodings may wrap the 64-bit address boundary, so the
  // architectural displacement is the modulo-2^64 signed difference, not the
  // raw BigInt subtraction.
  const displacement = BigInt.asIntN(64, target - address);
  if (displacement < -(1n << 20n) || displacement > (1n << 20n) - 4n) return `arm64-${mnemonic}-literal-target-out-of-range-encoding`;
  return null;
}

function unaryEncodingFailure(instruction, mnemonic) {
  if (mnemonic !== 'rev32') return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (!isGpOrZrRegister(ops[0])) return null;
  if (ops[0]?.k === 'reg' && ops[0].bits !== 64) return 'arm64-rev32-destination-width-unencodable';
  if (ops[1]?.k === 'reg' && ops[1].bits !== 64) return 'arm64-rev32-source-width-unencodable';
  return null;
}

const SIGNED_IMM21_MIN = -(1n << 20n);
const SIGNED_IMM21_MAX = (1n << 20n) - 1n;
const A64_PAGE_BYTES = 4096n;

function addressImmediateEncodingFailure(instruction, mnemonic) {
  if (mnemonic !== 'adr' && mnemonic !== 'adrp') return null;
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  if (ops.length !== 2) return `arm64-${mnemonic}-operand-shape-unencodable`;
  const destination = ops[0];
  const targetOperand = ops[1];
  if (!isGpOrZrRegister(destination) || Number(destination.bits) !== 64
    || destination.shift != null || destination.extend != null) {
    return `arm64-${mnemonic}-destination-unencodable`;
  }
  if ((targetOperand?.k !== 'imm' && targetOperand?.k !== 'other')
    || targetOperand?.shift != null || targetOperand?.extend != null) {
    return `arm64-${mnemonic}-target-operand-unencodable`;
  }
  const address = canonicalArm64InstructionAddress(instruction?.address);
  const target = canonicalArm64TargetAddress(instruction?.pcRelTarget);
  if (address == null || target == null) return `arm64-${mnemonic}-encoding-address-unavailable`;
  if (targetOperand?.k === 'imm' && canonicalArm64TargetAddress(targetOperand.value) !== target) {
    return `arm64-${mnemonic}-target-evidence-mismatch`;
  }
  if (targetOperand?.k === 'other') {
    const otherValue = numericOtherTargetValue(targetOperand);
    if (otherValue != null && canonicalArm64TargetAddress(otherValue) !== target) return `arm64-${mnemonic}-target-evidence-mismatch`;
  }

  if (mnemonic === 'adr') {
    const delta = BigInt.asIntN(64, target - address);
    return delta < SIGNED_IMM21_MIN || delta > SIGNED_IMM21_MAX
      ? 'arm64-adr-target-out-of-encoding-range'
      : null;
  }
  if ((target & (A64_PAGE_BYTES - 1n)) !== 0n) return 'arm64-adrp-target-not-page-aligned';
  const pageBase = address & ~(A64_PAGE_BYTES - 1n);
  const pageDelta = BigInt.asIntN(64, target - pageBase) / A64_PAGE_BYTES;
  return pageDelta < SIGNED_IMM21_MIN || pageDelta > SIGNED_IMM21_MAX
    ? 'arm64-adrp-target-out-of-encoding-range'
    : null;
}

const VALIDATORS_BY_MNEMONIC = new Map();
function registerValidators(mnemonics, validator) {
  for (const mnemonic of mnemonics) {
    let list = VALIDATORS_BY_MNEMONIC.get(mnemonic);
    if (!list) {
      list = [];
      VALIDATORS_BY_MNEMONIC.set(mnemonic, list);
    }
    if (!list.includes(validator)) list.push(validator);
  }
}

// Register in the exact original evaluation order of structuredEncodingFailure.
registerValidators(['adr', 'adrp'], addressImmediateEncodingFailure);
registerValidators(ARM64_ADD_SUB_FAMILY_MNEMONICS, addSubImmediateEncodingFailure);
registerValidators(ARM64_FLAG_IMMEDIATE_MNEMONICS, flagEncodingFailure);
registerValidators(ARM64_LOGICAL_IMMEDIATE_MNEMONICS, logicalEncodingFailure);
registerValidators(ARM64_LOGICAL_REGISTER_ONLY_MNEMONICS, logicalEncodingFailure);
registerValidators(['mvn'], logicalEncodingFailure);
registerValidators(ARM64_MULTIPLY_DIVIDE_MNEMONICS, multiplyDivideEncodingFailure);
registerValidators([
  'extr',
  ...ARM64_BITFIELD_MNEMONICS,
  ...ARM64_CONDITIONAL_TWO_SOURCE,
  ...ARM64_CONDITIONAL_ONE_SOURCE,
  ...ARM64_UNARY_REGISTER_MNEMONICS,
  ...ARM64_SHIFT_MNEMONICS,
], registerOnlyIntegerEncodingFailure);
registerValidators(['mov'], moveEncodingFailure);
registerValidators(['prfm', 'prfum'], prefetchOperandShapeEncodingFailure);
registerValidators(ARM64_LITERAL_MEMORY_MNEMONICS, literalMemoryEncodingFailure);
registerValidators(['rev32'], unaryEncodingFailure);

// Strictly non-overlapping mnemonic -> family direct dispatch table.
// Any mnemonic that can be claimed by multiple families (e.g. add/sub/mov/and/
// orr/eor/bic/mvn/neg/mul/abs/clz/rbit/rev/smull/umull shared with SIMD) is
// intentionally omitted and falls through to ARM64_EFFECT_FAMILIES in order.
const UNIQUE_FAMILY_BY_MNEMONIC = new Map();
function registerUniqueFamily(mnemonics, lift) {
  for (const mnemonic of mnemonics) UNIQUE_FAMILY_BY_MNEMONIC.set(mnemonic, lift);
}
registerUniqueFamily(['cmp','cmn','ccmp','ccmn','tst'], liftArm64FlagEffects);
registerUniqueFamily(['b','bl','br','blr','ret','cbz','cbnz','tbz','tbnz'], liftArm64ControlEffects);
registerUniqueFamily([
  'ldr','ldrb','ldrh','ldrsb','ldrsh','ldrsw','ldur','ldurb','ldurh','ldursb','ldursh','ldursw',
  'ldp','ldpsw','ldnp','ldar','ldarb','ldarh',
  'str','strb','strh','stur','sturb','sturh','stp','stnp','stlr','stlrb','stlrh',
  'prfm','prfum',
], liftArm64MemoryEffects);
registerUniqueFamily([
  'movz','movk','movn','adr','adrp',
  'csel','csinc','csinv','csneg','cset','csetm','cinc','cinv','cneg',
  'sdiv','udiv','madd','msub','smaddl','smsubl','umaddl','umsubl','smulh','umulh',
  'ubfm','sbfm','bfm','ubfx','sbfx','ubfiz','sbfiz','bfxil','bfi','bfc','extr',
  'lsl','lsr','asr','ror','lslv','lsrv','asrv','rorv',
  'sxtb','sxth','sxtw','uxtb','uxth','uxtw','rev16','rev32',
  'adc','adcs','sbc','sbcs','adds','subs','ands','bics','negs','ngc','ngcs',
], liftArm64IntegerEffects);

function structuredEncodingFailure(instruction, mnemonic) {
  const validators = VALIDATORS_BY_MNEMONIC.get(mnemonic);
  if (!validators) return null;
  for (let i = 0; i < validators.length; i++) {
    const failure = validators[i](instruction, mnemonic);
    if (failure) return failure;
  }
  return null;
}

function normalizedInstruction(decoded, context) {
  if (!decoded || typeof decoded !== 'object') throw new TypeError('arm64-decoded-instruction-required');
  const instructionId = decoded.instructionId ?? context?.instructionId;
  const origin = decoded.origin ?? context?.origin;
  const mode = decoded.mode ?? context?.mode;
  const mnemonic = instructionMnemonic(decoded);
  const operands = Array.isArray(decoded.ops) ? decoded.ops : Array.isArray(decoded.operands) ? decoded.operands : [];
  const adrImmediate = operands.length > 1 ? adrTargetOperandValue(operands[1]) : null;
  const normalizedPcRelTarget = (mnemonic === 'adr' || mnemonic === 'adrp') && decoded.pcRelTarget == null
    ? (adrImmediate ?? directTargetOf(decoded))
    : decoded.pcRelTarget;
  if (instructionId == null && origin == null && mode == null && normalizedPcRelTarget === decoded.pcRelTarget) return decoded;
  return {
    ...decoded,
    ...(instructionId == null ? {} : { instructionId }),
    ...(origin == null ? {} : { origin }),
    ...(mode == null ? {} : { mode }),
    ...(normalizedPcRelTarget == null ? {} : { pcRelTarget: normalizedPcRelTarget }),
  };
}

function normalizedContext(context = {}) {
  const machineEffectsOptions = context.machineEffectsOptions ?? context.options ?? {};
  return { ...machineEffectsOptions, ...context, options: machineEffectsOptions, machineEffectsOptions };
}


const ARM64_COND_BRANCH_ALIASES = Object.freeze([
  Object.freeze(['eq']),
  Object.freeze(['ne']),
  Object.freeze(['cs', 'hs']),
  Object.freeze(['cc', 'lo']),
  Object.freeze(['mi']),
  Object.freeze(['pl']),
  Object.freeze(['vs']),
  Object.freeze(['vc']),
  Object.freeze(['hi']),
  Object.freeze(['ls']),
  Object.freeze(['ge']),
  Object.freeze(['lt']),
  Object.freeze(['gt']),
  Object.freeze(['le']),
  Object.freeze(['al']),
  Object.freeze(['nv', 'al']),
]);

const ARM64_HINT_MNEMONICS = Object.freeze(new Set([
  'hint', 'nop', 'yield', 'wfe', 'wfi', 'sev', 'sevl', 'dgh',
  'xpaclri', 'pacia1716', 'pacib1716', 'autia1716', 'autib1716',
  'esb', 'psb', 'tsb', 'csdb',
  'paciaz', 'paciasp', 'pacibz', 'pacibsp',
  'autiaz', 'autiasp', 'autibz', 'autibsp',
  'bti', 'pacm', 'chkfeat', 'gcsb',
]));

const ARM64_SYS_OP1_MNEMONICS = Object.freeze(new Set([
  'sys', 'at', 'dc', 'ic', 'tlbi', 'cfp', 'dvp', 'cpp', 'cosp', 'gcspushm', 'gcspopm', 'gcsss1', 'gcsss2',
]));

const ARM64_PSTATE_MNEMONICS = Object.freeze(new Set([
  'msr', 'cfinv', 'xaflag', 'axflag',
]));

const ARM64_LOAD_SINGLE_UNSIGNED = Object.freeze(new Set([
  'ldr', 'ldrb', 'ldrh', 'ldur', 'ldurb', 'ldurh', 'ldtr', 'ldtrb', 'ldtrh',
]));
const ARM64_LOAD_SINGLE_SIGNED = Object.freeze(new Set([
  'ldrsb', 'ldrsh', 'ldrsw', 'ldursb', 'ldursh', 'ldursw', 'ldtrsb', 'ldtrsh', 'ldtrsw',
]));
const ARM64_STORE_SINGLE = Object.freeze(new Set([
  'str', 'strb', 'strh', 'stur', 'sturb', 'sturh', 'sttr', 'sttrb', 'sttrh',
]));
const ARM64_SIMD_STRUCT_LOAD = Object.freeze(new Set([
  'ld1', 'ld2', 'ld3', 'ld4', 'ld1r', 'ld2r', 'ld3r', 'ld4r',
]));
const ARM64_SIMD_STRUCT_STORE = Object.freeze(new Set([
  'st1', 'st2', 'st3', 'st4',
]));

function hasFpOrSimdOperand(instruction) {
  const ops = Array.isArray(instruction?.ops) ? instruction.ops : [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op?.k === 'elem' || op?.k === 'list') return true;
    if (op?.k === 'reg') {
      const cls = typeof op.cls === 'string' ? op.cls.toLowerCase() : '';
      if (cls === 'fp' || cls === 'vec' || cls === 'simd') return true;
      if (typeof op.text === 'string' && /^[vbhdsq]\d+/i.test(op.text.trim())) return true;
    }
  }
  return false;
}

function matchesDataProcessingImmediateWord(word, mnemonic) {
  const op = (word >>> 23) & 0x7;
  if (op === 0 || op === 1) {
    return ((word >>> 31) & 1) === 0 ? mnemonic === 'adr' : mnemonic === 'adrp';
  }
  if (op === 2) {
    const isSub = ((word >>> 30) & 1) !== 0;
    const setFlags = ((word >>> 29) & 1) !== 0;
    const rd = word & 31;
    const rn = (word >>> 5) & 31;
    const imm12 = (word >>> 10) & 0xfff;
    const sh = (word >>> 22) & 1;
    if (!isSub && !setFlags) {
      if (mnemonic === 'add') return true;
      return mnemonic === 'mov' && imm12 === 0 && sh === 0 && (rd === 31 || rn === 31);
    }
    if (!isSub && setFlags) return mnemonic === 'adds' || (mnemonic === 'cmn' && rd === 31);
    if (isSub && !setFlags) return mnemonic === 'sub';
    return mnemonic === 'subs' || (mnemonic === 'cmp' && rd === 31);
  }
  if (op === 3) {
    if (((word >>> 31) & 1) !== 1 || ((word >>> 29) & 1) !== 0 || ((word >>> 22) & 1) !== 0 || ((word >>> 14) & 3) !== 0) return false;
    return ((word >>> 30) & 1) === 0 ? mnemonic === 'addg' : mnemonic === 'subg';
  }
  if (op === 4) {
    const opc = (word >>> 29) & 3;
    const rd = word & 31;
    const rn = (word >>> 5) & 31;
    if (opc === 0) return mnemonic === 'and';
    if (opc === 1) return mnemonic === 'orr' || (mnemonic === 'mov' && rn === 31);
    if (opc === 2) return mnemonic === 'eor';
    return mnemonic === 'ands' || (mnemonic === 'tst' && rd === 31);
  }
  if (op === 5) {
    const opc = (word >>> 29) & 3;
    if (opc === 0) return mnemonic === 'movn' || mnemonic === 'mov';
    if (opc === 2) return mnemonic === 'movz' || mnemonic === 'mov';
    if (opc === 3) return mnemonic === 'movk';
    return false;
  }
  if (op === 6) {
    if (((word >>> 22) & 1) !== ((word >>> 31) & 1)) return false;
    const opc = (word >>> 29) & 3;
    if (opc === 0) return mnemonic === 'sbfm' || mnemonic === 'asr' || mnemonic === 'sbfiz' || mnemonic === 'sbfx' || mnemonic === 'sxtb' || mnemonic === 'sxth' || mnemonic === 'sxtw';
    if (opc === 1) return mnemonic === 'bfm' || mnemonic === 'bfi' || mnemonic === 'bfxil' || mnemonic === 'bfc';
    if (opc === 2) return mnemonic === 'ubfm' || mnemonic === 'lsl' || mnemonic === 'lsr' || mnemonic === 'ubfiz' || mnemonic === 'ubfx' || mnemonic === 'uxtb' || mnemonic === 'uxth' || mnemonic === 'uxtw';
    return false;
  }
  if (((word >>> 29) & 3) !== 0 || ((word >>> 21) & 1) !== 0 || ((word >>> 22) & 1) !== ((word >>> 31) & 1)) return false;
  return mnemonic === 'extr' || mnemonic === 'ror';
}

function matchesBranchExceptionSystemWord(word, mnemonic) {
  if (((word & 0xff000010) >>> 0) === 0x54000000) {
    const conds = ARM64_COND_BRANCH_ALIASES[word & 0xf];
    return conds.some((c) => mnemonic === `b.${c}`);
  }
  if (((word & 0xff000010) >>> 0) === 0x54000010) {
    const conds = ARM64_COND_BRANCH_ALIASES[word & 0xf];
    return conds.some((c) => mnemonic === `bc.${c}`);
  }
  if (((word & 0xff000000) >>> 0) === 0xd4000000) {
    if (((word >>> 2) & 7) !== 0) return false;
    const opc = (word >>> 21) & 7;
    const ll = word & 3;
    if (opc === 0 && ll === 1) return mnemonic === 'svc';
    if (opc === 0 && ll === 2) return mnemonic === 'hvc';
    if (opc === 0 && ll === 3) return mnemonic === 'smc';
    if (opc === 1 && ll === 0) return mnemonic === 'brk';
    if (opc === 2 && ll === 0) return mnemonic === 'hlt';
    if (opc === 3 && ll === 0) return mnemonic === 'tcancel';
    if (opc === 5 && ll === 1) return mnemonic === 'dcps1';
    if (opc === 5 && ll === 2) return mnemonic === 'dcps2';
    if (opc === 5 && ll === 3) return mnemonic === 'dcps3';
    return false;
  }
  if (((word & 0xffc00000) >>> 0) === 0xd5000000) {
    const L = (word >>> 21) & 1;
    const op0Sys = (word >>> 19) & 3;
    const op1 = (word >>> 16) & 7;
    const crn = (word >>> 12) & 0xf;
    const crm = (word >>> 8) & 0xf;
    const op2 = (word >>> 5) & 7;
    const rt = word & 31;
    if (L === 0 && op0Sys === 0 && op1 === 3 && crn === 2 && rt === 31) {
      if (crm === 0 && op2 === 0) return mnemonic === 'nop' || mnemonic === 'hint';
      if (crm === 0 && op2 === 1) return mnemonic === 'yield' || mnemonic === 'hint';
      if (crm === 0 && op2 === 2) return mnemonic === 'wfe' || mnemonic === 'hint';
      if (crm === 0 && op2 === 3) return mnemonic === 'wfi' || mnemonic === 'hint';
      if (crm === 0 && op2 === 4) return mnemonic === 'sev' || mnemonic === 'hint';
      if (crm === 0 && op2 === 5) return mnemonic === 'sevl' || mnemonic === 'hint';
      if (crm === 4 && (op2 & 1) === 0) return mnemonic === 'bti' || mnemonic === 'hint';
      return ARM64_HINT_MNEMONICS.has(mnemonic);
    }
    if (L === 0 && op0Sys === 0 && op1 === 3 && crn === 3 && rt === 31) {
      if (op2 === 1 && (crm & 3) === 2) return mnemonic === 'dsb';
      if (op2 === 2) return mnemonic === 'clrex';
      if (op2 === 3) return mnemonic === 'tcommit';
      if (op2 === 4) return mnemonic === 'dsb' || mnemonic === 'ssbb' || mnemonic === 'pssbb' || mnemonic === 'dfb';
      if (op2 === 5) return mnemonic === 'dmb';
      if (op2 === 6) return mnemonic === 'isb';
      if (op2 === 7) return mnemonic === 'sb';
      return false;
    }
    if (L === 0 && op0Sys === 0 && crn === 4 && rt === 31) {
      return ARM64_PSTATE_MNEMONICS.has(mnemonic);
    }
    if (L === 0 && op0Sys === 0 && op1 === 3 && crn === 1 && crm === 0) {
      return mnemonic === 'wfet' || mnemonic === 'wfit';
    }
    if (L === 0 && op0Sys === 1) return ARM64_SYS_OP1_MNEMONICS.has(mnemonic);
    if (L === 1 && op0Sys === 1) return mnemonic === 'sysl';
    if (op0Sys >= 2) return L === 0 ? mnemonic === 'msr' : mnemonic === 'mrs';
    return false;
  }
  if (((word & 0xfe000000) >>> 0) === 0xd6000000) {
    const opc = (word >>> 21) & 0xf;
    const op2 = (word >>> 16) & 0x1f;
    const op3 = (word >>> 10) & 0x3f;
    const rn = (word >>> 5) & 0x1f;
    const op4 = word & 0x1f;
    if (op2 !== 0x1f) return false;
    if (opc === 0) {
      if (op3 === 0 && op4 === 0) return mnemonic === 'br';
      if (op4 === 31 && op3 === 2) return mnemonic === 'braaz';
      if (op4 === 31 && op3 === 3) return mnemonic === 'brabz';
      return false;
    }
    if (opc === 1) {
      if (op3 === 0 && op4 === 0) return mnemonic === 'blr';
      if (op4 === 31 && op3 === 2) return mnemonic === 'blraaz';
      if (op4 === 31 && op3 === 3) return mnemonic === 'blrabz';
      return false;
    }
    if (opc === 2) {
      if (op3 === 0 && op4 === 0) return mnemonic === 'ret';
      if (rn === 31 && op4 === 31 && op3 === 2) return mnemonic === 'retaa';
      if (rn === 31 && op4 === 31 && op3 === 3) return mnemonic === 'retab';
      return false;
    }
    if (opc === 4) {
      if (rn !== 31) return false;
      if (op3 === 0 && op4 === 0) return mnemonic === 'eret';
      if (op4 === 31 && op3 === 2) return mnemonic === 'eretaa';
      if (op4 === 31 && op3 === 3) return mnemonic === 'eretab';
      return false;
    }
    if (opc === 5) return rn === 31 && op3 === 0 && op4 === 0 && mnemonic === 'drps';
    if (opc === 8) return (op3 === 2 && mnemonic === 'braa') || (op3 === 3 && mnemonic === 'brab');
    if (opc === 9) return (op3 === 2 && mnemonic === 'blraa') || (op3 === 3 && mnemonic === 'blrab');
    return false;
  }
  if (((word & 0x7c000000) >>> 0) === 0x14000000) {
    return ((word >>> 31) & 1) === 0 ? mnemonic === 'b' : mnemonic === 'bl';
  }
  if (((word & 0x7e000000) >>> 0) === 0x34000000) {
    return ((word >>> 24) & 1) === 0 ? mnemonic === 'cbz' : mnemonic === 'cbnz';
  }
  if (((word & 0x7e000000) >>> 0) === 0x36000000) {
    return ((word >>> 24) & 1) === 0 ? mnemonic === 'tbz' : mnemonic === 'tbnz';
  }
  return false;
}

function matchesLoadStoreWord(word, mnemonic) {
  // Load register (literal)
  if (((word & 0x3b000000) >>> 0) === 0x18000000) {
    const opc = (word >>> 30) & 3;
    const isFp = ((word >>> 26) & 1) !== 0;
    if (isFp) return opc !== 3 && mnemonic === 'ldr';
    if (opc === 0 || opc === 1) return mnemonic === 'ldr';
    if (opc === 2) return mnemonic === 'ldrsw';
    return mnemonic === 'prfm';
  }
  // Load/Store pair (regular, pre/post, non-temporal)
  if (((word & 0x3a000000) >>> 0) === 0x28000000) {
    const isLoad = ((word >>> 22) & 1) !== 0;
    const opc = (word >>> 30) & 3;
    if (opc === 3) return false;
    const isFp = ((word >>> 26) & 1) !== 0;
    const mode = (word >>> 23) & 3;
    if (mode === 0) {
      if (!isFp && opc === 1) return false;
      return isLoad ? mnemonic === 'ldnp' : mnemonic === 'stnp';
    }
    if (isLoad) return (!isFp && opc === 1) ? mnemonic === 'ldpsw' : mnemonic === 'ldp';
    return (!isFp && opc === 1) ? mnemonic === 'stgp' : mnemonic === 'stp';
  }
  // Load/Store exclusive, Load-Acquire/Store-Release, CAS
  if (((word & 0x3f000000) >>> 0) === 0x08000000) {
    const o2 = (word >>> 23) & 1;
    const isLoad = ((word >>> 22) & 1) !== 0;
    const o1 = (word >>> 21) & 1;
    if (o1 === 1) {
      if (o2 === 0 && ((word >>> 31) & 1) === 1) {
        return isLoad ? (mnemonic === 'ldxp' || mnemonic === 'ldaxp') : (mnemonic === 'stxp' || mnemonic === 'stlxp');
      }
      return mnemonic.startsWith('cas');
    }
    if (o2 === 1) return isLoad ? (mnemonic.startsWith('ldar') || mnemonic.startsWith('ldlar')) : (mnemonic.startsWith('stlr') || mnemonic.startsWith('stllr'));
    return isLoad ? (mnemonic.startsWith('ldxr') || mnemonic.startsWith('ldaxr') || mnemonic === 'ldxp' || mnemonic === 'ldaxp')
      : (mnemonic.startsWith('stxr') || mnemonic.startsWith('stlxr') || mnemonic === 'stxp' || mnemonic === 'stlxp');
  }
  // Advanced SIMD load/store structures
  if (((word & 0x3f000000) >>> 0) === 0x0c000000 || ((word & 0x3f000000) >>> 0) === 0x0d000000) {
    const isLoad = ((word >>> 22) & 1) !== 0;
    return isLoad ? ARM64_SIMD_STRUCT_LOAD.has(mnemonic) : ARM64_SIMD_STRUCT_STORE.has(mnemonic);
  }
  // LDAPR
  if (((word & 0x3ffffc00) >>> 0) === 0x38bfc000) {
    return mnemonic === 'ldapr' || mnemonic === 'ldaprb' || mnemonic === 'ldaprh';
  }
  // LDAPUR / STLUR
  if (((word & 0x3f200c00) >>> 0) === 0x19000000) {
    const opc = (word >>> 22) & 3;
    return opc === 0 ? mnemonic.startsWith('stlur') : mnemonic.startsWith('ldapur');
  }
  // Single register Load/Store, Atomic, PAC LDRAA/LDRAB
  if (((word & 0x3b000000) >>> 0) === 0x38000000 || ((word & 0x3b000000) >>> 0) === 0x39000000) {
    const isFp = ((word >>> 26) & 1) !== 0;
    const size = (word >>> 30) & 3;
    const opc = (word >>> 22) & 3;
    // Atomic memory operations (LSE): bits[29:21] = 1110000x1 with bits[11:10] = 00
    if (!isFp && ((word & 0x3b200c00) >>> 0) === 0x38200000) {
      if (mnemonic.startsWith('ld') || mnemonic.startsWith('swp')) return true;
      return (word & 31) === 31 && /^(stadd|stclr|steor|stset|stsmax|stsmin|stumax|stumin)/.test(mnemonic);
    }
    // PAC LDRAA / LDRAB
    if (!isFp && ((word & 0x3b200400) >>> 0) === 0x38200400) {
      return size === 3 && (opc < 2 ? mnemonic === 'ldraa' : mnemonic === 'ldrab');
    }
    if (isFp) {
      if (size !== 0 && opc >= 2) return false;
      return (opc & 1) === 0 ? (mnemonic === 'str' || mnemonic === 'stur') : (mnemonic === 'ldr' || mnemonic === 'ldur');
    }
    if (opc === 0) return ARM64_STORE_SINGLE.has(mnemonic);
    if (opc === 1) return ARM64_LOAD_SINGLE_UNSIGNED.has(mnemonic);
    if (opc === 2) return size === 3 ? (mnemonic === 'prfm' || mnemonic === 'prfum') : ARM64_LOAD_SINGLE_SIGNED.has(mnemonic);
    return size < 2 && ARM64_LOAD_SINGLE_SIGNED.has(mnemonic);
  }
  return false;
}

function matchesDataProcessingRegisterWord(word, mnemonic) {
  const op = (word >>> 24) & 0x1f;
  if (op === 0x0a) {
    const opc = (word >>> 29) & 3;
    const invert = ((word >>> 21) & 1) !== 0;
    const rn = (word >>> 5) & 31;
    const rd = word & 31;
    if (opc === 0) return invert ? mnemonic === 'bic' : mnemonic === 'and';
    if (opc === 1) {
      if (!invert) {
        if (mnemonic === 'orr') return true;
        return mnemonic === 'mov' && rn === 31 && ((word >>> 10) & 0x3f) === 0 && ((word >>> 22) & 3) === 0;
      }
      return mnemonic === 'orn' || (mnemonic === 'mvn' && rn === 31);
    }
    if (opc === 2) return invert ? mnemonic === 'eon' : mnemonic === 'eor';
    if (!invert) return mnemonic === 'ands' || (mnemonic === 'tst' && rd === 31);
    return mnemonic === 'bics';
  }
  if (op === 0x0b) {
    const isSub = ((word >>> 30) & 1) !== 0;
    const setFlags = ((word >>> 29) & 1) !== 0;
    const isExtended = ((word >>> 21) & 1) !== 0;
    const rn = (word >>> 5) & 31;
    const rd = word & 31;
    if (!isSub && !setFlags) return mnemonic === 'add';
    if (!isSub && setFlags) return mnemonic === 'adds' || (mnemonic === 'cmn' && rd === 31);
    if (isSub && !setFlags) return mnemonic === 'sub' || (!isExtended && rn === 31 && mnemonic === 'neg');
    return mnemonic === 'subs' || (mnemonic === 'cmp' && rd === 31) || (!isExtended && rn === 31 && mnemonic === 'negs');
  }
  if (op === 0x1a) {
    const op2 = (word >>> 21) & 7;
    if (op2 === 0) {
      if (((word >>> 10) & 0x3f) === 0) {
        const isSub = ((word >>> 30) & 1) !== 0;
        const setFlags = ((word >>> 29) & 1) !== 0;
        const rn = (word >>> 5) & 31;
        if (!isSub && !setFlags) return mnemonic === 'adc';
        if (!isSub && setFlags) return mnemonic === 'adcs';
        if (isSub && !setFlags) return mnemonic === 'sbc' || (rn === 31 && mnemonic === 'ngc');
        return mnemonic === 'sbcs' || (rn === 31 && mnemonic === 'ngcs');
      }
      if (((word >>> 30) & 1) !== 0 || ((word >>> 29) & 1) !== 1) return false;
      return mnemonic === 'rmif' || mnemonic === 'setf8' || mnemonic === 'setf16';
    }
    if (op2 === 2) {
      if (((word >>> 29) & 1) !== 1 || ((word >>> 10) & 1) !== 0 || ((word >>> 4) & 1) !== 0) return false;
      return ((word >>> 30) & 1) === 0 ? mnemonic === 'ccmn' : mnemonic === 'ccmp';
    }
    if (op2 === 4) {
      if (((word >>> 29) & 1) !== 0 || ((word >>> 11) & 1) !== 0) return false;
      const isInvOrNeg = ((word >>> 30) & 1) !== 0;
      const o2 = ((word >>> 10) & 1) !== 0;
      if (!isInvOrNeg && !o2) return mnemonic === 'csel';
      if (!isInvOrNeg && o2) return mnemonic === 'csinc' || mnemonic === 'cinc' || mnemonic === 'cset';
      if (isInvOrNeg && !o2) return mnemonic === 'csinv' || mnemonic === 'cinv' || mnemonic === 'csetm';
      return mnemonic === 'csneg' || mnemonic === 'cneg';
    }
    if (op2 === 6) {
      const isOneSource = ((word >>> 30) & 1) !== 0;
      if (!isOneSource) {
        const opcode = (word >>> 10) & 0x3f;
        if (opcode === 2) return mnemonic === 'udiv';
        if (opcode === 3) return mnemonic === 'sdiv';
        if (opcode === 8) return mnemonic === 'lslv' || mnemonic === 'lsl';
        if (opcode === 9) return mnemonic === 'lsrv' || mnemonic === 'lsr';
        if (opcode === 10) return mnemonic === 'asrv' || mnemonic === 'asr';
        if (opcode === 11) return mnemonic === 'rorv' || mnemonic === 'ror';
        if (opcode >= 16 && opcode <= 23) return mnemonic.startsWith('crc32');
        return mnemonic === 'pacga' || mnemonic === 'subp' || mnemonic === 'subps' || mnemonic === 'irg' || mnemonic === 'gmi'
          || mnemonic === 'smax' || mnemonic === 'umax' || mnemonic === 'smin' || mnemonic === 'umin';
      }
      const opcode2 = (word >>> 16) & 0x1f;
      const opcode = (word >>> 10) & 0x3f;
      const is64 = ((word >>> 31) & 1) !== 0;
      if (opcode2 === 0) {
        if (opcode === 0) return mnemonic === 'rbit';
        if (opcode === 1) return mnemonic === 'rev16';
        if (opcode === 2) return is64 ? mnemonic === 'rev32' : mnemonic === 'rev';
        if (opcode === 3) return is64 && mnemonic === 'rev';
        if (opcode === 4) return mnemonic === 'clz';
        if (opcode === 5) return mnemonic === 'cls';
        if (opcode === 6) return mnemonic === 'ctz';
        if (opcode === 7) return mnemonic === 'cnt';
        if (opcode === 8) return mnemonic === 'abs';
        return false;
      }
      if (opcode2 === 1) return /^(pac|aut|xpac)/.test(mnemonic);
      return false;
    }
    return false;
  }
  if (op === 0x1b) {
    if (((word >>> 29) & 3) !== 0) return false;
    const is64 = ((word >>> 31) & 1) !== 0;
    const op31 = (word >>> 21) & 7;
    const o0 = (word >>> 15) & 1;
    const ra = (word >>> 10) & 31;
    if (op31 === 0 && o0 === 0) return mnemonic === 'madd' || (ra === 31 && mnemonic === 'mul');
    if (op31 === 0 && o0 === 1) return mnemonic === 'msub' || (ra === 31 && mnemonic === 'mneg');
    if (op31 === 1 && o0 === 0) return is64 && (mnemonic === 'smaddl' || (ra === 31 && mnemonic === 'smull'));
    if (op31 === 1 && o0 === 1) return is64 && (mnemonic === 'smsubl' || (ra === 31 && mnemonic === 'smnegl'));
    if (op31 === 2 && o0 === 0) return is64 && mnemonic === 'smulh';
    if (op31 === 5 && o0 === 0) return is64 && (mnemonic === 'umaddl' || (ra === 31 && mnemonic === 'umull'));
    if (op31 === 5 && o0 === 1) return is64 && (mnemonic === 'umsubl' || (ra === 31 && mnemonic === 'umnegl'));
    if (op31 === 6 && o0 === 0) return is64 && mnemonic === 'umulh';
    return false;
  }
  return false;
}

function matchesFpSimdWord(word, instruction, mnemonic) {
  // REG-ARM64-EOR3 (arm64-simd-core.test.mjs): 0xce000c40 cannot be
  // ordinary two-source EOR. The SIMD owner checks all four register fields.
  if (((word & 0xffe08000) >>> 0) === 0xce000000) return mnemonic === 'eor3';
  if (((word & 0xff20fc07) >>> 0) === 0x1e202000) {
    if (((word >>> 22) & 3) === 2) return false;
    if ((word & 8) !== 0 && ((word >>> 16) & 31) !== 0) return false;
    return ((word >>> 4) & 1) === 0 ? mnemonic === 'fcmp' : mnemonic === 'fcmpe';
  }
  if (((word & 0xff200c00) >>> 0) === 0x1e200400) {
    if (((word >>> 22) & 3) === 2) return false;
    return ((word >>> 4) & 1) === 0 ? mnemonic === 'fccmp' : mnemonic === 'fccmpe';
  }
  if (((word & 0xff200c00) >>> 0) === 0x1e200c00) {
    if (((word >>> 22) & 3) === 2) return false;
    return mnemonic === 'fcsel';
  }
  const uniqueFamily = UNIQUE_FAMILY_BY_MNEMONIC.get(mnemonic);
  if (uniqueFamily === liftArm64ControlEffects
    || uniqueFamily === liftArm64MemoryEffects
    || uniqueFamily === liftArm64FlagEffects
    || uniqueFamily === liftArm64IntegerEffects) {
    return false;
  }
  return hasFpOrSimdOperand(instruction);
}

function instructionWordMatchesDecode(word, instruction, mnemonic) {
  const op0 = (word >>> 25) & 0xf;
  if (op0 === 0) {
    return ((word >>> 31) & 1) === 0 && ((word & 0xffff0000) >>> 0) === 0 && mnemonic === 'udf';
  }
  if (op0 === 1 || op0 === 2 || op0 === 3) return false;
  if (op0 === 8 || op0 === 9) return matchesDataProcessingImmediateWord(word, mnemonic);
  if (op0 === 10 || op0 === 11) return matchesBranchExceptionSystemWord(word, mnemonic);
  if (op0 === 4 || op0 === 6 || op0 === 12 || op0 === 14) return matchesLoadStoreWord(word, mnemonic);
  if (op0 === 5 || op0 === 13) return matchesDataProcessingRegisterWord(word, mnemonic);
  return matchesFpSimdWord(word, instruction, mnemonic);
}

function instructionWordCoherenceFailure(instruction, mnemonic) {
  if (!hasArm64EncodingWordEvidence(instruction)) return null;
  const word = arm64DecodedEncodingWord(instruction);
  if (word == null) return 'arm64-instruction-word-evidence-invalid';
  if (!instructionWordMatchesDecode(word, instruction, mnemonic)) {
    return 'arm64-instruction-word-decode-mismatch';
  }
  return null;
}

function finalizeLiftedEffects(instruction, mnemonic, result, familyContext) {
  if (result.completeness !== 'partial' && result.metadata?.targetEncodingVerified !== false) {
    const wordFailure = instructionWordCoherenceFailure(instruction, mnemonic);
    if (wordFailure) {
      return createArm64EffectContext(instruction, familyContext).partial(wordFailure, ['registers','flags','memory','other']);
    }
  }
  return decorateArm64BtiGuardedPageEffects(instruction, result, familyContext);
}

export function liftArm64MachineEffects(decoded, context = {}) {
  const instruction = normalizedInstruction(decoded, context);
  const familyContext = normalizedContext(context);
  const mnemonic = instructionMnemonic(instruction);
  const encodingFailure = structuredEncodingFailure(instruction, mnemonic);
  if (encodingFailure) {
    const partial = createArm64EffectContext(instruction, familyContext).partial(encodingFailure, ['registers','flags','memory','other']);
    return decorateArm64BtiGuardedPageEffects(instruction, partial, familyContext);
  }
  const directLift = UNIQUE_FAMILY_BY_MNEMONIC.get(mnemonic);
  if (directLift) {
    const result = directLift(instruction, familyContext);
    if (result != null) return finalizeLiftedEffects(instruction, mnemonic, result, familyContext);
  }
  for (const family of ARM64_EFFECT_FAMILIES) {
    if (family.lift === directLift) continue;
    const result = family.lift(instruction, familyContext);
    if (result != null) return finalizeLiftedEffects(instruction, mnemonic, result, familyContext);
  }
  return null;
}

export function arm64MachineEffectFamilies() {
  return Object.freeze(ARM64_EFFECT_FAMILIES.map(({ id }) => id));
}

export const liftExact = liftArm64MachineEffects;
