// Exact-head CI retrigger marker; semantic no-op.
import { liftX86ControlEffects } from './control.js';
import { liftX86IntegerEffects, liftX86LeaEffects } from './integer.js';
import { liftX86ImplicitSignExtensionEffects } from './implicit-sign-extension.js';
import { liftX86BitManipulationEffects } from './bit-manipulation.js';
import { liftX86MemoryEffects } from './memory.js';
import { liftX86StringEffects } from './string.js';
import { liftX86AtomicEffects } from './atomic.js';
import { liftX86FloatingPointEffects } from './fp.js';
import { liftX86SimdEffects } from './simd.js';
import { liftX86SimdAndNotEffects } from './simd-and-not.js';
import { liftX86SystemEffects } from './system.js';
import { liftX86SystemRegisterMoveEffects } from './system-register-move.js';
import { dispatchX86TerminalResidualEffects } from './terminal-residual.js';
import {
  dispatchX86ExtendedStateEffects,
  liftX86ExtendedStateEffects,
  integrateX86ExtendedStateAliases,
} from './extended-state.js';
import { vectorPrefixOffset } from './extended-state-helpers.js';
import { canonicalX86ConditionCode } from './flags.js';
import { createX86EffectContext, normalizeX86Instruction, X86_64_MACHINE_EFFECTS_SEMANTIC_VERSION } from './common.js';

function liftX86IntegerFamily(instruction, context) {
  return liftX86ImplicitSignExtensionEffects(instruction, context)
    ?? liftX86IntegerEffects(instruction, context)
    ?? liftX86BitManipulationEffects(instruction, context);
}

function liftX86SimdFamily(instruction, context) {
  return liftX86SimdAndNotEffects(instruction, context) ?? liftX86SimdEffects(instruction, context);
}

function isCanonicalSetccFamily(family) {
  if (family === 'setcc') return true;
  if (!family.startsWith('set')) return false;
  return canonicalX86ConditionCode(family.slice(3)) != null;
}

const FAMILIES = Object.freeze([
  Object.freeze({ id:'control', lift:liftX86ControlEffects }),
  Object.freeze({ id:'memory', lift:liftX86MemoryEffects }),
  Object.freeze({ id:'lea', lift:liftX86LeaEffects }),
  Object.freeze({ id:'integer', lift:liftX86IntegerFamily }),
  Object.freeze({ id:'string', lift:liftX86StringEffects }),
  Object.freeze({ id:'atomic', lift:liftX86AtomicEffects }),
  Object.freeze({ id:'fp', lift:liftX86FloatingPointEffects }),
  Object.freeze({ id:'simd', lift:liftX86SimdFamily }),
  Object.freeze({ id:'system', lift:liftX86SystemEffects }),
]);

export { X86_64_MACHINE_EFFECTS_SEMANTIC_VERSION };

const EVEX_ONLY_REGISTER_ID_RE = /^(?:zmm(?:[0-9]|[12][0-9]|3[01])|(?:xmm|ymm)(?:1[6-9]|2[0-9]|3[01]))$/;

function isEvexOnlyRegister(register) {
  if (!register) return false;
  if (register.evexOnly === true) return true;
  const id = String(register.id || '').toLowerCase();
  if (id.length < 4) return false;
  const c0 = id.charCodeAt(0);
  if (c0 !== 122 && c0 !== 120 && c0 !== 121) return false; // 'z', 'x', 'y'
  return EVEX_ONLY_REGISTER_ID_RE.test(id);
}

function invalidNonEvexExtendedVector(instruction) {
  const evex = String(instruction?.detail?.prefixes?.vector?.kind || '').toLowerCase() === 'evex';
  if (evex) return false;
  const detail = instruction?.detail;
  const operands = detail?.operands;
  if (operands) {
    for (let i = 0; i < operands.length; i++) {
      const operand = operands[i];
      if (operand?.type === 'register' && isEvexOnlyRegister(operand.register)) return true;
    }
  }
  const implicitReads = detail?.implicitReads;
  if (implicitReads) {
    for (let i = 0; i < implicitReads.length; i++) {
      if (isEvexOnlyRegister(implicitReads[i])) return true;
    }
  }
  const implicitWrites = detail?.implicitWrites;
  if (implicitWrites) {
    for (let i = 0; i < implicitWrites.length; i++) {
      if (isEvexOnlyRegister(implicitWrites[i])) return true;
    }
  }
  return false;
}

function vectorPrefixRawMismatch(instruction) {
  const vector = instruction?.detail?.prefixes?.vector;
  if (vector == null) return false;
  const kind = String(vector.kind || '').toLowerCase();
  const bytes = vector.bytes instanceof Uint8Array ? vector.bytes : Uint8Array.from(vector.bytes || []);
  if (kind === 'vex2') {
    if (bytes.length !== 2 || bytes[0] !== 0xc5) return false;
  } else if (kind === 'vex3') {
    const map = bytes.length === 3 ? bytes[1] & 31 : null;
    if (bytes.length !== 3 || bytes[0] !== 0xc4 || map < 1 || map > 3) return false;
  } else if (kind === 'evex') {
    if (bytes.length !== 4 || bytes[0] !== 0x62) return false;
  } else return false;
  return vectorPrefixOffset(instruction, bytes) == null;
}

function rawVectorPrefixPartial(instruction, ownerId, result, context) {
  const vector = instruction.detail.prefixes.vector;
  const ctx = createX86EffectContext(instruction, context);
  return ctx.partial('x86-vector-prefix-raw-mismatch', ['registers','memory','flags','control','faults','other'], {
    controlEffect:result?.controlEffect ?? { kind:'unknown', reason:'x86-vector-prefix-raw-mismatch' },
    possibleFaults:result?.possibleFaults ?? [],
    metadata:{
      ownerId,
      encodingValidated:false,
      vectorPrefixKind:String(vector.kind || '').toLowerCase(),
      structuredVectorPrefixBytes:Object.freeze([...Uint8Array.from(vector.bytes || [])]),
      rawPrefixCoherence:'required-for-exact-semantics',
    },
  });
}

function terminalize(instruction, ownerId, result, context, _provenanceSource) {
  // Structured vector-prefix metadata is semantic authority for VEX/EVEX
  // register width, lane-zeroing, map and mandatory-prefix behavior. Exact
  // semantics are valid only when those bytes exist at the legal raw prefix
  // offset; otherwise a forged/stale structured record can change physical
  // vector state while disagreeing with the instruction bytes.
  if (vectorPrefixRawMismatch(instruction)) return rawVectorPrefixPartial(instruction, ownerId, result, context);

  // Decoder trust / worker revalidation provenance never alters semantic
  // completeness. Unproven partial bundles stay fail-closed partial on both
  // normal and worker paths, and extended-state MAXVL alias zeroing runs after
  // finalization so intrinsic and register-write outputs both stay coherent.
  return integrateX86ExtendedStateAliases(instruction, result, context);
}

function dispatchWithDecoderSource(decoded, context, provenanceSource) {
  const instruction = normalizeX86Instruction(decoded, context);
  if (!instruction.detailAvailable) return Object.freeze({ ownerId: 'fallback', result: null });
  if (invalidNonEvexExtendedVector(instruction)) throw new TypeError('x86-decoded-instruction-high-vector-register-requires-evex');

  // SETcc is a finite condition-code family, not an arbitrary `set*` prefix.
  // Route non-SETcc `set*` instructions through their architectural owner before
  // the broad integer-family compatibility matcher can claim them. Unknown
  // `set*` names fail closed instead of acquiring an exact integer summary.
  const instructionFamily = String(instruction.instructionFamily || '').toLowerCase();
  if (instructionFamily.startsWith('set') && !isCanonicalSetccFamily(instructionFamily)) {
    const systemSet = liftX86SystemEffects(instruction, context);
    if (systemSet != null) {
      return Object.freeze({ ownerId:'system', result:terminalize(instruction, 'system', systemSet, context, provenanceSource) });
    }
    return Object.freeze({ ownerId:'fallback', result:null });
  }

  // Capstone emits the architectural MOV family for 0F20/21/22/23. These
  // encodings must be claimed before the generic integer MOV owner or their
  // CR/DR physical state and privilege/debug effects would be lost.
  const systemRegisterMove = liftX86SystemRegisterMoveEffects(instruction, context);
  if (systemRegisterMove != null) {
    return Object.freeze({ ownerId:'system', result:terminalize(instruction, 'system', systemRegisterMove, context, provenanceSource) });
  }

  // The terminal long-64 residual lane owns families for which a concrete
  // architectural surface has been explicitly modeled.
  const terminalResidual = dispatchX86TerminalResidualEffects(instruction, context);
  if (terminalResidual != null && terminalResidual.result != null) {
    return Object.freeze({
      ownerId:terminalResidual.ownerId,
      result:terminalize(instruction, terminalResidual.ownerId, terminalResidual.result, context, provenanceSource),
    });
  }

  const extended = dispatchX86ExtendedStateEffects(instruction, context, provenanceSource);
  if (extended != null && extended.result != null) {
    return Object.freeze({
      ownerId: extended.ownerId,
      result: terminalize(instruction, extended.ownerId, extended.result, context, provenanceSource),
    });
  }
  for (const family of FAMILIES) {
    const result = family.lift(instruction, context);
    if (result != null) {
      return Object.freeze({
        ownerId: family.id,
        result: terminalize(instruction, family.id, result, context, provenanceSource),
      });
    }
  }
  return Object.freeze({ ownerId: 'fallback', result: null });
}

export function dispatchX86MachineEffects(decoded, context = {}) {
  return dispatchWithDecoderSource(decoded, context, decoded);
}

// Only canonical identity/origin/mode metadata is rebound. Semantic fields
// still come from the original row.
export function liftX86DecodedMachineEffects(decoded, context = {}) {
  const prepared = {
    ...decoded,
    instructionId:context.instructionId ?? decoded.instructionId,
    origin:context.origin ?? decoded.origin,
    mode:context.mode ?? decoded.mode,
  };
  return dispatchWithDecoderSource(prepared, context, decoded).result;
}

export function liftX86MachineEffects(decoded, context = {}) {
  const dispatch = dispatchX86MachineEffects(decoded, context);
  return dispatch.result;
}

export function x86MachineEffectFamilies() { return Object.freeze(FAMILIES.map(({ id }) => id)); }
