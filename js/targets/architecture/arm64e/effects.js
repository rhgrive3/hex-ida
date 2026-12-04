import {
  createBitVectorValue,
  createIntrinsicEffectSummary,
  createMachineEffectBundle,
  createMachineOperation,
  createRegisterValue,
  createTemporaryValue,
} from '../../../semantics/effects/index.js';
import { isArm64eAuthenticatedLoadInstruction, liftArm64eAuthenticatedLoadEffects } from './effects-memory.js';
import { arm64eEffectInstructionId, arm64eEffectMode, arm64eEffectOrigin } from './identity.js';

export const ARM64E_EFFECTS_SEMANTIC_VERSION = '3';

const POINTER_BITS = 64;
const KEY_BITS = 128;
const PAUTH_STATE_BITS = 64;
const PAUTH_STATE_ID = 'PAuthState';

export const ARM64E_PAUTH_KEYS = Object.freeze({
  ia: 'APIAKey',
  ib: 'APIBKey',
  da: 'APDAKey',
  db: 'APDBKey',
  ga: 'APGAKey',
});

const SIGN = Object.freeze({
  pacia: { key: 'ia', modifier: 'operand' },
  pacib: { key: 'ib', modifier: 'operand' },
  pacda: { key: 'da', modifier: 'operand' },
  pacdb: { key: 'db', modifier: 'operand' },
  paciza: { key: 'ia', modifier: 'zero' },
  pacizb: { key: 'ib', modifier: 'zero' },
  pacdza: { key: 'da', modifier: 'zero' },
  pacdzb: { key: 'db', modifier: 'zero' },
  // PACIAZ/PACIBZ are the HINT-space implicit-X30 zero-modifier members of the
  // same architectural family as PACIZA/PACIZB; omitting them silently loses
  // sign effects for valid A64 encodings.
  paciaz: { key: 'ia', destination: 'x30', modifier: 'zero' },
  pacibz: { key: 'ib', destination: 'x30', modifier: 'zero' },
  paciasp: { key: 'ia', destination: 'x30', modifier: 'sp', secondModifier: 'pc' },
  pacibsp: { key: 'ib', destination: 'x30', modifier: 'sp', secondModifier: 'pc' },
  pacia1716: { key: 'ia', destination: 'x17', modifier: 'x16', secondModifier: 'x15' },
  pacib1716: { key: 'ib', destination: 'x17', modifier: 'x16', secondModifier: 'x15' },
});

const AUTH = Object.freeze({
  autia: { key: 'ia', modifier: 'operand' },
  autib: { key: 'ib', modifier: 'operand' },
  autda: { key: 'da', modifier: 'operand' },
  autdb: { key: 'db', modifier: 'operand' },
  autiza: { key: 'ia', modifier: 'zero' },
  autizb: { key: 'ib', modifier: 'zero' },
  autdza: { key: 'da', modifier: 'zero' },
  autdzb: { key: 'db', modifier: 'zero' },
  autiaz: { key: 'ia', destination: 'x30', modifier: 'zero' },
  autibz: { key: 'ib', destination: 'x30', modifier: 'zero' },
  autiasp: { key: 'ia', destination: 'x30', modifier: 'sp', secondModifier: 'x16' },
  autibsp: { key: 'ib', destination: 'x30', modifier: 'sp', secondModifier: 'x16' },
  autia1716: { key: 'ia', destination: 'x17', modifier: 'x16', secondModifier: 'x15' },
  autib1716: { key: 'ib', destination: 'x17', modifier: 'x16', secondModifier: 'x15' },
});

const STRIP = Object.freeze({
  xpaci: { kind: 'instruction', destination: 'operand' },
  xpacd: { kind: 'data', destination: 'operand' },
  xpaclri: { kind: 'instruction', destination: 'x30' },
});

const AUTH_BRANCH = Object.freeze({
  braa: { key: 'ia', modifier: 'operand' },
  brab: { key: 'ib', modifier: 'operand' },
  braaz: { key: 'ia', modifier: 'zero' },
  brabz: { key: 'ib', modifier: 'zero' },
});

const AUTH_CALL = Object.freeze({
  blraa: { key: 'ia', modifier: 'operand' },
  blrab: { key: 'ib', modifier: 'operand' },
  blraaz: { key: 'ia', modifier: 'zero' },
  blrabz: { key: 'ib', modifier: 'zero' },
});

const AUTH_RETURN = Object.freeze({
  retaa: { key: 'ia', secondModifier: 'x16' },
  retab: { key: 'ib', secondModifier: 'x16' },
});

const AUTH_EXCEPTION_RETURN = Object.freeze({
  eretaa: { key: 'ia' },
  eretab: { key: 'ib' },
});


const ENHANCED_SIGN = Object.freeze({
  paciasppc: { key:'ia' },
  pacibsppc: { key:'ib' },
});

const ENHANCED_RETURN_IMMEDIATE = Object.freeze({
  retaasppc: { key:'ia' },
  retabsppc: { key:'ib' },
});

const ENHANCED_RETURN_REGISTER = Object.freeze({
  retaasppcr: { key:'ia' },
  retabsppcr: { key:'ib' },
});

// This is the production pointer-authentication family registry.  Keep the
// list beside the dispatch tables so denominator/audit code cannot silently
// omit a newly supported alias.
const ARM64E_POINTER_AUTHENTICATION_MNEMONICS = Object.freeze([
  ...Object.keys(SIGN),
  ...Object.keys(AUTH),
  ...Object.keys(STRIP),
  'pacga',
  ...Object.keys(AUTH_BRANCH),
  ...Object.keys(AUTH_CALL),
  ...Object.keys(AUTH_RETURN),
  ...Object.keys(AUTH_EXCEPTION_RETURN),
  ...Object.keys(ENHANCED_SIGN),
  ...Object.keys(ENHANCED_RETURN_IMMEDIATE),
  ...Object.keys(ENHANCED_RETURN_REGISTER),
]);

function mnemonicOf(decoded) {
  const raw = typeof decoded?.mnemonic === 'string' ? decoded.mnemonic : typeof decoded?.opcode === 'string' ? decoded.opcode : null;
  return raw ? raw.trim().toLowerCase() : '';
}

function splitOperands(text) {
  return String(text || '').split(',').map((part) => part.trim()).filter(Boolean);
}

function operandList(decoded) {
  // Structured ARM64 decoders use `operands` when they publish a canonical
  // operand array, while the shared A64 path commonly carries the parsed
  // representation in `ops`. Prefer a non-empty canonical array, but do not
  // discard a structured `ops` array merely because an adapter supplied an
  // empty `operands` placeholder.
  if (Array.isArray(decoded?.operands) && decoded.operands.length > 0) return decoded.operands;
  if (Array.isArray(decoded?.ops)) return decoded.ops;
  if (Array.isArray(decoded?.operands)) return decoded.operands;
  if (typeof decoded?.operands === 'string') return splitOperands(decoded.operands);
  return splitOperands(decoded?.opStr ?? decoded?.op_str ?? decoded?.operandString ?? decoded?.args);
}

function operandRegisterId(operand) {
  if (operand == null) return null;
  const raw = typeof operand === 'string'
    ? operand
    : operand.registerId ?? operand.register ?? operand.reg ?? operand.name ?? operand.text ?? operand.value?.registerId ?? operand.value?.reg;
  if (raw == null || (typeof raw !== 'string' && typeof raw !== 'number')) return null;
  let id = String(raw).trim().toLowerCase().replace(/^%/, '');
  if (id === 'lr') id = 'x30';
  if (id === 'fp') id = 'x29';
  if (/^x(?:[0-9]|[12][0-9]|30)$/.test(id) || id === 'sp' || id === 'xzr') return id;
  return null;
}

// Pointer-authentication encodings operate on 64-bit X-register views.  A
// structured decoder may retain a register identity while separately carrying
// a W-register width; accepting that combination would create a false exact
// PAC effect with 64-bit reads/writes.  Textual operands have already rejected
// W-register spellings above, so an absent width remains compatible with the
// Capstone operand-string adapter.
function pointerRegisterId(operand) {
  const registerId = operandRegisterId(operand);
  if (!registerId) return null;
  if (operand == null || typeof operand !== 'object' || Array.isArray(operand)) return registerId;
  const explicitWidths = [
    operand.bits,
    operand.widthBits,
    operand.value?.bits,
    operand.value?.widthBits,
  ].filter((value) => value != null);
  if (explicitWidths.some((value) => typeof value !== 'number' || !Number.isInteger(value) || value !== POINTER_BITS)) return null;
  return registerId;
}

function authenticatedControlTargetRegisterId(operand) {
  const registerId = pointerRegisterId(operand);
  return registerId && registerId !== 'sp' ? registerId : null;
}

function authenticatedControlModifierRegisterId(operand) {
  const registerId = pointerRegisterId(operand);
  return registerId && registerId !== 'xzr' ? registerId : null;
}

function authenticatedEnhancedReturnModifierRegisterId(operand) {
  const registerId = pointerRegisterId(operand);
  return registerId && registerId !== 'sp' ? registerId : null;
}

function authenticatedTargetAlignmentFault() {
  return {
    kind: 'pc-alignment-fault',
    condition: { kind: 'target-misaligned', alignmentBytes: 4 },
    detail: {
      architecture: 'arm64',
      instructionSet: 'a64',
      targetSource: 'authenticated-target',
    },
  };
}

function addressOf(decoded, context) {
  const value = context?.address ?? decoded?.address ?? decoded?.virtualAddress;
  if (value == null) return null;
  let parsed;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!/^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text)) return null;
    try { parsed = BigInt(text); } catch { return null; }
  } else {
    return null;
  }
  return parsed >= 0n && parsed < (1n << 64n) ? parsed : null;
}

function reg(id, bits = POINTER_BITS) {
  return createRegisterValue(id, bits);
}

function tmp(id, bits = POINTER_BITS) {
  return createTemporaryValue(id, createBitVectorValue(bits));
}

function readRegister(operations, registerId, temporaryId, bits = POINTER_BITS, metadata) {
  if (registerId === 'xzr') return createBitVectorValue(bits, 0n);
  const value = tmp(temporaryId, bits);
  operations.push(createMachineOperation({
    kind: 'register-read',
    register: reg(registerId, bits),
    value,
    ...(metadata == null ? {} : { metadata }),
  }));
  return value;
}

function writeRegister(operations, registerId, value, metadata) {
  if (registerId === 'xzr') return;
  operations.push(createMachineOperation({
    kind: 'register-write',
    register: reg(registerId, POINTER_BITS),
    value,
    ...(metadata == null ? {} : { metadata }),
  }));
}

function readPAuthState(operations, keyCode, prefix) {
  const keyId = ARM64E_PAUTH_KEYS[keyCode];
  const keyValue = readRegister(operations, keyId, `${prefix}.key`, KEY_BITS, {
    implicit: true,
    stateKind: 'pointer-authentication-key',
    keyIdentity: keyId,
  });
  const architectureState = readRegister(operations, PAUTH_STATE_ID, `${prefix}.state`, PAUTH_STATE_BITS, {
    implicit: true,
    stateKind: 'pointer-authentication-architecture-state',
  });
  return { keyId, keyValue, architectureState };
}

function modifierInput(operations, descriptor, operands, operandIndex, prefix) {
  if (descriptor.modifier === 'zero') {
    return { value: createBitVectorValue(POINTER_BITS, 0n), metadata: { kind: 'constant-zero' } };
  }
  const registerId = descriptor.modifier === 'operand'
    ? pointerRegisterId(operands[operandIndex])
    : descriptor.modifier;
  if (!registerId) return null;
  return {
    value: readRegister(operations, registerId, `${prefix}.modifier`, POINTER_BITS, {
      stateKind: 'pointer-authentication-modifier',
    }),
    metadata: { kind: 'register', registerId },
  };
}

function pauthLrSecondModifierInput(operations, descriptor, prefix) {
  const registerId = descriptor.secondModifier;
  if (!registerId) return null;
  const conditional = {
    kind: 'arm64e-pauth-lr-pacm-active',
    feature: 'FEAT_PAuth_LR',
    pstateField: 'PACM',
    equals: 1,
    architectureStateInput: PAUTH_STATE_ID,
  };
  return {
    value: readRegister(operations, registerId, `${prefix}.second-modifier`, POINTER_BITS, {
      implicit: true,
      stateKind: registerId === 'pc'
        ? 'pointer-authentication-program-counter-second-modifier'
        : 'pointer-authentication-second-modifier',
      conditional,
    }),
    registerId,
    metadata: {
      kind: registerId === 'pc' ? 'program-counter' : 'register',
      registerId,
      conditional,
    },
  };
}

function intrinsicOperation({ intrinsicId, inputs, output, registersRead, metadata }) {
  return createMachineOperation({
    kind: 'intrinsic',
    intrinsicId,
    effectSummary: createIntrinsicEffectSummary({
      inputs,
      outputs: [output],
      registersRead,
      registersWritten: [],
      memoryRead: { scope: 'none' },
      memoryWrite: { scope: 'none' },
      controlEffects: [],
      determinism: 'input-dependent',
      symbolicDetail: 'summary-only',
    }),
    metadata,
  });
}

function authFault(mnemonic, keyId, use) {
  return {
    kind: use === 'control-target' ? 'instruction-address-fault' : 'pointer-authentication-fault',
    condition: {
      kind: 'pointer-authentication-failed',
      keyIdentity: keyId,
      architectureStateInput: PAUTH_STATE_ID,
      use,
    },
    detail: {
      mnemonic,
      behavior: use === 'control-target'
        ? 'authenticated target is not a valid instruction address'
        : 'immediate fault behavior depends on pointer-authentication architectural state',
    },
  };
}

function baseBundle(decoded, context, instructionId, operations, controlEffect, completeness, extra = {}) {
  return createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64e',
    mode: arm64eEffectMode(decoded, context),
    operations,
    controlEffect,
    possibleFaults: extra.possibleFaults ?? [],
    origin: arm64eEffectOrigin(decoded, context, instructionId),
    completeness,
    ...(extra.unknownEffects == null ? {} : { unknownEffects: extra.unknownEffects }),
    metadata: {
      semanticVersion: ARM64E_EFFECTS_SEMANTIC_VERSION,
      family: 'arm64e-pointer-authentication',
      mnemonic: mnemonicOf(decoded),
      ...(extra.metadata ?? {}),
    },
  }, context?.machineEffectsOptions);
}

function partialMissing(decoded, context, instructionId, reason, { control = false, fault = false } = {}) {
  const categories = control ? ['control', 'registers'] : ['registers'];
  const operations = [createMachineOperation({ kind: 'unknown', reason, categories })];
  return baseBundle(
    decoded,
    context,
    instructionId,
    operations,
    control ? { kind: 'unknown', reason } : { kind: 'fallthrough' },
    'partial',
    {
      possibleFaults: fault ? [{ kind: 'pointer-authentication-fault', condition: { kind: 'unresolved-arm64e-state' } }] : [],
      unknownEffects: { categories, reason, detail: { mnemonic: mnemonicOf(decoded) } },
      metadata: { unresolved: true },
    },
  );
}

function transformPointer(decoded, context, instructionId, descriptor, transform) {
  const operands = operandList(decoded);
  const hasImplicitDest = Boolean(descriptor.destination && descriptor.destination !== 'operand');
  const expectedOperandCount = hasImplicitDest ? 0 : (descriptor.modifier === 'operand' ? 2 : 1);
  const destination = hasImplicitDest
    ? descriptor.destination
    : pointerRegisterId(operands[0]);
  const modifierIndex = hasImplicitDest ? 0 : 1;
  if (!destination) return partialMissing(decoded, context, instructionId, `${transform}: destination register is unavailable`);
  if (operands.length !== expectedOperandCount) {
    return partialMissing(decoded, context, instructionId, `${transform}: operand count is invalid`);
  }
  if (!hasImplicitDest && destination === 'sp') {
    return partialMissing(decoded, context, instructionId, `${transform}: destination register cannot be sp`);
  }

  const operations = [];
  const pointer = readRegister(operations, destination, `${instructionId}.pointer`, POINTER_BITS, {
    stateKind: 'pointer-authentication-pointer',
  });
  const modifier = modifierInput(operations, descriptor, operands, modifierIndex, instructionId);
  if (!modifier) return partialMissing(decoded, context, instructionId, `${transform}: modifier register is unavailable`);
  if (descriptor.modifier === 'operand' && modifier.metadata?.registerId === 'xzr') {
    return partialMissing(decoded, context, instructionId, `${transform}: modifier register cannot be xzr`);
  }
  const secondModifier = pauthLrSecondModifierInput(operations, descriptor, instructionId);

  const { keyId, keyValue, architectureState } = readPAuthState(operations, descriptor.key, instructionId);
  const result = tmp(`${instructionId}.${transform}.result`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId: `arm64e.pointer.${transform}`,
    inputs: [pointer, modifier.value, ...(secondModifier ? [secondModifier.value] : []), keyValue, architectureState],
    output: result,
    registersRead: [
      destination,
      ...(modifier.metadata.registerId ? [modifier.metadata.registerId] : []),
      ...(secondModifier ? [secondModifier.registerId] : []),
      keyId,
      PAUTH_STATE_ID,
    ].filter((id) => id !== 'xzr'),
    metadata: {
      transform,
      keyIdentity: keyId,
      modifier: modifier.metadata,
      ...(secondModifier ? { pauthLrSecondModifier: secondModifier.metadata } : {}),
      pointerRegister: destination,
      architectureStateInput: PAUTH_STATE_ID,
      cryptographicAlgorithm: 'not-modelled',
    },
  }));
  writeRegister(operations, destination, result, { transform, keyIdentity: keyId });

  return baseBundle(decoded, context, instructionId, operations, { kind: 'fallthrough' }, 'exact-with-intrinsic', {
    possibleFaults: transform === 'authenticate' ? [authFault(mnemonicOf(decoded), keyId, 'data-result')] : [],
    metadata: {
      transform,
      destinationRegister: destination,
      keyIdentity: keyId,
      modifier: modifier.metadata,
      ...(secondModifier ? { pauthLrSecondModifier: secondModifier.metadata } : {}),
      architectureStateInput: PAUTH_STATE_ID,
    },
  });
}

function stripPointer(decoded, context, instructionId, descriptor) {
  const operands = operandList(decoded);
  const hasImplicitDest = descriptor.destination !== 'operand';
  const expectedOperandCount = hasImplicitDest ? 0 : 1;
  const destination = hasImplicitDest ? descriptor.destination : pointerRegisterId(operands[0]);
  if (!destination) return partialMissing(decoded, context, instructionId, 'strip: destination register is unavailable');
  if (operands.length !== expectedOperandCount) {
    return partialMissing(decoded, context, instructionId, 'strip: operand count is invalid');
  }
  if (!hasImplicitDest && destination === 'sp') {
    return partialMissing(decoded, context, instructionId, 'strip: destination register cannot be sp');
  }

  const operations = [];
  const pointer = readRegister(operations, destination, `${instructionId}.pointer`, POINTER_BITS);
  const architectureState = readRegister(operations, PAUTH_STATE_ID, `${instructionId}.state`, PAUTH_STATE_BITS, {
    implicit: true,
    stateKind: 'pointer-authentication-architecture-state',
  });
  const result = tmp(`${instructionId}.strip.result`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId: 'arm64e.pointer.strip',
    inputs: [pointer, architectureState],
    output: result,
    registersRead: [destination, PAUTH_STATE_ID].filter((id) => id !== 'xzr'),
    metadata: {
      transform: 'strip',
      pointerKind: descriptor.kind,
      pointerRegister: destination,
      architectureStateInput: PAUTH_STATE_ID,
      authenticationPerformed: false,
    },
  }));
  writeRegister(operations, destination, result, { transform: 'strip', pointerKind: descriptor.kind });

  return baseBundle(decoded, context, instructionId, operations, { kind: 'fallthrough' }, 'exact-with-intrinsic', {
    metadata: {
      transform: 'strip',
      pointerKind: descriptor.kind,
      destinationRegister: destination,
      architectureStateInput: PAUTH_STATE_ID,
    },
  });
}

function genericCode(decoded, context, instructionId) {
  const operands = operandList(decoded);
  const destination = pointerRegisterId(operands[0]);
  const valueRegister = pointerRegisterId(operands[1]);
  const modifierRegister = pointerRegisterId(operands[2]);
  if (!destination || !valueRegister || !modifierRegister) {
    return partialMissing(decoded, context, instructionId, 'pacga: destination, value, or modifier register is unavailable');
  }
  if (operands.length !== 3) {
    return partialMissing(decoded, context, instructionId, 'pacga: operand count is invalid');
  }
  if (destination === 'sp' || valueRegister === 'sp' || modifierRegister === 'xzr') {
    return partialMissing(decoded, context, instructionId, 'pacga: operand register class is invalid');
  }

  const operations = [];
  const value = readRegister(operations, valueRegister, `${instructionId}.value`, POINTER_BITS);
  const modifier = readRegister(operations, modifierRegister, `${instructionId}.modifier`, POINTER_BITS);
  const { keyId, keyValue, architectureState } = readPAuthState(operations, 'ga', instructionId);
  const result = tmp(`${instructionId}.generic-code.result`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId: 'arm64e.pointer.generic-code',
    inputs: [value, modifier, keyValue, architectureState],
    output: result,
    registersRead: [valueRegister, modifierRegister, keyId, PAUTH_STATE_ID].filter((id) => id !== 'xzr'),
    metadata: {
      transform: 'generic-code',
      keyIdentity: keyId,
      modifier: { kind: 'register', registerId: modifierRegister },
      architectureStateInput: PAUTH_STATE_ID,
      cryptographicAlgorithm: 'not-modelled',
    },
  }));
  writeRegister(operations, destination, result, { transform: 'generic-code', keyIdentity: keyId });

  return baseBundle(decoded, context, instructionId, operations, { kind: 'fallthrough' }, 'exact-with-intrinsic', {
    metadata: {
      transform: 'generic-code',
      destinationRegister: destination,
      keyIdentity: keyId,
      modifier: { kind: 'register', registerId: modifierRegister },
      architectureStateInput: PAUTH_STATE_ID,
    },
  });
}

function authenticateControlTarget(decoded, context, instructionId, descriptor, controlKind) {
  const operands = operandList(decoded);
  const isReturn = controlKind === 'return';
  const hasZeroModifier = descriptor.modifier === 'zero';
  const expectedOperandCount = isReturn ? 0 : hasZeroModifier ? 1 : 2;
  if (operands.length !== expectedOperandCount) {
    return partialMissing(decoded, context, instructionId, 'authenticated control operand shape is invalid', { control: true, fault: true });
  }

  const targetRegister = isReturn ? 'x30' : authenticatedControlTargetRegisterId(operands[0]);
  if (!targetRegister) {
    return partialMissing(decoded, context, instructionId, 'authenticated control target operand shape is invalid', { control: true, fault: true });
  }
  if (!isReturn && !hasZeroModifier && !authenticatedControlModifierRegisterId(operands[1])) {
    return partialMissing(decoded, context, instructionId, 'authenticated control modifier operand shape is invalid', { control: true, fault: true });
  }

  const modifierIndex = isReturn ? 0 : 1;
  const effectiveDescriptor = isReturn ? { ...descriptor, modifier: 'sp' } : descriptor;
  const operations = [];
  const target = readRegister(operations, targetRegister, `${instructionId}.target`, POINTER_BITS, {
    stateKind: 'authenticated-control-target',
  });
  const modifier = modifierInput(operations, effectiveDescriptor, operands, modifierIndex, instructionId);
  if (!modifier) {
    return partialMissing(decoded, context, instructionId, 'authenticated control modifier register is unavailable', { control: true, fault: true });
  }
  const secondModifier = pauthLrSecondModifierInput(operations, effectiveDescriptor, instructionId);

  const { keyId, keyValue, architectureState } = readPAuthState(operations, descriptor.key, instructionId);
  const authenticatedTarget = tmp(`${instructionId}.authenticated-target`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId: 'arm64e.pointer.authenticate',
    inputs: [target, modifier.value, ...(secondModifier ? [secondModifier.value] : []), keyValue, architectureState],
    output: authenticatedTarget,
    registersRead: [
      targetRegister,
      ...(modifier.metadata.registerId ? [modifier.metadata.registerId] : []),
      ...(secondModifier ? [secondModifier.registerId] : []),
      keyId,
      PAUTH_STATE_ID,
    ].filter((id) => id !== 'xzr'),
    metadata: {
      transform: 'authenticate',
      use: 'control-target',
      keyIdentity: keyId,
      modifier: modifier.metadata,
      ...(secondModifier ? { pauthLrSecondModifier: secondModifier.metadata } : {}),
      targetRegister,
      architectureStateInput: PAUTH_STATE_ID,
      cryptographicAlgorithm: 'not-modelled',
    },
  }));

  let completeness = 'exact-with-intrinsic';
  let unknownEffects;
  if (controlKind === 'call') {
    const address = addressOf(decoded, context);
    if (address == null) {
      const reason = 'authenticated call return address is unavailable';
      operations.push(createMachineOperation({ kind: 'unknown', reason, categories: ['registers'] }));
      completeness = 'partial';
      unknownEffects = { categories: ['registers'], reason, detail: { registerId: 'x30' } };
    } else {
      writeRegister(operations, 'x30', createBitVectorValue(POINTER_BITS, BigInt.asUintN(POINTER_BITS, address + 4n)), {
        stateKind: 'link-register',
        source: 'next-instruction-address',
      });
    }
  }

  return baseBundle(decoded, context, instructionId, operations, {
    kind: controlKind,
    target: authenticatedTarget,
  }, completeness, {
    possibleFaults: [
      authFault(mnemonicOf(decoded), keyId, 'control-target'),
      authenticatedTargetAlignmentFault(),
    ],
    unknownEffects,
    metadata: {
      transform: 'authenticate',
      authenticatedControlTransfer: true,
      indirect: true,
      controlKind,
      targetRegister,
      keyIdentity: keyId,
      modifier: modifier.metadata,
      ...(secondModifier ? { pauthLrSecondModifier: secondModifier.metadata } : {}),
      architectureStateInput: PAUTH_STATE_ID,
    },
  });
}

function authenticateExceptionReturn(decoded, context, instructionId, descriptor) {
  const operands = operandList(decoded);
  if (operands.length !== 0) {
    return partialMissing(decoded, context, instructionId, 'authenticated exception-return operand shape is invalid', { control: true, fault: true });
  }

  const operations = [];
  const modifier = modifierInput(operations, { ...descriptor, modifier: 'sp' }, operands, 0, instructionId);
  if (!modifier) {
    return partialMissing(decoded, context, instructionId, 'authenticated exception-return SP modifier is unavailable', { control: true, fault: true });
  }
  const { keyId } = readPAuthState(operations, descriptor.key, instructionId);
  const reason = 'authenticated exception-return environment restore is not fully represented';
  const categories = ['control', 'registers', 'memory', 'faults', 'other'];
  operations.push(createMachineOperation({
    kind: 'unknown',
    reason,
    categories,
  }));
  const controlEffect = {
    kind: 'indirect',
    target: { kind: 'exception-return-address' },
    reason: 'authenticated-exception-return',
  };
  return baseBundle(decoded, context, instructionId, operations, controlEffect, 'partial', {
    possibleFaults: [
      authFault(mnemonicOf(decoded), keyId, 'control-target'),
      authenticatedTargetAlignmentFault(),
      { kind: 'illegal-exception-return', condition: { kind: 'architectural-exception-return-check' } },
    ],
    unknownEffects: {
      categories,
      reason,
      detail: {
        keyIdentity: keyId,
        modifier: 'sp',
        targetSource: 'exception-return-address',
        environmentRestore: true,
      },
    },
    metadata: {
      transform: 'authenticate',
      authenticatedExceptionReturn: true,
      exceptionReturn: true,
      keyIdentity: keyId,
      modifier: modifier.metadata,
      architectureStateInput: PAUTH_STATE_ID,
      environmentBoundary: true,
      environmentFootprintComplete: false,
    },
  });
}


function enhancedReturnAddressSign(decoded, context, instructionId, descriptor) {
  const operands = operandList(decoded);
  if (operands.length !== 0) {
    return partialMissing(decoded, context, instructionId, 'enhanced return-address sign operand shape is invalid');
  }
  const operations = [];
  const pointer = readRegister(operations, 'x30', `${instructionId}.pointer`, POINTER_BITS, {
    stateKind:'pointer-authentication-pointer',
  });
  const modifier = readRegister(operations, 'sp', `${instructionId}.modifier`, POINTER_BITS, {
    implicit:true, stateKind:'pointer-authentication-modifier',
  });
  const secondModifier = readRegister(operations, 'pc', `${instructionId}.second-modifier`, POINTER_BITS, {
    implicit:true, stateKind:'pointer-authentication-program-counter-second-modifier',
  });
  const { keyId, keyValue, architectureState } = readPAuthState(operations, descriptor.key, instructionId);
  const result = tmp(`${instructionId}.sign.result`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId:'arm64e.pointer.sign',
    inputs:[pointer, modifier, secondModifier, keyValue, architectureState],
    output:result,
    registersRead:['x30', 'sp', 'pc', keyId, PAUTH_STATE_ID],
    metadata:{
      transform:'sign', use:'return-address', keyIdentity:keyId,
      modifier:{ kind:'register', registerId:'sp' },
      pauthLrSecondModifier:{ kind:'program-counter', registerId:'pc', unconditional:true },
      architectureStateInput:PAUTH_STATE_ID,
      requiredFeature:'FEAT_PAuth_LR',
      implicitBti:true,
      cryptographicAlgorithm:'not-modelled',
    },
  }));
  writeRegister(operations, 'x30', result, { transform:'sign', keyIdentity:keyId });
  return baseBundle(decoded, context, instructionId, operations, { kind:'fallthrough' }, 'exact-with-intrinsic', {
    metadata:{
      transform:'sign', destinationRegister:'x30', keyIdentity:keyId,
      modifier:{ kind:'register', registerId:'sp' },
      pauthLrSecondModifier:{ kind:'program-counter', registerId:'pc', unconditional:true },
      architectureStateInput:PAUTH_STATE_ID,
      requiredFeature:'FEAT_PAuth_LR',
      implicitBti:true,
    },
  });
}

function immediatePauthLrOffset(decoded, context = {}) {
  const explicit = decoded?.pauthLrPcOffsetBytes;
  if (explicit != null) {
    try {
      const value = BigInt(explicit);
      if (value >= 0n && value <= 262140n && (value & 3n) === 0n) return value;
    } catch { /* fall through to operand-derived target */ }
  }
  const address = addressOf(decoded, context);
  const operands = operandList(decoded);
  if (address == null || operands.length !== 1) return null;
  const rawOperand = operands[0];
  let target = null;
  if (typeof rawOperand === 'string') {
    const text = rawOperand.trim().replace(/^#/, '');
    if (/^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text)) {
      try { target = BigInt(text); } catch { return null; }
    }
  } else if (rawOperand && typeof rawOperand === 'object') {
    const rawVal = rawOperand.value ?? rawOperand.immediate ?? rawOperand.target ?? rawOperand.address;
    if (typeof rawVal === 'bigint') target = rawVal;
    else if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) target = BigInt(rawVal);
    else if (typeof rawVal === 'string') {
      const text = rawVal.trim().replace(/^#/, '');
      if (/^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text)) {
        try { target = BigInt(text); } catch { return null; }
      }
    }
  }
  if (target == null) return null;
  const offset = address - target;
  return offset >= 0n && offset <= 262140n && (offset & 3n) === 0n ? offset : null;
}

function enhancedAuthenticatedReturn(decoded, context, instructionId, descriptor, variant) {
  const operands = operandList(decoded);
  const operations = [];
  const target = readRegister(operations, 'x30', `${instructionId}.target`, POINTER_BITS, {
    stateKind:'authenticated-control-target',
  });
  const modifier = readRegister(operations, 'sp', `${instructionId}.modifier`, POINTER_BITS, {
    implicit:true, stateKind:'pointer-authentication-modifier',
  });

  let secondModifier;
  let secondModifierMetadata;
  let secondModifierRegister = null;
  if (variant === 'immediate') {
    if (operands.length !== 1) {
      return partialMissing(decoded, context, instructionId, 'enhanced authenticated return immediate operand shape is invalid', { control:true, fault:true });
    }
    const address = addressOf(decoded, context);
    const offset = immediatePauthLrOffset(decoded, context);
    if (address == null || offset == null) {
      return partialMissing(decoded, context, instructionId, 'enhanced authenticated return PC-relative modifier is unavailable', { control:true, fault:true });
    }
    const pc = readRegister(operations, 'pc', `${instructionId}.pc`, POINTER_BITS, {
      implicit:true, stateKind:'program-counter',
    });
    const offsetValue = createBitVectorValue(POINTER_BITS, offset);
    secondModifier = tmp(`${instructionId}.second-modifier`, POINTER_BITS);
    operations.push(intrinsicOperation({
      intrinsicId:'arm64.address.pc-minus-offset',
      inputs:[pc, offsetValue],
      output:secondModifier,
      registersRead:['pc'],
      metadata:{ operation:'subtract', encodedOffsetBytes:offset.toString(), requiredFeature:'FEAT_PAuth_LR' },
    }));
    secondModifierRegister = 'pc';
    secondModifierMetadata = { kind:'pc-minus-offset', registerId:'pc', encodedOffsetBytes:offset.toString() };
  } else {
    if (operands.length !== 1) {
      return partialMissing(decoded, context, instructionId, 'enhanced authenticated return register operand shape is invalid', { control:true, fault:true });
    }
    const registerId = authenticatedEnhancedReturnModifierRegisterId(operands[0]);
    if (!registerId) {
      return partialMissing(decoded, context, instructionId, 'enhanced authenticated return second-modifier register is invalid', { control:true, fault:true });
    }
    secondModifier = readRegister(operations, registerId, `${instructionId}.second-modifier`, POINTER_BITS, {
      stateKind:'pointer-authentication-second-modifier',
    });
    secondModifierRegister = registerId;
    secondModifierMetadata = { kind:'register', registerId };
  }

  const { keyId, keyValue, architectureState } = readPAuthState(operations, descriptor.key, instructionId);
  const authenticatedTarget = tmp(`${instructionId}.authenticated-target`, POINTER_BITS);
  operations.push(intrinsicOperation({
    intrinsicId:'arm64e.pointer.authenticate',
    inputs:[target, modifier, secondModifier, keyValue, architectureState],
    output:authenticatedTarget,
    registersRead:['x30', 'sp', secondModifierRegister, keyId, PAUTH_STATE_ID].filter((id) => Boolean(id) && id !== 'xzr'),
    metadata:{
      transform:'authenticate', use:'control-target', keyIdentity:keyId,
      modifier:{ kind:'register', registerId:'sp' },
      pauthLrSecondModifier:secondModifierMetadata,
      targetRegister:'x30', architectureStateInput:PAUTH_STATE_ID,
      requiredFeature:'FEAT_PAuth_LR', authThenBranch:true,
      cryptographicAlgorithm:'not-modelled',
    },
  }));

  return baseBundle(decoded, context, instructionId, operations, {
    kind:'return', target:authenticatedTarget,
  }, 'exact-with-intrinsic', {
    possibleFaults:[
      authFault(mnemonicOf(decoded), keyId, 'control-target'),
      authenticatedTargetAlignmentFault(),
    ],
    metadata:{
      transform:'authenticate', authenticatedControlTransfer:true, indirect:true, controlKind:'return',
      targetRegister:'x30', keyIdentity:keyId,
      modifier:{ kind:'register', registerId:'sp' },
      pauthLrSecondModifier:secondModifierMetadata,
      architectureStateInput:PAUTH_STATE_ID,
      requiredFeature:'FEAT_PAuth_LR', authThenBranch:true,
    },
  });
}

export function isArm64ePointerAuthenticationInstruction(decoded) {
  const mnemonic = mnemonicOf(decoded);
  return mnemonic === 'pacga'
    || Object.hasOwn(SIGN, mnemonic)
    || Object.hasOwn(AUTH, mnemonic)
    || Object.hasOwn(STRIP, mnemonic)
    || Object.hasOwn(AUTH_BRANCH, mnemonic)
    || Object.hasOwn(AUTH_CALL, mnemonic)
    || Object.hasOwn(AUTH_RETURN, mnemonic)
    || Object.hasOwn(AUTH_EXCEPTION_RETURN, mnemonic)
    || Object.hasOwn(ENHANCED_SIGN, mnemonic)
    || Object.hasOwn(ENHANCED_RETURN_IMMEDIATE, mnemonic)
    || Object.hasOwn(ENHANCED_RETURN_REGISTER, mnemonic);
}

export function arm64ePointerAuthenticationMnemonics() {
  return ARM64E_POINTER_AUTHENTICATION_MNEMONICS;
}

export function arm64eMachineEffectFamilies() {
  return Object.freeze(['pointer-authentication']);
}

export function liftArm64eEffects(decoded, context = {}) {
  const mnemonic = mnemonicOf(decoded);
  if (isArm64eAuthenticatedLoadInstruction(decoded)) return liftArm64eAuthenticatedLoadEffects(decoded, context);
  if (!isArm64ePointerAuthenticationInstruction(decoded)) return null;
  const instructionId = arm64eEffectInstructionId(decoded, context);

  if (Object.hasOwn(SIGN, mnemonic)) return transformPointer(decoded, context, instructionId, SIGN[mnemonic], 'sign');
  if (Object.hasOwn(AUTH, mnemonic)) return transformPointer(decoded, context, instructionId, AUTH[mnemonic], 'authenticate');
  if (Object.hasOwn(STRIP, mnemonic)) return stripPointer(decoded, context, instructionId, STRIP[mnemonic]);
  if (mnemonic === 'pacga') return genericCode(decoded, context, instructionId);
  if (Object.hasOwn(AUTH_BRANCH, mnemonic)) return authenticateControlTarget(decoded, context, instructionId, AUTH_BRANCH[mnemonic], 'branch');
  if (Object.hasOwn(AUTH_CALL, mnemonic)) return authenticateControlTarget(decoded, context, instructionId, AUTH_CALL[mnemonic], 'call');
  if (Object.hasOwn(AUTH_RETURN, mnemonic)) return authenticateControlTarget(decoded, context, instructionId, AUTH_RETURN[mnemonic], 'return');
  if (Object.hasOwn(AUTH_EXCEPTION_RETURN, mnemonic)) return authenticateExceptionReturn(decoded, context, instructionId, AUTH_EXCEPTION_RETURN[mnemonic]);
  if (Object.hasOwn(ENHANCED_SIGN, mnemonic)) return enhancedReturnAddressSign(decoded, context, instructionId, ENHANCED_SIGN[mnemonic]);
  if (Object.hasOwn(ENHANCED_RETURN_IMMEDIATE, mnemonic)) return enhancedAuthenticatedReturn(decoded, context, instructionId, ENHANCED_RETURN_IMMEDIATE[mnemonic], 'immediate');
  if (Object.hasOwn(ENHANCED_RETURN_REGISTER, mnemonic)) return enhancedAuthenticatedReturn(decoded, context, instructionId, ENHANCED_RETURN_REGISTER[mnemonic], 'register');
  return null;
}

export function extendArm64WithArm64eEffects(baseLiftExact) {
  if (baseLiftExact != null && typeof baseLiftExact !== 'function') {
    throw new TypeError('arm64e-base-lifter-must-be-function');
  }
  return function liftArm64eExtension(decoded, context = {}) {
    const refined = liftArm64eEffects(decoded, context);
    if (refined != null) return refined;
    return baseLiftExact ? baseLiftExact(decoded, context) : null;
  };
}

export function createArm64eEffectsExtension(baseLiftExact = null) {
  return Object.freeze({
    architectureId: 'arm64e',
    semanticVersion: ARM64E_EFFECTS_SEMANTIC_VERSION,
    canHandle: (decoded) => isArm64ePointerAuthenticationInstruction(decoded) || isArm64eAuthenticatedLoadInstruction(decoded),
    liftExact: extendArm64WithArm64eEffects(baseLiftExact),
  });
}