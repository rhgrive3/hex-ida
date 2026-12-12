import {
  createIntrinsicEffectSummary,
  createMachineEffectBundle,
  createMachineOperation,
} from '../../../../semantics/effects/index.js';
import {
  isX87RflagsInstruction,
  X87_FAMILIES,
} from './extended-state-helpers.js';
import { hasReceiverRevalidatedX86Row } from '../runtime-provenance.js';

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
  return String(register?.physicalId || register?.id || '').trim().toLowerCase();
}

function decoderRegisterSets(instruction) {
  const detail = instruction.detail || {};
  const reads = new Set((detail.registersRead || detail.implicitReads || []).map(registerName).filter(Boolean));
  const writes = new Set((detail.registersWritten || detail.implicitWrites || []).map(registerName).filter(Boolean));

  // Older structured-v2 rows do not yet carry cs_regs_access output. Operand
  // access remains authoritative when present and fills the explicit surface.
  for (const operand of detail.operands || []) {
    // Memory operands consume their address registers even for a store.
    // Capstone's implicit register list is not sufficient evidence of those
    // dependencies. NOP's syntactic memory operand is not evaluated.
    if (operand?.type === 'memory' && instruction.instructionFamily !== 'nop') {
      for (const component of [operand.memory?.base, operand.memory?.index]) {
        const name = registerName(component);
        if (name) reads.add(name);
      }
      continue;
    }
    if (operand?.type !== 'register') continue;
    const name = registerName(operand.register);
    if (!name) continue;
    if (operand.access === 'read' || operand.access === 'read-write') reads.add(name);
    if (operand.access === 'write' || operand.access === 'read-write') writes.add(name);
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
    // FCOMI[P]/FUCOMI[P] write arithmetic flags. Capstone 5's single
    // union word is zero for some popping forms and contains FPU-mask bits
    // for others; interpreting it as EFLAGS invents prior-flag dependencies.
    // Comparison outputs ZF/PF/CF and clears OF/SF/AF. Do not infer a C1
    // reset from SDM 253666-088US pp. 3-366/367: the native oracle (including
    // FCOM controls) and independent QEMU hardware testing preserve C1.
    // https://www.mail-archive.com/qemu-devel@nongnu.org/msg1222232.html
    // This is a summary surface, not a numerical/fault-path evaluation.
    for (const name of ['cf', 'pf', 'zf', 'of', 'sf', 'af']) writes.add(`rflags.${name}`);
    return { reads, writes, nondeterministic };
  }

  if (domain.usesFpuFlags) {
    for (const [name, modify, reset, set, undef, test] of FPU_FLAG_BITS) {
      if (bit(raw, test)) reads.add(`fpsw.${name.toLowerCase()}`);
      if (bit(raw, modify) || bit(raw, reset) || bit(raw, set) || bit(raw, undef)) writes.add(`fpsw.${name.toLowerCase()}`);
      if (bit(raw, undef)) nondeterministic = true;
    }
    return { reads, writes, nondeterministic };
  }

  for (const [name, modify, prior, reset, set, undef, test] of FLAG_BITS) {
    if (bit(raw, prior) || bit(raw, test)) reads.add(`rflags.${name.toLowerCase()}`);
    if (bit(raw, modify) || bit(raw, reset) || bit(raw, set) || bit(raw, undef)) writes.add(`rflags.${name.toLowerCase()}`);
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

function memorySummary(accesses, { conservativeAll = false } = {}) {
  if (accesses.length) return { scope:'accesses', accesses };
  return conservativeAll
    ? { scope:'all', spaces:['memory'], detail:{ reason:'x86-trusted-receiver-implicit-memory-conservative' } }
    : { scope:'none' };
}

function hiddenState(ownerId, family, registersRead, registersWritten, instruction) {
  if (isX87ByIdentity(instruction, family)) {
    registersRead.add('x86.x87.environment');
    registersWritten.add('x86.x87.environment');
  }
  if (ownerId === 'system') {
    const state = `x86.system.${family}.architectural-state`;
    registersRead.add(state);
    registersWritten.add(state);
  }
}

function promotedControlEffect(partial, instruction, ownerId, receiverAuthorized) {
  const current = partial?.controlEffect;
  if (current && current.kind !== 'unknown') return current;
  const groups = new Set((instruction.detail?.groups || []).map((group) => String(group?.name || '').toLowerCase()));
  if (groups.has('call')) return { kind:'call', target:{ kind:'decoder-defined', family:instruction.instructionFamily } };
  if (groups.has('ret')) return { kind:'return', target:{ kind:'decoder-defined', family:instruction.instructionFamily } };
  if (groups.has('jump')) return { kind:'indirect', target:{ kind:'decoder-defined', family:instruction.instructionFamily } };
  if (groups.has('int')) return { kind:'trap', reason:`x86-${instruction.instructionFamily}-architectural-control-transfer` };
  // IRET/IRETD/IRETQ are interrupt returns, never traps. Until dedicated
  // interrupt-return semantics exist, they remain fail-closed (#5563).
  if (groups.has('iret')) return null;
  if (ownerId === 'control') {
    const family = String(instruction.instructionFamily || '').toLowerCase();
    if (receiverAuthorized && (family === 'ud0' || family === 'ud1')) {
      return { kind:'trap', reason:`x86-${family}-invalid-opcode` };
    }
    return null;
  }
  return { kind:'fallthrough' };
}

function possibleFaults(partial, memory, ownerId, family) {
  const faults = [...(partial?.possibleFaults || [])];
  if ((memory.reads.length || memory.writes.length) && !faults.some((fault) => fault?.kind === 'memory-access-fault')) {
    faults.push(Object.freeze({
      kind:'memory-access-fault',
      condition:Object.freeze({ kind:'x86-decoder-addressed-memory-fault', operation:family }),
      detail:Object.freeze({ causes:Object.freeze(['segment','non-canonical-address','page','protection','alignment-check']) }),
    }));
  }
  if (ownerId === 'system' && !faults.some((fault) => fault?.kind === 'x86-system-fault')) {
    faults.push(Object.freeze({
      kind:'x86-system-fault',
      condition:Object.freeze({ kind:'architectural-precondition', operation:family }),
      detail:Object.freeze({ authority:'Intel-SDM/AMD64-APM', summaryOnly:true }),
    }));
  }
  return faults;
}

/**
 * Terminalize a fail-closed family result only when it comes from the deployed
 * Capstone-5 structured decoder. The opaque intrinsic does not guess the
 * instruction value function: it freezes that computation behind a
 * summary-only intrinsic while deriving the complete architectural access
 * surface from decoder operand/register/flag metadata plus the small set of
 * architecturally implicit memory/state surfaces that Capstone does not encode
 * as ordinary operands.
 */
export function closeTrustedX86Partial(instruction, ownerId, partial, context = {}, provenanceSource = null) {
  // Decoder acceptance cannot override an architectural encoding rejection.
  // Keep this invariant here as well as in the dispatcher: callers can use
  // the summary projection directly, and no such caller may erase it.
  if (!partial || partial.completeness !== 'partial' || partial.metadata?.encodingValidated === false || !trusted(instruction)) return partial;
  const receiverAuthorized = hasReceiverRevalidatedX86Row(provenanceSource);

  const family = String(instruction.instructionFamily || '').toLowerCase();
  // Decoder metadata cannot authorize interrupt delivery. The dedicated INT
  // lifter must validate its byte/operand evidence and declare the delivery
  // state and accesses itself; a failed lift remains partial even for a
  // receiver-revalidated row.
  if (family === 'int') return partial;
  const memory = memorySets(instruction, family);
  if (!memory) return partial;

  // Operandless system instructions can carry implicit memory (shadow stack,
  // interrupt frames, enclave/VM state, etc.). Empty decoder operands therefore
  // cannot prove `memory:none`. Public/unit projections keep the historical
  // fail-closed partial (#5569); only a byte-revalidated receiver row may close
  // with a conservative all-memory summary.
  const implicitMemoryUnproven = ownerId === 'system'
    && memory.reads.length === 0 && memory.writes.length === 0;
  if (implicitMemoryUnproven) return partial;
  const conservativeImplicitMemory = false;

  const domain = flagDomain(instruction, family);
  if (!domain.valid) return partial;

  const controlEffect = promotedControlEffect(partial, instruction, ownerId, receiverAuthorized);
  if (!controlEffect) return partial;
  if (controlEffect.kind === 'indirect' && controlEffect.target == null && !(Array.isArray(controlEffect.targets) && controlEffect.targets.length > 0)) {
    return partial;
  }

  const registers = decoderRegisterSets(instruction);
  const flags = flagSets(instruction, domain);
  if (!flags) return partial;
  for (const value of flags.reads) {
    if (domain.usesFpuFlags && value.startsWith('rflags.')) return partial;
    if (!domain.usesFpuFlags && value.startsWith('fpsw.')) return partial;
    registers.reads.add(value);
  }
  for (const value of flags.writes) {
    if (domain.usesFpuFlags && value.startsWith('rflags.')) return partial;
    if (!domain.usesFpuFlags && value.startsWith('fpsw.')) return partial;
    registers.writes.add(value);
  }
  hiddenState(ownerId, family, registers.reads, registers.writes, instruction);

  const determinism = NONDETERMINISTIC.has(family) || flags.nondeterministic ? 'nondeterministic' : 'input-dependent';
  const options = context.machineEffectsOptions ?? context.options ?? {};
  const summary = createIntrinsicEffectSummary({
    inputs:[],
    outputs:[],
    registersRead:[...registers.reads],
    registersWritten:[...registers.writes],
    memoryRead:memorySummary(memory.reads, { conservativeAll:conservativeImplicitMemory }),
    memoryWrite:memorySummary(memory.writes, { conservativeAll:conservativeImplicitMemory }),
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
      summaryContractVersion:'x86-trusted-decoder-terminal/v1',
      decoderSemanticVersion:instruction.decoderSemanticVersion,
      decoderAbiContractVersion:instruction.detail.abiContractVersion,
      exactArchitecturalSummary:true,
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
    possibleFaults:possibleFaults(partial, memory, ownerId, family),
    origin:partial.origin,
    completeness:'exact-with-intrinsic',
    metadata:{
      ...(partial.metadata || {}),
      category:ownerId,
      terminalizedBy:'trusted-capstone-structured-intrinsic',
      terminalSummaryContractVersion:'x86-trusted-decoder-terminal/v1',
      priorFailClosedReason:partial.unknownEffects?.reason || null,
    },
  }, options);
}
