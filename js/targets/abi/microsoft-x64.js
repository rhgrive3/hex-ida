import { ABIPlugin } from './registry.js';
import { aggregateLayoutDescriptorPresent, canonicalAggregateLayout } from './aggregate-layout.js';

const INTEGER_ARGUMENT_REGISTERS = Object.freeze(['rcx','rdx','r8','r9']);
const VECTOR_ARGUMENT_REGISTERS = Object.freeze(['xmm0','xmm1','xmm2','xmm3']);
const RFLAGS_CLOBBERS = Object.freeze([
  'RFLAGS.CF','RFLAGS.PF','RFLAGS.AF','RFLAGS.ZF','RFLAGS.SF','RFLAGS.OF','RFLAGS.DF',
]);
const VECTOR_XMM_CALLER_SAVED = Object.freeze(Array.from({ length:6 }, (_value, index) => `xmm${index}`));
const VECTOR_XMM_CALLEE_SAVED = Object.freeze(Array.from({ length:10 }, (_value, index) => `xmm${index + 6}`));
const VECTOR_YMM_ALL = Object.freeze(Array.from({ length:16 }, (_value, index) => `ymm${index}`));
const VECTOR_ZMMH_ALL = Object.freeze(Array.from({ length:16 }, (_value, index) => `zmmh${index}`));
const PARTIAL_VECTOR_CLOBBERS = Object.freeze(
  Array.from({ length:10 }, (_value, index) => Object.freeze({
    architecturalReg:`xmm${index + 6}`,
    physicalId:`ymm${index + 6}`,
    preservedLowBits:128,
    clobberedUpperLsb:128,
    clobberedUpperBits:128,
  })),
);
const CALLER_SAVED_PHYSICAL_STATES = Object.freeze([
  'rax','rcx','rdx','r8','r9','r10','r11','rflags',
  ...RFLAGS_CLOBBERS,
  ...VECTOR_YMM_ALL,
  ...VECTOR_ZMMH_ALL,
]);
const CALLER_SAVED = Object.freeze([
  'rax','rcx','rdx','r8','r9','r10','r11','rflags',
  ...RFLAGS_CLOBBERS,
  ...VECTOR_XMM_CALLER_SAVED,
  ...VECTOR_YMM_ALL,
  ...VECTOR_ZMMH_ALL,
]);
const CALLEE_SAVED = Object.freeze([
  'rbx','rbp','rdi','rsi','rsp','r12','r13','r14','r15',
  ...VECTOR_XMM_CALLEE_SAVED,
]);
const FLOATING_SCALAR_TYPE_RE = /(?:^|\s)(?:float|floating|double|_float16|__fp16|f16|fp16|half|f32|f64)(?:\s|$)|\bfp\b/;

export function normalizeMicrosoftX64ClobberStateIds(clobbers = CALLER_SAVED) {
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
const STANDARD_CALLING_CONVENTIONS = new Set(['microsoft-x64','win64']);

export const MICROSOFT_X64_SCOPE = Object.freeze({
  scalarArguments:'exact',
  scalarReturns:'exact',
  vectorArguments:'exact-default-convention-by-reference-when-size-is-proven',
  aggregates:'exact-for-proven-trivial-8-16-32-64-bit-values-and-proven-indirect-result-cases-otherwise-partial',
  variadic:'partial-fixed-parameters-with-floating-register-mirroring',
  vectorNonvolatility:'xmm6-xmm15-low-128-bits',
  callingConvention:'microsoft-x64-or-win64-only',
});

export function callPrototypeOf(instruction, options) {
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

function canonicalConvention(value) {
  return String(value || '').trim().toLowerCase().replace(/^__/, '');
}

export function prototypeCallingConvention(prototype, options = {}) {
  const raw = options.callingConvention ?? options.convention ?? options.cc
    ?? prototype?.callingConvention ?? prototype?.convention ?? prototype?.cc ?? null;
  return canonicalConvention(raw);
}

function supportsStandardConvention(convention) {
  return !convention || STANDARD_CALLING_CONVENTIONS.has(convention);
}

function normalizedType(type) {
  return String(type || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function typeBits(type, fallback = 64) {
  /* Canonical Windows type width. `long long` is a 64-bit two-token type
   * specifier and must be resolved before the 32-bit `long` token can match
   * its first token (issue #5977). */
  const text = normalizedType(type);
  if (/\*|\b(?:pointer|ptr)\b/.test(text)) return 64;
  if (/\b(?:bool|_bool|char|int8(?:_t)?|uint8(?:_t)?|i8|u8|byte)\b/.test(text)) return 8;
  if (/\b(?:short|int16(?:_t)?|uint16(?:_t)?|i16|u16|half|fp16|f16|_float16|__fp16)\b/.test(text)) return 16;
  if (/\b(?:unsigned\s+)?long long\b|\b(?:double|int64(?:_t)?|uint64(?:_t)?|i64|u64|f64)\b/.test(text)) return 64;
  if (/\b(?:int|unsigned int|long|unsigned long|int32(?:_t)?|uint32(?:_t)?|i32|u32|float|f32)\b/.test(text)) return 32;
  return fallback;
}

export function parameterClass(parameter) {
  const type = String(parameter?.type || parameter?.name || '').trim().toLowerCase();
  const abiClass = String(parameter?.abiClass || parameter?.class || parameter?.kind || '').trim().toLowerCase();
  const pointer = parameter?.pointer === true || parameter?.isPointer === true
    || /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(`${type} ${abiClass}`);
  const aggregate = !pointer && (parameter?.aggregate === true || parameter?.isAggregate === true
    || aggregateLayoutDescriptorPresent(parameter)
    || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  /* AVX-512 intrinsics are vector types exactly like `__m128`/`__m256`;
   * omitting `__m512` sent 512-bit values down the integer scalar path. */
  const intrinsicBits = !pointer ? (/__m512/.test(type) ? 512 : /__m256/.test(type) ? 256 : /__m128/.test(type) ? 128 : null) : null;
  const vector = !pointer && (parameter?.vector === true || intrinsicBits != null
    || /vector|simd|sse|__m128|__m256|__m512/.test(`${type} ${abiClass}`));
  const floating = !aggregate && !pointer && (parameter?.floating === true || FLOATING_SCALAR_TYPE_RE.test(`${type} ${abiClass}`));
  const aggregateLayoutPresent = aggregate && aggregateLayoutDescriptorPresent(parameter);
  const aggregateLayout = aggregate && aggregateLayoutPresent ? canonicalAggregateLayout(parameter) : null;
  const aggregateLayoutProven = !aggregate || !aggregateLayoutPresent || aggregateLayout != null;
  const declaredBits = aggregateLayout?.bits ?? parameter?.bits ?? parameter?.sizeBits;
  // A declared width is authoritative only when it is a primitive,
  // positive safe integer equal to the intrinsic spelling. Any other present
  // value is contradictory evidence and must not be laundered by Number().
  const intrinsicBitsConflict = intrinsicBits != null && declaredBits != null
    && !(typeof declaredBits === 'number'
      && Number.isSafeInteger(declaredBits)
      && declaredBits > 0
      && declaredBits === intrinsicBits);
  const rawBits = Number(declaredBits ?? (pointer ? 64 : typeBits(type, intrinsicBits ?? (vector ? 128 : 64))));
  const bits = Number.isSafeInteger(rawBits) && rawBits > 0 ? Math.min(512, rawBits) : 64;
  const nonTrivialForCalls = parameter?.nonTrivialForCalls === true || parameter?.nonTrivial === true;
  const trivialForCalls = parameter?.trivialForCalls === true || parameter?.pod === true;
  return {
    type, abiClass, pointer, aggregate, vector, floating, bits,
    bitsProven:!intrinsicBitsConflict
      && (declaredBits != null || aggregateLayout != null || intrinsicBits != null),
    intrinsicBitsConflict,
    aggregateLayoutPresent, aggregateLayoutProven, aggregateLayout,
    aggregateBytes:aggregateLayout?.bytes ?? (bits > 0 ? Math.ceil(bits / 8) : null),
    nonTrivialForCalls, trivialForCalls,
  };
}

/* Return metadata uses `returnBits`, while aggregate descriptors use `bits`.
 * Check the aliases agree before canonicalizing so a conflicting nested
 * descriptor cannot be laundered by whichever spelling is read first. */
function aggregateReturnDescriptor(prototype, options = {}) {
  const source = { ...(prototype || {}) };
  const explicit = options.returnBits ?? prototype?.returnBits ?? null;
  const explicitBits = explicit == null ? null : Number(explicit);
  const sourceBits = source.bits ?? source.sizeBits ?? source.returnBits ?? null;
  const sourceBitsNumber = sourceBits == null ? null : Number(sourceBits);
  if (explicitBits != null && sourceBits != null
    && (!Number.isSafeInteger(explicitBits) || !Number.isSafeInteger(sourceBitsNumber)
      || explicitBits <= 0 || sourceBitsNumber !== explicitBits)) {
    return { present:true, layout:null, malformed:true, bits:explicitBits };
  }
  if (explicitBits != null && sourceBits == null && Number.isSafeInteger(explicitBits) && explicitBits > 0) {
    source.bits = explicitBits;
  }
  const present = aggregateLayoutDescriptorPresent(source);
  const layout = present ? canonicalAggregateLayout(source) : null;
  return { present, layout, malformed:present && layout == null,
    bits:layout?.bits ?? (Number.isSafeInteger(explicitBits) && explicitBits > 0 ? explicitBits : sourceBitsNumber) };
}

function appendSource(sources, seen, reg, bits, extra = {}) {
  const key = `${reg}:${bits}:${extra.purpose || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  sources.push({ t:'reg', reg, bits, ...extra });
}

function unsupportedConventionArguments(convention) {
  return {
    srcs:[], arguments:[], stackArguments:[], stackArgsUnknown:true,
    stackArgsMayContainPointers:true, aggregateClassification:'unknown',
    variadicClassification:'unknown', partial:true, unsupported:true,
    callingConvention:convention, reason:'microsoft-x64-calling-convention-unsupported',
    scope:MICROSOFT_X64_SCOPE, evidence:'unsupported-microsoft-x64-calling-convention',
  };
}

function conservativeUnknownArguments(extra = {}) {
  const srcs = [
    ...INTEGER_ARGUMENT_REGISTERS.map((reg) => ({ t:'reg', reg, bits:64, possible:true, mustUse:false, exact:false, certainty:'unknown' })),
    ...VECTOR_ARGUMENT_REGISTERS.map((reg) => ({ t:'reg', reg, bits:128, possible:true, mustUse:false, exact:false, certainty:'unknown' })),
  ];
  return {
    srcs,
    arguments:srcs.map((source, index) => ({
      index,
      location:'register',
      reg:source.reg,
      bits:source.bits,
      abiClass:source.reg.startsWith('xmm') ? 'unknown-vector-position' : 'unknown-integer-position',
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
    partial:true,
    scope:MICROSOFT_X64_SCOPE,
    evidence:'conservative-microsoft-x64',
    ...extra,
  };
}

/* The standard x64 aggregate-return decision, shared with conventions that
 * inherit it (for example __vectorcall returns integer-type results of
 * 8 bytes or less by value in RAX). Requires an already-canonicalized
 * descriptor so each convention keeps its own layout-evidence rules. */
export function microsoftX64AggregateReturnDecision(descriptor, prototype, options = {}) {
  if (descriptor.malformed) {
    return { kind:'unknown', partial:true, aggregate:true,
      pointeeBits:descriptor.bits ?? null, hiddenResultPossible:true,
      reason:'microsoft-x64-aggregate-return-layout-not-proven' };
  }
  const declaredBits = descriptor.bits ?? prototype?.bits;
  const bits = Number(declaredBits);
  const bitsProven = Number.isSafeInteger(bits) && bits > 0;
  const physicalBytes = descriptor.layout?.bytes ?? (bitsProven ? Math.ceil(bits / 8) : null);
  const physicalPadding = bitsProven && Number.isSafeInteger(physicalBytes)
    && physicalBytes > Math.ceil(bits / 8);
  const trivial = options.returnTrivialForCalls === true || prototype?.returnTrivialForCalls === true || prototype?.trivialForCalls === true || prototype?.pod === true;
  const nonTrivial = options.returnNonTrivialForCalls === true || prototype?.returnNonTrivialForCalls === true || prototype?.nonTrivialForCalls === true || prototype?.nonTrivial === true;
  if (bitsProven && !physicalPadding && trivial && [8,16,32,64].includes(bits)) {
    const bytes = Math.max(8, Math.ceil(bits / 8));
    return {
      kind:'direct', reg:'rax', bits, bytes, aggregate:true, abiClass:'integer-aggregate',
      pieces:[{ pieceIndex:0, order:0, reg:'rax', abiClass:'integer-aggregate', bits, bytes, byteOffset:0 }],
    };
  }
  // P1-S15-023 (tests/review-923-shard-06.test.mjs): 96 bits cannot fit
  // RAX even before padding to 16 bytes. Padding alone on <=64 data bits
  // remains insufficient to classify a return (#5590).
  if (nonTrivial || (bitsProven && (bits > 64 || (!physicalPadding && ![8,16,32,64].includes(bits))))) {
    return {
      kind:'indirect', bits:64, aggregate:true,
      pointeeBits:bitsProven ? bits : null,
      reason:nonTrivial ? 'nontrivial-aggregate-result' : 'aggregate-result-not-direct-size',
    };
  }
  return {
    kind:'unknown', partial:true, aggregate:true,
    pointeeBits:bitsProven ? bits : null,
    hiddenResultPossible:true,
    reason:'microsoft-x64-aggregate-return-classification-not-proven',
  };
}

/* Maps a return decision onto the published return-location shape. */
export function microsoftX64ReturnResult(decision) {
  if (decision.kind === 'void') return null;
  if (decision.kind === 'indirect') {
    return {
      reg:'rax', bits:64, indirect:true,
      aggregate:decision.aggregate === true,
      pointeeBits:decision.pointeeBits ?? undefined,
      hiddenResultPointer:{ input:'rcx', returned:'rax', callerAllocated:true },
      reason:decision.reason,
    };
  }
  if (decision.kind === 'direct') {
    const { kind:_kind, ...result } = decision;
    return result;
  }
  return {
    reg:null,
    partial:true,
    unsupported:decision.unsupported === true,
    // Preserve a known vector shape as diagnostic metadata, without turning
    // an unsupported return into a physical register placement.
    ...(decision.vector === true ? {
      vector:true,
      bits:Number.isSafeInteger(decision.bits) && decision.bits > 0 ? decision.bits : null,
    } : {}),
    reason:decision.reason,
    hiddenResultPossible:decision.hiddenResultPossible === true,
  };
}

// #10045: a new explicit builtin return type replaces inherited pointer
// classification, but a repeated opaque typedef retains its proven metadata.
// See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
function isExplicitBuiltinReturnType(explicitType) {
  const bareExplicitType = String(explicitType || '').toLowerCase()
    .replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g, '').replace(/\s+/g, ' ').trim();
  return /^(?:(?:signed |unsigned )?(?:char|short(?: int)?|int|long(?: int| long(?: int)?)?|__int128(?:_t)?)|u?int(?:8|16|32|64|128)(?:_t)?|[iu](?:8|16|32|64)|bool|_bool|byte|half|fp16|f16|_float16|__fp16|float|double|long double|f32|f64|__m(?:128|256|512)(?:i|d)?|ptr|pointer)$/.test(bareExplicitType);
}

function hasReturnPointerEvidence(prototype, options, type, abiClass, replacedType) {
  const effectiveClass = replacedType ? String(options.returnClass || '').trim().toLowerCase() : abiClass;
  return options.pointer === true || options.isPointer === true
    || (!replacedType && (prototype.pointer === true || prototype.isPointer === true))
    || /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(`${type} ${effectiveClass}`);
}

export function classifyMicrosoftX64ReturnDecision(prototype, options = {}) {
  if (!prototype) return { kind:'unknown', reason:'prototype-missing' };
  const convention = prototypeCallingConvention(prototype, options);
  if (!supportsStandardConvention(convention)) {
    return { kind:'unknown', partial:true, unsupported:true, convention, reason:'microsoft-x64-calling-convention-unsupported' };
  }
  const type = String(options.returnType || prototype.returnType || prototype.ret || prototype.result || '').trim().toLowerCase();
  const abiClass = String(options.returnClass || prototype.returnClass || prototype.abiClass || prototype.resultClass || '').trim().toLowerCase();
  if (options.returnsValue === false || prototype.returnsValue === false || prototype.void === true || type === 'void' || abiClass === 'void') return { kind:'void' };
  const explicitlyIndirect = prototype.indirectResult === true || abiClass === 'indirect';
  if (explicitlyIndirect && aggregateLayoutDescriptorPresent(prototype)) {
    const descriptor = aggregateReturnDescriptor(prototype, options);
    if (descriptor.malformed) return { kind:'unknown', partial:true, aggregate:true,
      pointeeBits:descriptor.bits ?? null, hiddenResultPossible:true,
      reason:'microsoft-x64-aggregate-return-layout-not-proven' };
  }
  if (explicitlyIndirect) return { kind:'indirect', bits:64, reason:'explicit-indirect-result' };
  const explicitType = typeof options.returnType === 'string' && options.returnType.trim();
  const inheritedType = normalizedType(prototype.returnType || prototype.ret || prototype.result);
  // #10045: `const  VectorPtr` and `const VectorPtr` name the same opaque
  // typedef and must retain the prototype's pointer or vector evidence.
  // See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
  const typeChanged = explicitType && normalizedType(explicitType) !== inheritedType;
  const explicitBuiltin = isExplicitBuiltinReturnType(explicitType);
  const isPointerType = hasReturnPointerEvidence(prototype, options, type, abiClass, typeChanged || explicitBuiltin);
  const aggregate = !isPointerType && (prototype.aggregate === true || prototype.isAggregate === true
    || aggregateLayoutDescriptorPresent(prototype)
    || (prototype.returnAggregate && typeof prototype.returnAggregate === 'object')
    || (Object.hasOwn(prototype, 'returnAggregate') && prototype.returnAggregate != null
      && typeof prototype.returnAggregate !== 'boolean')
    || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  if (aggregate) {
    return microsoftX64AggregateReturnDecision(aggregateReturnDescriptor(prototype, options), prototype, options);
  }
  // A generic class override (e.g. scalar) does not replace the resolved type.
  // An explicit type override, on the other hand, must not inherit stale FP/vector hints.
  const explicitClass = typeof options.returnClass === 'string' && options.returnClass.trim();
  const classIsSpecific = explicitClass && /^(?:integer|int|gpr|fp|float|floating|double|f16|fp16|half|f32|f64|_float16|__fp16|vector|simd|sse)$/i.test(explicitClass);
  // Explicitly named built-in types outrank stale prototype bank hints even
  // when the type name matches; opaque typedef names retain their evidence.
  // Width heuristics are not proof that a complete spelling is a builtin.
  const overrideTypeClass = typeChanged || classIsSpecific || explicitBuiltin
    ? [explicitType, explicitClass].filter(Boolean).join(' ').toLowerCase()
    : '';
  // The return-side vector recognizer matches the parameter-side one (#5997):
  // `__m256*` spellings are 256-bit vectors, not 128-bit or integer scalars.
  const typeAndClass = `${type} ${abiClass}`;
  const vector = !isPointerType && (options.vector === true
    || /vector|simd|sse|__m128|__m256|__m512/.test(overrideTypeClass || typeAndClass)
    || (!overrideTypeClass && options.vector !== false && prototype?.vector === true));
  const floating = !isPointerType && (vector || options.floating === true
    || FLOATING_SCALAR_TYPE_RE.test(overrideTypeClass || typeAndClass)
    || (!overrideTypeClass && options.floating !== false && prototype.floating === true));
  // A call-site options.returnBits is a return-width override with the same
  // authority as options.returnType/returnClass (#5636): it must outrank the
  // prototype's own (possibly stale/coarser) width metadata, matching the
  // aggregate return path's override-first order.
  // Do not reuse old vector width after selecting a different scalar type/class.
  const previousReturnKind = String(prototype.returnType || prototype.ret || prototype.result || '').toLowerCase() + ' ' + String(prototype.returnClass || prototype.abiClass || prototype.resultClass || '').toLowerCase();
  const replacesVector = Boolean(overrideTypeClass) && !vector
    && (prototype.vector === true || /vector|simd|sse|__m128|__m256|__m512/.test(previousReturnKind));
  const explicitTypeBits = explicitType && (explicitBuiltin || isPointerType)
    ? (!isPointerType && /__m512/i.test(explicitType) ? 512
      : !isPointerType && /__m256/i.test(explicitType) ? 256
      : !isPointerType && /__m128/i.test(explicitType) ? 128
      : typeBits(explicitType, 0))
    : 0;
  // #10045: a string "32" is not proven width metadata for a scalar override.
  // See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
  if (options.returnBits != null && !Number.isSafeInteger(options.returnBits)) {
    return { kind:'unknown', hiddenResultPossible:true, partial:true, unsupported:true, reason:'microsoft-x64-overridden-return-width-not-proven' };
  }
  const selectedBits = replacesVector
    ? (options.returnBits ?? explicitTypeBits)
    : (options.returnBits == null && explicitTypeBits > 0 ? explicitTypeBits : undefined);
  if (replacesVector &&
      (!Number.isSafeInteger(selectedBits) || selectedBits <= 0 || selectedBits > 64)) {
    return { kind:'unknown', partial:true, unsupported:true, hiddenResultPossible:true,
        reason:'microsoft-x64-overridden-return-width-not-proven' };
  }
  const rawBits = Number(selectedBits ?? options.returnBits ?? prototype.returnBits ?? prototype.bits ?? typeBits(type, vector ? 128 : 64));
  const bitsProven = selectedBits != null || prototype.returnBits != null || prototype.bits != null || options.returnBits != null;
  const wideVectorCheckText = overrideTypeClass || typeAndClass;
  const wideVectorBits = (isPointerType || replacesVector) ? null : /__m512/.test(wideVectorCheckText) ? 512
    : /__m256/.test(wideVectorCheckText) ? 256
    : vector && bitsProven && Number.isSafeInteger(rawBits) && rawBits > 128 ? rawBits : null;
  if (wideVectorBits != null) {
    return { kind:'unknown', partial:true, unsupported:true, vector:true, bits:wideVectorBits,
      hiddenResultPossible:true,
      reason:'microsoft-x64-wide-vector-return-not-modeled' };
  }
  const bits = Number.isSafeInteger(rawBits) && rawBits > 0 ? Math.min(128, rawBits) : 64;
  if (floating) return { kind:'direct', reg:'xmm0', bits };
  if (type || abiClass || options.returnsValue === true || prototype.returnsValue === true) return { kind:'direct', reg:'rax', bits };
  return { kind:'unknown', reason:'return-value-evidence-missing' };
}

export function classifyMicrosoftX64Arguments(instruction, options = {}) {
  const prototype = callPrototypeOf(instruction, options);
  const convention = prototypeCallingConvention(prototype, options);
  if (!supportsStandardConvention(convention)) return unsupportedConventionArguments(convention);
  const parameters = parameterList(prototype);
  if (!parameters) return conservativeUnknownArguments();

  const returnDecision = classifyMicrosoftX64ReturnDecision(prototype, options);
  if (returnDecision.kind === 'unknown' && returnDecision.hiddenResultPossible) {
    return conservativeUnknownArguments({
      reason:returnDecision.reason,
      hiddenResultPossible:true,
      returnClassification:'partial-hidden-result-possible',
    });
  }

  const variadic = prototype?.variadic === true || prototype?.varargs === true;
  const srcs = [];
  const seenSources = new Set();
  const arguments_ = [];
  const stackArguments = [];
  let aggregatePartial = false;
  let aggregateProven = false;
  let stackArgsMayContainPointers = false;
  let stackArgsUnknown = variadic;
  const indirectResult = returnDecision.kind === 'indirect';
  const positionBias = indirectResult ? 1 : 0;
  if (indirectResult) {
    appendSource(srcs, seenSources, INTEGER_ARGUMENT_REGISTERS[0], 64, { purpose:'indirect-result', possible:false, mustUse:true });
    arguments_.push({
      index:-1,
      role:'indirect-result',
      location:'register',
      reg:INTEGER_ARGUMENT_REGISTERS[0],
      abiClass:'pointer',
      pointer:true,
      bits:64,
      hidden:true,
      callerAllocatedResultStorage:true,
      possible:false,
      mustUse:true,
    });
    stackArgsMayContainPointers = true;
  }

  parameters.forEach((parameter, index) => {
    const classified = parameterClass(parameter);
    const position = index + positionBias;
    const registerPosition = position < 4;
    /* An intrinsic vector spelling and a conflicting declared width cannot
     * both be true; fail closed instead of publishing a placement for an
     * impossible type. */
    if (classified.intrinsicBitsConflict) {
      aggregatePartial = true;
      const candidateRegisters = registerPosition
        ? [INTEGER_ARGUMENT_REGISTERS[position], VECTOR_ARGUMENT_REGISTERS[position]] : [];
      if (registerPosition) {
        appendSource(srcs, seenSources, candidateRegisters[0], 64, {
          purpose:'vector-width-conflict-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown',
        });
        appendSource(srcs, seenSources, candidateRegisters[1], 128, {
          purpose:'vector-width-conflict-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown',
        });
      }
      stackArgsUnknown = true;
      arguments_.push({
        index, location:'unknown', candidateRegisters,
        stackPossible:true, abiClass:'vector-width-conflict', pointer:false,
        bits:classified.bits, partial:true, possible:true, mustUse:false,
        exact:false, certainty:'unknown',
        reason:'microsoft-x64-intrinsic-vector-width-conflict',
      });
      return;
    }
    if (classified.aggregate && !classified.aggregateLayoutProven) {
      aggregatePartial = true;
      const entry = {
        index, location:'unknown', candidateRegisters:registerPosition
          ? [INTEGER_ARGUMENT_REGISTERS[position], VECTOR_ARGUMENT_REGISTERS[position]] : [],
        stackPossible:true, abiClass:'aggregate-layout-unproven', pointer:true,
        bits:classified.bits, partial:true, possible:true, mustUse:false,
        exact:false, certainty:'unknown',
        reason:'microsoft-x64-aggregate-layout-not-proven',
      };
      arguments_.push(entry);
      stackArgsMayContainPointers = true;
      stackArgsUnknown = true;
      return;
    }
    if (classified.aggregate || classified.vector) {
      const physicalPadding = classified.aggregate && classified.aggregateBytes > Math.ceil(classified.bits / 8);
      const exactSmallAggregate = classified.aggregate && !physicalPadding
        && classified.bitsProven && classified.trivialForCalls
        && [8,16,32,64].includes(classified.bits);
      const exactIndirect = classified.bitsProven
        && (classified.vector || classified.nonTrivialForCalls || ![8,16,32,64].includes(classified.bits));
      if (!exactSmallAggregate && !exactIndirect) {
        aggregatePartial = true;
        if (registerPosition) {
          const candidates = [INTEGER_ARGUMENT_REGISTERS[position], VECTOR_ARGUMENT_REGISTERS[position]];
          appendSource(srcs, seenSources, candidates[0], 64, { purpose:'aggregate-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
          appendSource(srcs, seenSources, candidates[1], 128, { purpose:'aggregate-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
          arguments_.push({
            index, location:'unknown', candidateRegisters:candidates, stackPossible:false,
            abiClass:'aggregate-unclassified-partial', pointer:true, bits:classified.bits,
            partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
          });
        } else {
          const offset = 32 + (position - 4) * 8;
          const entry = {
            index, location:'stack', offset, offsetBase:'caller-stack-before-call', calleeEntryOffset:offset + 8,
            bytes:8, abiClass:'aggregate-unclassified-partial', pointer:true, bits:classified.bits,
            partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
          };
          arguments_.push(entry); stackArguments.push(entry);
        }
        stackArgsMayContainPointers = true;
        return;
      }
      const indirect = !exactSmallAggregate;
      aggregateProven = true;
      // A by-reference vector temporary keeps the intrinsic vector alignment.
      const temporaryAlignment = indirect
        ? (classified.vector ? Math.max(16, Math.ceil(classified.bits / 8)) : 16)
        : undefined;
      const abiValueClass = indirect ? (classified.vector ? 'vector-indirect' : 'aggregate-indirect') : 'integer-aggregate';
      if (registerPosition) {
        const reg = INTEGER_ARGUMENT_REGISTERS[position];
        appendSource(srcs, seenSources, reg, indirect ? 64 : classified.bits, {
          purpose:indirect ? 'by-reference-argument' : 'integer-aggregate', possible:false, mustUse:true,
        });
          arguments_.push({
          index, location:'register', reg, aggregate:true, abiClass:abiValueClass, pointer:indirect,
          bits:indirect ? 64 : classified.bits,
          bytes:indirect ? 8 : Math.max(8, Math.ceil(classified.bits / 8)),
          pointeeBits:indirect ? classified.bits : undefined,
          requiredTemporaryAlignment:temporaryAlignment,
          pieces:[{ pieceIndex:0, order:0, reg, abiClass:abiValueClass,
            bits:indirect ? 64 : classified.bits,
            bytes:indirect ? 8 : Math.max(8, Math.ceil(classified.bits / 8)), byteOffset:0 }],
          possible:false, mustUse:true,
        });
      } else {
        const offset = 32 + (position - 4) * 8;
        const entry = {
          index, location:'stack', offset, offsetBase:'caller-stack-before-call', calleeEntryOffset:offset + 8, aggregate:true,
          bytes:8, abiClass:abiValueClass, pointer:indirect,
          bits:indirect ? 64 : classified.bits,
          pointeeBits:indirect ? classified.bits : undefined,
          requiredTemporaryAlignment:temporaryAlignment,
          pieces:[{ pieceIndex:0, order:0, stackOffset:offset, abiClass:abiValueClass,
            bits:indirect ? 64 : classified.bits, bytes:8, byteOffset:0 }],
          possible:false, mustUse:true,
        };
        arguments_.push(entry); stackArguments.push(entry);
      }
      stackArgsMayContainPointers ||= indirect || classified.pointer;
      return;
    }

    if (registerPosition) {
      if (classified.floating) {
        const reg = VECTOR_ARGUMENT_REGISTERS[position];
        appendSource(srcs, seenSources, reg, classified.bits, { possible:false, mustUse:true });
        const entry = {
          index, location:'register', reg, abiClass:'fp', pointer:false,
          bits:classified.bits, possible:false, mustUse:true,
        };
        if (variadic) {
          entry.mirrorReg = INTEGER_ARGUMENT_REGISTERS[position];
          appendSource(srcs, seenSources, entry.mirrorReg, 64, {
            purpose:'variadic-floating-mirror', possible:false, mustUse:true,
          });
        }
        arguments_.push(entry);
      } else {
        const reg = INTEGER_ARGUMENT_REGISTERS[position];
        appendSource(srcs, seenSources, reg, 64, { possible:false, mustUse:true });
        arguments_.push({
          index, location:'register', reg,
          abiClass:classified.pointer ? 'pointer' : 'integer',
          pointer:classified.pointer, bits:classified.bits,
          possible:false, mustUse:true,
        });
      }
      return;
    }

    const offset = 32 + (position - 4) * 8;
    const entry = {
      index, location:'stack', offset, offsetBase:'caller-stack-before-call', calleeEntryOffset:offset + 8,
      bytes:8, abiClass:classified.floating ? 'fp' : classified.pointer ? 'pointer' : 'integer',
      pointer:classified.pointer, bits:classified.bits, possible:false, mustUse:true,
    };
    stackArguments.push(entry);
    arguments_.push(entry);
    stackArgsMayContainPointers ||= classified.pointer;
  });

  // Preserve the later #940 fix: unknown variadic arguments after the fixed
  // parameter list can occupy the remaining position-paired GPR/XMM slots.
  const variadicRegisterFrontier = [];
  if (variadic) {
    const firstUnknownPosition = parameters.length + positionBias;
    for (let position = firstUnknownPosition; position < 4; position++) {
      const gpr = INTEGER_ARGUMENT_REGISTERS[position];
      const xmm = VECTOR_ARGUMENT_REGISTERS[position];
      appendSource(srcs, seenSources, gpr, 64, { purpose:'variadic-tail-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
      appendSource(srcs, seenSources, xmm, 128, { purpose:'variadic-tail-candidate', possible:true, mustUse:false, exact:false, certainty:'unknown' });
      const frontier = {
        position,
        index:position - positionBias,
        location:'unknown-register',
        candidateRegisters:[gpr,xmm],
        abiClass:'variadic-tail-candidate',
        partial:true,
        variadic:true,
        possible:true,
        mustUse:false,
        exact:false,
        certainty:'unknown',
        floatingMirrorRegister:gpr,
      };
      variadicRegisterFrontier.push(frontier);
      arguments_.push(frontier);
    }
  }

  return {
    srcs,
    arguments:arguments_,
    stackArguments,
    variadicRegisterFrontier,
    stackArgsUnknown,
    stackArgsMayContainPointers:stackArgsMayContainPointers || variadic,
    aggregateClassification:aggregatePartial ? 'partial-unproven' : aggregateProven ? 'proven' : 'not-required',
    variadicClassification:variadic ? 'partial-fixed-parameters-with-floating-mirroring' : 'not-variadic',
    returnClassification:returnDecision.kind,
    partial:aggregatePartial || variadic,
    scope:MICROSOFT_X64_SCOPE,
    evidence:'prototype-microsoft-x64',
  };
}

function classifyReturn(prototype, options = {}) {
  return microsoftX64ReturnResult(classifyMicrosoftX64ReturnDecision(prototype, options));
}

export function classifyMicrosoftX64CallReturn(instruction, options = {}) {
  return classifyReturn(callPrototypeOf(instruction, options), options);
}

export function classifyMicrosoftX64FunctionReturn(options = {}) {
  return classifyReturn(options.functionPrototype || options.prototype || {}, options);
}

export const MICROSOFT_X64_ABI = new ABIPlugin({
  id:'microsoft-x64',
  semanticVersion:'3',
  architectureId:'x86_64',
  platformPredicate:({ platform }) => ['windows','win32','windows-nt','pe'].includes(platform),
  callingConventions:()=>Object.freeze(['microsoft-x64','win64']),
  classifyArguments:classifyMicrosoftX64Arguments,
  classifyCallReturn:classifyMicrosoftX64CallReturn,
  classifyFunctionReturn:classifyMicrosoftX64FunctionReturn,
  classifyEntryRegister:(reg) => {
    if (typeof reg !== 'string') return { kind:'incoming-register-state', reg:'' };
    const id = reg.toLowerCase();
    const integerIndex = INTEGER_ARGUMENT_REGISTERS.indexOf(id);
    if (integerIndex >= 0) return { kind:'argument', reg:id, index:integerIndex, abiClass:'integer' };
    const vectorIndex = VECTOR_ARGUMENT_REGISTERS.indexOf(id);
    if (vectorIndex >= 0) return { kind:'argument', reg:id, index:vectorIndex, abiClass:'fp-or-vector' };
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
    shadowSpaceBytes:32,
    firstStackArgumentOffset:40,
    redZoneBytes:0,
    aggregateClassification:'partial',
    nonvolatileVectorRegisters:Object.freeze(Array.from({ length:10 }, (_value, index) => `xmm${index + 6}`)),
    nonvolatileVectorBits:128,
    volatileVectorUpperState:'ymm0-ymm15-upper-128-bits',
    mxcsrVolatileBits:Object.freeze([0,1,2,3,4,5]),
    mxcsrNonvolatileBits:Object.freeze([6,7,8,9,10,11,12,13,14,15]),
  }),
  redZone:()=>0,
  unwindRules:()=>Object.freeze({ framePointer:'rbp', returnAddress:'stack', returnAddressOffset:0, homeSpaceBytes:32 }),
  defaultUnknownCallEffects:()=>Object.freeze({
    registerClobbers:CALLER_SAVED,
    physicalStateClobbers:CALLER_SAVED_PHYSICAL_STATES,
    flagClobbers:RFLAGS_CLOBBERS,
    partialVectorClobbers:PARTIAL_VECTOR_CLOBBERS,
    memoryEffects:'unknown',
    mayThrow:true,
    shadowSpaceRequired:true,
    aggregateEffects:'unknown',
    variadicEffects:'unknown',
    vectorUpperEffects:'clobbered',
    mxcsrStatusEffects:'unknown',
  }),
});
