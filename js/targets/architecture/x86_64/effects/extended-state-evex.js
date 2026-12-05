import { createMemoryAccess } from '../../../../semantics/effects/index.js';
import { createX86EffectContext, x86MemoryFaults, x86RegisterOperand } from './common.js';
import {
  FP_EVEX_BASES, SIMD_EVEX_BASES, FP_EVEX_PP, SIMD_EVEX_PP, FP_MXCSR_BASES, FP_COMPARE_BASES, EVEX_MOVE_BASES,
  baseFamily, registerName, vectorIndex, isVectorOperand, isMaskOperand, evexInfo, memoryAddress,
  trustedCapstoneInstruction, physicalIds,
} from './extended-state-helpers.js';
import { X86_LONG64_EVEX_DENOMINATOR_FAMILY_SET } from './evex-denominator-families.js';

// Finite frozen long-64 EVEX identities proven against trusted structured Capstone detail.
// Synthetic/untrusted family spellings remain fail-closed via trustedCapstoneInstruction().
// Membership in the frozen decoder denominator itself is the single authority for owner
// retention (X86_LONG64_EVEX_DENOMINATOR_FAMILIES below); this narrower set is only the
// list of families whose generic operand-role semantics have been proven for exact lifts.
const FOUR_REG_GROUP_EVEX_FAMILIES = new Set([
  'v4fmaddps', 'v4fnmaddps', 'v4fmaddss', 'v4fnmaddss', 'vp4dpwssd', 'vp4dpwssds',
]);

const PROVEN_GENERIC_EVEX_FAMILIES = new Set([
  'v4fmaddps',
  'v4fmaddss',
  'v4fnmaddps',
  'v4fnmaddss',
  'valignd',
  'vblendmpd',
  'vblendmps',
  'vbroadcastf32x4',
  'vbroadcastf32x8',
  'vbroadcastf64x4',
  'vbroadcasti32x4',
  'vbroadcasti32x8',
  'vgatherpf0dpd',
  'vgatherpf0dps',
  'vgatherpf0qpd',
  'vgatherpf0qps',
  'vgatherpf1dpd',
  'vgatherpf1dps',
  'vgatherpf1qpd',
  'vgatherpf1qps',
  'vp4dpwssds',
  'vp4dpwssd',
  'vpblendmb',
  'vpblendmd',
  'vpblendmq',
  'vpblendmw',
  'vpshufbitqmb',
  'vptestmb',
  'vptestmd',
  'vptestmq',
  'vptestmw',
  'vptestnmb',
  'vptestnmd',
  'vptestnmq',
  'vptestnmw',
  'vscatterpf0dpd',
  'vscatterpf0dps',
  'vscatterpf0qpd',
  'vscatterpf0qps',
  'vscatterpf1dpd',
  'vscatterpf1dps',
  'vscatterpf1qpd',
  'vscatterpf1qps',
  'vxorps',
  'vaddps',
  'vpaddd',
  'vpcmpeqd',
  'vcomiss',
]);

export function classifyEvexCategory(name) {
  const lower = name.toLowerCase();
  const base = baseFamily(lower);
  if (SIMD_EVEX_BASES.has(base)) return 'simd';
  // VBLENDMPD/VBLENDMPS select elements under an opmask and perform no
  // floating-point arithmetic (Intel SDM: SIMD Floating-Point Exceptions:
  // None). Classifying them as fp minted architecturally nonexistent MXCSR
  // dependencies and #XM candidates.
  if (/^vblendmp[ds]$/.test(lower)) return 'simd';
  if (/^vp(?!er[\w]*p[sd])/.test(lower) || /^valign|^vbroadcast|^vextracti|^vinserti|^vshufi|^vcompress[bwdq]|^vexpand[bwdq]|^v(?:gather|scatter)pf/.test(lower) || /^k[a-z]/.test(lower)) {
    return 'simd';
  }
  return 'fp';
}

function inferredEvexAccess(operand, index, { compare, isPrefetch, isFourRegAccumulate, family, base, info }) {
  if (isPrefetch) return Object.freeze({ read: true, write: false, inferred: true });
  if (/^vu?comi/.test(family)) return Object.freeze({ read: true, write: false, inferred: true });
  if (index === 0 && (/2m$/.test(family) || /qmb$/.test(family) || /^vp(?:testn?m|cmp)/.test(family))) {
    return Object.freeze({ read: false, write: true, inferred: true });
  }
  if (isFourRegAccumulate && index === 0) {
    return Object.freeze({ read: true, write: true, inferred: true });
  }
  const access = String(operand?.access || 'unknown');
  if (access !== 'unknown') {
    const write = access === 'write' || access === 'read-write';
    const mergeRead = index === 0 && write && Boolean(info.maskRegister && !info.zeroing) && !compare;
    return Object.freeze({ read: access === 'read' || access === 'read-write' || mergeRead, write, inferred: false });
  }
  if (operand?.type === 'register') {
    if (compare && index > 0) return Object.freeze({ read: true, write: false, inferred: true });
    if (compare && index === 0) return Object.freeze({ read: false, write: true, inferred: true });
    if (isMaskOperand(operand) && index > 0) return Object.freeze({ read: true, write: false, inferred: true });
    if (index === 0) return Object.freeze({ read: Boolean(info.maskRegister && !info.zeroing), write: true, inferred: true });
    return Object.freeze({ read: true, write: false, inferred: true });
  }
  if (operand?.type === 'memory') {
    if (index === 0) return Object.freeze({ read: false, write: true, inferred: true });
    if (index > 0) return Object.freeze({ read: true, write: false, inferred: true });
  }
  return Object.freeze({ read: false, write: false, inferred: false });
}

function activeVectorWidth(operands) {
  const widths = operands.filter(isVectorOperand).map((operand) => Number(operand.widthBits || 0)).filter((width) => [128, 256, 512].includes(width));
  return widths.length ? Math.max(...widths) : null;
}

function maskedMemoryFaults(direction, widthBits, maskRegister) {
  return x86MemoryFaults(direction, widthBits).map((fault) => Object.freeze({
    ...fault,
    condition: maskRegister ? { kind: 'x86-evex-active-mask-memory-access', maskRegister, memoryFault: fault.condition } : fault.condition,
    detail: Object.freeze({ ...fault.detail, ...(maskRegister ? { faultSuppression: 'inactive-mask-elements-do-not-access-memory' } : {}) })
  }));
}

function evexMemoryAccess(ctx, operand) {
  const address = memoryAddress(ctx, operand);
  if (!address) return null;
  return Object.freeze({ access: createMemoryAccess({ space: address.space, addressExpr: address.expression, widthBits: Number(operand.widthBits), endian: 'little' }), address });
}

function evexRoundingMode(code) { return ['rn', 'rd', 'ru', 'rz'][code] ?? null; }

function evexVectorWrite(ctx, operand, value) {
  const index = vectorIndex(operand);
  const full = index == null ? null : x86RegisterOperand(`zmm${index}`);
  return full ? ctx.writeRegister(full, value) : false;
}

export function liftEvex(instruction, context, family, provenanceSource = instruction) {
  const info = evexInfo(instruction);
  if (!info || !family.startsWith('v')) return null;
  const category = classifyEvexCategory(family);
  const base = baseFamily(family);
  const isPrefetch = /gatherpf|scatterpf/.test(family);
  const isFourRegAccumulate = /^v(?:4fn?madd(?:ps|ss)|p4dpwssds?)$/.test(family);
  const compare = /^v(?:p?cmp|ptest|fpclass|u?comi)/.test(family);

  // A synthetic/unqualified `v*` spelling that is not in the frozen decoder
  // denominator is not evidence that this generic EVEX owner applies. Keep the
  // finite dedicated EVEX families available to their existing
  // provenance-negative tests, but require the Capstone identity proof before
  // claiming every broader family (for example `vpmulld`). Canonical decoder
  // rows carry that proof and remain owned.
  const knownDedicatedFamily = FP_EVEX_BASES.has(base) || SIMD_EVEX_BASES.has(base);
  const trusted = trustedCapstoneInstruction(instruction, family, provenanceSource);
  // Every valid family in the frozen decoder denominator keeps an explicit
  // canonical semantic owner even when the row lacks receiver authority
  // (#8874). Keep that owner visible as a fail-closed partial instead of
  // falling through to an unowned/null result that could hide the provenance
  // divergence. Denominator membership is derived from the frozen witness
  // inventory, not a hand-maintained allowlist, and grants no exactness.
  const denominatorMember = X86_LONG64_EVEX_DENOMINATOR_FAMILY_SET.has(family);
  if (!trusted && !knownDedicatedFamily && !denominatorMember) return null;

  if (!trusted) {
    const ctx = createX86EffectContext(instruction, context);
    return ctx.partial('x86-evex-trusted-decoder-provenance-required', ['registers', 'memory', 'other'], {
      metadata: {
        family: category,
        operation: family,
        evexPhysicalStateModeled: true,
        maskRegister: info.maskRegister,
        maskSemantics: info.maskRegister ? (info.zeroing ? 'zero' : 'merge') : 'none',
      },
    });
  }

  const ctx = createX86EffectContext(instruction, context);
  if (!PROVEN_GENERIC_EVEX_FAMILIES.has(family)) {
    return ctx.partial('x86-evex-family-requires-dedicated-semantics', ['memory', 'registers', 'flags', 'other'], {
      metadata:{ family:category, operation:family, exactArchitecturalSummary:false, requiresDedicatedOperandRoles:true },
    });
  }
  const operands = ctx.operands;
  const hasMemory = operands.some((operand) => operand?.type === 'memory');
  const activeWidth = activeVectorWidth(operands);
  const isFp = category === 'fp';
  const embeddedRoundingOrSae = isFp && info.broadcastOrRounding && !hasMemory;

  const inputs = [], registersRead = [], registerTargets = [], memoryReads = [], memoryWrites = [];
  let faults = [];

  for (let index = 0; index < operands.length; index += 1) {
    const operand = operands[index];
    const role = inferredEvexAccess(operand, index, { compare, isPrefetch, isFourRegAccumulate, family, base, info });
    if (operand?.type === 'register') {
      if (role.read) {
        const value = ctx.readRegister(operand);
        if (!value) return ctx.partial('x86-evex-register-read-unmodelled', ['registers'], { metadata: { family: category, operation: family, operandIndex: index } });
        inputs.push(value);
        registersRead.push(...physicalIds(operand.register));
        if (isFourRegAccumulate && index > 0 && isVectorOperand(operand)) {
          const baseIdx = vectorIndex(operand);
          const groupBase = baseIdx & ~3;
          const prefix = registerName(operand).replace(/\d+$/, '');
          for (let offset = 0; offset < 4; offset += 1) {
            const regIdx = groupBase + offset;
            if (regIdx === baseIdx) continue;
            const extraOp = x86RegisterOperand(`${prefix}${regIdx}`) || x86RegisterOperand(`zmm${regIdx}`);
            const extraVal = extraOp ? ctx.readRegister(extraOp) : null;
            if (!extraVal) return ctx.partial('x86-evex-register-read-unmodelled', ['registers'], { metadata: { family: category, operation: family, operandIndex: index } });
            inputs.push(extraVal);
            registersRead.push(...physicalIds(extraOp.register));
          }
        }
      }
      if (role.write) registerTargets.push({ operand, index });
    } else if (operand?.type === 'immediate') {
      inputs.push(ctx.constant(Number(operand.widthBits || operand.encodedWidthBits || 8), operand.value));
    } else if (operand?.type === 'memory') {
      const modeled = evexMemoryAccess(ctx, operand);
      if (!modeled) return ctx.partial('x86-evex-memory-address-unmodelled', ['memory', 'registers'], { metadata: { family: category, operation: family, operandIndex: index } });
      const width = Number(operand.widthBits || 0);
      if (!width) return ctx.partial('x86-evex-memory-width-unmodelled', ['memory'], { metadata: { family: category, operation: family, operandIndex: index } });
      if (role.read && !isPrefetch) { memoryReads.push(modeled.access); faults.push(...maskedMemoryFaults('read', width, info.maskRegister)); }
      if (role.write) { memoryWrites.push(modeled.access); faults.push(...maskedMemoryFaults('write', width, info.maskRegister)); }
      for (const register of [operand.memory?.base, operand.memory?.index]) registersRead.push(...physicalIds(register));
    }
  }

  for (const register of ctx.instruction.detail?.implicitReads || []) {
    const operand = x86RegisterOperand(register.id);
    if (!operand) continue;
    const value = ctx.readRegister(operand);
    if (!value) continue;
    inputs.push(value);
    registersRead.push(...physicalIds(register));
  }

  if (info.maskRegister && !registersRead.includes(info.maskRegister)) {
    const maskOperand = x86RegisterOperand(info.maskRegister);
    if (maskOperand) {
      const maskValue = ctx.readRegister(maskOperand);
      if (maskValue) {
        inputs.push(maskValue);
        registersRead.push(...physicalIds(maskOperand.register));
      }
    }
  }

  const outputKinds = [];
  if (isPrefetch) {
    // Prefetch instructions have no architectural register or memory outputs
  } else if (compare && registerTargets.length === 0) {
    outputKinds.push(...['CF', 'PF', 'ZF', 'OF', 'SF', 'AF'].map((flag) => ({ kind: 'flag', flag, width: 1 })));
  } else {
    for (const target of registerTargets) {
      const { operand } = target;
      if (isVectorOperand(operand)) outputKinds.push({ kind: 'vector', operand, width: 512 });
      else outputKinds.push({ kind: 'register', operand, width: Number(operand.widthBits || operand.register?.viewBits || 0) });
    }
    for (const register of ctx.instruction.detail?.implicitWrites || []) {
      const operand = x86RegisterOperand(register.id);
      if (operand) outputKinds.push({ kind: 'register', operand, width: Number(operand.widthBits || operand.register?.viewBits || 0), implicit: true });
    }
  }

  if (!isPrefetch && outputKinds.length === 0 && memoryWrites.length === 0) {
    return ctx.partial('x86-evex-output-shape-unmodelled', ['registers', 'memory', 'other'], { metadata: { family: category, operation: family } });
  }

  const usesMxcsr = isFp && !embeddedRoundingOrSae && !isPrefetch;
  if (embeddedRoundingOrSae) {
    const mxcsr = x86RegisterOperand('mxcsr');
    const current = mxcsr ? ctx.readRegister(mxcsr) : null;
    if (!current) return ctx.partial('x86-evex-mxcsr-state-unavailable', ['registers', 'other'], { metadata: { family: category, operation: family } });
    inputs.push(current);
    registersRead.push('mxcsr');
  }

  const memoryRead = memoryReads.length ? { scope: 'accesses', accesses: memoryReads, detail: { evex: true, maskRegister: info.maskRegister, broadcast: info.broadcastOrRounding && hasMemory, faultSuppression: info.maskRegister ? 'inactive-mask-elements' : 'none' } } : { scope: 'none' };
  const memoryWrite = memoryWrites.length ? { scope: 'accesses', accesses: memoryWrites, detail: { evex: true, maskRegister: info.maskRegister, faultSuppression: info.maskRegister ? 'inactive-mask-elements' : 'none' } } : { scope: 'none' };
  const registersWritten = [...new Set(outputKinds.flatMap((output) => output.kind === 'flag' ? [] : (isVectorOperand(output.operand) ? [`ymm${vectorIndex(output.operand)}`, `zmmh${vectorIndex(output.operand)}`] : physicalIds(output.operand.register))))].sort();

  const outputs = ctx.intrinsic(`x86.evex.${family}`, inputs, outputKinds.map((output) => output.width), {
    registersRead: [...new Set(registersRead)].sort(),
    registersWritten,
    memoryRead,
    memoryWrite,
    determinism: 'input-dependent',
    symbolicDetail: 'summary-only',
    metadata: {
      operation: family,
      category,
      evex: true,
      activeVectorWidthBits: activeWidth,
      maskRegister: info.maskRegister,
      maskSemantics: info.maskRegister ? (info.zeroing ? 'zero' : 'merge') : 'none',
      broadcast: info.broadcastOrRounding && hasMemory,
      embeddedRoundingOrSae,
      roundingMode: embeddedRoundingOrSae && compare ? null : (embeddedRoundingOrSae ? evexRoundingMode(info.lengthOrRoundingCode) : null),
      suppressAllExceptions: embeddedRoundingOrSae,
      opcodeMap: info.map,
      mandatoryPrefixCode: info.mandatoryPrefixCode,
      upperBitsAboveVl: 'zero-to-maxvl-512',
      exactArchitecturalSummary: true,
      ...(usesMxcsr ? { fpEnvironmentDependency: 'MXCSR' } : {})
    },
  });

  for (let i = 0; i < outputKinds.length; i += 1) {
    const target = outputKinds[i];
    const value = outputs[i];
    if (target.kind === 'flag') {
      ctx.writeFlag(target.flag, value, { operation: family, evex: true });
    } else if (target.kind === 'vector') {
      if (!evexVectorWrite(ctx, target.operand, value)) return ctx.partial('x86-evex-vector-write-failed', ['registers'], { metadata: { family: category, operation: family, operandIndex: target.operand.index } });
    } else if (!ctx.writeRegister(target.operand, value)) {
      return ctx.partial('x86-evex-register-write-failed', ['registers'], { metadata: { family: category, operation: family, operandIndex: target.operand.index } });
    }
  }

  if (usesMxcsr) faults.push(Object.freeze({ kind: 'x86-simd-floating-point-exception', condition: { kind: 'mxcsr-unmasked-floating-point-exception', operation: family, ...(info.maskRegister ? { maskRegister: info.maskRegister } : {}) }, detail: { exceptionClass: '#XM', environmentContract: 'x86-mxcsr/v1' } }));

  return ctx.finish({
    family: category,
    possibleFaults: faults,
    metadata: {
      operation: family,
      category,
      evexPhysicalStateModeled: true,
      maxVlBits: 512,
      activeVectorWidthBits: activeWidth,
      maskRegister: info.maskRegister,
      maskSemantics: info.maskRegister ? (info.zeroing ? 'zero' : 'merge') : 'none',
      broadcast: info.broadcastOrRounding && hasMemory,
      embeddedRoundingOrSae,
      roundingMode: embeddedRoundingOrSae && compare ? null : (embeddedRoundingOrSae ? evexRoundingMode(info.lengthOrRoundingCode) : null)
    }
  });
}
