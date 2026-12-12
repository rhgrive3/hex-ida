import {
  ARM64_INSTRUCTION_BYTES,
  createArm64EffectContext,
  decodedOperandTargetValues,
  directTargetOf,
  canonicalArm64InstructionAddress,
  immediateOf,
  instructionBits,
} from './common.js';
import { arm64DecodedEncodingWord } from '../encoding-word.js';
import { decorateArm64BtypeEffects } from './btype.js';
import { emitArm64Condition } from './flags.js';
import {
  createBitVectorValue,
  createMachineEffectBundle,
  createMachineOperation,
  createMemoryAccess,
  createRegisterValue,
  createTemporaryValue,
} from '../../../../semantics/effects/index.js';

const DIRECT_BRANCH = new Set(['b','bl']);
const INDIRECT_BRANCH = new Set(['br','blr']);
const COMPARE_BRANCH = new Set(['cbz','cbnz']);
const TEST_BRANCH = new Set(['tbz','tbnz']);

export function isArm64ControlEffectMnemonic(mnemonic) {
  if (typeof mnemonic !== 'string') return false;
  const base = mnemonic.toLowerCase();
  return DIRECT_BRANCH.has(base) || INDIRECT_BRANCH.has(base) || COMPARE_BRANCH.has(base)
    || TEST_BRANCH.has(base) || base === 'ret' || /^b\.(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/.test(base)
    || /^bc\.(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/.test(base);
}

function addressRef(address) {
  return { kind: 'absolute-address', value: BigInt.asUintN(64, BigInt(address)).toString(), widthBits: 64 };
}

function instructionAddress(instruction) {
  return canonicalArm64InstructionAddress(instruction?.address);
}

function fallthroughRef(instruction) {
  const address = instructionAddress(instruction);
  return address == null ? null : addressRef(address + ARM64_INSTRUCTION_BYTES);
}

function sameAbsoluteTarget(target, reference) {
  if (target == null || reference?.kind !== 'absolute-address' || reference.value == null) return false;
  const left = strictTargetInteger(target);
  const right = strictTargetInteger(reference.value);
  return left != null && right != null && left === right;
}

function isAlignedDirectTarget(target) {
  const value = strictTargetInteger(target);
  return value != null && (value & 3n) === 0n;
}

function directBranchDisplacementBits(mnemonic) {
  if (mnemonic === 'b' || mnemonic === 'bl') return 26;
  // B.<cond> and FEAT_HBC BC.<cond> share the imm19 encoding space.
  if (COMPARE_BRANCH.has(mnemonic) || /^bc?\./.test(mnemonic)) return 19;
  if (TEST_BRANCH.has(mnemonic)) return 14;
  return null;
}

const MIN_SIGNED_ADDRESS_64 = -(1n << 63n);
const MAX_UNSIGNED_ADDRESS_64 = (1n << 64n) - 1n;

function strictTargetInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^-?(?:0x[0-9a-f]+|\d+)$/i.test(text)) {
      try { return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text); } catch { return null; }
    }
  }
  return null;
}

function canonicalAbsoluteTarget64(value) {
  const target = strictTargetInteger(value);
  if (target == null || target < MIN_SIGNED_ADDRESS_64 || target > MAX_UNSIGNED_ADDRESS_64) return null;
  return BigInt.asUintN(64, target);
}

const ARM64_COND_BRANCH_CODE = Object.freeze({
  eq: 0, ne: 1, cs: 2, hs: 2, cc: 3, lo: 3, mi: 4, pl: 5, vs: 6, vc: 7,
  hi: 8, ls: 9, ge: 10, lt: 11, gt: 12, le: 13, al: 14, nv: 15,
});

function arm64CondBranchWordMatchesMnemonic(word, mnemonic) {
  if ((word >>> 24) !== 0x54) return false;
  const isConsistent = mnemonic.startsWith('bc.');
  if ((((word >>> 4) & 1) === 1) !== isConsistent) return false;
  const condCode = ARM64_COND_BRANCH_CODE[mnemonic.slice(mnemonic.indexOf('.') + 1)];
  return condCode != null && (word & 0xf) === condCode;
}

// Direct branch/call records may carry redundant target evidence: the
// encoding word (signed imm26/imm19/imm14 from PC), operand target(s), and
// the structured `branchTarget`/`callTarget` field all describe the SAME
// destination. The former explicit-field priority let one contradictory
// field silently relocate an exact control edge. Every present evidence must
// agree after canonical uint64 address normalization; `null` means
// contradictory, out of the architectural address domain, or non-literal-class.
function directTargetEvidenceCoherence(instruction, target, mnemonic, word) {
  const canonicalTarget = canonicalAbsoluteTarget64(target);
  if (canonicalTarget == null) return null;
  if (word != null) {
    // Direct-branch words: `opc 0101010 imm26` (B=000101 / BL=100101),
    // `0101010 0 imm19 cond` (B.cond), `sf 011010 op imm19 Rt` (CBZ/CBNZ),
    // `b5 011011 op b40 imm14 Rt` (TBZ/TBNZ).
    const op26 = word >>> 26;
    const topByte = word >>> 24;
    const displacementBits = mnemonic === 'b'
      ? (op26 === 0b000101 ? 26 : null)
      : mnemonic === 'bl'
        ? (op26 === 0b100101 ? 26 : null)
        : /^bc?\./.test(mnemonic)
          ? (arm64CondBranchWordMatchesMnemonic(word, mnemonic) ? 19 : null)
          : mnemonic === 'cbz'
            ? ((topByte === 0x34 || topByte === 0xb4) ? 19 : null)
            : mnemonic === 'cbnz'
              ? ((topByte === 0x35 || topByte === 0xb5) ? 19 : null)
              : mnemonic === 'tbz'
                ? ((topByte === 0x36 || topByte === 0xb6) ? 14 : null)
                : mnemonic === 'tbnz'
                  ? ((topByte === 0x37 || topByte === 0xb7) ? 14 : null)
                  : null;
    if (displacementBits == null) return null;
    const shift = displacementBits === 26 ? 0 : 5;
    let immediate = BigInt((word >>> shift) & ((1 << displacementBits) - 1));
    if (immediate & (1n << BigInt(displacementBits - 1))) immediate -= 1n << BigInt(displacementBits);
    const address = canonicalAbsoluteTarget64(instructionAddress(instruction));
    if (address == null) return null;
    const encodingTarget = BigInt.asUintN(64, address + (immediate << 2n));
    if (encodingTarget !== canonicalTarget) return null;
  }
  // The operand-derived target is the label operand: the last operand for
  // B/BL/B.cond, the second for CBZ/CBNZ, and the third for TBZ/TBNZ (the
  // earlier immediates are the bit number, not a target).
  const ops = instruction?.ops || [];
  const labelIndex = mnemonic === 'cbz' || mnemonic === 'cbnz' ? 1
    : mnemonic === 'tbz' || mnemonic === 'tbnz' ? 2
      : ops.length - 1;
  const operandTarget = decodedOperandTargetValues({ ops: ops[labelIndex] == null ? [] : [ops[labelIndex]] })[0];
  if (operandTarget != null && canonicalAbsoluteTarget64(operandTarget) !== canonicalTarget) return null;
  return canonicalTarget;
}

function directBranchEncodingStatus(instruction, target, mnemonic) {
  const address = instructionAddress(instruction);
  if (address == null) return { valid:false, reason:`arm64-${mnemonic}-address-unavailable-for-encoding` };
  const destination = strictTargetInteger(target);
  if (destination == null) return { valid:false, reason:`arm64-${mnemonic}-target-unavailable` };
  if ((destination & 3n) !== 0n) return { valid:false, reason:`arm64-${mnemonic}-target-misaligned-encoding` };
  const word = arm64DecodedEncodingWord(instruction);
  if (word != null && /^bc?\./.test(mnemonic) && !arm64CondBranchWordMatchesMnemonic(word, mnemonic)) {
    return { valid:false, reason:'arm64-instruction-word-decode-mismatch' };
  }
  const coherent = directTargetEvidenceCoherence(instruction, destination, mnemonic, word);
  if (coherent == null) return { valid:false, reason:`arm64-${mnemonic}-target-evidence-mismatch` };
  const bits = directBranchDisplacementBits(mnemonic);
  if (!bits) return { valid:true };
  // Disassembler targets may be sign-extended 64-bit addresses for backward
  // branches. Compare the architectural modulo-64-bit displacement rather
  // than treating that representation as an unrelated high positive address.
  const displacement = BigInt.asIntN(64, destination - address);
  const minimum = -(1n << BigInt(bits + 1));
  const maximum = (1n << BigInt(bits + 1)) - 4n;
  if (displacement < minimum || displacement > maximum) {
    return { valid:false, reason:`arm64-${mnemonic}-target-out-of-range-encoding` };
  }
  const hasEncoding = instruction.word != null || instruction.encodingWord != null
    || instruction.rawBytes != null || instruction.bytes != null;
  return { valid:true, encodingVerified:hasEncoding ? word != null : undefined };
}

/**
 * Preserve condition-evaluation operations even when both control outcomes land
 * in the same basic block, but canonicalize the externally visible control edge
 * to one unconditional branch. Semantic IR forbids duplicate node targets, and
 * two identical successors carry no conditional control distinction.
 */
function conditionalControlEffect(target, fallthrough, condition) {
  if (sameAbsoluteTarget(target, fallthrough)) {
    return { kind:'branch', target:addressRef(target) };
  }
  return { kind:'conditional-branch', target:addressRef(target), fallthrough, condition };
}

function targetAlignmentFault() {
  return {
    kind: 'pc-alignment-fault',
    condition: { kind: 'target-misaligned', alignmentBytes: 4 },
    detail: { architecture: 'arm64', instructionSet: 'a64' },
  };
}

function indirectTargetFaults(operand) {
  // The architectural zero register fixes the target to aligned address zero;
  // retaining a target-misaligned possibility for BR/BLR/RET XZR would be a
  // false fault in an otherwise exact encoding-family proof.
  return operand?.k === 'reg' && operand.cls === 'zr' ? [] : [targetAlignmentFault()];
}

function gpRegister(num) {
  return { k: 'reg', cls: 'gp', num, bits: 64, text: `x${num}` };
}

function hasValidControlRegisterNumber(operand) {
  if (!Number.isInteger(operand?.num) || operand.num < 0 || operand.num > 31) return false;
  if (operand.cls === 'zr') return operand.num === 31;
  return operand.cls === 'gp' && operand.num <= 30;
}

function isIndirectControlRegister(operand) {
  return operand?.k === 'reg'
    && (operand.cls === 'gp' || operand.cls === 'zr')
    && hasValidControlRegisterNumber(operand)
    && typeof operand.bits === 'number'
    && Number.isInteger(operand.bits)
    && operand.bits === 64
    && operand.shift == null
    && operand.extend == null;
}

const LEGACY_DIRECT_CALL_SYMBOL = /^[A-Za-z_.$][A-Za-z0-9_.$@]{0,255}$/;

function legacySymbolicDirectCallTarget(instruction, operand) {
  // A failed encoding read is not proof that this is a text-only record:
  // malformed or contradictory bytes/words must never enable this fallback.
  if (instruction?.callTarget != null || [instruction?.word, instruction?.encodingWord,
    instruction?.rawBytes, instruction?.bytes].some(value => value != null)) return null;
  if (operand?.k !== 'other' || operand.shift != null || operand.extend != null || typeof operand.text !== 'string') return null;
  const symbol = operand.text.trim();
  if (!LEGACY_DIRECT_CALL_SYMBOL.test(symbol)) return null;
  // Only the assembly-text semantic model may retain an unresolved symbol.
  // Decoder-origin records require their imm26/address evidence instead.
  if (typeof instruction?.operands !== 'string' || instruction.operands.trim() !== symbol) return null;
  return symbol;
}

function directTargetOperandShapeValid(instruction, operand, kind = 'branch') {
  if (operand?.shift != null || operand?.extend != null) return false;
  if (operand?.k === 'imm' && operand.value != null) return immediateOf(operand) != null;
  if (operand?.k === 'other' && typeof operand.text === 'string' && /^#?(?:0x[0-9a-f]+|\d+)$/i.test(operand.text.trim())) return true;
  const explicit = kind === 'call' ? instruction?.callTarget : instruction?.branchTarget;
  if (operand?.k === 'other' && explicit != null) return true;
  return kind === 'call' && legacySymbolicDirectCallTarget(instruction, operand) != null;
}

function isBranchTestRegister(operand) {
  return operand?.k === 'reg'
    && (operand.cls === 'gp' || operand.cls === 'zr')
    && hasValidControlRegisterNumber(operand)
    && typeof operand.bits === 'number'
    && Number.isInteger(operand.bits)
    && (operand.bits === 32 || operand.bits === 64)
    && operand.shift == null
    && operand.extend == null;
}

function directBranchOperandShapeValid(instruction, mnemonic, ops) {
  if (mnemonic === 'b' || /^bc?\./.test(mnemonic)) {
    return ops.length === 1 && directTargetOperandShapeValid(instruction, ops[0], 'branch');
  }
  if (mnemonic === 'bl') {
    return ops.length === 1 && directTargetOperandShapeValid(instruction, ops[0], 'call');
  }
  if (COMPARE_BRANCH.has(mnemonic)) {
    return ops.length === 2 && isBranchTestRegister(ops[0]) && directTargetOperandShapeValid(instruction, ops[1], 'branch');
  }
  if (TEST_BRANCH.has(mnemonic)) {
    const bit = immediateOf(ops[1]);
    const widthBits = instructionBits(ops[0]);
    return ops.length === 3 && isBranchTestRegister(ops[0])
      && ops[1]?.k === 'imm' && bit != null
      && bit >= 0n && bit < BigInt(widthBits)
      && ops[1].shift == null && ops[1].extend == null
      && directTargetOperandShapeValid(instruction, ops[2], 'branch');
  }
  return true;
}

function liftArm64ControlEffectsCore(instruction, options = {}) {
  if (typeof instruction?.mnemonic !== 'string') return null;
  const mnemonic = instruction.mnemonic.toLowerCase();
  if (!isArm64ControlEffectMnemonic(mnemonic)) return null;
  const ctx = createArm64EffectContext(instruction, options);
  const ops = instruction?.ops || [];

  if (!directBranchOperandShapeValid(instruction, mnemonic, ops)) {
    const reason = `arm64-${mnemonic}-operand-shape-invalid`;
    return ctx.partial(reason, ['control','registers'], undefined, { kind:'unknown', reason });
  }

  if (mnemonic === 'b') {
    const target = directTargetOf(instruction, 'branch');
    if (target == null) return ctx.partial('arm64-b-target-unavailable', ['control'], undefined, { kind: 'unknown', reason: 'arm64-b-target-unavailable' });
    const encoding = directBranchEncodingStatus(instruction, target, mnemonic);
    if (!encoding.valid) return ctx.partial(encoding.reason, ['control'], undefined, { kind:'unknown', reason:encoding.reason });
    return ctx.finish({
      controlEffect: { kind: 'branch', target: addressRef(target) },
      metadata: { family: 'control', operation: 'b', direct: true,
        ...(encoding.encodingVerified !== undefined ? { targetEncodingVerified:encoding.encodingVerified } : {}) },
    });
  }

  if (mnemonic === 'br') {
    if (ops.length !== 1 || !isIndirectControlRegister(ops[0])) {
      return ctx.partial('arm64-br-operand-shape-invalid', ['control','registers'], undefined, { kind:'unknown', reason:'arm64-br-operand-shape-invalid' });
    }
    const target = ctx.readRegister(ops[0]);
    if (!target) {
      return ctx.partial('arm64-br-target-register-unmodelled', ['control','registers'], undefined, { kind: 'unknown', reason: 'arm64-br-target-register-unmodelled' });
    }
    return ctx.finish({
      controlEffect: { kind: 'indirect', target },
      possibleFaults: indirectTargetFaults(ops[0]),
      metadata: { family: 'control', operation: 'br', indirect: true },
    });
  }

  if (mnemonic === 'bl') {
    const target = directTargetOf(instruction, 'call');
    const symbolicTarget = target == null ? legacySymbolicDirectCallTarget(instruction, ops[0]) : null;
    if (target == null && symbolicTarget == null) {
      return ctx.partial('arm64-bl-target-unavailable', ['control','registers'], undefined, { kind: 'unknown', reason: 'arm64-bl-target-unavailable' });
    }
    const controlTarget = target != null ? addressRef(target) : { kind:'symbolic-code-reference', name:symbolicTarget };
    const address = instructionAddress(instruction);
    if (address == null) {
      return ctx.partial('arm64-bl-link-address-unavailable', ['registers'], undefined, { kind: 'call', target: controlTarget });
    }
    if (target != null) {
      const encoding = directBranchEncodingStatus(instruction, target, mnemonic);
      if (!encoding.valid) return ctx.partial(encoding.reason, ['control','registers'], undefined, { kind:'unknown', reason:encoding.reason });
    }
    const fallthrough = fallthroughRef(instruction);
    ctx.writeRegister(gpRegister(30), ctx.constant(64, address + ARM64_INSTRUCTION_BYTES));
    return ctx.finish({
      controlEffect: { kind: 'call', target: controlTarget, ...(fallthrough ? { fallthrough } : {}) },
      metadata: { family: 'control', operation: 'bl', direct: true, abiSemantics: false, ...(symbolicTarget ? { symbolicTarget } : {}) },
    });
  }

  if (mnemonic === 'blr') {
    if (ops.length !== 1 || !isIndirectControlRegister(ops[0])) {
      return ctx.partial('arm64-blr-operand-shape-invalid', ['control','registers'], undefined, { kind:'unknown', reason:'arm64-blr-operand-shape-invalid' });
    }
    const target = ctx.readRegister(ops[0]);
    const address = instructionAddress(instruction);
    if (!target) {
      return ctx.partial('arm64-blr-target-register-unmodelled', ['control','registers'], undefined, { kind: 'unknown', reason: 'arm64-blr-target-register-unmodelled' });
    }
    if (address == null) {
      return ctx.partial('arm64-blr-link-address-unavailable', ['registers'], undefined, { kind: 'call', target });
    }
    ctx.writeRegister(gpRegister(30), ctx.constant(64, address + ARM64_INSTRUCTION_BYTES));
    return ctx.finish({
      controlEffect: { kind: 'call', target, ...(fallthroughRef(instruction) ? { fallthrough: fallthroughRef(instruction) } : {}) },
      possibleFaults: indirectTargetFaults(ops[0]),
      metadata: { family: 'control', operation: 'blr', indirect: true, abiSemantics: false },
    });
  }

  if (mnemonic === 'ret') {
    if (ops.length > 1 || (ops.length === 1 && !isIndirectControlRegister(ops[0]))) {
      return ctx.partial('arm64-ret-operand-shape-invalid', ['control','registers'], undefined, { kind:'unknown', reason:'arm64-ret-operand-shape-invalid' });
    }
    const operand = ops[0] || gpRegister(30);
    const target = ctx.readRegister(operand);
    if (!target) {
      return ctx.partial('arm64-ret-target-register-unmodelled', ['control','registers'], undefined, { kind: 'unknown', reason: 'arm64-ret-target-register-unmodelled' });
    }
    return ctx.finish({
      controlEffect: { kind: 'return', target },
      possibleFaults: indirectTargetFaults(operand),
      metadata: { family: 'control', operation: 'ret', abiSemantics: false },
    });
  }

  const target = directTargetOf(instruction, 'branch');
  const fallthrough = fallthroughRef(instruction);
  if (target == null || !fallthrough) {
    return ctx.partial(`arm64-${mnemonic}-targets-unavailable`, ['control'], undefined, { kind: 'unknown', reason: `arm64-${mnemonic}-targets-unavailable` });
  }
  const encoding = directBranchEncodingStatus(instruction, target, mnemonic);
  if (!encoding.valid) {
    return ctx.partial(encoding.reason, ['control'], undefined, { kind:'unknown', reason:encoding.reason });
  }
  if (COMPARE_BRANCH.has(mnemonic)) {
    const widthBits = instructionBits(ops[0]);
    const value = ctx.readOperand(ops[0], widthBits);
    if (!value) return ctx.partial(`arm64-${mnemonic}-operand-unmodelled`, ['control','registers'], undefined, { kind: 'unknown', reason: `arm64-${mnemonic}-operand-unmodelled` });
    let condition = ctx.valueOp('is-zero', [value], 1, { widthBits });
    if (mnemonic === 'cbnz') condition = ctx.valueOp('not-bool', [condition], 1);
    return ctx.finish({
      controlEffect: conditionalControlEffect(target, fallthrough, condition),
      metadata: { family: 'control', operation: mnemonic, conditionKind: mnemonic, ...(sameAbsoluteTarget(target, fallthrough) ? { degenerateConditional:true } : {}) },
    });
  }

  if (TEST_BRANCH.has(mnemonic)) {
    const widthBits = instructionBits(ops[0]);
    const value = ctx.readOperand(ops[0], widthBits);
    const bit = immediateOf(ops[1]);
    if (!value || bit == null || bit < 0n || bit >= BigInt(widthBits)) {
      return ctx.partial(`arm64-${mnemonic}-bit-test-unmodelled`, ['control','registers'], undefined, { kind: 'unknown', reason: `arm64-${mnemonic}-bit-test-unmodelled` });
    }
    const tested = ctx.valueOp('extract-bit', [value], 1, { bit: Number(bit), widthBits });
    const condition = mnemonic === 'tbz' ? ctx.valueOp('is-zero', [tested], 1, { widthBits: 1 }) : tested;
    return ctx.finish({
      controlEffect: conditionalControlEffect(target, fallthrough, condition),
      metadata: { family: 'control', operation: mnemonic, bit: Number(bit), ...(sameAbsoluteTarget(target, fallthrough) ? { degenerateConditional:true } : {}) },
    });
  }

  // `bc.<cond>` carries its condition one character deeper than `b.<cond>`.
  const conditionCode = mnemonic.startsWith('bc.') ? mnemonic.slice(3) : mnemonic.slice(2);
  const condition = emitArm64Condition(ctx, conditionCode);
  if (!condition) return ctx.partial(`arm64-${mnemonic}-condition-unmodelled`, ['control','flags'], undefined, { kind: 'unknown', reason: `arm64-${mnemonic}-condition-unmodelled` });
  return ctx.finish({
    controlEffect: conditionalControlEffect(target, fallthrough, condition),
    metadata: { family: 'control', operation: mnemonic, conditionCode, ...(sameAbsoluteTarget(target, fallthrough) ? { degenerateConditional:true } : {}) },
  });
}

export function decorateArm64GcsEffects(instruction, options = {}, bundle) {
  if (!bundle) return bundle;
  if (bundle?.metadata?.gcs === true) return bundle;
  const mnemonic = typeof instruction?.mnemonic === 'string' ? instruction.mnemonic.toLowerCase() : '';
  if (!['bl', 'blr', 'ret'].includes(mnemonic)) return bundle;
  const gcsEndian = options?.dataEndianness === 'big' ? 'big' : 'little';

  const gcsRequested = options.gcsRequested ?? options.gcsPolicy?.gcsRequested ?? options.aarch64SecurityFeatures?.gcsRequested ?? options.arm64GnuProperty?.gcsRequested ?? options.arm64Bti?.gcsRequested ?? options.image?.metadata?.arm64GnuProperty?.gcsRequested ?? options.image?.metadata?.arm64Bti?.gcsRequested ?? null;
  const gcsEnabled = options.gcsEnabled ?? options.runtime?.gcsEnabled ?? null;

  if (gcsRequested === true && gcsEnabled == null) {
    return createMachineEffectBundle({
      ...bundle,
      completeness: 'partial',
      unknownEffects: { categories: ['control', 'faults', 'memory'], reason: 'arm64-gcs-runtime-state-unresolved' },
      metadata: {
        ...bundle.metadata,
        gcsCheck: 'runtime-state-unresolved',
        gcsRequested: true,
      },
    }, options?.machineEffectsOptions);
  }

  if (gcsEnabled === true || (gcsRequested === true && gcsEnabled === true)) {
    if (mnemonic === 'bl' || mnemonic === 'blr') {
      const address = instructionAddress(instruction);
      if (address == null) {
        const categories = [...new Set([
          ...(Array.isArray(bundle.unknownEffects?.categories) ? bundle.unknownEffects.categories : []),
          'faults',
          'memory',
          'registers',
        ])].sort();
        return createMachineEffectBundle({
          ...bundle,
          completeness: 'partial',
          unknownEffects: { categories, reason: 'arm64-gcs-link-address-unavailable' },
          metadata: {
            ...bundle.metadata,
            gcs: true,
            gcsEffect: 'push',
            gcsEnabled: true,
          },
        }, options?.machineEffectsOptions);
      }
      const linkAddress = BigInt.asUintN(64, address + 4n);
      const gcsprVal = createTemporaryValue('gcspr_el0:read', createBitVectorValue(64));
      const newGcsprVal = createTemporaryValue('gcspr_el0:next', createBitVectorValue(64));
      const gcsOperations = [
        ...bundle.operations,
        createMachineOperation({
          kind: 'register-read',
          register: createRegisterValue('sys:gcspr_el0', 64, { view: 'GCSPR_EL0' }),
          value: gcsprVal,
          metadata: { architecture: 'arm64', purpose: 'gcs-pointer-read' },
        }),
        createMachineOperation({
          kind: 'value',
          opcode: 'sub',
          inputs: [gcsprVal, createBitVectorValue(64, 8n)],
          outputs: [newGcsprVal],
          metadata: { purpose: 'gcs-pointer-decrement' },
        }),
        createMachineOperation({
          kind: 'register-write',
          register: createRegisterValue('sys:gcspr_el0', 64, { view: 'GCSPR_EL0' }),
          value: newGcsprVal,
          metadata: { architecture: 'arm64', purpose: 'gcs-pointer-write' },
        }),
        createMachineOperation({
          kind: 'memory-write',
          access: createMemoryAccess({
            space: 'memory',
            addressExpr: newGcsprVal,
            widthBits: 64,
            endian: gcsEndian,
          }),
          value: createBitVectorValue(64, linkAddress),
          metadata: { purpose: 'gcs-push-return-address' },
        }),
      ];
      const gcsFaults = [
        ...(bundle.possibleFaults || []),
        { kind: 'data-abort', condition: { kind: 'gcs-data-abort' }, detail: { gcs: true, stage: 'push' } },
      ];
      return createMachineEffectBundle({
        ...bundle,
        operations: gcsOperations,
        possibleFaults: gcsFaults,
        metadata: {
          ...bundle.metadata,
          gcs: true,
          gcsEffect: 'push',
          gcsEnabled: true,
        },
      }, options?.machineEffectsOptions);
    }

    if (mnemonic === 'ret') {
      const gcsprVal = createTemporaryValue('gcspr_el0:read', createBitVectorValue(64));
      const poppedReturnAddr = createTemporaryValue('gcs:popped-return-address', createBitVectorValue(64));
      const newGcsprVal = createTemporaryValue('gcspr_el0:next', createBitVectorValue(64));
      const targetVal = bundle.operations.find((op) => op.kind === 'register-read' && op.register?.registerId === 'x30')?.value
        ?? bundle.controlEffect?.target;
      const gcsOperations = [
        ...bundle.operations,
        createMachineOperation({
          kind: 'register-read',
          register: createRegisterValue('sys:gcspr_el0', 64, { view: 'GCSPR_EL0' }),
          value: gcsprVal,
          metadata: { architecture: 'arm64', purpose: 'gcs-pointer-read' },
        }),
        createMachineOperation({
          kind: 'memory-read',
          access: createMemoryAccess({
            space: 'memory',
            addressExpr: gcsprVal,
            widthBits: 64,
            endian: gcsEndian,
          }),
          value: poppedReturnAddr,
          metadata: { purpose: 'gcs-pop-return-address' },
        }),
        createMachineOperation({
          kind: 'value',
          opcode: 'add',
          inputs: [gcsprVal, createBitVectorValue(64, 8n)],
          outputs: [newGcsprVal],
          metadata: { purpose: 'gcs-pointer-increment' },
        }),
        createMachineOperation({
          kind: 'register-write',
          register: createRegisterValue('sys:gcspr_el0', 64, { view: 'GCSPR_EL0' }),
          value: newGcsprVal,
          metadata: { architecture: 'arm64', purpose: 'gcs-pointer-write' },
        }),
      ];
      const gcsFaults = [
        ...(bundle.possibleFaults || []),
        { kind: 'data-abort', condition: { kind: 'gcs-data-abort' }, detail: { gcs: true, stage: 'pop' } },
        { kind: 'gcs-mismatch-fault', condition: { kind: 'not-equal', left: poppedReturnAddr, right: targetVal }, detail: { gcs: true, reason: 'gcs-return-address-mismatch' } },
      ];
      return createMachineEffectBundle({
        ...bundle,
        operations: gcsOperations,
        possibleFaults: gcsFaults,
        metadata: {
          ...bundle.metadata,
          gcs: true,
          gcsEffect: 'pop-check',
          gcsEnabled: true,
        },
      }, options?.machineEffectsOptions);
    }
  }

  return bundle;
}

export function liftArm64ControlEffects(instruction, options = {}) {
  const bundle = liftArm64ControlEffectsCore(instruction, options);
  if (bundle == null) return null;
  // Encoding-domain failures describe instructions that cannot exist. Do not attach
  // architectural BTYPE post-state to malformed structured evidence. Missing
  // address/target evidence is intentionally not included: a decoded valid direct
  // branch still resets BTYPE even when its concrete target cannot be reconstructed.
  const failureReason = String(bundle.unknownEffects?.reason || '');
  if (/(?:operand-shape-invalid|target-(?:misaligned|out-of-range)-encoding)$/.test(failureReason)) return bundle;
  const withGcs = decorateArm64GcsEffects(instruction, options, bundle);
  return decorateArm64BtypeEffects(instruction, options, withGcs);
}
