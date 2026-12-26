import { ABIPlugin } from './registry.js';
import { aggregateLayoutDescriptorPresent, canonicalAggregateLayout } from './aggregate-layout.js';

/**
 * RISC-V psABI integer calling conventions for RV64.
 *
 * Authority: "RISC-V ELF psABI specification", Integer Calling Convention and
 * the LP64/LP64F/LP64D hardware floating-point variants.
 *
 * Register identities here are canonical physical ids (`x10`, `x2`, ...) with
 * the psABI alias recorded alongside, because `a0` and `x10` are the same
 * machine location and the semantic layer must never treat them as two.
 *
 * This file contains no instruction knowledge. Which instruction writes a link
 * register is the architecture's business; which register a call *convention*
 * designates as the return address is this file's business.
 */

const XLEN = 64;
const UNION_TYPE = /^(?:(?:const|volatile|restrict)\s+)*union\b/i;

/* Integer Calling Convention: a0-a7 are x10-x17. */
const INTEGER_ARGUMENT_REGISTERS = Object.freeze(['x10','x11','x12','x13','x14','x15','x16','x17']);
/* Values up to 2*XLEN are returned in a0-a1. */
const INTEGER_RETURN_REGISTERS = Object.freeze(['x10','x11']);
/* fa0-fa7 for the hardware-float variants. */
const FLOAT_ARGUMENT_REGISTERS = Object.freeze(['f10','f11','f12','f13','f14','f15','f16','f17']);
/* psABI floating-point register convention. */
const FLOAT_CALLER_SAVED = Object.freeze([
  'f0','f1','f2','f3','f4','f5','f6','f7',
  ...FLOAT_ARGUMENT_REGISTERS,
  'f28','f29','f30','f31',
]);
const FLOAT_CALLEE_SAVED = Object.freeze([
  'f8','f9','f18','f19','f20','f21','f22','f23','f24','f25','f26','f27',
]);
const ALL_FLOAT_REGISTERS = Object.freeze(Array.from({ length:32 }, (_, index) => `f${index}`));
const VECTOR_ARGUMENT_REGISTERS = Object.freeze(Array.from({ length:16 }, (_unused, index) => `v${8 + index}`));
const VECTOR_VARIANT_CALLEE_SAVED = Object.freeze([
  ...Array.from({ length:7 }, (_unused, index) => `v${1 + index}`),
  ...Array.from({ length:8 }, (_unused, index) => `v${24 + index}`),
]);
// psABI vector calling convention variant: v0 and v8-v23 (the vector argument
// window) are caller-clobbered; v1-v7 and v24-v31 are callee-saved. `vstart`
// is deliberately absent from every preservation list: per the psABI it is
// not a plain caller-saved register but a dedicated zero-on-call-boundary
// contract (see RISCV_VECTOR_VSTART_CONTRACT) (#5707).
const VECTOR_VARIANT_CALLER_SAVED = Object.freeze([
  'v0', ...VECTOR_ARGUMENT_REGISTERS, 'vl', 'vtype', 'vxrm', 'vxsat',
]);
// Standard psABI vector convention: v0-v31 are all temporaries (not preserved
// across calls) and vl/vtype/vxrm/vxsat carry no cross-call guarantee, so an
// unknown call may clobber all of them regardless of the float ABI in force
// (#5707).
const ALL_VECTOR_REGISTERS = Object.freeze(Array.from({ length:32 }, (_unused, index) => `v${index}`));
const VECTOR_CSR_CALLER_SAVED = Object.freeze(['vl', 'vtype', 'vxrm', 'vxsat']);

// Keep the registry vocabulary and both argument/return classifiers on one
// alias set. LLVM/Clang commonly emits the underscore spelling while the
// repository's canonical ABI identity uses the hyphen spelling.
export const RISCV_VECTOR_CALLING_CONVENTION_ALIASES = Object.freeze([
  'riscv-vector-variant', 'riscv_vector_cc',
]);

function canonicalRiscvVectorCallingConvention(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'riscv_vector_cc' ? 'riscv-vector-variant' : text;
}

const ABI_ALIAS = Object.freeze({
  x1:'ra', x2:'sp', x3:'gp', x4:'tp', x5:'t0', x6:'t1', x7:'t2', x8:'s0', x9:'s1',
  x10:'a0', x11:'a1', x12:'a2', x13:'a3', x14:'a4', x15:'a5', x16:'a6', x17:'a7',
  x18:'s2', x19:'s3', x20:'s4', x21:'s5', x22:'s6', x23:'s7', x24:'s8', x25:'s9',
  x26:'s10', x27:'s11', x28:'t3', x29:'t4', x30:'t5', x31:'t6',
});

/* ra and the temporaries/argument registers are caller-saved. */
const CALLER_SAVED = Object.freeze([
  'x1', 'x5', 'x6', 'x7', 'x28', 'x29', 'x30', 'x31',
  ...INTEGER_ARGUMENT_REGISTERS,
]);
/* sp and s0-s11 are callee-saved. */
const CALLEE_SAVED = Object.freeze(['x2', 'x8', 'x9', 'x18','x19','x20','x21','x22','x23','x24','x25','x26','x27']);
/*
 * x0 is hardwired zero, gp and tp are reserved by the psABI for the global and
 * thread pointers and are not allocatable by the compiler. They are neither
 * caller- nor callee-saved: nothing may assume anything about them across a
 * call beyond their reserved role.
 */
const UNALLOCATABLE = Object.freeze(['x0', 'x3', 'x4']);

export function riscvTypeBits(type, fallback = XLEN) {
  const text = String(type || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  const bitInt = /(?:^|\s)(?:unsigned\s+)?_bitint\s*\(\s*(\d+)\s*\)/.exec(text);
  if (bitInt) {
    const bits = Number(bitInt[1]);
    return Number.isSafeInteger(bits) && bits > 0 && bits <= 1_000_000 ? bits : fallback;
  }
  if (/\*|\b(?:pointer|ptr|uintptr_t|intptr_t)\b/.test(text)) return XLEN;
  // Longest/compound spellings precede their component words. This avoids
  // matching `long double` as `double`/`long` and `__int128` as fallback XLEN.
  if (/\blong double\b/.test(text)) return 128;
  if (/\b(?:unsigned\s+)?__int128\b|\b(?:u?int128(?:_t)?)\b/.test(text)) return 128;
  if (/\b(?:_float16|__fp16|__bf16|bfloat16)\b/.test(text)) return 16;
  if (/\bdouble\b/.test(text)) return 64;
  if (/\bfloat\b/.test(text)) return 32;
  if (/\b(?:unsigned\s+)?long long\b|\b(?:unsigned\s+)?long\b|\b(?:u?int64(?:_t)?)\b/.test(text)) return 64;
  if (/\b(?:unsigned\s+)?int\b|\b(?:u?int32(?:_t)?)\b/.test(text)) return 32;
  if (/\b(?:unsigned\s+)?short\b|\b(?:u?int16(?:_t)?)\b/.test(text)) return 16;
  if (/\b(?:bool|_bool|signed char|unsigned char|char|u?int8(?:_t)?)\b/.test(text)) return 8;
  return fallback;
}

function isFloatingType(type) {
  const text = String(type || '').toLowerCase();
  return /\b(?:long double|double|float|_float16|__fp16|__bf16|bfloat16)\b/.test(text);
}

function vectorDescriptor(parameter) {
  const type = String(parameter?.type || '').toLowerCase();
  const abiClass = String(parameter?.abiClass || parameter?.class || parameter?.kind || '').toLowerCase();
  const vector = parameter?.vector === true || parameter?.isVector === true
    || /\b(?:vbool(?:1|2|4|8|16|32|64)_t|v(?:u?int|float)\d+mf?\d+(?:x\d+)?_t|vector)\b/.test(type)
    || /vector/.test(abiClass);
  if (!vector) return null;
  const mask = parameter?.mask === true || parameter?.vectorMask === true || /\bvbool|mask/.test(`${type} ${abiClass}`);
  const explicitLmulRaw = parameter?.lmul ?? parameter?.LMUL;
  const explicitLmul = Number(explicitLmulRaw);
  const parsed = /m(1|2|4|8)(?:_t|\b)/.exec(type);
  // Standard RVV tuple typedefs spell the group multiplier and field count as
  // `m<LMUL>x<NFIELDS>` (e.g. vint32m2x3_t). The bare `m<LMUL>(?:_t|\b)` scan
  // cannot match them — 'm2' is followed by 'x' — and without an NFIELDS path
  // the tuple silently degraded to LMUL=1/NFIELDS=1, i.e. one register for a
  // 6-register tuple (#5628). The descriptor must never reconcile conflicting
  // evidence or out-of-range NFIELDS silently: both fail closed as `conflict`
  // so placement stays partial instead of minting an exact group (#5628).
  const tupleMatch = /m(f?)(1|2|4|8)x(\d+)(?:_t|\b)/.exec(type);
  // A spelling that carries the tuple shape (m<LMUL>x<NFIELDS>_t) but parses to
  // no valid descriptor (nonstandard m3x2/m9x2) is conflicting evidence — never
  // a default 1/1 group, and never an integer-convention exact fallback (#6018).
  // Fractional tuple LMULs (e.g. vint8mf8x2_t) occupy one register per field with
  // 1-register alignment, so their occupancy multiplier normalizes to 1; the
  // explicit-metadata conflict comparison still sees that normalized value.
  const tupleShaped = /mf?\d+x\d+_t/.test(type);
  const tupleFractional = tupleMatch?.[1] === 'f';
  const parsedLmul = tupleMatch
    ? (tupleFractional ? 1 : Number(tupleMatch[2]))
    : parsed ? Number(parsed[1]) : null;
  const parsedNf = tupleMatch ? Number(tupleMatch[3]) : null;
  const explicitLmulValid = Number.isInteger(explicitLmul) && [1,2,4,8].includes(explicitLmul);
  let conflict = false;
  if (tupleShaped && !tupleMatch) conflict = true;
  else if (explicitLmulRaw != null && !explicitLmulValid) conflict = true;
  else if (explicitLmulValid && parsedLmul != null && parsedLmul !== explicitLmul) conflict = true;
  const lmul = explicitLmulValid ? explicitLmul : parsedLmul ?? 1;
  const explicitNfRaw = parameter?.tupleCount ?? parameter?.nf;
  const explicitNf = Number(explicitNfRaw);
  let tupleCount;
  if (explicitNfRaw == null) {
    tupleCount = parsedNf ?? 1;
  } else if (Number.isSafeInteger(explicitNf) && explicitNf >= 1 && explicitNf <= 8) {
    tupleCount = explicitNf;
    if (parsedNf != null && parsedNf !== explicitNf) conflict = true;
  } else {
    conflict = true;
  }
  if (parsedNf != null && (parsedNf < 1 || parsedNf > 8 || parsedLmul * parsedNf > 8)) conflict = true;
  const fixedLength = parameter?.fixedLengthVector === true || /fixed[-_ ]?length/.test(abiClass);
  if (mask && fixedLength) conflict = true;
  const descriptor = { mask, lmul, tupleCount, fixedLength };
  // The fixed-length variant derives its register group from the type size and
  // ABI_VLEN, so an explicit LMUL is only *comparison* evidence against that
  // derived group and is published for this variant alone. Other variants keep
  // their pinned descriptor shape (#5616).
  if (fixedLength) descriptor.explicitLmul = explicitLmulValid ? explicitLmul : null;
  if (conflict) descriptor.conflict = true;
  return descriptor;
}

function fixedVectorRegisterGroup(bits, abiVlen) {
  if (!Number.isSafeInteger(bits) || bits <= 0 || !Number.isSafeInteger(abiVlen) || abiVlen <= 0) return null;
  const regs = Math.ceil(bits / abiVlen);
  if (regs <= 1) return 1;
  if (regs <= 2) return 2;
  if (regs <= 4) return 4;
  if (regs <= 8) return 8;
  return null;
}

function aggregateMembers(parameter) {
  const candidates = parameter?.members ?? parameter?.fields ?? parameter?.layout?.fields ?? parameter?.layout?.members;
  return Array.isArray(candidates) && candidates.length ? candidates : null;
}

function aggregateMemberByteOffset(member) {
  const raw = member?.byteOffset ?? member?.offsetBytes ?? member?.offset
    ?? member?.layout?.byteOffset ?? member?.layout?.offset;
  const offset = Number(raw);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
}

/* A member list is not a complete physical layout.  Exact hard-float
 * flattening requires explicit ordered, gap-free member byte spans. */
function aggregateMemberLayout(members, classifiedMembers) {
  if (!Array.isArray(members) || !Array.isArray(classifiedMembers)
    || members.length !== classifiedMembers.length || !members.length) return null;
  let cursor = 0;
  for (let index = 0; index < members.length; index += 1) {
    const offset = aggregateMemberByteOffset(members[index]);
    const bits = classifiedMembers[index]?.bits;
    const declaredBytes = members[index]?.bytes ?? members[index]?.sizeBytes
      ?? members[index]?.length ?? members[index]?.layout?.bytes
      ?? members[index]?.layout?.sizeBytes;
    const bytes = declaredBytes == null ? Math.ceil(Number(bits) / 8) : Number(declaredBytes);
    if (offset == null || !Number.isSafeInteger(bits) || bits <= 0
      || !Number.isSafeInteger(bytes) || bytes <= 0 || Math.ceil(bits / 8) > bytes
      || offset !== cursor) return null;
    cursor += bytes;
  }
  return { bytes:cursor };
}

function callSymbol(instruction, options) {
  const target = instruction?.callTarget ?? null;
  if (target == null) return null;
  try {
    const direct = options?.symbolForAddress?.(target, instruction);
    if (direct) return direct;
  } catch {}
  const symbols = options?.binaryImage?.symbols;
  if (Array.isArray(symbols)) {
    let key;
    try { key = BigInt(target); } catch { return null; }
    return symbols.find((symbol) => {
      if (symbol?.address == null) return false;
      try { return BigInt(symbol.address) === key; } catch { return false; }
    }) || null;
  }
  return null;
}

function vectorVariantRequested(instruction, options, prototype) {
  const explicit = canonicalRiscvVectorCallingConvention(
    instruction?.callingConvention || prototype?.callingConvention || options?.callingConvention,
  );
  if (explicit === 'riscv-vector-variant') return true;
  return callSymbol(instruction, options)?.riscvVariantCc === true;
}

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

function parameterClass(parameter) {
  const type = String(parameter?.type || parameter?.name || '').trim().toLowerCase();
  const abiClass = String(parameter?.abiClass || parameter?.class || parameter?.kind || '').trim().toLowerCase();
  const pointer = parameter?.pointer === true || parameter?.isPointer === true
    || /\*|\b(?:pointer|ptr|object)\b/.test(`${type} ${abiClass}`);
  const aggregate = !pointer && (parameter?.aggregate === true || parameter?.isAggregate === true
    || aggregateLayoutDescriptorPresent(parameter) || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
  const vector = !pointer && !aggregate ? vectorDescriptor(parameter) : null;
  const floating = !pointer && !aggregate && !vector && (parameter?.floating === true || isFloatingType(type) || /\bfp\b/.test(abiClass));
  const declaredBits = parameter?.bits ?? parameter?.sizeBits;
  // Width aliases must agree when several are declared: a silent `bits`-wins
  // pick would launder conflicting evidence into an exact placement (#5713).
  const declaredWidthAliases = [parameter?.bits, parameter?.sizeBits].filter((alias) => alias != null);
  const widthConflict = declaredWidthAliases.length > 1
    && new Set(declaredWidthAliases.map((alias) => Number(alias))).size > 1;
  // Exact placement of a fixed-length vector needs a *declared* width: the
  // type name alone carries no size, so the riscvTypeBits fallback must not
  // stand in for one (#5713).
  const bitsDeclared = !widthConflict && declaredBits != null
    && Number.isSafeInteger(Number(declaredBits)) && Number(declaredBits) > 0;
  const aggregateLayout = aggregate ? canonicalAggregateLayout(parameter) : null;
  const aggregateExtent = aggregateLayout ?? (aggregate ? aggregateUnionExtent(parameter) : null);
  const aggregateLayoutProven = !aggregate || aggregateExtent != null;
  const declaredBitsNumber = Number(aggregateExtent?.bits ?? declaredBits);
  const rawBits = aggregate
    ? aggregateLayoutProven ? declaredBitsNumber : 0
    : Number(declaredBits ?? (pointer ? XLEN : riscvTypeBits(type, XLEN)));
  const bits = Number.isSafeInteger(rawBits) && rawBits > 0 ? Math.min(1_000_000, rawBits) : 0;
  const bytes = aggregate
    ? aggregateExtent?.bytes ?? (bits > 0 ? Math.ceil(bits / 8) : 0)
    : bits > 0 ? Math.ceil(bits / 8) : 0;
  // C++ call-triviality evidence: positive proof only. Absence cannot prove
  // triviality, while any explicit nontrivial evidence selects the sound
  // by-reference convention (#5623).
  const nonTrivialForCalls = aggregate && (parameter?.nonTrivialForCalls === true || parameter?.nonTrivial === true);
  return { type, abiClass, pointer, aggregate, aggregateLayoutProven, aggregateLayout, floating, vector, bits, bytes, nonTrivialForCalls, bitsDeclared, widthConflict };
}

function aggregateIsUnion(parameter) {
  const type = String(parameter?.returnType || parameter?.type || parameter?.name || '').trim().toLowerCase();
  const abiClass = String(parameter?.abiClass || parameter?.class || parameter?.kind || '').trim().toLowerCase();
  return UNION_TYPE.test(type) || abiClass === 'union';
}

function aggregateUnionExtent(parameter) {
  if (!aggregateIsUnion(parameter) || parameter == null || typeof parameter !== 'object' || Array.isArray(parameter)) return null;
  if (Object.hasOwn(parameter, 'layout')
    && (parameter.layout == null || typeof parameter.layout !== 'object' || Array.isArray(parameter.layout))) return null;
  if (Object.hasOwn(parameter, 'returnAggregate') && parameter.returnAggregate != null
    && typeof parameter.returnAggregate !== 'boolean'
    && (typeof parameter.returnAggregate !== 'object' || Array.isArray(parameter.returnAggregate))) return null;

  const owners = [parameter];
  const addOwner = (owner) => {
    if (owner == null || typeof owner !== 'object' || Array.isArray(owner) || owners.includes(owner)) return;
    owners.push(owner);
  };
  addOwner(parameter.layout);
  if (parameter.returnAggregate && typeof parameter.returnAggregate === 'object') {
    addOwner(parameter.returnAggregate);
    addOwner(parameter.returnAggregate.layout);
  }

  const exactPositiveAlias = (aliases) => {
    let value = null;
    let present = false;
    for (const owner of owners) {
      for (const alias of aliases) {
        if (!Object.hasOwn(owner, alias)) continue;
        present = true;
        const candidate = owner[alias];
        if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate <= 0) return null;
        if (value != null && candidate !== value) return null;
        value = candidate;
      }
    }
    return present ? value : null;
  };

  const bits = exactPositiveAlias(['bits', 'sizeBits', 'returnBits']);
  const bytes = exactPositiveAlias(['bytes', 'sizeBytes']);
  if (bits == null || bytes == null || Math.ceil(bits / 8) > bytes) return null;

  const memberSpan = (member) => {
    if (member == null || typeof member !== 'object' || Array.isArray(member)) return null;
    if (Object.hasOwn(member, 'layout')
      && (member.layout == null || typeof member.layout !== 'object' || Array.isArray(member.layout))) return null;
    const memberOwners = [member];
    if (member.layout && typeof member.layout === 'object') memberOwners.push(member.layout);
    const exactAlias = (aliases, { positive = true } = {}) => {
      let value = null;
      let present = false;
      for (const owner of memberOwners) {
        for (const alias of aliases) {
          if (!Object.hasOwn(owner, alias)) continue;
          present = true;
          const candidate = owner[alias];
          if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate)
            || (positive ? candidate <= 0 : candidate < 0)) return { valid:false, present:true, value:null };
          if (value != null && candidate !== value) return { valid:false, present:true, value:null };
          value = candidate;
        }
      }
      return { valid:true, present, value };
    };
    const offset = exactAlias(['byteOffset', 'offsetBytes', 'offset'], { positive:false });
    const memberBits = exactAlias(['bits', 'sizeBits']);
    const memberBytes = exactAlias(['bytes', 'sizeBytes', 'length']);
    if (!offset.valid || !offset.present || !memberBits.valid || !memberBytes.valid
      || (!memberBits.present && !memberBytes.present)) return null;
    const spanBytes = memberBytes.present ? memberBytes.value : Math.ceil(memberBits.value / 8);
    if (memberBits.present && Math.ceil(memberBits.value / 8) > spanBytes) return null;
    return { offset:offset.value, bytes:spanBytes };
  };

  for (const owner of owners) {
    for (const alias of ['members', 'fields', 'elements']) {
      if (!Object.hasOwn(owner, alias)) continue;
      const descriptors = owner[alias];
      if (typeof descriptors === 'number' && Number.isSafeInteger(descriptors) && descriptors >= 0) continue;
      if (!Array.isArray(descriptors) || descriptors.length === 0) return null;
      for (const member of descriptors) {
        const span = memberSpan(member);
        if (!span || span.bytes > bytes || span.offset > bytes - span.bytes) return null;
      }
    }
  }
  return { bits, bytes };
}

/*
 * psABI hardware floating-point flattening recurses through the full
 * struct/array hierarchy. Keep this decision shared by argument and return
 * classification so a proven non-eligible aggregate falls back to the
 * integer convention on both sides, while incomplete nested evidence remains
 * unknown. Unions are explicitly never flattened by the psABI (#6039).
 */
function collectFlattenLeaves(member, offset, abiFlen) {
  const classifiedMember = parameterClass(member);
  // #10194 D4-001 (tests/phase6/abi/issue-5619-riscv-nested-aggregate-flattening.test.mjs):
  // a 128-bit nested pair of doubles uses fa0/fa1. XLEN limits integer
  // leaves, so test widths only after descending through the container.
  if (classifiedMember.vector || (!classifiedMember.aggregate && !classifiedMember.floating && classifiedMember.bits > XLEN)) {
    return { state:'ineligible' };
  }
  if (!classifiedMember.aggregate) {
    return {
      state:'known',
      leaves:[{ member:classifiedMember, byteOffset:offset, bytes:Math.ceil(classifiedMember.bits / 8) }],
    };
  }
  if (aggregateIsUnion(member)) {
    return (canonicalAggregateLayout(member) ?? aggregateUnionExtent(member))
      ? { state:'ineligible' } : { state:'unknown' };
  }
  const nestedCanonical = canonicalAggregateLayout(member);
  if (!nestedCanonical) return { state:'unknown' };
  const leaves = [];
  for (const nested of nestedCanonical.members) {
    const nestedResult = collectFlattenLeaves(nested, offset + nested.byteOffset, abiFlen);
    if (nestedResult.state !== 'known') return nestedResult;
    leaves.push(...nestedResult.leaves);
  }
  return { state:'known', leaves };
}

function flattenAggregate(parameter, abiFlen) {
  if (aggregateIsUnion(parameter)) {
    return (canonicalAggregateLayout(parameter) ?? aggregateUnionExtent(parameter))
      ? { eligible:false, known:true } : null;
  }
  const canonical = canonicalAggregateLayout(parameter);
  const members = canonical?.members ?? aggregateMembers(parameter);
  if (!members) return null;
  const classifiedMembers = members.map((member) => parameterClass(member));
  const layout = canonical
    ? { bytes:canonical.bytes, members:canonical.members }
    : aggregateMemberLayout(members, classifiedMembers);
  if (!layout) return null;
  if (members.length < 1 || members.length > 2) return { eligible:false, known:true };

  const leaves = [];
  for (const [memberIndex, member] of members.entries()) {
    if (!classifiedMembers[memberIndex].aggregate) {
      const classifiedMember = classifiedMembers[memberIndex];
      if (classifiedMember.vector || classifiedMember.bits > XLEN) return { eligible:false, known:true };
      leaves.push({
        member:classifiedMember,
        byteOffset:layout.members?.[memberIndex]?.byteOffset ?? 0,
        bytes:layout.members?.[memberIndex]?.bytes ?? Math.ceil(classifiedMember.bits / 8),
      });
      continue;
    }
    const nestedResult = collectFlattenLeaves(member, layout.members?.[memberIndex]?.byteOffset ?? 0, abiFlen);
    if (nestedResult.state === 'unknown') return null;
    if (nestedResult.state === 'ineligible') return { eligible:false, known:true };
    leaves.push(...nestedResult.leaves);
  }
  if (!leaves.length || leaves.length > 2) return { eligible:false, known:true };
  const flattenMembers = leaves.map((leaf) => leaf.member);
  const floatMembers = flattenMembers.filter((member) => member.floating && member.bits <= abiFlen);
  if (!floatMembers.length || flattenMembers.some((member) => member.floating && member.bits > abiFlen)) {
    return { eligible:false, known:true };
  }
  if (flattenMembers.some((member) => !member.floating && member.bits > XLEN)) return { eligible:false, known:true };
  return {
    eligible:true,
    known:true,
    members:flattenMembers,
    layout:{
      bytes:canonical?.bytes ?? layout.bytes,
      members:leaves.map((leaf) => ({ byteOffset:leaf.byteOffset, bytes:leaf.bytes })),
    },
  };
}

function registerSource(reg, bits = XLEN, extra = {}) {
  return { t:'reg', reg, bits, abiName:ABI_ALIAS[reg] ?? null, ...extra };
}

function align(value, alignment) { return Math.ceil(value / alignment) * alignment; }

function isPowerOfTwoSafeInt(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  const bn = BigInt(n);
  return (bn & (bn - 1n)) === 0n;
}

function stackSlotAlignment(parameter, classified) {
  const rawAlign = parameter?.alignment ?? parameter?.align
    ?? parameter?.layout?.alignment ?? parameter?.layout?.align;
  if (rawAlign != null) {
    const n = Number(rawAlign);
    if (!isPowerOfTwoSafeInt(n)) return null;
    return Math.min(16, Math.max(8, n));
  }
  if (classified?.aggregate) {
    const members = aggregateMembers(parameter);
    if (members && members.length) {
      let maxAlign = 8;
      for (const m of members) {
        const mAlign = m?.alignment ?? m?.align ?? m?.layout?.alignment ?? m?.layout?.align;
        if (mAlign != null) {
          const n = Number(mAlign);
          if (!isPowerOfTwoSafeInt(n)) return null;
          if (n > maxAlign) maxAlign = n;
        } else if (m.bits != null) {
          const b = Number(m.bits);
          if (b >= 128) maxAlign = Math.max(maxAlign, 16);
        }
      }
      return Math.min(16, maxAlign);
    }
    return 8;
  }
  if (classified?.bits != null) {
    return Number(classified.bits) > 64 ? 16 : 8;
  }
  return 8;
}

/*
 * Aggregate locations are canonical evidence, not a convenience list of
 * registers.  Every emitted lane therefore carries its logical width and
 * physical byte span.  Consumers validate these fields before publishing a
 * prototype, so this helper deliberately does not infer either value.
 */
function aggregatePiece({ pieceIndex, reg = null, stackOffset = null, bits, bytes = 8, byteOffset, abiClass, memberIndex = undefined }) {
  return {
    index:pieceIndex,
    pieceIndex,
    order:pieceIndex,
    ...(memberIndex == null ? {} : { memberIndex }),
    ...(reg == null ? { stackOffset } : { reg }),
    bits,
    bytes,
    byteOffset,
    abiClass,
  };
}

/** With no prototype, every argument register is a possible input and the stack is unknown. */
function conservativeUnknownArguments(scope, hardFloat) {
  const registers = hardFloat
    ? [...INTEGER_ARGUMENT_REGISTERS, ...FLOAT_ARGUMENT_REGISTERS]
    : [...INTEGER_ARGUMENT_REGISTERS];
  const srcs = registers.map((reg) => registerSource(reg, XLEN, {
    possible:true, mustUse:false, exact:false, certainty:'unknown',
  }));
  return {
    srcs,
    arguments:srcs.map((source, index) => ({
      index,
      location:'register',
      reg:source.reg,
      abiName:source.abiName,
      bits:XLEN,
      abiClass:source.reg.startsWith('f') ? 'unknown-float' : 'unknown-integer',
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
    scope,
    evidence:'conservative-riscv-lp64',
  };
}

function createClassifier(profile) {
  const hardFloat = profile.floatAbi !== 'soft';
  const abiFlen = profile.floatAbi === 'double' ? 64 : profile.floatAbi === 'single' ? 32 : 0;

  /*
   * psABI hardware floating-point flattening recurses through the full
   * struct/array hierarchy: `struct { struct { float f[1]; } a[2]; }` is
   * classified exactly like `struct { float f0; float f1; }`. Leaves carry
   * their proven absolute byte span so register placement can be validated
   * against the physical layout. A nested aggregate without a proven layout,
   * or an undecidable nested leaf, remains unknown. Only a proven ineligible
   * layout may use the integer convention (#5619).
   */
  function classifyArguments(instruction, options = {}) {
    const prototype = callPrototypeOf(instruction, options);
    const parameters = parameterList(prototype);
    if (!parameters) return conservativeUnknownArguments(profile.scope, hardFloat);

    const srcs = [];
    const seen = new Set();
    const arguments_ = [];
    const stackArguments = [];
    let integerIndex = 0;
    let floatIndex = 0;
    let stackOffset = 0;
    let partial = false;
    let aggregateProven = false;
    let aggregatePartial = false;
    let stackArgsMayContainPointers = false;
    let variadicStackOnly = false;
    let allocationUnknown = false;
    const vectorVariant = vectorVariantRequested(instruction, options, prototype);
    let vectorCursor = 8;
    // psABI vector calling convention allocation state: only the FIRST mask
    // argument is v0; every later mask and all data/tuple arguments allocate
    // an unused, LMUL-aligned group from v8..v23. The search restarts at v8
    // for every argument so a smaller later argument can reuse the alignment
    // hole a larger earlier one left behind (#5615).
    const usedVectorRegisters = new Set();
    let maskAllocated = false;

    function useInteger(reg, extra = {}) {
      if (!seen.has(reg)) { seen.add(reg); srcs.push(registerSource(reg, XLEN, extra)); }
    }
    function useFloat(reg, bits, extra = {}) {
      if (!seen.has(reg)) { seen.add(reg); srcs.push({ t:'reg', reg, bits, ...extra }); }
    }
    function useVector(reg, extra = {}) {
      if (!seen.has(reg)) { seen.add(reg); srcs.push({ t:'reg', reg, bits:128, ...extra }); }
    }
    function unknownArgument(index, classified, reason, extra = {}) {
      partial = true;
      allocationUnknown = true;
      arguments_.push({ index, location:'unknown', abiClass:reason, bits:classified.bits,
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown', ...extra });
    }
    /* The fixed-length variant derives its register group from the type size
     * and ABI_VLEN, never from an RVV LMUL spelling (#5616). ABI_VLEN is
     * provider evidence: it may arrive as classifier options or on the
     * classification request itself (the guarded ABI entry point passes the
     * request as the instruction and keeps options separate). */
    function abiVlenEvidence() {
      return Number(options?.abiVlen ?? instruction?.abiVlen ?? prototype?.abiVlen);
    }
    function allocateVectorGroup(descriptor, bits) {
      if (descriptor.mask && !maskAllocated) { maskAllocated = true; usedVectorRegisters.add('v0'); return ['v0']; }
      let group;
      if (descriptor.fixedLength) {
        const abiVlen = abiVlenEvidence();
        if (!(abiVlen > 0)) return null;
        const vectorBits = Number(bits ?? descriptor.bits);
        group = fixedVectorRegisterGroup(vectorBits, abiVlen);
        if (group == null) return null;
        if (descriptor.explicitLmul != null && descriptor.explicitLmul !== group) {
          descriptor.conflict = true;
          return null;
        }
      } else {
        group = descriptor.lmul * descriptor.tupleCount;
      }
      // Alignment is the register-group multiplier: for a tuple that is the
      // LMUL (not LMUL x NFIELDS), for a fixed-length vector it is the derived
      // group. The span is the full group in both cases.
      const alignment = descriptor.fixedLength ? group : descriptor.lmul;
      // Re-scan from v8 for every argument: the psABI allocator explicitly
      // allows a later, smaller argument to take a register BELOW the previous
      // argument's allocation when alignment left a hole (#5615).
      let start = 8;
      while (start <= 23 && ((start % alignment) !== 0
        || Array.from({ length:group }, (_unused, index) => start + index).some((reg) => usedVectorRegisters.has(`v${reg}`)))) start += 1;
      if (start + group - 1 > 23) return null;
      for (let reg = start; reg < start + group; reg++) usedVectorRegisters.add(`v${reg}`);
      vectorCursor = Math.max(vectorCursor, start + group);
      return Array.from({ length:group }, (_unused, index) => `v${start + index}`);
    }
    /*
     * psABI: a return value larger than 2*XLEN is returned in memory, and the
     * caller passes the destination pointer as an implicit first integer
     * argument, consuming a0.
     *
     * The argument list must share the return classifier's canonical decision:
     * a proven memory result inserts the hidden a0 and shifts every user
     * argument, without requiring the provider to duplicate the derived
     * `indirectResult`/`returnClass` metadata. Those provider flags stay
     * authoritative overrides. When the return size itself is unproven, the
     * hidden-result presence is unknown and argument placement must fail
     * closed to unknown instead of minting exact slots.
     */
    const explicitIndirectResult = prototype?.indirectResult === true || prototype?.returnClass === 'indirect';
    const returnOptions = vectorVariant
      ? { ...options, callingConvention: 'riscv-vector-variant' }
      : options;
    const returnDecision = explicitIndirectResult ? null : classifyReturn(prototype, returnOptions);
    const derivedIndirectResult = returnDecision?.indirect === true;
    const returnSizeUnproven = returnDecision?.partial === true
      && returnDecision?.aggregate === true && returnDecision?.bits == null;
    const indirectResult = explicitIndirectResult || derivedIndirectResult;
    if (indirectResult) {
      const reg = INTEGER_ARGUMENT_REGISTERS[0];
      useInteger(reg, { purpose:'indirect-result' });
      arguments_.push({ index:-1, role:'indirect-result', location:'register', reg, abiName:ABI_ALIAS[reg], abiClass:'pointer', pointer:true, bits:XLEN, hidden:true });
      integerIndex = 1;
    }

    const variadic = prototype?.variadic === true || prototype?.varargs === true;
    const fixedParameterCount = Number.isInteger(prototype?.fixedParameterCount)
      ? prototype.fixedParameterCount
      : parameters.length;

    parameters.forEach((parameter, index) => {
      let classified = parameterClass(parameter);
      const variadicArgument = variadic && (
        parameter?.variadic === true || parameter?.unnamed === true || parameter?.named === false || index >= fixedParameterCount
      );

      if (allocationUnknown) {
        arguments_.push({ index, location:'unknown', abiClass:'allocation-after-unproven-argument', bits:classified.bits,
          partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown' });
        partial = true;
        return;
      }

      if (returnSizeUnproven) {
        unknownArgument(index, classified, 'return-size-layout-unproven-hidden-result-unknown', {
          returnClassification:'partial-hidden-result-possible',
        });
        return;
      }

      if (classified.vector && !vectorVariant) {
        /*
         * psABI base integer calling convention: "Fixed-length vectors are
         * treated as aggregates." Under the standard convention a fixed-length
         * vector therefore follows the aggregate size rules (a0-a7 / stack /
         * by-reference) instead of degrading to 'unknown' (#5713). Scalable
         * RVV vectors still require the vector variant, and a conflicting
         * descriptor stays fail-closed (#6018).
         */
        if (classified.vector.fixedLength === true && classified.vector.conflict !== true) {
          if (classified.widthConflict) {
            unknownArgument(index, classified, 'fixed-vector-width-evidence-conflict', {});
            return;
          }
          if (!(classified.bits > 0 && classified.bitsDeclared)) {
            unknownArgument(index, classified, 'fixed-length-vector-size-unproven', { vector:classified.vector });
            return;
          }
          // Present the vector to the shared integer-convention aggregate
          // placement below. FP flattening never applies: the psABI routes
          // fixed-length vectors through the *integer* convention (#5713).
          classified = {
            ...classified,
            vector:null,
            aggregate:true,
            aggregateLayoutProven:true,
            fixedVectorAggregate:true,
          };
        } else {
          unknownArgument(index, classified,
            classified.vector.conflict ? 'vector-descriptor-conflict' : 'vector-calling-convention-unknown',
            classified.vector.conflict ? { vector:classified.vector } : { candidates:['riscv-vector-variant','non-vector-fallback'] });
          return;
        }
      } else if (classified.vector) {
        // Conflicting or malformed descriptor evidence (spelling vs explicit
        // metadata, out-of-range NFIELDS) must not mint an exact group (#5628).
        if (classified.vector.conflict) {
          unknownArgument(index, classified, 'vector-descriptor-conflict', { vector:classified.vector });
          return;
        }
        if (classified.vector.fixedLength === true) {
          if (classified.widthConflict) {
            unknownArgument(index, classified, 'fixed-vector-width-evidence-conflict', {});
            return;
          }
          if (!(classified.bits > 0 && classified.bitsDeclared)) {
            unknownArgument(index, classified, 'fixed-length-vector-size-unproven', { vector:classified.vector });
            return;
          }
        }
        if (variadicArgument) {
          const reg = variadicStackOnly ? undefined : INTEGER_ARGUMENT_REGISTERS[integerIndex];
          if (reg !== undefined) {
            integerIndex += 1;
            useInteger(reg, { purpose:'variadic-vector-by-reference' });
            arguments_.push({ index, location:'register', reg, abiName:ABI_ALIAS[reg], abiClass:'vector-by-reference', pointer:true, bits:XLEN, bytes:8, pointeeBits:classified.bits, hiddenIndirection:true, variadic:true });
          } else {
            const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', bytes:8, abiClass:'vector-by-reference', pointer:true, bits:XLEN, pointeeBits:classified.bits, hiddenIndirection:true, variadic:true };
            arguments_.push(entry); stackArguments.push(entry); stackOffset += 8; stackArgsMayContainPointers = true;
          }
          return;
        }
        const regs = allocateVectorGroup(classified.vector, classified.bits);
        if (!regs) {
          unknownArgument(index, classified, classified.vector.conflict ? 'vector-descriptor-conflict' : 'vector-register-allocation-unproven', { vector:classified.vector });
          return;
        }
        regs.forEach((reg) => useVector(reg, { purpose:classified.vector.mask ? 'vector-mask-argument' : 'vector-argument' }));
        arguments_.push({ index, location:regs.length === 1 ? 'register' : 'registers', reg:regs.length === 1 ? regs[0] : undefined, regs, abiClass:classified.vector.mask ? 'vector-mask' : 'vector-data', bits:classified.bits, vector:classified.vector });
        return;
      }

      if (classified.aggregate) {
        // C++ aggregates with nontrivial copy constructors, destructors, or
        // vtables are passed by reference regardless of size or FP flattening.
        if (classified.nonTrivialForCalls) {
          aggregateProven = true;
          const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex];
          if (reg) {
            integerIndex += 1;
            useInteger(reg, { purpose:'aggregate-by-reference' });
            arguments_.push({ index, location:'register', reg, aggregate:true, abiName:ABI_ALIAS[reg], abiClass:'aggregate-by-reference', pointer:true, bits:XLEN, bytes:8, pointeeBits:classified.bits, hiddenIndirection:true, nonTrivialForCalls:true,
              pieces:[aggregatePiece({ pieceIndex:0, reg, bits:XLEN, bytes:8, byteOffset:0, abiClass:'aggregate-by-reference' })] });
          } else {
            const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', bytes:8, aggregate:true, abiClass:'aggregate-by-reference', pointer:true, bits:XLEN, pointeeBits:classified.bits, hiddenIndirection:true, nonTrivialForCalls:true,
              pieces:[aggregatePiece({ pieceIndex:0, stackOffset, bits:XLEN, bytes:8, byteOffset:0, abiClass:'aggregate-by-reference' })] };
            arguments_.push(entry); stackArguments.push(entry); stackOffset += 8; stackArgsMayContainPointers = true;
          }
          return;
        }
        if (!classified.aggregateLayoutProven) {
          aggregatePartial = true;
          unknownArgument(index, classified, 'aggregate-size-layout-unproven', { candidates:['integer-convention','memory-by-reference'] });
          return;
        }
        const bytes = classified.bytes || Math.ceil(classified.bits / 8);
        if (bytes > 2 * XLEN / 8) {
          /* Aggregates larger than 2*XLEN are passed by reference. */
          aggregateProven = true;
          const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex];
          if (reg) {
            integerIndex += 1;
            useInteger(reg, { purpose:'aggregate-by-reference' });
            arguments_.push({ index, location:'register', reg, aggregate:true, abiName:ABI_ALIAS[reg], abiClass:'aggregate-by-reference', pointer:true, bits:XLEN, bytes:8, pointeeBits:classified.bits, hiddenIndirection:true,
              pieces:[aggregatePiece({ pieceIndex:0, reg, bits:XLEN, bytes:8, byteOffset:0, abiClass:'aggregate-by-reference' })] });
          } else {
            const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', bytes:8, aggregate:true, abiClass:'aggregate-by-reference', pointer:true, bits:XLEN, pointeeBits:classified.bits, hiddenIndirection:true,
              pieces:[aggregatePiece({ pieceIndex:0, stackOffset, bits:XLEN, bytes:8, byteOffset:0, abiClass:'aggregate-by-reference' })] };
            arguments_.push(entry); stackArguments.push(entry); stackOffset += 8; stackArgsMayContainPointers = true;
          }
          return;
        }
        /* Hard-float aggregate flattening is exact only with member evidence.
         * A fixed-length vector routed through the integer convention is not
         * an FP-flattening candidate at all (#5713). */
        const needed = bytes > XLEN / 8 ? 2 : 1;
        const flattening = hardFloat && !variadicArgument && !classified.fixedVectorAggregate ? flattenAggregate(parameter, abiFlen) : null;
        if (hardFloat && !variadicArgument && flattening == null && !classified.fixedVectorAggregate) {
          aggregatePartial = true;
          unknownArgument(index, classified, 'aggregate-hard-float-layout-unproven', { candidates:['fp-flattening','integer-convention'] });
          return;
        }
        if (flattening?.eligible) {
          const memberBits = flattening.members.reduce((sum, member) => sum + member.bits, 0);
          const memberBytes = flattening.layout.members?.reduce((sum, member) => sum + member.bytes, 0)
            ?? flattening.members.reduce((sum, member) => sum + Math.ceil(member.bits / 8), 0);
          /* Without an explicit member layout, padding/holes are unknown. */
          if (memberBits !== classified.bits || memberBytes !== bytes) {
            aggregatePartial = true;
            unknownArgument(index, classified, 'aggregate-hard-float-layout-incomplete', { candidates:['fp-flattening','integer-convention'] });
            return;
          }
          const fpNeeded = flattening.members.filter((member) => member.floating).length;
          const intNeeded = flattening.members.length - fpNeeded;
          if (floatIndex + fpNeeded <= FLOAT_ARGUMENT_REGISTERS.length && integerIndex + intNeeded <= INTEGER_ARGUMENT_REGISTERS.length) {
            const parts = [];
            let byteOffset = 0;
            for (const [memberIndex, member] of flattening.members.entries()) {
              const memberBytes = flattening.layout.members?.[memberIndex]?.bytes
                ?? Math.ceil(member.bits / 8);
              byteOffset = flattening.layout.members?.[memberIndex]?.byteOffset ?? byteOffset;
              if (member.floating) {
                const reg = FLOAT_ARGUMENT_REGISTERS[floatIndex++];
                useFloat(reg, member.bits, { purpose:'aggregate-fp-member' });
                parts.push(aggregatePiece({ memberIndex, pieceIndex:memberIndex, reg, bits:member.bits, bytes:memberBytes, byteOffset, abiClass:'float' }));
              } else {
                const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
                useInteger(reg, { purpose:'aggregate-integer-member' });
                parts.push(aggregatePiece({ memberIndex, pieceIndex:memberIndex, reg, bits:member.bits, bytes:memberBytes, byteOffset, abiClass:'integer' }));
              }
              byteOffset += memberBytes;
            }
            aggregateProven = true;
            arguments_.push({ index, location:'flattened-registers', regs:parts.map((part) => part.reg), parts, pieces:parts, aggregate:true, bytes, abiClass:'aggregate-hard-float-flattened', bits:classified.bits });
            return;
          }
          // psABI falls back to the integer convention when required FP register
          // resources are not available; the member layout is still known.
        }
        aggregateProven = true;
        const logicalBytes = Math.ceil(classified.bits / 8);
        if (bytes > logicalBytes) {
          // The integer piece schema cannot express a padding-only register
          // lane. Preserve a complete memory extent when no argument register
          // remains; otherwise keep the result explicitly unknown.
          if (integerIndex < INTEGER_ARGUMENT_REGISTERS.length) {
            unknownArgument(index, classified, 'aggregate-padding-register-layout-unproven', {
              candidates:['integer-convention','memory-by-reference'],
            });
            return;
          }
          const paddedAlign = stackSlotAlignment(parameter, classified);
          if (paddedAlign == null) {
            unknownArgument(index, classified, 'aggregate-alignment-invalid');
            return;
          }
          const paddedBytes = align(bytes, 8);
          stackOffset = align(stackOffset, paddedAlign);
          const entry = {
            index, location:'stack', offset:stackOffset,
            offsetBase:'incoming-stack-arguments', bytes:paddedBytes,
            abiClass:'aggregate-memory', pointer:false, bits:classified.bits,
            pieces:[aggregatePiece({ pieceIndex:0, stackOffset, bits:classified.bits,
              bytes:paddedBytes, byteOffset:0, abiClass:'aggregate-memory' })],
          };
          arguments_.push(entry);
          stackArguments.push(entry);
          stackOffset += paddedBytes;
          return;
        }
        if (variadicArgument && needed === 2 && stackSlotAlignment(parameter, classified) === 16) {
          if (integerIndex % 2 === 1) integerIndex += 1;
          if (integerIndex + needed > INTEGER_ARGUMENT_REGISTERS.length) {
            variadicStackOnly = true;
            stackOffset = align(stackOffset, 16);
            const pieces = Array.from({ length:needed }, (_unused, piece) => aggregatePiece({
              pieceIndex:piece,
              stackOffset:stackOffset + piece * 8,
              bits:Math.min(XLEN, Math.max(1, classified.bits - piece * XLEN)),
              bytes:8,
              byteOffset:piece * 8,
              abiClass:'aggregate-memory',
            }));
            const entry = {
              index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments',
              bytes:16, abiClass:'aggregate-memory', pointer:false, bits:classified.bits,
              pieces, variadic:true,
            };
            arguments_.push(entry); stackArguments.push(entry); stackOffset += 16;
            return;
          }
        }
        if (needed === 2 && integerIndex === INTEGER_ARGUMENT_REGISTERS.length - 1) {
          const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
          useInteger(reg, { purpose:'aggregate-eightbyte' });
          stackOffset = align(stackOffset, 8);
          const stackPart = {
            index, part:'high', location:'stack', offset:stackOffset,
            offsetBase:'incoming-stack-arguments', bytes:8,
            abiClass:'aggregate-memory', bits:Math.max(1, classified.bits - XLEN),
          };
          const lowBits = Math.min(XLEN, classified.bits);
          const highBits = Math.max(1, classified.bits - XLEN);
          const pieces = [
            aggregatePiece({ pieceIndex:0, reg, bits:lowBits, bytes:8, byteOffset:0, abiClass:'aggregate-integer' }),
            aggregatePiece({ pieceIndex:1, stackOffset, bits:highBits, bytes:8, byteOffset:8, abiClass:'aggregate-memory' }),
          ];
          stackPart.pieceIndex = 1;
          stackPart.order = 1;
          stackPart.byteOffset = 8;
          stackArguments.push(stackPart);
          arguments_.push({
            index, location:'register-and-stack', reg, regs:[reg], aggregate:true, abiName:ABI_ALIAS[reg], abiNames:[ABI_ALIAS[reg]],
            stackOffset, pieces, bytes:16, abiClass:'aggregate-integer-split', bits:classified.bits,
          });
          stackOffset += 8;
          return;
        }
        if (integerIndex + needed <= INTEGER_ARGUMENT_REGISTERS.length) {
          const regs = [];
          const pieces = [];
          for (let piece = 0; piece < needed; piece += 1) {
            const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
            useInteger(reg, { purpose:'aggregate-eightbyte' });
            regs.push(reg);
            pieces.push(aggregatePiece({
              pieceIndex:piece,
              reg,
              bits:Math.min(XLEN, Math.max(1, classified.bits - piece * XLEN)),
              bytes:8,
              byteOffset:piece * 8,
              abiClass:'aggregate-integer',
            }));
          }
            arguments_.push({
              index, location:'registers', regs, abiNames:regs.map((reg) => ABI_ALIAS[reg]), aggregate:true,
            pieces, bytes:needed * 8, abiClass:'aggregate-integer-registers', bits:classified.bits,
          });
          return;
        }
        const slotAlignment = stackSlotAlignment(parameter, classified);
        if (slotAlignment == null) {
          unknownArgument(index, classified, 'aggregate-alignment-invalid');
          return;
        }
        const slot = align(bytes, 8);
        stackOffset = align(stackOffset, slotAlignment);
        const pieces = Array.from({ length:needed }, (_unused, piece) => aggregatePiece({
          pieceIndex:piece,
          stackOffset:stackOffset + piece * 8,
          bits:Math.min(XLEN, Math.max(1, classified.bits - piece * XLEN)),
          bytes:8,
          byteOffset:piece * 8,
          abiClass:'aggregate-memory',
        }));
        const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', bytes:Math.max(slot, needed * 8), aggregate:true, pieces, abiClass:'aggregate-memory', bits:classified.bits };
        arguments_.push(entry); stackArguments.push(entry); stackOffset += slot;
        return;
      }

      /*
       * Hardware-float variants pass scalar float/double in fa0-fa7. Named
       * arguments only: a variadic call passes floats in integer registers.
       */
      if (hardFloat && classified.floating && classified.bits <= abiFlen && !variadicArgument && floatIndex < FLOAT_ARGUMENT_REGISTERS.length) {
        const reg = FLOAT_ARGUMENT_REGISTERS[floatIndex++];
        if (!seen.has(reg)) { seen.add(reg); srcs.push({ t:'reg', reg, bits:classified.bits }); }
        arguments_.push({ index, location:'register', reg, abiClass:'float', bits:classified.bits });
        return;
      }

      if (classified.bits > 2 * XLEN) {
        const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex];
        if (reg) {
          integerIndex += 1;
          useInteger(reg, { purpose:'wide-scalar-by-reference' });
          arguments_.push({ index, location:'register', reg, abiName:ABI_ALIAS[reg], abiClass:'scalar-by-reference', pointer:true, bits:XLEN, pointeeBits:classified.bits, hiddenIndirection:true });
        } else {
          const entry = { index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments', bytes:8, abiClass:'scalar-by-reference', pointer:true, bits:XLEN, pointeeBits:classified.bits, hiddenIndirection:true };
          arguments_.push(entry); stackArguments.push(entry); stackOffset += 8; stackArgsMayContainPointers = true;
        }
        return;
      }
      /* Scalars wider than XLEN and at most 2*XLEN use an argument-register pair. */
      const needed = classified.bits > XLEN ? 2 : 1;
      if (variadicArgument && variadicStackOnly) {
        const slotAlignment = stackSlotAlignment(parameter, classified);
        if (slotAlignment == null) {
          unknownArgument(index, classified, 'variadic-alignment-invalid');
          return;
        }
        const bytes = align(Math.max(8, Math.ceil(classified.bits / 8)), slotAlignment);
        stackOffset = align(stackOffset, slotAlignment);
        const entry = {
          index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments',
          bytes, abiClass:classified.pointer ? 'pointer' : 'integer', pointer:classified.pointer,
          bits:classified.bits, variadic:true,
        };
        arguments_.push(entry); stackArguments.push(entry); stackOffset += bytes;
        stackArgsMayContainPointers ||= classified.pointer;
        return;
      }
      if (variadicArgument && needed === 2) {
        if (integerIndex % 2 === 1) integerIndex += 1;
        if (integerIndex + needed > INTEGER_ARGUMENT_REGISTERS.length) {
          variadicStackOnly = true;
          stackOffset = align(stackOffset, 16);
          const entry = {
            index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments',
            bytes:16, abiClass:'integer', pointer:false, bits:classified.bits, variadic:true,
          };
          arguments_.push(entry); stackArguments.push(entry); stackOffset += 16;
          return;
        }
      }
      if (!variadicArgument && needed === 2 && integerIndex === INTEGER_ARGUMENT_REGISTERS.length - 1) {
        const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
        useInteger(reg);
        stackOffset = align(stackOffset, 8);
        const stackPart = {
          index, part:'high', location:'stack', offset:stackOffset,
          offsetBase:'incoming-stack-arguments', bytes:8,
          abiClass:'integer', bits:classified.bits - XLEN,
        };
        stackArguments.push(stackPart);
        arguments_.push({
          index, location:'register-and-stack', reg, regs:[reg], abiName:ABI_ALIAS[reg], abiNames:[ABI_ALIAS[reg]],
          stackOffset, abiClass:'integer-split', bits:classified.bits,
        });
        stackOffset += 8;
        return;
      }
      if (integerIndex + needed <= INTEGER_ARGUMENT_REGISTERS.length) {
        const regs = [];
        for (let piece = 0; piece < needed; piece += 1) {
          const reg = INTEGER_ARGUMENT_REGISTERS[integerIndex++];
          useInteger(reg);
          regs.push(reg);
        }
        arguments_.push(needed === 1
          ? { index, location:'register', reg:regs[0], abiName:ABI_ALIAS[regs[0]], abiClass:classified.pointer ? 'pointer' : classified.floating ? 'float-in-integer-register' : 'integer', pointer:classified.pointer, bits:classified.bits }
          : { index, location:'registers', regs, abiNames:regs.map((reg) => ABI_ALIAS[reg]), abiClass:'integer-pair', bits:classified.bits });
        stackArgsMayContainPointers ||= false;
        return;
      }

      const slotAlignment = stackSlotAlignment(parameter, classified);
      if (slotAlignment == null) {
        unknownArgument(index, classified, 'scalar-alignment-invalid');
        return;
      }
      const bytes = align(Math.max(8, Math.ceil(classified.bits / 8)), slotAlignment);
      stackOffset = align(stackOffset, slotAlignment);
      const entry = {
        index, location:'stack', offset:stackOffset, offsetBase:'incoming-stack-arguments',
        bytes, abiClass:classified.pointer ? 'pointer' : 'integer', pointer:classified.pointer, bits:classified.bits,
      };
      arguments_.push(entry); stackArguments.push(entry); stackOffset += bytes;
      stackArgsMayContainPointers ||= classified.pointer;
    });

    // Make the proven named prefix explicit in the canonical result. Entries
    // beyond a declared fixedParameterCount are type hints at most and must
    // not look exact merely because the allocator found a register for them.
    for (const entry of arguments_) {
      if (!Number.isInteger(entry?.index) || entry.index < 0) continue;
      if (variadic && entry.index >= fixedParameterCount) {
        entry.possible = true;
        entry.mustUse = false;
        entry.exact = false;
        entry.variadic = true;
      } else if (entry.index < fixedParameterCount && entry.possible == null) {
        entry.possible = false;
        entry.mustUse = true;
        entry.exact = true;
      }
    }

    /*
     * A known variadic prototype proves only its named prefix.  The psABI does
     * not let a consumer infer the anonymous arguments from live registers or
     * from the number of source parameters, so retain an explicit conservative
     * frontier in the same form as the other canonical profiles.
     */
    const possibleRegisterInputs = [];
    if (variadic) {
      for (let index = integerIndex; index < INTEGER_ARGUMENT_REGISTERS.length; index += 1) {
        const reg = INTEGER_ARGUMENT_REGISTERS[index];
        const source = registerSource(reg, XLEN, {
          possible:true, mustUse:false, exact:false, certainty:'unknown',
          purpose:'variadic-tail-candidate', abiClass:'variadic-unknown-integer',
        });
        srcs.push(source);
        possibleRegisterInputs.push(source);
        arguments_.push({ index:null, location:'register', reg, bits:XLEN,
          abiClass:'variadic-unknown-integer', possible:true, mustUse:false, exact:false,
          certainty:'unknown', variadic:true, mayContainPointers:true });
      }
      arguments_.push({ index:null, location:'stack', offset:null, stackOffset:null,
        bits:null, bytes:null, abiClass:'variadic-unknown-stack', possible:true,
        mustUse:false, exact:false, certainty:'unknown', variadic:true, mayContainPointers:true });
      partial = true;
    }

    return {
      srcs,
      arguments:arguments_,
      stackArguments,
      possibleRegisterInputs,
      stackArgsUnknown:variadic || allocationUnknown,
      stackArgsMayContainPointers:stackArgsMayContainPointers || variadic || allocationUnknown,
      aggregateClassification:aggregatePartial ? 'partial-unproven' : aggregateProven ? 'proven' : 'not-required',
      variadicClassification:variadic ? 'proven-named-then-integer-varargs' : 'not-variadic',
      anonymousArgumentFrontier:variadic ? {
        location:'unknown', possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'anonymous-vararg-frontier-not-source-prototyped',
      } : undefined,
      returnClassification:indirectResult ? 'indirect' : returnSizeUnproven ? 'partial' : undefined,
      hiddenResultPointer:indirectResult ? { input:'x10', location:'register', pointerBits:XLEN } : undefined,
      partial:partial || aggregatePartial || variadic,
      scope:profile.scope,
      evidence:`prototype-${profile.id}`,
      completeness:(partial || aggregatePartial || allocationUnknown) ? 'partial' : 'exact',
      callingConvention:vectorVariant ? 'riscv-vector-variant' : profile.id,
      clobbers:vectorVariant ? Object.freeze([...new Set([...CALLER_SAVED, ...(hardFloat ? FLOAT_CALLER_SAVED : []), ...VECTOR_VARIANT_CALLER_SAVED])]) : undefined,
      variantCalleeSaved:vectorVariant ? VECTOR_VARIANT_CALLEE_SAVED : undefined,
    };
  }

  function classifyReturn(prototype, options = {}) {
    if (!prototype) return null;
    const type = String(options.returnType || prototype.returnType || prototype.ret || prototype.result || '').trim().toLowerCase();
    const abiClass = String(options.returnClass || prototype.returnClass || prototype.abiClass || '').trim().toLowerCase();
    if (options.returnsValue === false || prototype.returnsValue === false || prototype.void === true || type === 'void' || abiClass === 'void') return null;
    const indirectResult = () => ({ reg:null, bits:XLEN, bytes:XLEN / 8, indirect:true, resultLocation:'memory', pointerBits:XLEN,
      hiddenResultPointer:{ input:'x10', location:'register', pointerBits:XLEN } });
    const returnAggregate = prototype.returnAggregate && typeof prototype.returnAggregate === 'object'
      && !Array.isArray(prototype.returnAggregate) ? prototype.returnAggregate : null;
    const malformedReturnAggregate = Object.hasOwn(prototype, 'returnAggregate')
      && prototype.returnAggregate != null && typeof prototype.returnAggregate !== 'boolean'
      && !returnAggregate;
    const isPointer = prototype.pointer === true || prototype.isPointer === true || options.pointer === true || options.isPointer === true
      || /\*|\b(?:pointer|ptr|object)\b/.test(`${type} ${abiClass}`);
    const aggregate = !isPointer && (prototype.aggregate === true || !!returnAggregate || malformedReturnAggregate
      || aggregateLayoutDescriptorPresent(prototype)
      || /aggregate|struct|union|record|array/.test(`${type} ${abiClass}`));
    // A call-site options.returnBits is a return-width override (#5636): it
    // outranks the prototype's own (possibly stale/coarser) width metadata,
    // matching the scalar override order used by the other ABI surfaces.
    const declaredBits = options.returnBits ?? prototype.returnBits ?? prototype.bits;
    const declaredBitsNumber = Number(declaredBits);
    // Preserve every top-level and nested descriptor alias until the shared
    // canonicalizer sees it.  Spreading returnAggregate here would let a
    // nested/top-level conflict overwrite the other source before validation,
    // creating a second, adapter-specific truth for the return layout.
    const aggregateLayoutParameter = aggregate ? { ...prototype } : null;
    // Return prototypes conventionally call the width `returnBits`; normalize
    // it to the shared layout descriptor's `bits` field only when that alias is
    // genuinely absent. Every explicit `bits` value, including malformed or
    // non-numeric evidence, must remain visible to the canonicalizer (#5600).
    if (aggregateLayoutParameter && Number.isSafeInteger(declaredBitsNumber)
      && declaredBitsNumber > 0 && !Object.hasOwn(prototype, 'bits')) {
      aggregateLayoutParameter.bits = declaredBitsNumber;
    }
    const aggregateLayout = aggregate
      ? canonicalAggregateLayout(aggregateLayoutParameter)
      : null;
    const aggregateExtent = aggregateLayout ?? (aggregate ? aggregateUnionExtent(aggregateLayoutParameter) : null);
    const aggregateLayoutProven = !aggregate || aggregateExtent != null;
    const canonicalDeclaredBits = aggregateExtent?.bits ?? declaredBitsNumber;
    if ((prototype.indirectResult === true || abiClass === 'indirect') && aggregate && !aggregateLayoutProven) {
      return { reg:null, bits:null, bytes:null, aggregate:true, partial:true, location:'unknown',
        reason:`${profile.id}-aggregate-return-size-layout-unproven` };
    }
    if (prototype.indirectResult === true || abiClass === 'indirect') return indirectResult();
    const rawBits = aggregate
      ? aggregateLayoutProven ? canonicalDeclaredBits : 0
      : Number(declaredBits ?? (isPointer ? XLEN : riscvTypeBits(type, XLEN)));
    const bits = Number.isSafeInteger(rawBits) && rawBits > 0 ? rawBits : 0;
    // The C++ non-trivial rule is authoritative even when aggregate layout
    // evidence is absent or padded: the return still uses caller memory.
    if (aggregate && (prototype.nonTrivialForCalls === true || prototype.nonTrivial === true || prototype.returnNonTrivialForCalls === true)) {
      return indirectResult();
    }
    if (aggregate && !aggregateLayoutProven) {
      return { reg:null, bits:null, bytes:null, aggregate:true, partial:true, location:'unknown',
        reason:`${profile.id}-aggregate-return-size-layout-unproven` };
    }
    if (aggregate && aggregateExtent?.bytes > Math.ceil(bits / 8)) {
      if (aggregateExtent.bytes > 2 * XLEN / 8) return indirectResult();
      return { reg:null, bits, bytes:aggregateExtent.bytes, aggregate:true, partial:true, location:'unknown',
        reason:`${profile.id}-padded-aggregate-return-layout-not-represented` };
    }
    const returnVector = !isPointer ? vectorDescriptor({
      type, abiClass, ...(prototype.returnVector || {}),
      vector: prototype.vectorReturn === true || prototype.vector === true || prototype.returnVector?.vector === true,
      mask: prototype.returnVector?.mask ?? prototype.mask,
      lmul: prototype.returnVector?.lmul ?? prototype.lmul ?? prototype.LMUL,
      tupleCount: prototype.returnVector?.tupleCount ?? prototype.tupleCount ?? prototype.nf ?? prototype.tuple,
      fixedLengthVector: prototype.returnVector?.fixedLengthVector ?? prototype.fixedLengthVector ?? prototype.fixedLength,
    }) : null;
    const vectorVariant = canonicalRiscvVectorCallingConvention(
      prototype.callingConvention || options.callingConvention,
    ) === 'riscv-vector-variant';
    if (returnVector) {
      if (!vectorVariant) {
        /*
         * psABI: a fixed-length vector returns the same way the first named
         * argument of that type would be passed — an aggregate under the base
         * integer convention (#5713). <=2*XLEN returns in a0/a1, larger ones
         * in memory via the hidden result pointer. Scalable vectors still
         * require the vector variant; conflicting descriptors stay
         * fail-closed (#6018).
         */
        if (returnVector.fixedLength !== true || returnVector.conflict === true) {
          return returnVector.conflict
            ? { reg:null, partial:true, location:'unknown', reason:'vector-return-descriptor-conflict', vector:returnVector }
            : { reg:null, partial:true, location:'unknown', reason:'vector-return-calling-convention-unknown' };
        }
        // Prototype-internal width aliases must agree before an exact return
        // placement is minted. A call-site options.returnBits is the documented
        // override (#5636) and is not part of the conflict set.
        const returnWidthAliases = [
          Object.hasOwn(prototype, 'returnBits') ? prototype.returnBits : null,
          Object.hasOwn(prototype, 'bits') ? prototype.bits : null,
        ].filter((alias) => alias != null);
        if (options?.returnBits == null && returnWidthAliases.length > 1
          && new Set(returnWidthAliases.map((alias) => Number(alias))).size > 1) {
          return { reg:null, partial:true, location:'unknown', reason:'fixed-vector-return-width-evidence-conflict' };
        }
        if (!(bits > 0 && Number.isSafeInteger(declaredBitsNumber) && declaredBitsNumber > 0)) {
          return { reg:null, partial:true, location:'unknown', reason:'fixed-vector-return-size-unproven' };
        }
        if (bits > 2 * XLEN) return indirectResult();
        const fixedRegs = bits > XLEN ? INTEGER_RETURN_REGISTERS.slice(0, 2) : INTEGER_RETURN_REGISTERS.slice(0, 1);
        const fixedPieces = fixedRegs.map((reg, pieceIndex) => aggregatePiece({
          pieceIndex,
          reg,
          bits:Math.min(XLEN, Math.max(1, bits - pieceIndex * XLEN)),
          bytes:8,
          byteOffset:pieceIndex * 8,
          abiClass:'aggregate-integer',
        }));
        return {
          reg:fixedRegs[0], regs:fixedRegs, pieces:fixedPieces, bytes:fixedRegs.length * 8,
          abiNames:fixedRegs.map((reg) => ABI_ALIAS[reg]), bits, aggregate:true, fixedVectorAggregate:true,
        };
      }
      if (returnVector.conflict) return { reg:null, partial:true, location:'unknown', reason:'vector-return-descriptor-conflict', vector:returnVector };
      let count;
      if (returnVector.fixedLength) {
        const returnWidthAliases = [
          Object.hasOwn(prototype, 'returnBits') ? prototype.returnBits : null,
          Object.hasOwn(prototype, 'bits') ? prototype.bits : null,
        ].filter((alias) => alias != null);
        if (options?.returnBits == null && returnWidthAliases.length > 1
          && new Set(returnWidthAliases.map((alias) => Number(alias))).size > 1) {
          return { reg:null, partial:true, location:'unknown', reason:'fixed-vector-return-width-evidence-conflict' };
        }
        if (!(bits > 0 && Number.isSafeInteger(declaredBitsNumber) && declaredBitsNumber > 0)) {
          return { reg:null, partial:true, location:'unknown', reason:'fixed-vector-return-size-unproven' };
        }
        // classifyFunctionReturn passes the whole request as options, so the
        // request-level ABI_VLEN evidence is already carried here.
        const abiVlen = Number(options?.abiVlen ?? prototype?.abiVlen);
        if (!(abiVlen > 0)) return { reg:null, partial:true, location:'unknown', reason:'fixed-vector-return-abi-vlen-required' };
        count = fixedVectorRegisterGroup(bits, abiVlen);
        if (count == null) return { reg:null, partial:true, location:'unknown', reason:'vector-return-group-too-large' };
        if (returnVector.explicitLmul != null && returnVector.explicitLmul !== count) {
          return { reg:null, partial:true, location:'unknown', reason:'vector-return-descriptor-conflict', vector:returnVector };
        }
      } else {
        count = returnVector.mask ? 1 : returnVector.lmul * returnVector.tupleCount;
      }
      if (!returnVector.mask && count > VECTOR_ARGUMENT_REGISTERS.length) return { reg:null, partial:true, location:'unknown', reason:'vector-return-group-too-large' };
      const regs = returnVector.mask ? ['v0'] : Array.from({ length:count }, (_unused, index) => `v${8 + index}`);
      return { reg:regs[0], regs, bits, vector:true, mask:returnVector.mask, callingConvention:'riscv-vector-variant' };
    }
    if (aggregate) {
      if (bits > 2 * XLEN) return indirectResult();
      const flattening = hardFloat ? flattenAggregate(aggregateLayoutParameter, abiFlen) : null;
      if (hardFloat && flattening == null) {
        return { reg:null, partial:true, location:'unknown', reason:`${profile.id}-small-aggregate-return-flattening-not-proven` };
      }
      if (flattening?.eligible) {
        const memberBits = flattening.members.reduce((sum, member) => sum + member.bits, 0);
        const memberBytes = flattening.layout.members.reduce((sum, member) => sum + member.bytes, 0);
        if (memberBits !== bits || memberBytes !== Math.ceil(bits / 8)
          || flattening.layout.bytes !== Math.ceil(bits / 8)) {
          return { reg:null, partial:true, location:'unknown', reason:`${profile.id}-small-aggregate-return-layout-incomplete` };
        }
        let fp=0, integer=0;
        const parts=flattening.members.map((member, memberIndex) => {
          const bytes = flattening.layout.members[memberIndex].bytes;
          return aggregatePiece({
            memberIndex,
            pieceIndex:memberIndex,
            reg:member.floating ? FLOAT_ARGUMENT_REGISTERS[fp++] : INTEGER_RETURN_REGISTERS[integer++],
            bits:member.bits,
            bytes,
            byteOffset:flattening.layout.members[memberIndex].byteOffset,
            abiClass:member.floating ? 'float' : 'integer',
          });
        });
        return { reg:parts[0].reg, regs:parts.map((part)=>part.reg), parts, pieces:parts, bits, bytes:flattening.layout.bytes, aggregate:true, abiClass:'aggregate-hard-float-flattened' };
      }
      const regs = bits > XLEN ? INTEGER_RETURN_REGISTERS.slice(0, 2) : INTEGER_RETURN_REGISTERS.slice(0, 1);
      const pieces = regs.map((reg, pieceIndex) => aggregatePiece({
        pieceIndex,
        reg,
        bits:Math.min(XLEN, Math.max(1, bits - pieceIndex * XLEN)),
        bytes:8,
        byteOffset:pieceIndex * 8,
        abiClass:'aggregate-integer',
      }));
      return { reg:regs[0], regs, pieces, bytes:regs.length * 8, abiNames:regs.map((reg) => ABI_ALIAS[reg]), bits, aggregate:true };
    }
    const floating = !isPointer && (isFloatingType(type) || /\bfp\b/.test(abiClass));
    if (hardFloat && floating && bits <= abiFlen) return { reg:'f10', abiName:'fa0', bits };
    if (bits > 2 * XLEN) return { reg:null, bits, indirect:true, hiddenResultPointer:{ input:'x10', returned:null }, memoryResult:true };
    if (bits > XLEN) {
      const regs = [...INTEGER_RETURN_REGISTERS];
      const pieces = regs.map((reg, pieceIndex) => aggregatePiece({
        pieceIndex,
        reg,
        bits:Math.min(XLEN, Math.max(1, bits - pieceIndex * XLEN)),
        bytes:8,
        byteOffset:pieceIndex * 8,
        abiClass:'integer',
      }));
      return { reg:regs[0], regs, pieces, bytes:regs.length * 8, abiNames:['a0','a1'], bits };
    }
    if (type || abiClass || options.returnsValue === true || prototype.returnsValue === true) {
      return { reg:INTEGER_RETURN_REGISTERS[0], abiName:'a0', bits };
    }
    return null;
  }

  return { classifyArguments, classifyReturn };
}

function createRiscvAbi(profile) {
  const { classifyArguments, classifyReturn } = createClassifier(profile);
  const abiFlenBits = profile.floatAbi === 'single' ? 32 : profile.floatAbi === 'double' ? 64 : 0;
  // The caller-saved vector set depends on the calling-convention identity in
  // force: the standard convention leaves every vector register and the vector
  // CSRs unpreserved, while the riscv_vector_cc variant keeps v1-v7/v24-v31
  // alive across calls. Requests that do not carry a convention id use the
  // standard convention's wider (safer) clobber set (#5707).
  const vectorCallerSavedFor = (request = {}) => {
    const explicit = canonicalRiscvVectorCallingConvention(
      request?.callingConvention ?? request?.callingConventionId ?? request?.convention,
    );
    return explicit === 'riscv-vector-variant'
      ? VECTOR_VARIANT_CALLER_SAVED
      : [...ALL_VECTOR_REGISTERS, ...VECTOR_CSR_CALLER_SAVED];
  };
  const callerSavedFor = (request = {}) => {
    const vectorCallerSaved = vectorCallerSavedFor(request);
    if (profile.floatAbi === 'soft') {
      return Object.freeze([...CALLER_SAVED, ...vectorCallerSaved]);
    }
    const width = Number(request?.valueWidthBits);
    const calleeSavedFpWidthProven = Number.isSafeInteger(width) && width > 0 && width <= abiFlenBits;
    return calleeSavedFpWidthProven
      ? Object.freeze([...CALLER_SAVED, ...FLOAT_CALLER_SAVED, ...vectorCallerSaved])
      : Object.freeze([...CALLER_SAVED, ...ALL_FLOAT_REGISTERS, ...vectorCallerSaved]);
  };
  // The vector variant's callee-saved vector registers compose with the base
  // integer/FP callee sets; non-variant requests keep the standard convention
  // in which no vector register is preserved.
  const vectorCalleeSavedFor = (request = {}) => {
    const explicit = canonicalRiscvVectorCallingConvention(
      request?.callingConvention ?? request?.callingConventionId ?? request?.convention,
    );
    return explicit === 'riscv-vector-variant' ? VECTOR_VARIANT_CALLEE_SAVED : [];
  };
  const calleeSavedFor = (request = {}) => {
    const vectorCalleeSaved = vectorCalleeSavedFor(request);
    if (profile.floatAbi === 'soft') {
      return vectorCalleeSaved.length
        ? Object.freeze([...CALLEE_SAVED, ...vectorCalleeSaved]) : CALLEE_SAVED;
    }
    const width = Number(request?.valueWidthBits);
    const calleeSavedFpWidthProven = Number.isSafeInteger(width) && width > 0 && width <= abiFlenBits;
    return calleeSavedFpWidthProven
      ? (vectorCalleeSaved.length
        ? Object.freeze([...CALLEE_SAVED, ...FLOAT_CALLEE_SAVED, ...vectorCalleeSaved])
        : Object.freeze([...CALLEE_SAVED, ...FLOAT_CALLEE_SAVED]))
      : (vectorCalleeSaved.length
        ? Object.freeze([...CALLEE_SAVED, ...vectorCalleeSaved]) : CALLEE_SAVED);
  };
  return new ABIPlugin({
    id:profile.id,
    semanticVersion:profile.floatAbi === 'soft' ? '1' : '1.1.0',
    architectureId:'riscv64',
    platformPredicate:({ platform }) => !platform || ['linux','freebsd','netbsd','openbsd','unix','bare-metal','unknown'].includes(platform),
    // The classifier's vectorVariantRequested() accepts both the canonical
    // 'riscv-vector-variant' and the legacy 'riscv_vector_cc' alias; the
    // registry must claim the same spellings so an explicit ABI id resolves
    // instead of degrading to 'unknown' (#6026).
    callingConventions:()=>Object.freeze([profile.id, ...RISCV_VECTOR_CALLING_CONVENTION_ALIASES]),
    classifyArguments,
    classifyCallReturn:(instruction, options = {}) => {
      const proto = callPrototypeOf(instruction, options);
      const effectiveCc = instruction?.callingConvention != null
        ? instruction.callingConvention
        : vectorVariantRequested(instruction, options, proto)
          ? 'riscv-vector-variant'
          : options?.callingConvention;
      return classifyReturn(
        proto,
        effectiveCc == null ? options : { ...options, callingConvention: effectiveCc },
      );
    },
    classifyFunctionReturn:(options = {}) => classifyReturn(options.functionPrototype || options.prototype || {}, options),
    classifyEntryRegister:(reg) => {
      const id = String(reg || '').toLowerCase();
      const index = INTEGER_ARGUMENT_REGISTERS.indexOf(id);
      if (index >= 0) return { kind:'argument', reg:id, abiName:ABI_ALIAS[id], index, abiClass:'integer' };
      const floatIndex = abiFlenBits > 0 ? FLOAT_ARGUMENT_REGISTERS.indexOf(id) : -1;
      if (floatIndex >= 0) return { kind:'argument', reg:id, abiName:`fa${floatIndex}`, index:floatIndex, abiClass:'float' };
      if (id === 'x2') return { kind:'stack-pointer', reg:id, abiName:'sp' };
      if (id === 'x1') return { kind:'return-address', reg:id, abiName:'ra' };
      if (UNALLOCATABLE.includes(id)) return { kind:'reserved-register-state', reg:id, abiName:ABI_ALIAS[id] ?? 'zero' };
      return { kind:'incoming-register-state', reg:id };
    },
    callerSaved:(request)=>callerSavedFor(request),
    calleeSaved:(request)=>calleeSavedFor(request),
    stackRules:()=>Object.freeze({
      alignment:16,
      stackGrows:'down',
      argumentSlotBytes:8,
      // The return address is delivered in ra, not pushed by the call, so the
      // callee's incoming stack arguments start at sp+0.
      returnAddressBytes:0,
      returnAddressRegister:'x1',
      calleeEntryAlignmentOffset:0,
      framePointer:'x8',
      unallocatableRegisters:UNALLOCATABLE,
      aggregateClassification:profile.floatAbi === 'soft' ? 'proven' : 'partial',
    }),
    // The RISC-V psABI defines no red zone.
    redZone:()=>0,
    unwindRules:()=>Object.freeze({ framePointer:'x8', returnAddress:'register', returnAddressRegister:'x1' }),
    defaultUnknownCallEffects:()=>Object.freeze({
      registerClobbers:callerSavedFor(),
      memoryEffects:'unknown',
      mayThrow:true,
      redZonePreservedAcrossCall:true,
      aggregateEffects:'unknown',
      variadicEffects:'unknown',
    }),
    syscallABI:null,
  });
}

export const RISCV_LP64_SCOPE = Object.freeze({
  integerArguments:'exact',
  integerReturns:'exact',
  stackArguments:'exact',
  aggregates:'exact-for-integer-registers-and-by-reference',
  variadic:'exact-integer-registers-then-stack',
  floatingPoint:'not-applicable-soft-float-abi',
});

export const RISCV_LP64F_SCOPE = Object.freeze({
  integerArguments:'exact',
  integerReturns:'exact',
  stackArguments:'exact',
  aggregates:'partial-float-member-flattening-not-proven',
  variadic:'exact-integer-registers-then-stack',
  floatingPoint:'partial-scalar-only',
});

export const RISCV_LP64_ABI = createRiscvAbi({ id:'lp64', floatAbi:'soft', scope:RISCV_LP64_SCOPE });
export const RISCV_LP64F_ABI = createRiscvAbi({ id:'lp64f', floatAbi:'single', scope:RISCV_LP64F_SCOPE });
export const RISCV_LP64D_ABI = createRiscvAbi({ id:'lp64d', floatAbi:'double', scope:RISCV_LP64F_SCOPE });

export const RISCV_INTEGER_ARGUMENT_REGISTERS = INTEGER_ARGUMENT_REGISTERS;
export const RISCV_INTEGER_RETURN_REGISTERS = INTEGER_RETURN_REGISTERS;
export const RISCV_CALLER_SAVED = CALLER_SAVED;
export const RISCV_CALLEE_SAVED = CALLEE_SAVED;
export const RISCV_UNALLOCATABLE = UNALLOCATABLE;
export const RISCV_ABI_ALIAS = ABI_ALIAS;
export const RISCV_VECTOR_ARGUMENT_REGISTERS = VECTOR_ARGUMENT_REGISTERS;
export const RISCV_VECTOR_VARIANT_CALLEE_SAVED = VECTOR_VARIANT_CALLEE_SAVED;
export const RISCV_VECTOR_VARIANT_CALLER_SAVED = VECTOR_VARIANT_CALLER_SAVED;

/* psABI vector calling convention: `vstart` is not a plain caller-saved
 * register. A procedure may assume vstart=0 at entry, and any procedure that
 * writes a non-zero vstart must zero it again before returning or calling
 * another procedure. It therefore belongs to no preservation set — both
 * callerSavedFor()/calleeSavedFor() exclude it — and its cross-call behaviour
 * is pinned by this dedicated contract descriptor (#5707). */
export const RISCV_VECTOR_VSTART_CONTRACT = Object.freeze({
  register:'vstart',
  contract:'zero-on-call-boundary',
  preservedAcrossCalls:false,
  zeroAssumedAtProcedureEntry:true,
  mustZeroBeforeReturnOrCall:true,
});

/*
 * psABI variant selection from ELF e_flags.
 *
 * Authority: RISC-V ELF psABI, "File Header" EF_RISCV_* flag definitions. A
 * RV64 ELF does not have one fixed calling convention: the floating-point ABI
 * is declared in the header, and assuming LP64D (or LP64) for every RV64 image
 * would silently mis-classify arguments. This lives with the ABI, not in the
 * ELF loader, so format parsing stays free of calling-convention knowledge.
 */
export const EF_RISCV_RVC = 0x0001;
export const EF_RISCV_FLOAT_ABI_MASK = 0x0006;
export const EF_RISCV_FLOAT_ABI_SOFT = 0x0000;
export const EF_RISCV_FLOAT_ABI_SINGLE = 0x0002;
export const EF_RISCV_FLOAT_ABI_DOUBLE = 0x0004;
export const EF_RISCV_FLOAT_ABI_QUAD = 0x0006;
export const EF_RISCV_RVE = 0x0008;
export const EF_RISCV_TSO = 0x0010;

export function riscvAbiFromElfFlags(flags, { bits = 64 } = {}) {
  const value = Number(flags ?? 0) >>> 0;
  const floatBits = value & EF_RISCV_FLOAT_ABI_MASK;
  const rve = (value & EF_RISCV_RVE) !== 0;
  const base = {
    compressed: (value & EF_RISCV_RVC) !== 0,
    totalStoreOrdering: (value & EF_RISCV_TSO) !== 0,
    reducedRegisterSet: rve,
    flags: value,
  };
  if (bits !== 64) {
    return Object.freeze({ ...base, abiId: null, supported: false, reason: 'riscv-non-64-bit-abi-outside-phase6-profile' });
  }
  if (rve) {
    // RVE halves the integer register file, which changes the argument
    // registers. That is a different convention, not a variant of LP64.
    return Object.freeze({ ...base, abiId: null, supported: false, reason: 'riscv-rve-abi-outside-phase6-profile' });
  }
  if (floatBits === EF_RISCV_FLOAT_ABI_QUAD) {
    return Object.freeze({ ...base, abiId: null, supported: false, reason: 'riscv-lp64q-abi-outside-phase6-profile' });
  }
  const abiId = floatBits === EF_RISCV_FLOAT_ABI_DOUBLE ? 'lp64d'
    : floatBits === EF_RISCV_FLOAT_ABI_SINGLE ? 'lp64f'
      : 'lp64';
  return Object.freeze({
    ...base,
    abiId,
    supported: true,
    floatAbi: abiId === 'lp64' ? 'soft' : abiId === 'lp64f' ? 'single' : 'double',
    // Only the soft-float convention is fully proven by the Phase 6 corpus.
    // The hardware-float variants classify integer arguments exactly and stay
    // explicit that floating-point classification is partial.
    exactness: abiId === 'lp64' ? 'exact' : 'partial-floating-point-classification',
  });
}
