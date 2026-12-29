import {
  createBitVectorValue,
  createFlagValue,
  createMachineEffectBundle,
  createMachineOperation,
  createRegisterValue,
  createTemporaryValue,
} from '../../../../semantics/effects/index.js';

export const ARM64_ARCHITECTURE_ID = 'arm64';
export const ARM64_MODE = 'a64';
export const ARM64_INSTRUCTION_BYTES = 4n;

const REGISTER_EXTEND_MNEMONICS = new Set(['add','adds','sub','subs','cmp','cmn']);

// Canonical MachineEffects identity is a primitive string. Values that merely
// survive `String()` coercion (arrays, objects, malformed wrappers) are
// schema-invalid structured evidence and must fail closed instead of being
// laundered into canonical instruction IDs, modes, or origin lists.
export function canonicalIdentityString(value, errorCode) {
  if (typeof value !== 'string') throw new TypeError(errorCode);
  const text = value.trim();
  if (!text) throw new TypeError(errorCode);
  return text;
}

export function canonicalIdentityStringList(value, errorCode) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError(errorCode);
  return value.map((entry) => canonicalIdentityString(entry, errorCode));
}

// One ordered-source resolver for MachineEffects identity fields, shared by the
// ARM64 base owners and the ARM64e extension. The first evidence that is
// actually PRESENT decides, and EVERY present value has to be a primitive
// non-empty string: `String()` must never run on semantic identity, and a
// malformed value in a later source must not be skipped because an earlier one
// was well-formed (#5992, #8815, #8834).
export function canonicalIdentityField(values, { fallback = null, errorCode }) {
  let resolved = null;
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const canonical = canonicalIdentityString(value, errorCode);
    if (resolved === null) resolved = canonical;
  }
  if (resolved !== null) return resolved;
  if (fallback === null) throw new TypeError(errorCode);
  return fallback;
}

// The memory and atomic owners used to build their own `{ instructionId, mode,
// architectureId, dataEndianness, origin }` context with `String()` coercion, so
// an Array or a custom-toString object collapsed into a canonical-looking
// identity and reached their `exact` / `exact-with-intrinsic` bundles while the
// rest of the ARM64 owners already rejected it (#5992, #8834). One shared
// resolver keeps every owner on the same primitive-only acceptance domain.
export const ARM64_EFFECT_DATA_ENDIANNESS = 'little';

export function arm64EffectIdentityContext(decoded, context = {}) {
  const instructionId = canonicalIdentityField(
    [context?.instructionId, decoded?.instructionId],
    { errorCode: 'arm64-machine-effects-instruction-id-required' },
  );
  return {
    instructionId,
    architectureId: canonicalIdentityField(
      [context?.architectureId, decoded?.architectureId],
      { fallback: ARM64_ARCHITECTURE_ID, errorCode: 'arm64-machine-effects-architecture-id-invalid' },
    ),
    mode: canonicalIdentityField(
      [context?.mode, decoded?.mode],
      { fallback: ARM64_MODE, errorCode: 'arm64-machine-effects-mode-invalid' },
    ),
    dataEndianness: canonicalIdentityField(
      [context?.dataEndianness, decoded?.dataEndianness, context?.endian, decoded?.endian],
      { fallback: ARM64_EFFECT_DATA_ENDIANNESS, errorCode: 'arm64-machine-effects-data-endianness-invalid' },
    ),
    origin: context?.origin ?? decoded?.origin ?? { instructionIds: [instructionId] },
    options: context?.options ?? {},
  };
}


export function bitMask(widthBits) {
  return (1n << BigInt(widthBits)) - 1n;
}

export function asUnsigned(value, widthBits) {
  return BigInt.asUintN(widthBits, BigInt(value));
}

export function asSigned(value, widthBits) {
  return BigInt.asIntN(widthBits, BigInt(value));
}

export function rotateRight(value, amount, widthBits) {
  const width = BigInt(widthBits);
  const shift = ((BigInt(amount) % width) + width) % width;
  const masked = asUnsigned(value, widthBits);
  if (shift === 0n) return masked;
  return asUnsigned((masked >> shift) | (masked << (width - shift)), widthBits);
}

export function instructionMnemonic(instruction) {
  // The mnemonic is the instruction-identity key for family dispatch. A
  // structured value must not launder into a canonical instruction identity.
  if (typeof instruction?.mnemonic !== 'string') return '';
  return instruction.mnemonic.trim().toLowerCase();
}

export function mnemonicOrOpcode(decoded) {
  const raw = typeof decoded?.mnemonic === 'string' ? decoded.mnemonic : typeof decoded?.opcode === 'string' ? decoded.opcode : null;
  return raw ? raw.trim().toLowerCase() : '';
}

export function parsedOperands(instruction) {
  if (Array.isArray(instruction?.ops)) return instruction.ops;
  if (Array.isArray(instruction?.parsed)) return instruction.parsed;
  if (Array.isArray(instruction?.operandsParsed)) return instruction.operandsParsed;
  return [];
}

export function memoryOperands(decoded) {
  return Array.isArray(decoded?.ops) ? decoded.ops : Array.isArray(decoded?.operands) ? decoded.operands : [];
}

export function instructionOrigin(instruction, context, instructionId) {
  return instruction?.origin ?? context?.origin ?? { instructionIds: [instructionId] };
}

export function instructionBits(op, fallback = 64) {
  const bits = op?.bits;
  if (bits == null) return fallback === 32 || fallback === 64 ? fallback : 0;
  return typeof bits === 'number' && Number.isInteger(bits) && (bits === 32 || bits === 64) ? bits : 0;
}

export function strictInteger(value) {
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

export function immediateOf(op) {
  if (!op || op.k !== 'imm' || op.value == null) return null;
  return strictInteger(op.value);
}

// Structured A64 address evidence is authoritative only after strict canonicalization.
const ADDRESS_EVIDENCE_TEXT = /^-?(?:0x[0-9a-f]+|\d+)$/i;

export function canonicalAddressValue(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isInteger(value) && Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!ADDRESS_EVIDENCE_TEXT.test(text)) return null;
    try { return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text); } catch { return null; }
  }
  return null;
}

const MIN_SIGNED_ADDRESS_64 = -(1n << 63n);
const MAX_UNSIGNED_ADDRESS_64 = (1n << 64n) - 1n;

// Instruction addresses are architectural PCs, not decoder spellings.  They
// must already be canonical unsigned A64 addresses; accepting an oversized PC
// and later taking a modulo-2^64 displacement can launder malformed structured
// evidence into an exact effect.
export function canonicalArm64InstructionAddress(value) {
  const address = canonicalAddressValue(value);
  return address != null && address >= 0n && address <= MAX_UNSIGNED_ADDRESS_64 ? address : null;
}

// Decoder-facing absolute targets can legitimately arrive sign-extended. Keep
// that compatibility while rejecting values outside the one-sign-extension
// envelope, then publish/compare the architectural unsigned 64-bit address.
export function canonicalArm64TargetAddress(value) {
  const target = canonicalAddressValue(value);
  if (target == null || target < MIN_SIGNED_ADDRESS_64 || target > MAX_UNSIGNED_ADDRESS_64) return null;
  return BigInt.asUintN(64, target);
}

// Canonical target evidence carried by an ADR/ADRP target operand.
export function adrTargetOperandValue(op) {
  if (op?.k === 'imm') return canonicalAddressValue(op.value);
  if (op?.k !== 'other' || typeof op.text !== 'string') return null;
  const text = op.text.trim();
  if (!/^#?(?:0x[0-9a-f]+|\d+)$/i.test(text)) return null;
  try { return BigInt(text.replace(/^#/, '')); } catch { return null; }
}

function decodedAbsoluteTargetOf(op) {
  const immediate = immediateOf(op);
  if (immediate != null) return immediate;
  // Some current decoded-model fixtures retain an absolute direct target as a
  // typed `other` operand without Capstone's leading '#'. Normalize that decode
  // representation here, inside the ARM64 target boundary, before MachineEffects
  // are created. Generic semantic/SSA/compat consumers never inspect instruction
  // text and the resulting control effect remains the single semantic truth.
  if (!op || op.k !== 'other' || typeof op.text !== 'string') return null;
  const text = op.text.trim();
  if (!/^#?(?:0x[0-9a-f]+|\d+)$/i.test(text)) return null;
  try { return BigInt(text.replace(/^#/, '')); } catch { return null; }
}


// Numeric `other` target text is canonical address evidence for ADR/ADRP.
export function numericOtherTargetValue(op) {
  return decodedAbsoluteTargetOf(op);
}
export function conditionOf(instruction) {
  const operand = (instruction?.ops || []).find((op) => op?.k === 'cond');
  // The condition code picks a canonical NZCV predicate: structured text must
  // not coerce into a real condition identity.
  if (typeof operand?.text === 'string') return operand.text.trim().toLowerCase() || null;
  const mnemonic = instructionMnemonic(instruction);
  // B.<cond> and FEAT_HBC BC.<cond> both key their condition after the dot.
  if (mnemonic.startsWith('bc.')) return mnemonic.slice(3);
  if (mnemonic.startsWith('b.')) return mnemonic.slice(2);
  return null;
}

export function directTargetOf(instruction, kind = 'branch') {
  const explicit = kind === 'call' ? instruction?.callTarget : instruction?.branchTarget;
  if (explicit != null) {
    const target = strictInteger(explicit);
    // A direct branch/call target is an absolute code address: a canonical
    // integer that is negative is not an architectural A64 target and must
    // fail closed instead of minting an exact edge (issue #5841).
    return target != null && target >= 0n ? target : null;
  }
  const ops = instruction?.ops || [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const value = decodedAbsoluteTargetOf(ops[i]);
    if (value != null && value >= 0n) return value;
  }
  return null;
}

// Every operand that canonically parses into an absolute target. Structured
// branch/call records may carry redundant target evidence; consumers that
// mint exact control edges must require all of it to agree instead of
// trusting the first parseable value.
export function decodedOperandTargetValues(instruction) {
  const targets = [];
  for (const operand of instruction?.ops || []) {
    const value = decodedAbsoluteTargetOf(operand);
    if (value != null) targets.push(value);
  }
  return targets;
}

function originInput(instruction, instructionId, operationIds) {
  const rawBase = instruction?.origin;
  if (rawBase != null && (typeof rawBase !== 'object' || Array.isArray(rawBase))) {
    throw new TypeError('arm64-effects-origin-invalid');
  }
  const base = rawBase ?? {};
  return {
    byteRanges: base.byteRanges || [],
    virtualRanges: base.virtualRanges || [],
    instructionIds: [...new Set([...canonicalIdentityStringList(base.instructionIds, 'arm64-effects-origin-instruction-ids-invalid'), instructionId])],
    operationIds: [...new Set([...canonicalIdentityStringList(base.operationIds ?? base.bytecodeOperationIds, 'arm64-effects-origin-operation-ids-invalid'), ...operationIds])],
    sourceLocations: base.sourceLocations || [],
    parentEntityIds: base.parentEntityIds || [],
    transforms: base.transforms || [],
  };
}

function registerDescriptor(op) {
  if (!op || op.k !== 'reg') return null;
  const bits = instructionBits(op);
  if (bits !== 32 && bits !== 64) return null;
  const register31 = op.num == null || (Number.isInteger(op.num) && op.num === 31);
  if (op.cls === 'zr') return register31 ? { kind: 'zero', bits } : null;
  if (op.cls === 'sp') {
    if (!register31) return null;
    return { kind: 'register', registerId: 'sp', bits, view: bits === 32 ? 'wsp' : 'sp' };
  }
  if (op.cls === 'gp' && Number.isInteger(op.num) && op.num >= 0 && op.num <= 30) {
    return { kind: 'register', registerId: `x${op.num}`, bits, view: bits === 32 ? `w${op.num}` : `x${op.num}` };
  }
  return null;
}

export function createArm64EffectContext(instruction, options = {}) {
  const mnemonic = instructionMnemonic(instruction);
  const hasUnsupportedRegisterExtend = !REGISTER_EXTEND_MNEMONICS.has(mnemonic)
    && Array.isArray(instruction?.ops)
    && instruction.ops.some((op) => op?.k === 'reg' && op.extend != null);
  const instructionId = canonicalIdentityString(instruction?.instructionId ?? '', 'arm64-effects-instruction-id-required');
  const mode = instruction?.mode == null ? ARM64_MODE : canonicalIdentityString(instruction.mode, 'arm64-effects-mode-invalid');
  const operations = [];
  const operationIds = [];
  let tempCounter = 0;
  let operationCounter = 0;

  function temp(widthBits, label = 'tmp') {
    tempCounter += 1;
    return createTemporaryValue(`${instructionId}:${label}:${tempCounter}`, createBitVectorValue(widthBits));
  }

  function constant(widthBits, value) {
    return createBitVectorValue(widthBits, asUnsigned(value, widthBits));
  }

  function addOperation(input) {
    operationCounter += 1;
    const id = `${instructionId}:effect:${operationCounter}`;
    const metadata = {
      originInstructionId: instructionId,
      sourceMnemonic: mnemonic,
      ...(input.metadata || {}),
    };
    const operation = createMachineOperation({ ...input, id, metadata }, options);
    operations.push(operation);
    operationIds.push(id);
    return operation;
  }

  function valueOp(opcode, inputs, widthBits, metadata = {}) {
    const output = temp(widthBits, opcode.replace(/[^a-z0-9]+/gi, '-'));
    addOperation({ kind: 'value', opcode, inputs, outputs: [output], metadata });
    return output;
  }

  function valueOpMulti(opcode, inputs, widths, metadata = {}) {
    const outputs = widths.map((widthBits, index) => temp(widthBits, `${opcode}-${index}`));
    addOperation({ kind: 'value', opcode, inputs, outputs, metadata });
    return outputs;
  }

  function readRegister(op) {
    const descriptor = registerDescriptor(op);
    if (!descriptor) return null;
    if (descriptor.kind === 'zero') return constant(descriptor.bits, 0n);
    const physicalBits = descriptor.bits === 32 ? 64 : descriptor.bits;
    const physicalView = descriptor.bits === 32
      ? (descriptor.registerId === 'sp' ? 'sp' : descriptor.registerId)
      : descriptor.view;
    const register = createRegisterValue(descriptor.registerId, physicalBits, { view: physicalView });
    const output = temp(physicalBits, `read-${physicalView}`);
    addOperation({ kind: 'register-read', register, value: output });
    if (descriptor.bits === 32) {
      return valueOp('trunc', [output], 32, {
        fromBits: 64,
        toBits: 32,
        reason: 'a64-w-register-read-is-low-32-of-physical-x',
      });
    }
    return output;
  }

  function writeRegister(op, value) {
    const descriptor = registerDescriptor(op);
    if (!descriptor) return false;
    if (descriptor.kind === 'zero') return true;
    let writeValue = value;
    let writeBits = descriptor.bits;
    let view = descriptor.view;
    if (descriptor.bits === 32) {
      writeValue = valueOp('zext', [value], 64, { fromBits: 32, toBits: 64, reason: 'a64-w-register-write-zeroes-upper-32' });
      writeBits = 64;
      view = descriptor.registerId === 'sp' ? 'sp' : descriptor.registerId;
    }
    const register = createRegisterValue(descriptor.registerId, writeBits, { view });
    addOperation({ kind: 'register-write', register, value: writeValue });
    return true;
  }

  function readFlag(name) {
    const flag = createFlagValue(`NZCV.${name}`, 1);
    const output = temp(1, `read-${name}`);
    addOperation({ kind: 'flag-read', flag, value: output });
    return output;
  }

  function writeFlag(name, value) {
    addOperation({ kind: 'flag-write', flag: createFlagValue(`NZCV.${name}`, 1), value });
  }

  function truncate(value, fromBits, toBits) {
    if (fromBits === toBits) return value;
    if (fromBits < toBits) throw new TypeError('arm64-effects-invalid-truncation');
    return valueOp('trunc', [value], toBits, { fromBits, toBits });
  }

  function zeroExtend(value, fromBits, toBits) {
    if (fromBits === toBits) return value;
    if (fromBits > toBits) return truncate(value, fromBits, toBits);
    return valueOp('zext', [value], toBits, { fromBits, toBits });
  }

  function signExtend(value, fromBits, toBits) {
    if (fromBits === toBits) return value;
    if (fromBits > toBits) return truncate(value, fromBits, toBits);
    return valueOp('sext', [value], toBits, { fromBits, toBits });
  }

  function shiftImmediate(value, widthBits, kind, amount) {
    const n = amount;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= widthBits) return null;
    return valueOp(kind, [value, constant(widthBits, BigInt(n))], widthBits, { widthBits, amount: n });
  }

  function applyModifier(value, sourceBits, modifier, targetBits) {
    if (!modifier) {
      if (sourceBits === targetBits) return value;
      return sourceBits < targetBits ? zeroExtend(value, sourceBits, targetBits) : truncate(value, sourceBits, targetBits);
    }
    if (typeof modifier.op !== 'string') return null;
    const kind = modifier.op.toLowerCase();
    const amount = modifier.amount == null ? 0 : modifier.amount;
    if (typeof amount !== 'number' || !Number.isInteger(amount)) return null;
    const extendTable = Object.assign(Object.create(null), {
      uxtb: 8, uxth: 16, uxtw: 32, uxtx: 64,
      sxtb: 8, sxth: 16, sxtw: 32, sxtx: 64,
    });
    const extendBits = extendTable[kind];
    if (extendBits != null) {
      if (!Number.isInteger(amount) || amount < 0 || amount > 4 || extendBits > sourceBits) return null;
      let out = sourceBits === extendBits ? value : truncate(value, sourceBits, extendBits);
      out = kind[0] === 's' ? signExtend(out, extendBits, targetBits) : zeroExtend(out, extendBits, targetBits);
      return amount === 0 ? out : shiftImmediate(out, targetBits, 'shl', amount);
    }
    if (!['lsl', 'lsr', 'asr', 'ror'].includes(kind)) return null;
    let out = sourceBits === targetBits ? value : (sourceBits < targetBits ? zeroExtend(value, sourceBits, targetBits) : truncate(value, sourceBits, targetBits));
    return shiftImmediate(out, targetBits, kind === 'lsl' ? 'shl' : kind === 'lsr' ? 'lshr' : kind === 'asr' ? 'ashr' : 'ror', amount);
  }

  function readOperand(op, targetBits = instructionBits(op)) {
    if (hasUnsupportedRegisterExtend) return null;
    if (!op) return null;
    if (op.k === 'imm') {
      const value = immediateOf(op);
      if (value == null) return null;
      const base = constant(targetBits, value);
      return applyModifier(base, targetBits, op.shift || null, targetBits);
    }
    if (op.k === 'reg') {
      if (op.shift != null && op.extend != null) return null;
      const modifier = op.shift || op.extend || null;
      const modifierKind = typeof modifier?.op === 'string' ? modifier.op.toLowerCase() : '';
      const widenedXModifier = (modifierKind === 'uxtx' || modifierKind === 'sxtx') && instructionBits(op, targetBits) === 32;
      const sourceOperand = widenedXModifier
        ? { ...op, bits:64, text:op.cls === 'zr' ? 'xzr' : `x${op.num}` }
        : op;
      const sourceBits = instructionBits(sourceOperand, targetBits);
      const base = readRegister(sourceOperand);
      if (!base) return null;
      return applyModifier(base, sourceBits, modifier, targetBits);
    }
    return null;
  }

  function finish({
    controlEffect = { kind: 'fallthrough' },
    possibleFaults = [],
    completeness = 'exact',
    unknownEffects,
    metadata,
    statePreservation,
  } = {}) {
    const bundle = {
      instructionId,
      architectureId: ARM64_ARCHITECTURE_ID,
      mode,
      operations,
      controlEffect,
      possibleFaults,
      origin: originInput(instruction, instructionId, operationIds),
      completeness,
      ...(unknownEffects ? { unknownEffects } : {}),
      ...(metadata ? { metadata: { sourceMnemonic: mnemonic, ...metadata } } : {}),
      ...(statePreservation ? { statePreservation } : {}),
    };
    return createMachineEffectBundle(bundle, options);
  }

  function partial(reason, categories = ['other'], detail = undefined, controlEffect = { kind: 'fallthrough' }) {
    return finish({
      controlEffect,
      completeness: 'partial',
      unknownEffects: {
        categories,
        reason,
        ...(detail === undefined ? {} : { detail }),
      },
      metadata: { failClosed: true },
    });
  }

  return {
    instruction,
    instructionId,
    mnemonic,
    mode,
    operations,
    constant,
    temp,
    addOperation,
    valueOp,
    valueOpMulti,
    readRegister,
    writeRegister,
    readFlag,
    writeFlag,
    truncate,
    zeroExtend,
    signExtend,
    shiftImmediate,
    applyModifier,
    readOperand,
    finish,
    partial,
  };
}
