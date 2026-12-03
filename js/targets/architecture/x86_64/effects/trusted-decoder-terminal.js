import {
  createIntrinsicEffectSummary,
  createMachineEffectBundle,
  createMachineOperation,
} from '../../../../semantics/effects/index.js';
import {
  isX87RflagsInstruction,
  X87_FAMILIES,
} from './extended-state-helpers.js';
import { x86RegisterDescriptor } from '../registers.js';

const CAPSTONE_ABI = 'capstone-5-wasm32-x86-detail/v1';
const DECODER_SEMANTIC = 'capstone-5-x86-structured-v2';

const FLAG_BITS = Object.freeze([
  ['AF', 0n, 14n, 26n, 55n, 44n, 50n],
  ['CF', 1n, 16n, 22n, 30n, 45n, 37n],
  ['SF', 2n, 12n, 25n, 53n, 41n, 34n],
  ['ZF', 3n, 13n, 51n, 54n, 42n, 35n],
  ['PF', 4n, 15n, 29n, 56n, 43n, 36n],
  ['OF', 5n, 11n, 21n, 52n, 40n, 33n],
  ['TF', 6n, 17n, 27n, null, null, 49n],
  ['IF', 7n, 18n, 24n, 32n, null, 48n],
  ['DF', 8n, 19n, 23n, 31n, null, 39n],
  ['NT', 9n, 20n, 28n, null, null, 38n],
  ['RF', 10n, null, 46n, null, null, 47n],
  ['AC', null, null, 58n, null, null, null],
]);

const FPU_FLAG_BITS = Object.freeze([
  ['C0', 0n, 4n, 8n, 12n, 16n],
  ['C1', 1n, 5n, 9n, 13n, 17n],
  ['C2', 2n, 6n, 10n, 14n, 18n],
  ['C3', 3n, 7n, 11n, 15n, 19n],
]);

const NONDETERMINISTIC = new Set([
  'rdrand', 'rdseed', 'rdtsc', 'rdtscp', 'rdpmc',
  'xstore', 'xcryptcbc', 'xcryptcfb', 'xcryptctr', 'xcryptecb', 'xcryptofb',
]);

const IO_READ = /^(?:in|ins|insb|insd|insw)$/;
const IO_WRITE = /^(?:out|outs|outsb|outsd|outsw)$/;
const STACK_READ = new Map([['popf',16],['popfq',64]]);
const STACK_WRITE = new Map([['pushf',16],['pushfq',64]]);
const BIT_STRING = new Set(['bt','btc','btr','bts']);

// Instructions whose implicit architectural side effects (implicit memory
// reads/writes, mask updates, MXCSR/x87/system state, or known Capstone flag
// omissions) cannot be proven complete from generic decoder metadata alone.
const UNPROVEN_IMPLICIT_SIDE_EFFECT_FAMILIES = new Set([
  'int', 'into', 'int1', 'int3', 'iret', 'iretd', 'iretq',
  'leave', 'enter',
  'maskmovdqu', 'vmaskmovdqu', 'maskmovq',
  'xlat', 'xlatb',
  'lzcnt', 'tzcnt',
  'ldmxcsr', 'stmxcsr', 'vldmxcsr', 'vstmxcsr',
  'fxsave', 'fxsave64', 'fxrstor', 'fxrstor64',
  'xsave', 'xsave64', 'xsavec', 'xsavec64', 'xsaveopt', 'xsaveopt64',
  'xsaves', 'xsaves64', 'xrstor', 'xrstor64', 'xrstors', 'xrstors64',
  'saveprevssp', 'rstorssp', 'setssbsy', 'clrssbsy', 'incsspd', 'incsspq', 'rdsspd', 'rdsspq',
  'wrssd', 'wrssq', 'wrussd', 'wrussq',
  'enqcmd', 'enqcmds', 'movdir64b',
]);

const UNPROVEN_IMPLICIT_FAMILY_PATTERN = /^(?:v?p?(?:gather|scatter)|v?maskmov|xsave|xrstor|fxsave|fxrstor)/;

// Instructions that genuinely perform no architectural register, flag, or
// memory writes (pure hints, no-ops, and ordering fences).
const GENUINE_NO_WRITE_FAMILIES = new Set([
  'nop', 'fnop', 'pause', 'lfence', 'mfence', 'sfence',
  'prefetch', 'prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2', 'prefetchw', 'prefetchwt1',
  'cldemote',
]);

function isX87ByIdentity(instruction, family) {
  const normalizedFamily = String(
    family || instruction?.instructionFamily || instruction?.opcodeName || instruction?.mnemonic || '',
  ).toLowerCase();
  if (X87_FAMILIES.has(normalizedFamily)) return true;
  const groups = instruction?.detail?.groups;
  return Array.isArray(groups)
    && groups.some((group) => String(group?.name || '').toLowerCase() === 'fpu');
}

function flagDomain(instruction, family) {
  const isX87 = isX87ByIdentity(instruction, family);
  const usesRflags = isX87RflagsInstruction(instruction, family);
  const writesComparisonRflags = isX87 && usesRflags && !family.startsWith('fcmov');
  const expected = isX87 && !usesRflags ? 'fpu-flags' : 'eflags';
  return Object.freeze({
    isX87,
    usesRflags,
    writesComparisonRflags,
    usesFpuFlags:expected === 'fpu-flags',
    valid:instruction?.detail?.flagsKind === expected,
  });
}

function bit(mask, position) {
  return position != null && (mask & (1n << position)) !== 0n;
}

function trusted(instruction) {
  return instruction?.detailAvailable === true
    && instruction?.detailStatus === 'complete'
    && instruction?.decoderSemanticVersion === DECODER_SEMANTIC
    && instruction?.detail?.abiContractVersion === CAPSTONE_ABI
    && Array.isArray(instruction?.detail?.operands)
    && instruction?.rawBytes instanceof Uint8Array
    && instruction.rawBytes.length === instruction.length;
}

function registerName(register) {
  if (typeof register === 'string') {
    const raw = register.trim().toLowerCase();
    if (!raw) return '';
    const desc = x86RegisterDescriptor(raw);
    return desc?.physicalId ? String(desc.physicalId).toLowerCase() : raw;
  }
  const raw = String(register?.physicalId || register?.id || '').trim().toLowerCase();
  if (!raw) return '';
  const desc = x86RegisterDescriptor(raw);
  return desc?.physicalId ? String(desc.physicalId).toLowerCase() : raw;
}

function decoderRegisterSets(instruction) {
  const detail = instruction.detail || {};
  const reads = new Set((detail.registersRead || detail.implicitReads || []).map(registerName).filter(Boolean));
  const writes = new Set((detail.registersWritten || detail.implicitWrites || []).map(registerName).filter(Boolean));

  // Operand access fills explicit register surfaces AND memory effective-address
  // dependencies (base, index, segment) which Capstone does not list in implicitReads.
  for (const operand of detail.operands || []) {
    if (operand?.type === 'register') {
      const name = registerName(operand.register);
      if (!name) continue;
      if (operand.access === 'read' || operand.access === 'read-write') reads.add(name);
      if (operand.access === 'write' || operand.access === 'read-write') writes.add(name);
    } else if (operand?.type === 'memory') {
      const memory = operand.memory || {};
      const base = registerName(memory.base);
      const index = registerName(memory.index);
      const segment = registerName(memory.segment);
      if (base) reads.add(base);
      if (index) reads.add(index);
      if (segment) reads.add(segment);
    }
  }
  return { reads, writes };
}

function parseEflagsWord(value) {
  if (value == null) return 0n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(trimmed)) {
      try { return BigInt(trimmed); } catch { return null; }
    }
  }
  return null;
}

function flagSets(instruction, domain) {
  const reads = new Set();
  const writes = new Set();
  const raw = parseEflagsWord(instruction?.detail?.eflags);
  if (raw == null) return null;
  let nondeterministic = false;

  if (domain.writesComparisonRflags) {
    for (const name of ['CF', 'PF', 'ZF', 'OF', 'SF', 'AF']) writes.add(`RFLAGS.${name}`);
    return { reads, writes, nondeterministic };
  }

  if (domain.usesFpuFlags) {
    for (const [name, modify, reset, set, undef, test] of FPU_FLAG_BITS) {
      if (bit(raw, test)) reads.add(`FPSW.${name}`);
      if (bit(raw, modify) || bit(raw, reset) || bit(raw, set) || bit(raw, undef)) writes.add(`FPSW.${name}`);
      if (bit(raw, undef)) nondeterministic = true;
    }
    return { reads, writes, nondeterministic };
  }

  for (const [name, modify, prior, reset, set, undef, test] of FLAG_BITS) {
    if (bit(raw, prior) || bit(raw, test)) reads.add(`RFLAGS.${name}`);
    if (bit(raw, modify) || bit(raw, reset) || bit(raw, set) || bit(raw, undef)) writes.add(`RFLAGS.${name}`);
    if (bit(raw, undef)) nondeterministic = true;
  }
  return { reads, writes, nondeterministic };
}

function addressExpression(operand, instruction) {
  const memory = operand?.memory || {};
  return Object.freeze({
    kind:'x86-decoder-effective-address',
    base:registerName(memory.base) || null,
    index:registerName(memory.index) || null,
    scale:Number(memory.scale || 1),
    displacement:String(memory.displacement ?? 0n),
    segment:String(memory.segment || '').toLowerCase() || null,
    addressSizeBits:Number(memory.addressSizeBits || instruction?.detail?.addressSizeBits || 64),
  });
}

function memoryAccess(operand, instruction, space = 'memory', addressExpr = null) {
  return Object.freeze({
    space,
    addressExpr:addressExpr || addressExpression(operand, instruction),
    widthBits:Number(operand?.widthBits || 8),
    endian:'little',
  });
}

function specialBitStringAccess(instruction, operand, family) {
  const bitOperand = instruction.detail.operands?.[1];
  return Object.freeze({
    space:'memory',
    addressExpr:Object.freeze({
      kind:'x86-bit-string-effective-address',
      baseAddress:addressExpression(operand, instruction),
      bitIndexOperand:bitOperand?.type === 'register'
        ? Object.freeze({ kind:'register', register:registerName(bitOperand.register) })
        : bitOperand?.type === 'immediate'
          ? Object.freeze({ kind:'immediate', value:String(bitOperand.value) })
          : Object.freeze({ kind:'decoder-operand', index:1 }),
      operation:family,
    }),
    widthBits:Number(operand?.widthBits || 16),
    endian:'little',
  });
}

function stackAccess(widthBits, direction) {
  return Object.freeze({
    space:'memory',
    addressExpr:Object.freeze({
      kind:'x86-stack-address',
      base:'rsp',
      displacementBytes:direction === 'write' ? -(widthBits / 8) : 0,
    }),
    widthBits,
    endian:'little',
  });
}

function ioAccess(instruction) {
  const family = String(instruction.instructionFamily || '').toLowerCase();
  if (!IO_READ.test(family) && !IO_WRITE.test(family)) return null;
  const operands = instruction.detail.operands || [];
  const immediate = operands.find((operand) => operand?.type === 'immediate');
  const dataOperand = IO_WRITE.test(family) ? operands[1] : operands[0];
  const widthBits = family.endsWith('b') ? 8 : family.endsWith('w') ? 16 : family.endsWith('d') ? 32 :
    Number(dataOperand?.widthBits || operands.find((operand) => operand?.widthBits)?.widthBits || 8);
  return Object.freeze({
    direction:IO_READ.test(family) ? 'read' : 'write',
    access:Object.freeze({
      space:'io',
      addressExpr:immediate
        ? Object.freeze({ kind:'x86-io-port-immediate', value:String(immediate.value) })
        : Object.freeze({ kind:'x86-io-port-register', register:'dx' }),
      widthBits,
      endian:'little',
    }),
  });
}

function memorySets(instruction, family) {
  const reads = [];
  const writes = [];
  for (const operand of instruction.detail.operands || []) {
    if (operand?.type !== 'memory') continue;
    if (family === 'nop') continue;
    let access;
    if (BIT_STRING.has(family)) access = specialBitStringAccess(instruction, operand, family);
    else if (family === 'cmpxchg16b') access = Object.freeze({ ...memoryAccess({ ...operand, widthBits:128 }, instruction), widthBits:128 });
    else access = memoryAccess(operand, instruction);
    if (operand.access === 'read' || operand.access === 'read-write') reads.push(access);
    if (operand.access === 'write' || operand.access === 'read-write') writes.push(access);
    if (operand.access === 'unknown') {
      if (family === 'cmpxchg16b' || BIT_STRING.has(family)) {
        reads.push(access);
        if (family !== 'bt') writes.push(access);
      } else {
        return null;
      }
    }
  }

  const stackRead = STACK_READ.get(family);
  const stackWrite = STACK_WRITE.get(family);
  if (stackRead) reads.push(stackAccess(stackRead, 'read'));
  if (stackWrite) writes.push(stackAccess(stackWrite, 'write'));

  const io = ioAccess(instruction);
  if (io?.direction === 'read') reads.push(io.access);
  if (io?.direction === 'write') writes.push(io.access);

  return { reads, writes };
}

function memorySummary(accesses) {
  if (accesses.length) return { scope:'accesses', accesses };
  return { scope:'none' };
}

function promotedControlEffect(partial, instruction, ownerId) {
  const current = partial?.controlEffect;
  if (current && current.kind !== 'unknown') return current;
  const groups = new Set((instruction.detail?.groups || []).map((group) => String(group?.name || '').toLowerCase()));
  // Control-flow and interrupt-return instructions require dedicated semantic
  // lifters; generic decoder metadata cannot prove their control/stack effects.
  if (groups.has('iret') || groups.has('call') || groups.has('ret') || groups.has('jump') || groups.has('int')) {
    return null;
  }
  if (ownerId === 'control') return null;
  return { kind:'fallthrough' };
}

function possibleFaults(partial, memory, family) {
  const faults = [...(partial?.possibleFaults || [])];
  if ((memory.reads.length || memory.writes.length) && !faults.some((fault) => fault?.kind === 'memory-access-fault')) {
    faults.push(Object.freeze({
      kind:'memory-access-fault',
      condition:Object.freeze({ kind:'x86-decoder-addressed-memory-fault', operation:family }),
      detail:Object.freeze({ causes:Object.freeze(['segment','non-canonical-address','page','protection','alignment-check']) }),
    }));
  }
  return faults;
}

/**
 * Decoder trust is strictly separate from semantic completeness.
 *
 * This helper NEVER promotes an instruction to exact-with-intrinsic merely
 * because Capstone decoded it or because it ran inside a revalidation worker.
 * Any instruction whose implicit memory, control, vector upper-lane, x87,
 * system, or flag side effects cannot be proven complete from decoder metadata
 * stays fail-closed `partial`, and `exactArchitecturalSummary` is never minted
 * without dedicated lifter proof.
 */
export function closeTrustedX86Partial(instruction, ownerId, partial, context = {}) {
  if (!partial || partial.completeness !== 'partial' || !trusted(instruction)) return partial;

  const family = String(instruction.instructionFamily || '').toLowerCase();
  if (!family) return partial;

  // System, control, x87, and VEX/EVEX instructions carry implicit architectural
  // state (privilege, shadow stacks, x87 TOP/tags, MAXVL upper-lane zeroing,
  // EVEX opmasks/fault suppression) that generic decoder metadata cannot prove.
  if (ownerId === 'control') return partial;
  if (isX87ByIdentity(instruction, family) && !(isX87RflagsInstruction(instruction, family) && !family.startsWith('fcmov'))) return partial;
  const vectorKind = String(instruction?.detail?.prefixes?.vector?.kind || '').toLowerCase();
  if (vectorKind === 'vex2' || vectorKind === 'vex3' || vectorKind === 'evex') return partial;
  if (UNPROVEN_IMPLICIT_SIDE_EFFECT_FAMILIES.has(family) || UNPROVEN_IMPLICIT_FAMILY_PATTERN.test(family)) {
    return partial;
  }

  // Any operand with unknown access direction prevents proving completeness.
  for (const operand of instruction.detail.operands || []) {
    if ((operand?.type === 'register' || operand?.type === 'memory') && operand.access === 'unknown') {
      return partial;
    }
  }

  const memory = memorySets(instruction, family);
  if (!memory) return partial;
  // Operandless system instructions carry unproven implicit memory/system state
  // (shadow stack, interrupt frames, enclave/VM state) and stay fail-closed partial.
  if (ownerId === 'system' && memory.reads.length === 0 && memory.writes.length === 0) return partial;

  const domain = flagDomain(instruction, family);
  if (!domain.valid) return partial;

  const controlEffect = promotedControlEffect(partial, instruction, ownerId);
  if (!controlEffect) return partial;
  if (controlEffect.kind === 'indirect' && controlEffect.target == null && !(Array.isArray(controlEffect.targets) && controlEffect.targets.length > 0)) {
    return partial;
  }

  const registers = decoderRegisterSets(instruction);
  const flags = flagSets(instruction, domain);
  if (!flags) return partial;
  for (const value of flags.reads) {
    if (domain.usesFpuFlags && value.startsWith('RFLAGS.')) return partial;
    if (!domain.usesFpuFlags && value.startsWith('FPSW.')) return partial;
  }
  for (const value of flags.writes) {
    if (domain.usesFpuFlags && value.startsWith('RFLAGS.')) return partial;
    if (!domain.usesFpuFlags && value.startsWith('FPSW.')) return partial;
  }

  // Non-NOP/non-hint/non-fence instructions with zero observable writes
  // indicate missing decoder metadata for an implicit side effect: stay partial.
  const hasAnyWrite = registers.writes.size > 0
    || flags.writes.size > 0
    || memory.writes.length > 0
    || controlEffect.kind !== 'fallthrough';
  if (!hasAnyWrite && !GENUINE_NO_WRITE_FAMILIES.has(family)) {
    return partial;
  }

  const determinism = NONDETERMINISTIC.has(family) || flags.nondeterministic ? 'nondeterministic' : 'input-dependent';
  const options = context.machineEffectsOptions ?? context.options ?? {};
  const summary = createIntrinsicEffectSummary({
    inputs:[],
    outputs:[],
    registersRead:[...registers.reads],
    registersWritten:[...registers.writes],
    ...(flags.reads.size ? { flagsRead:[...flags.reads] } : {}),
    ...(flags.writes.size ? { flagsWritten:[...flags.writes] } : {}),
    memoryRead:memorySummary(memory.reads),
    memoryWrite:memorySummary(memory.writes),
    controlEffects:controlEffect.kind === 'fallthrough' ? [] : [controlEffect],
    determinism,
    symbolicDetail:'summary-only',
  }, options);
  const operation = createMachineOperation({
    kind:'intrinsic',
    id:`${partial.instructionId}:trusted-decoder-terminal`,
    intrinsicId:`x86.decoder.${ownerId}.${family}`,
    effectSummary:summary,
    metadata:{
      summaryContractVersion:'x86-trusted-decoder-terminal/v2',
      decoderSemanticVersion:instruction.decoderSemanticVersion,
      decoderAbiContractVersion:instruction.detail.abiContractVersion,
      exactArchitecturalSummary:false,
      priorFailClosedReason:partial.unknownEffects?.reason || null,
      category:ownerId,
    },
  }, options);

  return createMachineEffectBundle({
    instructionId:partial.instructionId,
    architectureId:partial.architectureId,
    mode:partial.mode,
    operations:[operation],
    controlEffect,
    possibleFaults:possibleFaults(partial, memory, family),
    origin:partial.origin,
    completeness:'exact-with-intrinsic',
    metadata:{
      ...(partial.metadata || {}),
      category:ownerId,
      terminalizedBy:'trusted-capstone-structured-intrinsic',
      terminalSummaryContractVersion:'x86-trusted-decoder-terminal/v2',
      priorFailClosedReason:partial.unknownEffects?.reason || null,
    },
  }, options);
}
