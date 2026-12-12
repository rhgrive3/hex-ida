import { ABIPlugin } from './registry.js';
import { aggregateLayoutDescriptorPresent, canonicalAggregateLayout } from './aggregate-layout.js';

const INTEGER_ARGUMENT_REGISTERS = Object.freeze(['rdi','rsi','rdx','rcx','r8','r9']);
const VECTOR_ARGUMENT_REGISTERS = Object.freeze(Array.from({ length:8 }, (_value, index) => `xmm${index}`));
const RFLAGS_CLOBBERS = Object.freeze([
  'RFLAGS.CF','RFLAGS.PF','RFLAGS.AF','RFLAGS.ZF','RFLAGS.SF','RFLAGS.OF','RFLAGS.DF',
]);
const VECTOR_XMM_CALLER_SAVED = Object.freeze(Array.from({ length:16 }, (_value, index) => `xmm${index}`));
const VECTOR_YMM_CALLER_SAVED = Object.freeze(Array.from({ length:16 }, (_value, index) => `ymm${index}`));
const VECTOR_ZMMH_CALLER_SAVED = Object.freeze(Array.from({ length:16 }, (_value, index) => `zmmh${index}`));
const CALLER_SAVED_PHYSICAL_STATES = Object.freeze([
  'rax','rcx','rdx','rsi','rdi','r8','r9','r10','r11','rflags',
  ...RFLAGS_CLOBBERS,
  ...VECTOR_YMM_CALLER_SAVED,
  ...VECTOR_ZMMH_CALLER_SAVED,
]);
const CALLER_SAVED = Object.freeze([
  'rax','rcx','rdx','rsi','rdi','r8','r9','r10','r11','rflags',
  ...RFLAGS_CLOBBERS,
  ...VECTOR_XMM_CALLER_SAVED,
  ...VECTOR_YMM_CALLER_SAVED,
  ...VECTOR_ZMMH_CALLER_SAVED,
]);
const FLOATING_SCALAR_TYPE_RE = /(?:^|\s)(?:float|floating|double|_float16|__fp16|f16|fp16|half|f32|f64)(?:\s|$)|\bfp\b/;

export function normalizeSysVAMD64ClobberStateIds(clobbers = CALLER_SAVED) {
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const raw of Array.isArray(clobbers) ? clobbers : []) {
    if (typeof raw !== 'string' || !raw) continue;
    const lower = raw.trim().toLowerCase();
    const xmmMatch = /^xmm([0-9]|1[0-5])$/.exec(lower);
    if (xmmMatch) {
      add(`ymm${xmmMatch[1]}`);
      add(`zmmh${xmmMatch[1]}`);
      continue;
    }
    if (lower === 'rflags' || lower === 'eflags' || lower === 'flags') {
      add('rflags');
      for (const flag of RFLAGS_CLOBBERS) add(flag);
      continue;
    }
    if (/^rflags\.(?:cf|pf|af|zf|sf|of|df)$/.test(lower)) {
      add(raw.trim().toUpperCase());
      continue;
    }
    add(lower);
  }
  return Object.freeze(out);
}
const CALLEE_SAVED = Object.freeze(['rbx','rbp','rsp','r12','r13','r14','r15']);

export const SYSV_AMD64_SCOPE = Object.freeze({
  scalarArguments:'exact',
  scalarReturns:'exact',
  sseArguments:'exact-through-xmm0-xmm7-for-explicit-scalar-or-128-bit-vector-types',
  aggregates:'exact-when-decoder-type-metadata-provides-valid-eightbyte-classes-up-to-16-bytes-otherwise-partial',
  variadic:'partial-fixed-parameters-plus-conservative-register-frontier-and-vector-count-state',
  x87:'arguments-memory-exact-returns-unsupported',
  int128:'exact-two-integer-eightbytes-with-whole-argument-register-rollback',
});

function callPrototypeOf(instruction, options) {
  let prototype = instruction?.callPrototype ?? null;
  if (!prototype) {
    try { prototype = options?.callPrototypeFor?.(instruction?.callTarget ?? null, instruction) ?? null; }
    catch { prototype = null; }
  }
  return prototype;
}

function parameterList(prototype) {
  const list = prototype && (prototype.args || prototype.parameters || prototype.params || prototype.arguments);
  return Array.isArray(list) ? list : null;
}

function normalizedType(type) { return String(type || '').trim().toLowerCase().replace(/\s+/g, ' '); }
function normalizedReturnClass(prototype, options = {}) {
  const candidates = [options.returnClass, prototype?.returnClass, prototype?.abiClass, prototype?.resultClass];
  const raw = candidates.find((value) => value != null && value !== '');
  if (raw == null) return { valid:true, value:'' };
  if (typeof raw !== 'string') return { valid:false, value:'' };
  return { valid:true, value:normalizedType(raw) };
}
function normalizedReturnType(prototype, options = {}) {
  const candidates = [options.returnType, prototype?.returnType, prototype?.ret, prototype?.result];
  const raw = candidates.find((value) => value != null && value !== '');
  if (raw == null) return { valid:true, value:'' };
  if (typeof raw !== 'string') return { valid:false, value:'' };
  return { valid:true, value:normalizedType(raw) };
}
function isComplexLongDouble(type, abiClass = '') {
  const text = `${normalizedType(type)} ${normalizedType(abiClass)}`;
  return /(?:^|\s)(?:_complex\s+)?long double complex(?:\s|$)/.test(text)
    || /(?:^|\s)complex long double(?:\s|$)/.test(text)
    || /(?:^|\s)complex_x87(?:\s|$)/.test(text);
}
function isLongDouble(type, abiClass = '') {
  const text = `${normalizedType(type)} ${normalizedType(abiClass)}`;
  return !isComplexLongDouble(type, abiClass) && (/(?:^|\s)long double(?:\s|$)/.test(text) || /(?:^|\s)x87(?:up)?(?:\s|$)/.test(text));
}
function isInt128(type) {
  const text = normalizedType(type).replace(/\b(?:const|volatile|signed)\b/g, '').replace(/\s+/g, ' ').trim();
  return /^(?:unsigned )?__int128(?:_t)?$/.test(text) || /^(?:u?int128)(?:_t)?$/.test(text);
}

function typeBits(type, fallback = 64, pointerBits = 64) {
  type = normalizedType(type);
  if (/\b(?:pointer|ptr)\b|\*/.test(type)) return pointerBits === 32 ? 32 : 64;
  if (isComplexLongDouble(type)) return 256;
  if (isLongDouble(type)) return 128;
  if (isInt128(type)) return 128;
  if (/\b__m512(?:i|d)?\b/.test(type)) return 512;
  if (/\b__m256(?:i|d)?\b/.test(type)) return 256;
  if (/\b__m128(?:i|d)?\b/.test(type)) return 128;
  if (/\b(?:unsigned\s+)?long\s+long\b/.test(type)) return 64;
  if (/\blong\b/.test(type)) return pointerBits === 32 ? 32 : 64;
  if (/\b(?:bool|_bool|char|int8(?:_t)?|uint8(?:_t)?|i8|u8|byte)\b/.test(type)) return 8;
  if (/\b(?:short|int16(?:_t)?|uint16(?:_t)?|i16|u16|half|fp16|f16|_float16|__fp16)\b/.test(type)) return 16;
  if (/\b(?:int|unsigned int|int32(?:_t)?|uint32(?:_t)?|i32|u32|float|f32)\b/.test(type)) return 32;
  if (/\b(?:double|int64(?:_t)?|uint64(?:_t)?|i64|u64|f64)\b/.test(type)) return 64;
  return fallback;
}

function parameterClass(parameter, pointerBits = 64) {
  const type = normalizedType(parameter?.type || parameter?.name || '');
  const abiClass = normalizedType(parameter?.abiClass || parameter?.class || parameter?.kind || '');
  const pointer = parameter?.pointer === true || parameter?.isPointer === true
    || /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(`${type} ${abiClass}`);
  const complexX87 = !pointer && (parameter?.complexX87 === true || isComplexLongDouble(type, abiClass));
  const x87 = !pointer && (complexX87 || parameter?.x87 === true || isLongDouble(type, abiClass));
  const aggregate = !x87 && !pointer && (parameter?.aggregate === true || parameter?.isAggregate === true
    || aggregateLayoutDescriptorPresent(parameter) || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  const vector = !x87 && !pointer && (parameter?.vector === true || /vector|simd|sse|__m(?:128|256|512)/.test(`${type} ${abiClass}`));
  const floating = !x87 && !aggregate && !pointer && (parameter?.floating === true || FLOATING_SCALAR_TYPE_RE.test(`${type} ${abiClass}`));
  const aggregateLayoutPresent = aggregate && aggregateLayoutDescriptorPresent(parameter);
  const aggregateLayout = aggregate && aggregateLayoutPresent ? canonicalAggregateLayout(parameter) : null;
  const aggregateLayoutProven = !aggregate || !aggregateLayoutPresent || aggregateLayout != null;
  const declaredBits = aggregateLayout?.bits ?? parameter?.bits ?? parameter?.sizeBits;
  const rawBits = Number(declaredBits ?? (pointer ? pointerBits : typeBits(type, vector ? 128 : 64, pointerBits)));
  const bits = Number.isSafeInteger(rawBits) && rawBits > 0 ? rawBits : 64;
  const nonTrivialForCalls = parameter?.nonTrivialForCalls === true || parameter?.nonTrivial === true;
  const integerEightbytes = !pointer && !aggregate && !vector && !floating && !x87 && bits === 128 ? 2 : 1;
  return {
    type, abiClass, pointer, aggregate, vector, floating, bits, bitsProven:declaredBits != null,
    aggregateLayoutPresent, aggregateLayoutProven, aggregateLayout,
    aggregateBytes:aggregate ? aggregateLayout?.bytes ?? Math.ceil(bits / 8) : null,
    nonTrivialForCalls, x87, complexX87, integerEightbytes,
  };
}

function nestedRecords(parameter) {
  if (!parameter || typeof parameter !== 'object' || Array.isArray(parameter)) return [];
  const records = [parameter];
  const add = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || records.includes(value)) return;
    records.push(value);
    if (value.layout && typeof value.layout === 'object' && !Array.isArray(value.layout)) add(value.layout);
  };
  add(parameter.layout);
  add(parameter.returnAggregate);
  return records;
}

function explicitEightbyteClasses(parameter) {
  const candidates = [];
  for (const owner of nestedRecords(parameter)) {
    for (const field of ['eightbyteClasses', 'abiClasses']) {
      if (Object.hasOwn(owner, field)) candidates.push(owner[field]);
    }
  }
  if (!candidates.length || candidates.some((raw) => !Array.isArray(raw)
    || raw.length < 1 || raw.length > 2)) return null;
  if (candidates.some((candidate) => candidate.some((value) => typeof value !== 'string'))) return null;
  const raw = candidates[0];
  if (candidates.slice(1).some((candidate) => JSON.stringify(candidate) !== JSON.stringify(raw))) return null;
  const classes = raw.map((value) => value.trim().toUpperCase());
  if (classes.some((value) => !['INTEGER','SSE','SSEUP','MEMORY','NO_CLASS'].includes(value))) return null;
  if (classes.includes('MEMORY')) return ['MEMORY'];
  // NO_CLASS is padding/absence evidence, not a physical lane that this
  // classifier can publish.  Refuse it rather than compressing the list and
  // shifting all following byte/register positions.
  if (classes.includes('NO_CLASS') || classes[0] === 'SSEUP') return null;
  if (classes[1] === 'SSEUP' && classes[0] !== 'SSE') return null;
  return classes.filter((value) => value !== 'NO_CLASS');
}

function appendRegisterSource(sources, seen, reg, bits, extra = {}) {
  if (seen.has(reg)) return;
  seen.add(reg);
  sources.push({ t:'reg', reg, bits, ...extra });
}

function align(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

function declaredMaxVectorRegisterBits(options = {}) {
  const raw = Number(options.maxVectorRegisterBits ?? options.vectorRegisterBits ?? options.architectureProfile?.maxVectorBits ?? 128);
  return [128, 256, 512].includes(raw) ? raw : 128;
}

function vectorRegisterName(index, bits) {
  if (bits <= 128) return `xmm${index}`;
  if (bits <= 256) return `ymm${index}`;
  if (bits <= 512) return `zmm${index}`;
  return null;
}

function vectorRegisterView(index, bits, options = {}) {
  if (bits > declaredMaxVectorRegisterBits(options)) return null;
  return vectorRegisterName(index, bits);
}

function conservativeUnknownArguments(extra = {}) {
  const srcs = [
    ...INTEGER_ARGUMENT_REGISTERS.map((reg) => ({ t:'reg', reg, bits:64,
      possible:true, mustUse:false, exact:false, certainty:'unknown' })),
    ...VECTOR_ARGUMENT_REGISTERS.map((reg) => ({ t:'reg', reg, bits:128,
      possible:true, mustUse:false, exact:false, certainty:'unknown' })),
  ];
  return {
    srcs,
    arguments:srcs.map((source, index) => ({
      index,
      location:'register',
      reg:source.reg,
      bits:source.bits,
      abiClass:source.reg.startsWith('xmm') ? 'unknown-sse' : 'unknown-integer',
      possible:true,
      mustUse:false,
      exact:false,
      certainty:'unknown',
    })),
    stackArguments:[],
    stackArgsUnknown:true,
    stackArgsMayContainPointers:true,
    aggregateClassification:'partial-unproven',
    variadicClassification:'partial-unproven',
    implicitInputs:[],
    variadicVectorRegisterCount:null,
    partial:true,
    scope:SYSV_AMD64_SCOPE,
    evidence:'conservative-sysv-amd64',
    ...extra,
  };
}

export function classifySysVAMD64Arguments(instruction, options = {}) {
  const prototype = callPrototypeOf(instruction, options);
  const parameters = parameterList(prototype);
  if (!parameters) return conservativeUnknownArguments();
  const pointerBits = Number(options.pointerBits) || (options.dataModel === 'ilp32' ? 32 : 64);

  const srcs = [];
  const seenSources = new Set();
  const arguments_ = [];
  const stackArguments = [];
  let integerIndex = 0;
  let vectorIndex = 0;
  let stackOffset = 0;
  let allocationUnknown = false;
  let aggregatePartial = false;
  let aggregateProven = false;
  let vectorPartial = false;
  let stackArgsMayContainPointers = false;
  const returnDecision = returnHiddenResultState(prototype, options);
  if (returnDecision.kind === 'unknown' && returnDecision.hiddenResultPossible) {
    return conservativeUnknownArguments({
      reason:returnDecision.reason,
      hiddenResultPossible:true,
      returnClassification:'partial-hidden-result-possible',
    });
  }
  const indirectResult = returnDecision.kind === 'indirect';
  if (indirectResult) {
    appendRegisterSource(srcs, seenSources, INTEGER_ARGUMENT_REGISTERS[0], pointerBits, { purpose:'indirect-result' });
    arguments_.push({ index:-1, role:'indirect-result', location:'register', reg:INTEGER_ARGUMENT_REGISTERS[0], abiClass:'pointer', pointer:true, bits:pointerBits, hidden:true });
    integerIndex = 1;
  }

  parameters.forEach((parameter, index) => {
    const classified = parameterClass(parameter, pointerBits);
    // An explicit aggregate descriptor is a proof input regardless of whether
    // the eventual ABI path is an invisible reference, register class, or
    // memory.  Do not let a malformed nested layout bypass validation through
    // the non-trivial/reference shortcut below.
    if (classified.aggregate && !classified.aggregateLayoutProven) {
      aggregatePartial = true;
      allocationUnknown = true;
      const candidateRegisters = [
        ...INTEGER_ARGUMENT_REGISTERS.slice(integerIndex),
        ...VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex),
      ];
      for (const reg of INTEGER_ARGUMENT_REGISTERS.slice(integerIndex)) appendRegisterSource(srcs, seenSources, reg, 64, {
        possible:true, mustUse:false, exact:false, certainty:'unknown', purpose:'aggregate-layout-candidate',
      });
      for (const reg of VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex)) appendRegisterSource(srcs, seenSources, reg, 128, {
        possible:true, mustUse:false, exact:false, certainty:'unknown', purpose:'aggregate-layout-candidate',
      });
      arguments_.push({
        index, location:'unknown', candidateRegisters, stackPossible:true,
        abiClass:'aggregate-layout-unproven', aggregate:true, pointer:classified.pointer,
        bits:classified.bits, possible:true, mustUse:false, exact:false, certainty:'unknown',
        partial:true, reason:'sysv-amd64-aggregate-layout-not-proven',
      });
      stackArgsMayContainPointers = true;
      return;
    }
    const aggregateClasses = classified.aggregate && !classified.nonTrivialForCalls ? explicitEightbyteClasses(parameter) : null;

    if (!allocationUnknown && classified.x87) {
      const bytes = classified.complexX87 ? 32 : 16;
      stackOffset = align(stackOffset, 16);
      const entry = {
        index,
        location:'stack',
        offset:stackOffset,
        offsetBase:'incoming-stack-arguments',
        calleeEntryOffset:8 + stackOffset,
        bytes,
        alignment:16,
        abiClass:classified.complexX87 ? 'complex-x87-memory' : 'x87-memory',
        eightbyteClasses:classified.complexX87 ? ['COMPLEX_X87'] : ['X87','X87UP'],
        pointer:false,
        bits:classified.bits,
      };
      arguments_.push(entry);
      stackArguments.push(entry);
      stackOffset += bytes;
      return;
    }

    if (!allocationUnknown && classified.nonTrivialForCalls) {
      aggregateProven = true;
      const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex];
      if (reg) {
        integerIndex += 1;
        appendRegisterSource(srcs, seenSources, reg, pointerBits, { purpose:'invisible-reference' });
        arguments_.push({ index, location:'register', reg, abiClass:'invisible-reference', pointer:true, bits:pointerBits, pointeeBits:classified.bits, hiddenIndirection:true });
      } else {
        const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', calleeEntryOffset:8 + stackOffset, bytes:8, abiClass:'invisible-reference', pointer:true, bits:pointerBits, pointeeBits:classified.bits, hiddenIndirection:true };
        arguments_.push(entry); stackArguments.push(entry); stackOffset += 8; stackArgsMayContainPointers = true;
      }
      return;
    }
    if (!allocationUnknown && aggregateClasses) {
      aggregateProven = true;
      const memoryClass = aggregateClasses.length === 0 || aggregateClasses[0] === 'MEMORY';
      const integerNeeded = aggregateClasses.filter((value) => value === 'INTEGER').length;
      const vectorNeeded = aggregateClasses.filter((value) => value === 'SSE').length;
      const registersAvailable = integerIndex + integerNeeded <= INTEGER_ARGUMENT_REGISTERS.length
        && vectorIndex + vectorNeeded <= VECTOR_ARGUMENT_REGISTERS.length;
      const logicalBytes = Math.ceil(classified.bits / 8);
      const physicalBytes = Math.max(1, classified.aggregateBytes ?? logicalBytes);
      const physicalPadding = physicalBytes > logicalBytes;
      // An eightbyte register class list cannot express a padding-only lane.
      // Preserve an exact memory extent below, but do not publish a register
      // placement that silently drops or invents the padded bytes.
      if (!memoryClass && physicalPadding && registersAvailable) {
        aggregatePartial = true;
        allocationUnknown = true;
        const candidateRegisters = [
          ...INTEGER_ARGUMENT_REGISTERS.slice(integerIndex),
          ...VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex),
        ];
        arguments_.push({ index, location:'unknown', candidateRegisters, stackPossible:true,
          abiClass:'aggregate-padding-register-layout-unproven', aggregate:true, bits:classified.bits,
          possible:true, mustUse:false, exact:false, certainty:'unknown', partial:true,
          reason:'sysv-amd64-padded-aggregate-register-layout-not-represented' });
        stackArgsMayContainPointers = true;
        return;
      }
      if (!memoryClass && (classified.bits > 128 || physicalBytes > 16
        || Math.ceil(physicalBytes / 8) !== aggregateClasses.length)) {
        aggregatePartial = true;
        allocationUnknown = true;
        const candidateRegisters = [
          ...INTEGER_ARGUMENT_REGISTERS.slice(integerIndex),
          ...VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex),
        ];
        arguments_.push({ index, location:'unknown', candidateRegisters, stackPossible:true,
          abiClass:'aggregate-eightbyte-layout-incomplete', aggregate:true, bits:classified.bits,
          possible:true, mustUse:false, exact:false, certainty:'unknown', partial:true,
          reason:'sysv-amd64-eightbyte-layout-incomplete' });
        stackArgsMayContainPointers = true;
        return;
      }
      if (!memoryClass && registersAvailable) {
        const pieces = [];
        let activeVectorRegister = null;
        for (let pieceIndex = 0; pieceIndex < aggregateClasses.length; pieceIndex++) {
          const abiClass = aggregateClasses[pieceIndex];
          if (abiClass === 'INTEGER') {
            const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
            appendRegisterSource(srcs, seenSources, reg, 64, { purpose:'aggregate-eightbyte' });
            const pieceBits = Math.min(64, Math.max(1, classified.bits - pieceIndex * 64));
            pieces.push({ index:pieceIndex, pieceIndex, order:pieceIndex, abiClass, reg,
              bits:pieceBits, bytes:8, byteOffset:pieceIndex * 8 });
          } else if (abiClass === 'SSE') {
            activeVectorRegister = VECTOR_ARGUMENT_REGISTERS[vectorIndex++];
            appendRegisterSource(srcs, seenSources, activeVectorRegister, 128, { purpose:'aggregate-eightbyte' });
            const pieceBits = Math.min(64, Math.max(1, classified.bits - pieceIndex * 64));
            pieces.push({ index:pieceIndex, pieceIndex, order:pieceIndex, abiClass, reg:activeVectorRegister, bits:pieceBits, bytes:8, byteOffset:pieceIndex * 8 });
          } else if (abiClass === 'SSEUP') {
            const pieceBits = Math.min(64, Math.max(1, classified.bits - pieceIndex * 64));
            pieces.push({ index:pieceIndex, pieceIndex, order:pieceIndex, abiClass, reg:activeVectorRegister, bits:pieceBits, bytes:8, byteOffset:pieceIndex * 8 });
          }
        }
        arguments_.push({ index, location:'registers', regs:Array.from(new Set(pieces.map((piece) => piece.reg))), pieces, aggregate:true, abiClass:'aggregate-eightbytes', pointer:classified.pointer, bits:classified.bits, bytes:physicalBytes });
        stackArgsMayContainPointers ||= classified.pointer;
        return;
      }
      const bytes = align(Math.max(8, physicalBytes), 8);
      // psABI requires a MEMORY-class argument to respect its declared alignment,
      // including alignments larger than 16; malformed values fail safe to 8.
      const declaredAlignment = Number(parameter?.alignment);
      const stackAlignment = Math.max(8,
        Number.isSafeInteger(declaredAlignment) && declaredAlignment > 8 && (declaredAlignment & (declaredAlignment - 1)) === 0 ? declaredAlignment : 8);
      stackOffset = align(stackOffset, stackAlignment);
      const pieces = physicalBytes > logicalBytes
        ? [{ index:0, pieceIndex:0, order:0, stackOffset,
          bits:classified.bits, bytes, byteOffset:0, abiClass:'aggregate-memory' }]
        : Array.from({ length:Math.max(1, Math.ceil(bytes / 8)) }, (_unused, pieceIndex) => ({
          index:pieceIndex, pieceIndex, order:pieceIndex,
          stackOffset:stackOffset + pieceIndex * 8,
          bits:Math.min(64, Math.max(1, classified.bits - pieceIndex * 64)),
          bytes:8, byteOffset:pieceIndex * 8, abiClass:'aggregate-memory',
        }));
      const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', calleeEntryOffset:8 + stackOffset, bytes, aggregate:true, abiClass:'aggregate-memory', pointer:classified.pointer, bits:classified.bits, eightbyteClasses:aggregateClasses, pieces };
      arguments_.push(entry); stackArguments.push(entry); stackOffset += bytes; stackArgsMayContainPointers ||= classified.pointer;
      return;
    }
    if (allocationUnknown || classified.aggregate) {
      aggregatePartial ||= classified.aggregate;
      allocationUnknown = true;
      const candidateRegisters = [
        ...INTEGER_ARGUMENT_REGISTERS.slice(integerIndex),
        ...VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex),
      ];
      for (const reg of INTEGER_ARGUMENT_REGISTERS.slice(integerIndex)) appendRegisterSource(srcs, seenSources, reg, 64, {
        possible:true, mustUse:false, exact:false, certainty:'unknown',
        purpose:'allocation-after-unproven-aggregate',
      });
      for (const reg of VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex)) appendRegisterSource(srcs, seenSources, reg, 128, {
        possible:true, mustUse:false, exact:false, certainty:'unknown',
        purpose:'allocation-after-unproven-aggregate',
      });
      arguments_.push({
        index,
        location:'unknown',
        candidateRegisters,
        stackPossible:true,
          abiClass:classified.aggregate ? 'aggregate-partial' : 'allocation-after-unclassified-aggregate',
          pointer:classified.pointer,
          bits:classified.bits,
          partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
      });
      stackArgsMayContainPointers = true;
      return;
    }

    if (classified.integerEightbytes === 2) {
      if (integerIndex + 2 <= INTEGER_ARGUMENT_REGISTERS.length) {
        const regs = INTEGER_ARGUMENT_REGISTERS.slice(integerIndex, integerIndex + 2);
        integerIndex += 2;
        const pieces = regs.map((reg, pieceIndex) => {
          appendRegisterSource(srcs, seenSources, reg, 64, { purpose:'integer-eightbyte' });
          return {
            index:pieceIndex,
            pieceIndex,
            order:pieceIndex,
            abiClass:'INTEGER',
            reg,
            bits:64,
            bytes:8,
            byteOffset:pieceIndex * 8,
          };
        });
        arguments_.push({ index, location:'registers', regs, pieces, abiClass:'integer-eightbytes', pointer:false, bits:128, bytes:16 });
      } else {
        stackOffset = align(stackOffset, 16);
        const entry = {
          index,
          location:'stack',
          offset:stackOffset,
          offsetBase:'incoming-stack-arguments',
          calleeEntryOffset:8 + stackOffset,
          bytes:16,
          alignment:16,
          abiClass:'integer-eightbytes-memory',
          eightbyteClasses:['INTEGER','INTEGER'],
          pointer:false,
          bits:128,
          pieces:[
            { index:0, pieceIndex:0, order:0, abiClass:'INTEGER', stackOffset:stackOffset, bits:64, bytes:8, byteOffset:0 },
            { index:1, pieceIndex:1, order:1, abiClass:'INTEGER', stackOffset:stackOffset + 8, bits:64, bytes:8, byteOffset:8 },
          ],
        };
        stackArguments.push(entry);
        arguments_.push(entry);
        stackOffset += 16;
      }
      return;
    }

    if ((classified.floating || classified.vector) && vectorIndex < VECTOR_ARGUMENT_REGISTERS.length) {
      const registerIndex = vectorIndex++;
      const exactVectorView = classified.vector ? vectorRegisterView(registerIndex, classified.bits, options) : VECTOR_ARGUMENT_REGISTERS[registerIndex];
      const architecturalView = classified.vector ? (exactVectorView || vectorRegisterName(registerIndex, classified.bits)) : exactVectorView;
      if (!architecturalView) {
        vectorPartial = true;
        allocationUnknown = true;
        arguments_.push({
          index, location:'unknown', candidateRegisters:[], stackPossible:true,
          abiClass:'sse-vector-unsupported-width', pointer:false, bits:classified.bits,
          partial:true, unsupported:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
          reason:'sysv-amd64-vector-width-outside-modeled-register-views',
        });
        return;
      }
      const unsupported = classified.vector && exactVectorView == null;
      vectorPartial ||= unsupported;
      if (unsupported) allocationUnknown = true;
      appendRegisterSource(srcs, seenSources, architecturalView, classified.bits, unsupported
        ? { partial:true, unsupported:true, possible:true, mustUse:false, exact:false,
          certainty:'unknown', purpose:'wide-vector-register-view' }
        : {});
      arguments_.push({
        index, location:'register', reg:architecturalView,
        abiClass:classified.vector ? 'sse-vector' : 'sse-scalar',
        pointer:false, bits:classified.bits,
        ...(unsupported ? { partial:true, unsupported:true, possible:true, mustUse:false, exact:false, certainty:'unknown', reason:'sysv-amd64-wide-vector-profile-not-proven' } : {}),
      });
      return;
    }

    if (!classified.floating && !classified.vector && integerIndex < INTEGER_ARGUMENT_REGISTERS.length) {
      const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
      appendRegisterSource(srcs, seenSources, reg, 64);
      arguments_.push({
        index, location:'register', reg,
        abiClass:classified.pointer ? 'pointer' : 'integer',
        pointer:classified.pointer, bits:classified.bits,
      });
      return;
    }

    /* SysV psABI: a stack-passed vector keeps its mode's natural alignment —
     * 16 bytes for __m128, 32 for __m256, 64 for __m512. A flat 16-byte slot
     * misaligns ymm/zmm spills and shifts every later stack argument. */
    const slotAlignment = classified.vector
      ? (classified.bits <= 128 ? 16 : classified.bits <= 256 ? 32 : 64)
      : 8;
    const bytes = align(Math.max(8, Math.ceil(classified.bits / 8)), slotAlignment);
    stackOffset = align(stackOffset, slotAlignment);
    const entry = {
      index,
      location:'stack',
      offset:stackOffset,
      offsetBase:'incoming-stack-arguments',
      calleeEntryOffset:8 + stackOffset,
      bytes,
      alignment:slotAlignment,
      abiClass:classified.vector ? 'sse-vector' : classified.floating ? 'sse-scalar' : classified.pointer ? 'pointer' : 'integer',
      pointer:classified.pointer,
      bits:classified.bits,
    };
    stackArguments.push(entry);
    arguments_.push(entry);
    stackOffset += bytes;
    stackArgsMayContainPointers ||= classified.pointer;
  });

  const variadic = prototype?.variadic === true || prototype?.varargs === true;
  const variadicRegisterCandidates = [];
  if (variadic) {
    for (const reg of INTEGER_ARGUMENT_REGISTERS.slice(integerIndex)) {
      variadicRegisterCandidates.push({ t:'reg', reg, bits:64, abiClass:'unknown-integer', possible:true, mustUse:false, exact:false, certainty:'unknown' });
      appendRegisterSource(srcs, seenSources, reg, 64, { purpose:'variadic-register-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
    }
    for (const reg of VECTOR_ARGUMENT_REGISTERS.slice(vectorIndex)) {
      variadicRegisterCandidates.push({ t:'reg', reg, bits:128, abiClass:'unknown-sse', possible:true, mustUse:false, exact:false, certainty:'unknown' });
      appendRegisterSource(srcs, seenSources, reg, 128, { purpose:'variadic-register-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
    }
  }
  return {
    srcs,
    arguments:arguments_,
    stackArguments,
    stackArgsUnknown:allocationUnknown || variadic,
    stackArgsMayContainPointers:stackArgsMayContainPointers || allocationUnknown || variadic,
    aggregateClassification:aggregatePartial ? 'partial-unproven' : aggregateProven ? 'proven' : 'not-required',
    variadicClassification:variadic ? 'partial-fixed-parameters-plus-register-frontier' : 'not-variadic',
    variadicRegisterCandidates,
    implicitInputs:variadic ? [{ t:'reg', reg:'rax', view:'al', bits:8, purpose:'sse-register-argument-count' }] : [],
    variadicVectorRegisterCount:(variadic && !allocationUnknown) ? vectorIndex : null,
    partial:aggregatePartial || vectorPartial || variadic,
    scope:SYSV_AMD64_SCOPE,
    evidence:'prototype-sysv-amd64',
  };
}

function aggregateReturnDescriptor(prototype, options = {}, returnBits = null) {
  if (!prototype || typeof prototype !== 'object') return { present:false, layout:null, malformed:false, bits:returnBits };
  const source = { ...prototype };
  const sourceBits = source.bits ?? source.sizeBits ?? source.returnBits ?? null;
  const sourceBitsNumber = sourceBits == null ? null : Number(sourceBits);
  if (returnBits != null && sourceBits != null
    && (!Number.isSafeInteger(sourceBitsNumber) || sourceBitsNumber !== returnBits)) {
    return { present:true, layout:null, malformed:true, bits:returnBits };
  }
  if (returnBits != null && sourceBits == null) source.bits = returnBits;
  const present = aggregateLayoutDescriptorPresent(source);
  const layout = present ? canonicalAggregateLayout(source) : null;
  return { present, layout, malformed:present && layout == null, bits:layout?.bits ?? returnBits };
}

// #10045: a new explicit builtin return type replaces inherited pointer
// classification, but a repeated opaque typedef retains its proven metadata.
// See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
function isExplicitBuiltinReturnType(explicitType) {
  const bareExplicitType = String(explicitType || '').toLowerCase()
    .replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g, '').replace(/\s+/g, ' ').trim();
  return /^(?:(?:signed |unsigned )?(?:char|short(?: int)?|int|long(?: int| long(?: int)?)?|__int128(?:_t)?)|u?int(?:8|16|32|64|128)(?:_t)?|[iu](?:8|16|32|64)|bool|_bool|byte|half|fp16|f16|_float16|__fp16|float|double|long double|f32|f64|__m(?:128|256|512)(?:i|d)?|ptr|pointer)$/.test(bareExplicitType);
}

function hasReturnPointerEvidence(prototype, options, type, abiClass) {
  const explicitType = typeof options.returnType === 'string' && options.returnType.trim();
  const inheritedType = normalizedReturnType(prototype, {}).value;
  const replacedType = explicitType && (normalizedType(explicitType) !== inheritedType || isExplicitBuiltinReturnType(explicitType));
  const effectiveClass = replacedType ? String(options.returnClass || '').trim().toLowerCase() : abiClass;
  return options.pointer === true || options.isPointer === true
    || (!replacedType && (prototype.pointer === true || prototype.isPointer === true))
    || /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(`${type} ${effectiveClass}`);
}

function returnHiddenResultState(prototype, options = {}) {
  if (!prototype || typeof prototype !== 'object') return { kind:'direct' };
  const returnType = normalizedReturnType(prototype, options);
  const type = returnType.value;
  const returnClass = normalizedReturnClass(prototype, options);
  const abiClass = returnClass.value;
  if (options.returnsValue === false || prototype.returnsValue === false || prototype.void === true
    || (returnType.valid && type === 'void') || (returnClass.valid && abiClass === 'void')) return { kind:'direct' };

  const explicitIndirectResult = prototype.indirectResult === true;
  if (!explicitIndirectResult && (!returnType.valid || !returnClass.valid)) return {
    kind:'unknown', hiddenResultPossible:true,
    reason:!returnType.valid ? 'sysv-amd64-return-type-not-proven' : 'sysv-amd64-return-class-not-proven',
  };
  const explicitlyIndirect = explicitIndirectResult || abiClass === 'indirect';
  const explicitReturnBits = options.returnBits ?? prototype.returnBits ?? null;
  const returnBitsNumber = explicitReturnBits == null ? null : Number(explicitReturnBits);
  const validReturnBits = Number.isSafeInteger(returnBitsNumber) && returnBitsNumber > 0 ? returnBitsNumber : null;
  if (explicitlyIndirect && aggregateLayoutDescriptorPresent(prototype)) {
    const descriptor = aggregateReturnDescriptor(prototype, options, validReturnBits);
    if (descriptor.malformed) return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-aggregate-return-layout-not-proven' };
  }
  if (explicitlyIndirect) return { kind:'indirect', reason:'explicit-indirect-result' };

  const isPointerType = hasReturnPointerEvidence(prototype, options, type, abiClass);
  const structuralAggregate = prototype.aggregate === true || prototype.isAggregate === true
    || aggregateLayoutDescriptorPresent(prototype)
    || (prototype.returnAggregate && typeof prototype.returnAggregate === 'object')
    || (Object.hasOwn(prototype, 'returnAggregate') && prototype.returnAggregate != null && typeof prototype.returnAggregate !== 'boolean');
  if (isPointerType && structuralAggregate) return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-return-type-aggregate-conflict' };
  const aggregate = !isPointerType && (structuralAggregate || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  if (!aggregate) return { kind:'direct' };

  const descriptor = aggregateReturnDescriptor(prototype, options, validReturnBits);
  if (descriptor.malformed) return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-aggregate-return-layout-not-proven' };
  const classPrototype = { ...prototype };
  const requestedClasses = options.returnEightbyteClasses ?? prototype.returnEightbyteClasses ?? prototype.eightbyteClasses;
  if (requestedClasses != null) classPrototype.eightbyteClasses = requestedClasses;
  const classes = explicitEightbyteClasses(classPrototype);
  if (!classes) return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-aggregate-return-classification-not-proven' };
  if (classes[0] === 'MEMORY') return { kind:'indirect', aggregate:true, pointeeBits:descriptor.bits ?? validReturnBits, reason:'memory-class-aggregate-result' };
  const canonicalBits = descriptor.bits ?? validReturnBits;
  const returnBits = Number(canonicalBits ?? classes.length * 64);
  const physicalBytes = descriptor.layout?.bytes ?? classes.length * 8;
  const logicalBytes = Math.ceil(returnBits / 8);
  if (!Number.isSafeInteger(returnBits) || returnBits <= 0 || returnBits > 128
    || returnBits <= (classes.length - 1) * 64
    || !Number.isSafeInteger(physicalBytes) || physicalBytes <= 0 || Math.ceil(physicalBytes / 8) !== classes.length
    || physicalBytes < logicalBytes) {
    return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-aggregate-return-width-layout-not-proven' };
  }
  if (physicalBytes > logicalBytes) {
    return { kind:'unknown', aggregate:true, hiddenResultPossible:true, reason:'sysv-amd64-padded-aggregate-return-layout-not-represented' };
  }
  return { kind:'direct', aggregate:true };
}

function classifyReturn(prototype, options = {}) {
  if (!prototype) return null;
  const pointerBits = Number(options.pointerBits) || (options.dataModel === 'ilp32' ? 32 : 64);
  const returnType = normalizedReturnType(prototype, options);
  const type = returnType.value;
  const returnClass = normalizedReturnClass(prototype, options);
  const abiClass = returnClass.value;
  if (options.returnsValue === false || prototype.returnsValue === false || prototype.void === true
    || (returnType.valid && type === 'void') || (returnClass.valid && abiClass === 'void')) return null;
  const hiddenResult = returnHiddenResultState(prototype, options);
  if (hiddenResult.kind === 'unknown' && hiddenResult.hiddenResultPossible) {
    return { reg:null, partial:true, aggregate:hiddenResult.aggregate === true, hiddenResultPossible:true, reason:hiddenResult.reason };
  }
  if (hiddenResult.kind === 'indirect') {
    return {
      reg:'rax', bits:pointerBits, indirect:true,
      ...(hiddenResult.aggregate === true ? { aggregate:true } : {}),
      ...(Number.isSafeInteger(hiddenResult.pointeeBits) && hiddenResult.pointeeBits > 0 ? { pointeeBits:hiddenResult.pointeeBits } : {}),
      hiddenResultPointer:{ input:'rdi', returned:'rax' },
    };
  }
  const isPointerType = hasReturnPointerEvidence(prototype, options, type, abiClass);
  if (!isPointerType && (isComplexLongDouble(type, abiClass) || isLongDouble(type, abiClass))) {
    return { reg:null, partial:true, unsupported:true, reason:'sysv-amd64-x87-return-outside-claimed-scope' };
  }
  const aggregate = !isPointerType && (prototype.aggregate === true || prototype.isAggregate === true
    || aggregateLayoutDescriptorPresent(prototype)
    || (prototype.returnAggregate && typeof prototype.returnAggregate === 'object')
    || (Object.hasOwn(prototype, 'returnAggregate') && prototype.returnAggregate != null
      && typeof prototype.returnAggregate !== 'boolean')
    || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  if (aggregate) {
    const explicitReturnBits = options.returnBits ?? prototype.returnBits ?? null;
    const returnBitsNumber = explicitReturnBits == null ? null : Number(explicitReturnBits);
    const descriptor = aggregateReturnDescriptor(prototype, options,
      Number.isSafeInteger(returnBitsNumber) && returnBitsNumber > 0 ? returnBitsNumber : null);
    if (descriptor.malformed) return { reg:null, partial:true, aggregate:true, reason:'sysv-amd64-aggregate-return-layout-not-proven' };
    const classPrototype = { ...prototype };
    const requestedClasses = options.returnEightbyteClasses ?? prototype.returnEightbyteClasses
      ?? prototype.eightbyteClasses;
    if (requestedClasses != null) classPrototype.eightbyteClasses = requestedClasses;
    const classes = explicitEightbyteClasses(classPrototype);
    if (!classes || classes[0] === 'MEMORY') return { reg:null, partial:true, reason:'sysv-amd64-aggregate-return-classification-not-proven' };
    const canonicalBits = descriptor.bits ?? (Number.isSafeInteger(returnBitsNumber) && returnBitsNumber > 0 ? returnBitsNumber : null);
    const returnBits = Number(canonicalBits ?? classes.length * 64);
    const physicalBytes = descriptor.layout?.bytes ?? classes.length * 8;
    // Each SysV eightbyte is a physical eight-byte lane even when the final
    // lane carries only the aggregate's logical tail bits.  Do not synthesize
    // a one-bit lane for a class list whose declared logical size ended before
    // that lane; that would make the piece proof cover more bits than the
    // canonical aggregate and lets a malformed return look exact.
    const logicalBytes = Math.ceil(returnBits / 8);
    if (!Number.isSafeInteger(returnBits) || returnBits <= 0 || returnBits > 128
      || returnBits <= (classes.length - 1) * 64
      || !Number.isSafeInteger(physicalBytes) || physicalBytes <= 0 || Math.ceil(physicalBytes / 8) !== classes.length
      || physicalBytes < logicalBytes) {
      return { reg:null, partial:true, aggregate:true, reason:'sysv-amd64-aggregate-return-width-layout-not-proven' };
    }
    if (physicalBytes > logicalBytes) {
      return { reg:null, partial:true, aggregate:true, reason:'sysv-amd64-padded-aggregate-return-layout-not-represented' };
    }
    const pieces = [];
    let integerIndex = 0, vectorIndex = 0, activeVectorRegister = null;
    for (let index = 0; index < classes.length; index++) {
      const current = classes[index];
      const pieceBits = Math.min(64, Math.max(1, returnBits - index * 64));
      if (current === 'INTEGER') pieces.push({ index, pieceIndex:index, order:index, abiClass:current, reg:['rax','rdx'][integerIndex++], bits:pieceBits, bytes:8, byteOffset:index * 8 });
      else if (current === 'SSE') { activeVectorRegister = ['xmm0','xmm1'][vectorIndex++]; pieces.push({ index, pieceIndex:index, order:index, abiClass:current, reg:activeVectorRegister, bits:pieceBits, bytes:8, byteOffset:index * 8 }); }
      else if (current === 'SSEUP') pieces.push({ index, pieceIndex:index, order:index, abiClass:current, reg:activeVectorRegister, bits:pieceBits, bytes:8, byteOffset:index * 8 });
    }
    return { reg:pieces[0]?.reg || null, regs:Array.from(new Set(pieces.map((piece) => piece.reg))), pieces, bits:returnBits, bytes:physicalBytes, aggregate:true };
  }
  // A generic class override (e.g. scalar) does not replace the resolved type.
  // An explicit type override, on the other hand, must not inherit stale FP/vector hints.
  const explicitType = typeof options.returnType === 'string' && options.returnType.trim();
  const explicitClass = typeof options.returnClass === 'string' && options.returnClass.trim();
  const classIsSpecific = explicitClass && /^(?:integer|int|gpr|fp|float|floating|double|f16|fp16|half|f32|f64|_float16|__fp16|vector|simd|sse)$/i.test(explicitClass);
  // #10045: the caller can repeat a vector typedef name from the prototype.
  // A repeat must retain the independently established vector evidence.
  const typeChanged = explicitType && normalizedType(explicitType) !== normalizedReturnType(prototype, {}).value;
  // Explicitly named built-in types outrank stale prototype bank hints even
  // when the type name matches; opaque typedef names retain their evidence.
  // Width heuristics are not proof that a complete spelling is a builtin.
  const explicitBuiltin = isExplicitBuiltinReturnType(explicitType);
  const overrideTypeClass = typeChanged || classIsSpecific || explicitBuiltin
    ? [explicitType, explicitClass].filter(Boolean).join(' ').toLowerCase()
    : '';
  const vector = !isPointerType && (options.vector === true
    || /vector|simd|sse|__m(?:128|256|512)/.test(overrideTypeClass || `${type} ${abiClass}`)
    || (!overrideTypeClass && options.vector !== false && prototype.vector === true));
  const floating = !isPointerType && (vector || options.floating === true
    || FLOATING_SCALAR_TYPE_RE.test(overrideTypeClass || `${type} ${abiClass}`)
    || (!overrideTypeClass && options.floating !== false && prototype.floating === true));
  // Do not reuse old vector width after selecting a different scalar type/class.
  const previousReturnKind = normalizedReturnType(prototype, {}).value + ' ' + normalizedReturnClass(prototype, {}).value;
  const replacesVector = Boolean(overrideTypeClass) && !vector
    && (prototype.vector === true || /vector|simd|sse|__m(?:128|256|512)/.test(previousReturnKind));
  const explicitTypeBits = explicitType && (explicitBuiltin || isPointerType)
    ? (!isPointerType && /__m512/i.test(explicitType) ? 512
      : !isPointerType && /__m256/i.test(explicitType) ? 256
      : !isPointerType && /__m128/i.test(explicitType) ? 128
      : typeBits(explicitType, 0, pointerBits))
    : 0;
  // #10045: a string "32" is not proven width metadata for a scalar override.
  // See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
  if (options.returnBits != null && !Number.isSafeInteger(options.returnBits)) {
    return { reg:null, partial:true, unsupported:true, reason:'sysv-amd64-overridden-return-width-not-proven' };
  }
  const selectedBits = replacesVector
    ? (options.returnBits ?? explicitTypeBits)
    : (options.returnBits == null && explicitTypeBits > 0 ? explicitTypeBits : undefined);
  if (replacesVector &&
      (!Number.isSafeInteger(selectedBits) || selectedBits <= 0 || selectedBits > (floating ? 64 : 128))) {
    return { reg:null, partial:true, unsupported:true,
        reason:'sysv-amd64-overridden-return-width-not-proven' };
  }
  const rawBits = Number(selectedBits ?? options.returnBits ?? prototype.returnBits ?? prototype.bits ?? (isPointerType ? pointerBits : typeBits(type, vector ? 128 : 64, pointerBits)));
  const saneBits = Number.isSafeInteger(rawBits) && rawBits > 0 ? rawBits : 64;
  if (vector && saneBits > 128) {
    const reg = vectorRegisterView(0, saneBits, options);
    if (!reg) return {
      reg:null, candidateReg:vectorRegisterName(0, saneBits), bits:saneBits, partial:true, unsupported:true,
      reason:vectorRegisterName(0, saneBits) ? 'sysv-amd64-wide-vector-profile-not-proven' : 'sysv-amd64-vector-width-outside-modeled-register-views',
    };
    return { reg, bits:saneBits, abiClass:'sse-vector', wideVector:true };
  }
  const bits = Math.min(128, saneBits);
  if (!floating && bits === 128) {
    const pieces = [
      { index:0, pieceIndex:0, order:0, abiClass:'INTEGER', reg:'rax', bits:64, bytes:8, byteOffset:0 },
      { index:1, pieceIndex:1, order:1, abiClass:'INTEGER', reg:'rdx', bits:64, bytes:8, byteOffset:8 },
    ];
    return { reg:'rax', regs:['rax','rdx'], pieces, bits:128, bytes:16, abiClass:'integer-eightbytes' };
  }
  if (floating) return { reg:'xmm0', bits };
  if (type || abiClass || options.returnsValue === true || prototype.returnsValue === true) return { reg:'rax', bits };
  return null;
}

export function classifySysVAMD64CallReturn(instruction, options = {}) {
  return classifyReturn(callPrototypeOf(instruction, options), options);
}

export function classifySysVAMD64FunctionReturn(options = {}) {
  return classifyReturn(options.functionPrototype || options.prototype || {}, options);
}

export const SYSV_AMD64_ABI = new ABIPlugin({
  id:'sysv-amd64',
  semanticVersion:'2',
  architectureId:'x86_64',
  platformPredicate:({ platform }) => !platform || ['linux','freebsd','netbsd','openbsd','solaris','unix','unknown'].includes(platform),
  callingConventions:()=>Object.freeze(['sysv-amd64']),
  classifyArguments:classifySysVAMD64Arguments,
  classifyCallReturn:classifySysVAMD64CallReturn,
  classifyFunctionReturn:classifySysVAMD64FunctionReturn,
  classifyEntryRegister:(reg) => {
    const id = String(reg || '').toLowerCase();
    const integerIndex = INTEGER_ARGUMENT_REGISTERS.indexOf(id);
    if (integerIndex >= 0) return { kind:'argument', reg:id, index:integerIndex, abiClass:'integer' };
    const vectorIndex = VECTOR_ARGUMENT_REGISTERS.indexOf(id);
    if (vectorIndex >= 0) return { kind:'argument', reg:id, index:vectorIndex, abiClass:'sse' };
    return { kind:'incoming-register-state', reg:id };
  },
  callerSaved:()=>CALLER_SAVED,
  calleeSaved:()=>CALLEE_SAVED,
  stackRules:()=>Object.freeze({
    alignment:16,
    stackGrows:'down',
    argumentSlotBytes:8,
    returnAddressBytes:8,
    calleeEntryAlignmentOffset:8,
    shadowSpaceBytes:0,
    aggregateClassification:'partial',
    variadicRegisterSaveAreaBytes:176,
    directionFlag:'clear-on-entry-and-return',
  }),
  redZone:()=>128,
  unwindRules:()=>Object.freeze({ framePointer:'rbp', returnAddress:'stack', returnAddressOffset:0 }),
  defaultUnknownCallEffects:()=>Object.freeze({
    registerClobbers:CALLER_SAVED,
    physicalStateClobbers:CALLER_SAVED_PHYSICAL_STATES,
    flagClobbers:RFLAGS_CLOBBERS,
    memoryEffects:'unknown',
    mayThrow:true,
    redZonePreservedAcrossCall:false,
    aggregateEffects:'unknown',
    variadicEffects:'unknown',
  }),
});

// x32 / x86-64 ILP32 profile (#8885). The physical carrier, register bank,
// stack alignment and 8-byte argument slots are the AMD64 SysV layout, but the
// logical `long`/pointer width is 32 bits. The classifiers honor an explicit
// `pointerBits`/`dataModel` option, so this plugin is the LP64 plugin with the
// ILP32 data model bound in — never a re-derived guess.
export const SYSV_AMD64_ILP32_ABI = new ABIPlugin({
  id:'sysv-amd64-ilp32',
  semanticVersion:'2',
  architectureId:'x86_64',
  platformPredicate:({ platform }) => !platform || ['linux','freebsd','netbsd','openbsd','solaris','unix','unknown'].includes(platform),
  callingConventions:()=>Object.freeze(['sysv-amd64-ilp32', 'sysv-x32', 'ilp32']),
  classifyArguments:(insn, opts = {}) => classifySysVAMD64Arguments(insn, { ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyCallReturn:(insn, opts = {}) => classifySysVAMD64CallReturn(insn, { ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyFunctionReturn:(opts = {}) => classifySysVAMD64FunctionReturn({ ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyEntryRegister:SYSV_AMD64_ABI.classifyEntryRegister,
  callerSaved:()=>CALLER_SAVED,
  calleeSaved:()=>CALLEE_SAVED,
  stackRules:()=>Object.freeze({
    alignment:16,
    stackGrows:'down',
    argumentSlotBytes:8,
    returnAddressBytes:8,
    calleeEntryAlignmentOffset:8,
    shadowSpaceBytes:0,
    aggregateClassification:'partial',
    variadicRegisterSaveAreaBytes:176,
    directionFlag:'clear-on-entry-and-return',
    dataModel:'ilp32',
    pointerBits:32,
  }),
  redZone:()=>128,
  unwindRules:()=>Object.freeze({ framePointer:'rbp', returnAddress:'stack', returnAddressOffset:0 }),
  defaultUnknownCallEffects:()=>Object.freeze({
    registerClobbers:CALLER_SAVED,
    physicalStateClobbers:CALLER_SAVED_PHYSICAL_STATES,
    flagClobbers:RFLAGS_CLOBBERS,
    memoryEffects:'unknown',
    mayThrow:true,
    redZonePreservedAcrossCall:false,
    aggregateEffects:'unknown',
    variadicEffects:'unknown',
  }),
});
