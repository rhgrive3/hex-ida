import { ABIPlugin } from './registry.js';
import {
  aggregateLayoutDescriptorPresent,
  aggregateRequiresIndirectCopy,
  canonicalAggregateLayout,
  memberTreeExplicitNonFp,
  memberTreeFpWidthMismatch,
  nestedHvaLayoutInvalid,
  inferNestedUnionHomogeneousKind,
  nestedMemberTreeSome,
  nestedVectorLeafNode,
} from './aggregate-layout.js';

function callPrototypeOf(insn, opts) {
  let proto = insn?.callPrototype || null;
  if (!proto) {
    try { proto = opts?.callPrototypeFor?.(insn?.callTarget ?? null, insn) || null; } catch { proto = null; }
  }
  return proto;
}

function callParameterList(proto) {
  const list = proto && (proto.args || proto.parameters || proto.params || proto.arguments);
  return Array.isArray(list) ? list : null;
}

function scalableAAPCS64Class(type, cls) {
  const text = `${type} ${cls}`;
  const predicate = /\bsvbool_t\b|\bpredicate\b|\bsve[-_ ]?predicate\b/.test(text);
  const scalable = predicate || /\bscalable[-_ ]?(?:vector|type)\b|\bsve\b|\bsv(?:u?int|float|bfloat)[0-9_]*_t\b/.test(text);
  if (!scalable) return null;
  return predicate ? 'sve-predicate' : 'sve-scalable-vector';
}

function nestedRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function aggregateBoolean(parameter, key) {
  const owners = parameter ? [parameter] : [];
  if (nestedRecord(parameter?.layout)) owners.push(parameter.layout);
  if (nestedRecord(parameter?.returnAggregate)) owners.push(parameter.returnAggregate);
  if (nestedRecord(parameter?.returnAggregate?.layout)) owners.push(parameter.returnAggregate.layout);
  const values = owners.filter((owner) => Object.hasOwn(owner, key)).map((owner) => owner[key]);
  if (!values.length) return { present:false, value:false };
  if (values.some((value) => typeof value !== 'boolean')) return { present:true, value:null };
  const normalized = values;
  return { present:true, value:normalized.every((value) => value === normalized[0]) ? normalized[0] : null };
}

function scalarLayout(parameter, pointerBits = null) {
  const widths = ['bits', 'sizeBits'].filter((key) => Object.hasOwn(parameter ?? {}, key)).map((key) => parameter[key]);
  const sizes = ['bytes', 'sizeBytes'].filter((key) => Object.hasOwn(parameter ?? {}, key)).map((key) => parameter[key]);
  if ([...widths, ...sizes].some((value) => !Number.isSafeInteger(value) || value <= 0)) return null;
  const bits = pointerBits ?? widths[0];
  if (!Number.isSafeInteger(bits) || bits <= 0 || (bits > 64 && bits !== 128)
    || widths.some((width) => width !== bits)
    || sizes.some((size) => size !== Math.ceil(bits / 8))) return null;
  // The ABI profile proves pointer storage. Ordinary scalar register spans
  // require an explicit size; a logical width alone is not owner byte evidence.
  return { bits, bytes:pointerBits !== null ? bits / 8 : sizes[0] ?? null };
}

function aggregateAlignmentEvidence(parameter, includeNested = true) {
  // Direct alignment keeps precedence over nested evidence. Absence permits
  // the ABI default; malformed or conflicting evidence leaves placement unknown.
  const aliases = ['alignment', 'align', 'alignmentBytes'];
  const directAlias = aliases.find((alias) => Object.hasOwn(parameter ?? {}, alias));
  const owners = [];
  if (includeNested && directAlias === undefined) {
    if (nestedRecord(parameter?.layout)) owners.push(parameter.layout);
    if (nestedRecord(parameter?.returnAggregate)) owners.push(parameter.returnAggregate);
    if (nestedRecord(parameter?.returnAggregate?.layout)) owners.push(parameter.returnAggregate.layout);
  }
  const values = directAlias !== undefined ? [parameter[directAlias]] : owners.flatMap((owner) => aliases
    .filter((alias) => Object.hasOwn(owner, alias))
    .map((alias) => owner[alias]));
  if (!values.length) return undefined;
  // Natural alignments are powers of two. Check the primitive before doing
  // arithmetic so caller-owned coercion hooks cannot become layout evidence.
  if (values.some((value) => typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0
    || (BigInt(value) & (BigInt(value) - 1n)) !== 0n)) return null;
  return values.every((value) => value === values[0]) ? values[0] : null;
}
function complexKeyword(value) {
  return /(?:^|[^a-z0-9_])(?:_complex|complex|__complex__|__complex)(?![a-z0-9_])/.test(value);
}
function complexTypeSpelling(type, cls, aggregateEvidence = false) {
  if (complexKeyword(cls)) return true;
  if (!complexKeyword(type)) return false;
  if (/\b(?:struct|union|enum|record)\s+/.test(type)) return false;
  const unqualified = type.replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
  if (aggregateEvidence && (unqualified === 'complex' || /::|[<>]/.test(type))) return false;
  return true;
}
function complexBaseType(type) {
  return type.replace(/\b(?:_complex|complex|__complex__|__complex|const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
}
function complexLayoutMatches(type,layout,longDoubleBits) {
  const base=complexBaseType(type);
  const width=({float:32,double:64,'long double':longDoubleBits})[base];
  if (!width || !layout || layout.bits!==width*2 || layout.bytes!==width/4 || layout.padding.length) return false;
  const spellings=width===32?['float','float_t','float32_t','f32','binary32']:width===64?['double','double_t','float64_t','f64','binary64',...(longDoubleBits===64?['long double']:[])]:['long double','_float128','__float128','float128_t','f128','binary128'];
  // Flattening proves the component offsets, not the original member types.
  if (layout.members.some(memberTreeExplicitNonFp)) return false;
  const leafMembers = layout.leafMembers ?? layout.members;
  if (!Array.isArray(leafMembers) || leafMembers.length!==2) return false;
  return leafMembers.every((m,i)=>{
    // #9993: complex components are unnamed. Legacy descriptors use name
    // for the component's type, unlike named fields in an ordinary HFA.
    const t=m.type??m.name;
    const normalized=t==null?null:String(t).toLowerCase().replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
    return m.bits===width && m.bytes===width/8 && m.byteOffset===i*width/8 &&
      !memberTreeExplicitNonFp(m) && (normalized===null || spellings.includes(normalized));
  });
}
// AUDIT-R2-D-01: mirror the native TypeDesc boundary. A pointer-like
// aggregate tag (e.g. struct Block) cannot override explicit ABI metadata.
// Regression: tests/abi/issue-9993-complex-type-names.test.mjs.
export function hasAAPCS64PointerEvidence(desc, type, cls, returnPosition = false) {
  const metadata = desc ?? {};
  if (Object.hasOwn(metadata, 'pointer')) return metadata.pointer === true;
  if (Object.hasOwn(metadata, 'isPointer')) return metadata.isPointer === true;
  const aggregate = Object.hasOwn(metadata, 'aggregate') ? metadata.aggregate : metadata.isAggregate;
  // A structured return alias is explicit layout evidence even without
  // a duplicate aggregate flag. The actual layout must still validate.
  if (returnPosition && nestedRecord(metadata.returnAggregate)) return false;
  return aggregate !== true && /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(type + ' ' + cls);
}

// ARM64-ABI-R1-001/004: float_bits and VectorClock do not designate
// FP/SIMD scalars (arm64-abi-wasm-js-conformance.test.mjs).
export function arm64VectorSpelling(type) {
  return /\b(?:vector|simd)\b/.test(type) || nestedVectorLeafNode({type});
}

export function arm64FpSpelling(type) {
  return /^\s*(?:(?:const|volatile|restrict|__restrict|__restrict__)\s+)*(?:float|float_t|float(?:16|32|64|128)_t|double|double_t|long\s+double|__fp16|_float128|__float128)\b/.test(type);
}

function parameterAbiClass(param, options = {}) {
  const type = String(param?.type || param?.name || '').toLowerCase();
  const cls = String(param?.abiClass || param?.class || param?.kind || '').toLowerCase();
  const scalableClass = scalableAAPCS64Class(type, cls);
  const pointer = hasAAPCS64PointerEvidence(param, type, cls);
  // C complex values are homogeneous two-element FP aggregates, not scalars.
  // Without a canonical member layout, admit only standard spellings with
  // non-contradictory explicit size and no competing aggregate evidence.
  const complex = !pointer && complexTypeSpelling(type, cls, aggregateLayoutDescriptorPresent(param) || param?.aggregate === true || param?.isAggregate === true);
  if (complex && !aggregateLayoutDescriptorPresent(param)) {
    const scalar = complexBaseType(type);
    const longDoubleBits = options?.longDoubleBits === 64 ? 64 : 128;
    const elem = scalar === 'float' ? 32 : scalar === 'double' ? 64 : scalar === 'long double' ? longDoubleBits : 0;
    const width = elem * 2;
    const widths = ['bits','sizeBits'].filter(k => Object.hasOwn(param,k)).map(k => param[k]);
    const sizes = ['bytes','sizeBytes'].filter(k => Object.hasOwn(param,k)).map(k => param[k]);
    const alignment = aggregateAlignmentEvidence(param);
    const proven = elem > 0 && widths.length + sizes.length > 0
      && widths.every(v => v === width) && sizes.every(v => v === width / 8)
      && alignment !== null && (alignment === undefined || alignment === elem / 8)
      && !Object.hasOwn(param,'hfa') && !Object.hasOwn(param,'hva') && !cls.includes('hva')
      && !Object.hasOwn(param,'members') && !Object.hasOwn(param,'elements')
      && !Object.hasOwn(param,'count') && !Object.hasOwn(param,'elementBits')
      && !Object.hasOwn(param,'memberBits');
    if (proven) return {
      pointer:false, hfa:true, hva:false, homogeneous:true, homogeneousLayoutProven:true,
      aggregateLayoutProven:true, vector:false, aggregate:false, fp:true,
      members:2, elementBits:elem, elementBytes:elem/8, bits:width, wideIntegral:false,
      alignment:elem/8, alignmentInvalid:false, aggregateLayout:null, aggregateBytes:null,
      aggregateMetadataInvalid:false, scalarLayoutProven:true, scalarBytes:null,
      mayContainPointers:false, scalableClass:null,
    };
    return { pointer:false, scalarLayoutProven:false, alignmentInvalid:false, scalableClass:null };
  }
  const hfaMeta = aggregateBoolean(param, 'hfa');
  const hvaMeta = aggregateBoolean(param, 'hva');
  const aggregateMetadataInvalid = (hfaMeta.present && hfaMeta.value === null)
    || (hvaMeta.present && hvaMeta.value === null);
  const inferred = !pointer && !scalableClass && !complex && !hfaMeta.present && !hvaMeta.present && !/hfa|hva|homogeneous/.test(cls) && aggregateLayoutDescriptorPresent(param)
    ? inferNestedUnionHomogeneousKind(canonicalAggregateLayout(param), options?.longDoubleBits === 64 ? 64 : 128) : null;
  const hfa = !pointer && (complex || hfaMeta.value === true || cls.includes('hfa') || cls.includes('homogeneous') || inferred === 'hfa');
  const hva = !pointer && (hvaMeta.value === true || cls.includes('hva') || inferred === 'hva');
  const homogeneous = hfa || hva;
  const aggregateDescriptorPresent = aggregateLayoutDescriptorPresent(param);
  const vector = !scalableClass && !pointer && (cls.includes('vector') || arm64VectorSpelling(type));
  const aggregate = !scalableClass && !pointer && !homogeneous && (param?.aggregate === true || param?.isAggregate === true
    || complex || aggregateDescriptorPresent || /\b(?:aggregate|struct|union|record|array|composite)\b/.test(type + ' ' + cls));
  const fp = !scalableClass && !aggregate && !pointer && (homogeneous || vector || cls.includes('float') || cls.includes('fp') || arm64FpSpelling(type));
  // `layout` is the canonical aggregate descriptor when present.  Classifier
  // fields are only aliases; consuming a top-level width/member list here
  // would create a second truth and can turn a nested exact layout into bits=0
  // or an invented one-lane placement.
  const layoutEvidence = homogeneous || aggregate
    ? canonicalAggregateLayout(param, 0, { allowLegacyHomogeneousPlacementAlignment: homogeneous && !aggregateMetadataInvalid && !(hfa && hva) })
    : null;
  const canonicalMembers = layoutEvidence?.members ?? null;
  // #9993: a nested HFA/HVA allocates by homogeneous leaf count. When a
  // canonical layout is proven, its flattened leafMembers (absolute offsets
  // from the same recursive validation) are authoritative for count/element
  // width; immediate members only describe the outer spans. Legacy numeric
  // or top-level counts apply only when no canonical layout exists.
  const leafMembers = layoutEvidence ? (layoutEvidence.leafMembers ?? canonicalMembers) : null;
  const rawMembers = param?.members ?? param?.elements ?? canonicalMembers ?? param?.count;
  const memberArray = Array.isArray(rawMembers) ? rawMembers : null;
  const declaredMembers = memberArray ? memberArray.length : Number(rawMembers);
  const members = homogeneous && leafMembers ? leafMembers.length
    : homogeneous && Number.isSafeInteger(declaredMembers) && declaredMembers >= 1 && declaredMembers <= 4
    ? declaredMembers : homogeneous ? 0 : 1;
  const explicitBits = Number(layoutEvidence?.bits ?? param?.bits ?? param?.sizeBits);
  const firstMemberBits = memberArray?.length ? Number(memberArray[0]?.bits ?? memberArray[0]?.sizeBits) : null;
  const explicitElementBits = Number(leafMembers?.[0]?.bits ?? canonicalMembers?.[0]?.bits
    ?? param?.elementBits ?? param?.memberBits ?? firstMemberBits);
  const explicitTotalBitsProven = Number.isSafeInteger(explicitBits) && explicitBits > 0;
  const elementBits = homogeneous
    ? Number.isSafeInteger(explicitElementBits) && explicitElementBits > 0 ? explicitElementBits
      : 0
    : null;
  const homogeneousMembersMatch = !homogeneous || !!layoutEvidence
    && leafMembers.length === members
    && leafMembers.every((member) => member.bits === elementBits);
  const homogeneousElementBytes = homogeneous && leafMembers?.length
    ? leafMembers[0].bytes : null;
  const homogeneousBytesMatch = !homogeneous || !!homogeneousElementBytes
    && leafMembers.every((member) => member.bytes === homogeneousElementBytes);
  const homogeneousOffsetsMatch = !homogeneous || !!homogeneousElementBytes
    && leafMembers.every((member, index) => member.byteOffset === index * homogeneousElementBytes);
  const homogeneousSizeMatches = !homogeneous || !explicitTotalBitsProven
    || (members >= 1 && elementBits > 0 && explicitBits === members * elementBits);
  const nestedHvaInvalid = nestedHvaLayoutInvalid(layoutEvidence, hva, elementBits);
  const nestedLayout = !!layoutEvidence && layoutEvidence.members.some(member => nestedMemberTreeSome(member, () => true));
  const nestedVectorLeafInvalid = nestedLayout && layoutEvidence.members.some(member => nestedVectorLeafNode(member) || nestedMemberTreeSome(member, nestedVectorLeafNode));
  const homogeneousLayoutProven = !homogeneous && !aggregateMetadataInvalid
    || (!!layoutEvidence && members >= 1 && members <= 4 && elementBits >= 8
      && Number.isSafeInteger(elementBits) && Number.isSafeInteger(homogeneousElementBytes)
      && homogeneousSizeMatches && homogeneousMembersMatch && homogeneousBytesMatch
      && homogeneousOffsetsMatch && (!nestedLayout || layoutEvidence.bytes === members * homogeneousElementBytes) && (!hfa || (!layoutEvidence.members.some(member => memberTreeFpWidthMismatch(member, options?.longDoubleBits===64?64:128)) && !layoutEvidence.members.some(member => memberTreeExplicitNonFp(member)) && !nestedVectorLeafInvalid)) && !nestedHvaInvalid && (!complex || (complexLayoutMatches(type,layoutEvidence,options?.longDoubleBits===64?64:128) && !(hfaMeta.present && hfaMeta.value===false) && !hva)) && hfaMeta.value !== null && hvaMeta.value !== null
      && !(hfaMeta.value === true && hvaMeta.value === true));
  // A plain aggregate has no ABI placement until its logical size is proven.
  // Do not let the scalar fallback below turn an un-sized struct/union into a
  // one-register exact argument.
  const aggregateLayoutProven = !aggregateMetadataInvalid && (!aggregate || (!!layoutEvidence && !complex));
  const pointerBits = Number(options?.pointerBits) || (options?.dataModel === 'ilp32' ? 32 : 64);
  const scalar = !homogeneous && !aggregate ? scalarLayout(param, pointer ? pointerBits : null) : null;
  const rawBits = homogeneous
    ? homogeneousLayoutProven ? elementBits * members : explicitTotalBitsProven ? explicitBits : 0
    : aggregate
      ? aggregateLayoutProven ? explicitBits : 0
      : scalar?.bits ?? 0;
  const bits = rawBits;
  const wideIntegral = !pointer && !aggregate && !fp && bits === 128;
  // #10194 D4-002 (tests/phase6/abi/issue-4942-aapcs64-stack-natural-alignment.test.mjs):
  // a scalar with alignment 12 must use its natural stack slot at +8.
  // Keep #4942's derived alignment for malformed scalar hints.
  const declaredAlignment = aggregateAlignmentEvidence(param, homogeneous || aggregate);
  const alignmentInvalid = (homogeneous || aggregate) && declaredAlignment === null;
  const layoutMaxMemberAlignment = layoutEvidence?.maxMemberAlignment ?? 0;
  const alignment = Number.isFinite(declaredAlignment) && declaredAlignment > 0
    ? Math.min(16, Math.max(1, Math.floor(declaredAlignment)))
    : layoutMaxMemberAlignment > 0
      ? Math.min(16, Math.max(8, layoutMaxMemberAlignment))
      : wideIntegral ? 16 : 8;
  const mayContainPointers = param?.mayContainPointers === true || param?.containsPointers === true;
  return {
    pointer, hfa, hva, homogeneous, homogeneousLayoutProven, aggregateLayoutProven, vector, aggregate, fp,
    members, elementBits, elementBytes:homogeneousElementBytes, bits, wideIntegral, alignment, alignmentInvalid,
    aggregateLayout:layoutEvidence,
    aggregateBytes:aggregate ? layoutEvidence?.bytes ?? (bits > 0 ? Math.ceil(bits / 8) : null) : null,
    aggregateMetadataInvalid,
    scalarLayoutProven:homogeneous || aggregate || scalar !== null,
    scalarBytes:scalar?.bytes ?? null,
    mayContainPointers, scalableClass,
  };
}

function possibleRegisterSource(reg, bits, abiClass) {
  return { t:'reg', reg, bits, possible:true, mustUse:false, exact:false,
    certainty:'unknown', purpose:'variadic-tail-candidate', abiClass };
}

const UNSUPPORTED_AAPCS64_VARIANT_PCS = new Set([
  'aarch64-variant-pcs',
  'variant-pcs',
  'aarch64-ilp32-variant-pcs',
]);
function isUnsupportedAAPCS64VariantPCS(convention) {
  if (typeof convention !== 'string') return false;
  const normalized = convention.trim().toLowerCase().replace(/^__/, '').replace(/_/g, '-');
  return UNSUPPORTED_AAPCS64_VARIANT_PCS.has(normalized);
}

export function classifyAAPCS64Arguments(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const convention = opts?.callingConvention || insn?.callingConvention || proto?.callingConvention
    || (opts?.abiMetadata?.aarch64VariantPcs || insn?.abiMetadata?.aarch64VariantPcs ? 'aarch64-variant-pcs' : null);
  if (isUnsupportedAAPCS64VariantPCS(convention)) {
    return {
      srcs: [],
      arguments: [],
      stackArguments: [],
      stackArgsUnknown: true,
      stackArgsMayContainPointers: true,
      aggregateClassification: 'unknown',
      variadicClassification: 'unknown',
      partial: true,
      unsupported: true,
      callingConvention: convention,
      reason: 'aapcs64-variant-pcs-unsupported',
      evidence: 'unsupported-aarch64-variant-pcs',
    };
  }
  const params = callParameterList(proto);
  const srcs = [];
  const arguments_ = [];
  const stackArguments = [];
  const unsupported = [];
  let gp = 0, fp = 0, stackOffset = 0;
  let allocationUncertain = false;
  let stackArgsMayContainPointers = false;
  if (!params) {
    for (let i=0;i<8;i++) {
      srcs.push({t:'reg',reg:`x${i}`,bits:64,possible:true,mustUse:false,exact:false,certainty:'unknown',abiClass:'unknown-gp'});
      arguments_.push({index:i,location:'register',reg:`x${i}`,abiClass:'unknown-gp',possible:true,mustUse:false,exact:false,certainty:'unknown',mayContainPointers:true});
    }
    for (let i=0;i<8;i++) {
      srcs.push({t:'reg',reg:`v${i}`,bits:128,possible:true,mustUse:false,exact:false,certainty:'unknown',abiClass:'unknown-fp-vector'});
      arguments_.push({index:8+i,location:'register',reg:`v${i}`,abiClass:'unknown-fp-vector',possible:true,mustUse:false,exact:false,certainty:'unknown'});
    }
    return {
      srcs,
      arguments:arguments_,
      stackArguments,
      stackArgsUnknown:true,
      stackArgsMayContainPointers:true,
      possibleRegisterInputs:srcs.slice(),
      partial:true,
      evidence:'conservative-aapcs64',
    };
  }
  params.forEach((param,index) => {
    const c=parameterAbiClass(param, opts);
    if (allocationUncertain || c.alignmentInvalid || (!c.scalableClass && !c.scalarLayoutProven)) {
      const entry={index,location:'unknown',
        abiClass:allocationUncertain ? 'argument-layout-unproven' : c.alignmentInvalid ? 'aggregate-alignment-unproven' : 'scalar-layout-unproven',
        partial:true,possible:true,mustUse:false,exact:false,certainty:'unknown',
        reason:allocationUncertain ? 'preceding-argument-layout-not-proven' : c.alignmentInvalid ? 'aggregate-alignment-unproven' : 'scalar-width-size-not-proven'};
      allocationUncertain = true;
      arguments_.push(entry);unsupported.push(entry);return;
    }
    if (c.scalableClass) {
      allocationUncertain = true;
      const entry={index,location:'unsupported',abiClass:c.scalableClass,pointer:false,scalable:true,evidence:'unsupported-aapcs64-sve'};
      arguments_.push(entry);unsupported.push(entry);return;
    }
    if (c.aggregateMetadataInvalid) {
      allocationUncertain = true;
      const entry={index,location:'unknown',abiClass:'aggregate-metadata-unproven',aggregate:true,
        partial:true,possible:true,mustUse:false,exact:false,certainty:'unknown',
        reason:'aggregate-hfa-hva-metadata-invalid'};
      arguments_.push(entry);unsupported.push(entry);return;
    }
    if (c.homogeneous && !c.homogeneousLayoutProven) {
      allocationUncertain = true;
      const entry={
        index, location:'unknown', abiClass:c.hfa ? 'hfa-unproven' : 'hva-unproven',
        aggregate:true, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'homogeneous-aggregate-member-layout-not-proven',
      };
      arguments_.push(entry); unsupported.push(entry); return;
    }
    if (c.aggregate && !c.aggregateLayoutProven) {
      allocationUncertain = true;
      const entry={
        index, location:'unknown', abiClass:'aggregate-unproven', aggregate:true,
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'aggregate-size-layout-not-proven',
      };
      arguments_.push(entry); unsupported.push(entry); return;
    }
    const regsNeeded=c.homogeneous ? c.members : 1;
    if (c.fp && fp + regsNeeded <= 8) {
      const regs=[];
      for(let n=0;n<regsNeeded;n++){
        const reg=`v${fp++}`;
        regs.push(reg);
        srcs.push({t:'reg',reg,bits:c.homogeneous ? c.elementBits : c.vector ? 128 : c.bits,possible:false,mustUse:true});
      }
      const homogeneousBytes = c.homogeneous ? c.elementBytes : null;
      arguments_.push({
        index,location:'register',regs,reg:regs[0],abiClass:c.hfa?'hfa':c.hva?'hva':c.vector?'vector':'fp',
        pointer:c.pointer,bits:c.bits,
        ...(c.homogeneous ? {bytes:homogeneousBytes * c.members} : c.scalarBytes !== null ? {bytes:c.scalarBytes} : {}),
        ...(c.homogeneous ? {
          aggregate:true, members:c.members, memberCount:c.members, elementBits:c.elementBits,
          elementBytes:homogeneousBytes, homogeneousLayoutProven:true,
          pieces:regs.map((reg,piece) => ({
            pieceIndex:piece, order:piece, reg, abiClass:c.hfa ? 'hfa' : 'hva',
            bits:c.elementBits, bytes:homogeneousBytes, byteOffset:piece * homogeneousBytes,
          })),
        } : {}),
        possible:false,mustUse:true,
      });
      return;
    }

    if (c.aggregate && aggregateRequiresIndirectCopy(c.aggregateBytes)) {
      const pointerBits = Number(opts?.pointerBits) || (opts?.dataModel === 'ilp32' ? 32 : 64);
      const pointerBytes = Math.ceil(pointerBits / 8);
      const reg = gp < 8 ? `x${gp++}` : null;
      const entry = reg
        ? {index,location:'register',reg,abiClass:'aggregate-indirect-copy',pointer:true,bits:pointerBits,bytes:pointerBytes,
          pointeeBits:c.bits,aggregate:true,callerCopy:true,mayContainPointers:c.mayContainPointers,
          pieces:[{pieceIndex:0,order:0,reg,bits:pointerBits,bytes:pointerBytes,byteOffset:0,abiClass:'aggregate-indirect-copy'}],
          possible:false,mustUse:true}
        : {index,location:'stack',offset:stackOffset,bytes:pointerBytes,abiClass:'aggregate-indirect-copy',pointer:true,bits:pointerBits,
          pointeeBits:c.bits,aggregate:true,callerCopy:true,mayContainPointers:c.mayContainPointers,
          pieces:[{pieceIndex:0,order:0,stackOffset,bits:pointerBits,bytes:pointerBytes,byteOffset:0,abiClass:'aggregate-indirect-copy'}],
          possible:false,mustUse:true};
      if (reg) srcs.push({t:'reg',reg,bits:64,purpose:'aggregate-indirect-copy',possible:false,mustUse:true});
      else {
        stackArguments.push(entry);
        stackOffset += Math.max(8, pointerBytes);
        stackArgsMayContainPointers = true;
      }
      arguments_.push(entry);
      return;
    }

    if (c.wideIntegral) {
      if ((gp & 1) !== 0) gp += 1;
      if (gp <= 6) {
        const regs=[`x${gp}`,`x${gp+1}`]; gp += 2;
        for (const reg of regs) srcs.push({t:'reg',reg,bits:64,purpose:'wide-integral-piece',possible:false,mustUse:true});
        arguments_.push({index,location:'registers',regs,reg:regs[0],abiClass:'wide-integer',pointer:false,bits:128,alignment:16,
          ...(c.scalarBytes !== null ? {bytes:c.scalarBytes,
            pieces:regs.map((reg,piece)=>({pieceIndex:piece,order:piece,reg,bits:64,bytes:8,byteOffset:piece*8,abiClass:'wide-integer'}))} : {}),
          possible:false,mustUse:true});
        return;
      }
      gp = 8;
      stackOffset = Math.ceil(stackOffset / 16) * 16;
      const entry={index,location:'stack',offset:stackOffset,bytes:16,abiClass:'wide-integer',pointer:false,bits:128,alignment:16,
        pieces:[{pieceIndex:0,order:0,stackOffset,bits:128,bytes:16,byteOffset:0,abiClass:'wide-integer'}],
        possible:false,mustUse:true};
      stackArguments.push(entry);arguments_.push(entry);stackOffset+=16;
      return;
    }

    if (c.aggregate) {
      // Stack placement follows the canonical physical object extent, not
      // merely ceil(logicalBits / 64).  Trailing padding is part of the ABI
      // slot and must advance the next argument's offset.
      const bytes=Math.max(8,Math.ceil((c.aggregateBytes ?? Math.ceil(c.bits / 8)) / 8) * 8);
      if (c.alignment >= 16 && (gp & 1) !== 0) gp += 1;
      const needed=Math.ceil(bytes/8);
      // A register split cannot represent a trailing padding-only lane in the
      // current canonical piece schema.  Preserve the exact stack path when
      // no GP register remains, but fail closed rather than publishing bits
      // copied into a padding lane when a register path would be selected.
      if (c.aggregateBytes > Math.ceil(c.bits / 8) && gp < 8) {
        allocationUncertain = true;
        const entry={ index, location:'unknown', abiClass:'aggregate-padding-register-layout-unproven',
          aggregate:true, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
          reason:'aggregate-physical-padding-register-layout-not-represented' };
        arguments_.push(entry);
        unsupported.push(entry);
        return;
      }
      if (gp + needed <= 8) {
        const regs=[];
        for(let n=0;n<needed;n++){
          const reg=`x${gp++}`;
          regs.push(reg);
          srcs.push({t:'reg',reg,bits:64,purpose:'aggregate-piece',possible:false,mustUse:true});
        }
        arguments_.push({index,location:'registers',regs,reg:regs[0],aggregate:true,abiClass:'aggregate',pointer:false,bits:c.bits,bytes,alignment:c.alignment,mayContainPointers:c.mayContainPointers,pieces:regs.map((reg,piece)=>{
          const pieceBits=Math.min(64, Math.max(1,c.bits-piece*64));
          return {pieceIndex:piece,order:piece,reg,bits:pieceBits,bytes:8,byteOffset:piece*8,abiClass:'aggregate'};
        }),possible:false,mustUse:true});
        return;
      }
      // AAPCS64 Rules C.11-C.15: when 8 - gp < needed, set NGRN = 8 and place
      // the entire composite on the stack (never split across x7 and stack).
      gp = 8;
      stackOffset = c.alignment >= 16 ? Math.ceil(stackOffset / 16) * 16 : stackOffset;
      const entry={index,location:'stack',offset:stackOffset,bytes,aggregate:true,abiClass:'aggregate',pointer:false,bits:c.bits,alignment:c.alignment,mayContainPointers:c.mayContainPointers,pieces:[{pieceIndex:0,order:0,stackOffset:stackOffset,bits:c.bits,bytes,byteOffset:0,abiClass:'aggregate'}],possible:false,mustUse:true};
      stackArguments.push(entry);arguments_.push(entry);stackOffset+=bytes;
      if(c.mayContainPointers) stackArgsMayContainPointers=true;
      return;
    }

    if (!c.fp && gp < 8) {
      const reg=`x${gp++}`;
      srcs.push({t:'reg',reg,bits:64,possible:false,mustUse:true});
      arguments_.push({index,location:'register',reg,abiClass:c.pointer?'pointer':'integer',pointer:c.pointer,bits:c.bits,
        ...(c.scalarBytes !== null ? {bytes:c.scalarBytes} : {}),possible:false,mustUse:true});
      return;
    }
    const slots=Math.max(1,Math.ceil(c.bits/64));
    if (c.homogeneous && fp + regsNeeded > 8) fp = 8;
    const homogeneousElementBytes = c.homogeneous ? c.elementBytes : null;
    // AAPCS64 Stage C for a spilled HFA/HVA: C.3 rounds the argument's WHOLE
    // size up to a multiple of 8 bytes exactly once; C.4 aligns the NSAA to
    // the argument's natural alignment; C.6 copies the aggregate contiguously
    // in its canonical member packing, so members keep their logical element
    // span and offsets instead of being widened to one 8-byte slot per member
    // (stack HFAs have "exactly the same layout" as any other composite).
    const naturalAlignment = c.homogeneous
      ? (c.alignment ?? homogeneousElementBytes ?? 8)
      : (c.bits >= 128 ? Math.max(16, c.alignment ?? 16) : (c.alignment ?? 8));
    const stackAlignmentBytes = Math.max(8, Math.min(16, naturalAlignment));
    stackOffset = Math.ceil(stackOffset / stackAlignmentBytes) * stackAlignmentBytes;
    const stackBytes=c.homogeneous ? Math.ceil((homogeneousElementBytes * c.members) / 8) * 8 : slots * 8;
    const entry={index,location:'stack',offset:stackOffset,bytes:stackBytes,abiClass:c.hfa?'hfa':c.hva?'hva':c.vector?'vector':c.fp?'fp':c.pointer?'pointer':'integer',pointer:c.pointer,bits:c.bits,possible:false,mustUse:true,
      ...(c.homogeneous ? {
        aggregate:true, members:c.members, memberCount:c.members, elementBits:c.elementBits,
        elementBytes:homogeneousElementBytes, stackElementBytes:homogeneousElementBytes,
        alignment:stackAlignmentBytes, homogeneousLayoutProven:true,
        pieces:Array.from({length:c.members}, (_unused,piece) => ({
          pieceIndex:piece, order:piece,
          stackOffset:stackOffset + piece * homogeneousElementBytes,
          stackAlignment:homogeneousElementBytes,
          bits:c.elementBits, bytes:homogeneousElementBytes,
          byteOffset:piece * homogeneousElementBytes, abiClass:c.hfa?'hfa':'hva',
        })),
      } : stackAlignmentBytes > 8 ? { alignment:stackAlignmentBytes } : {}),
    };
    stackArguments.push(entry);arguments_.push(entry);stackOffset+=stackBytes;
    if(c.pointer || c.mayContainPointers) stackArgsMayContainPointers=true;
  });

  const variadic=proto?.variadic===true||proto?.varargs===true;
  const possibleRegisterInputs=[];
  if (variadic) {
    for (let i=gp;i<8;i++) {
      const source=possibleRegisterSource(`x${i}`,64,'variadic-unknown-gp');
      srcs.push(source);
      possibleRegisterInputs.push(source);
      arguments_.push({index:null,location:'register',reg:`x${i}`,bits:64,abiClass:'variadic-unknown-gp',possible:true,mustUse:false,exact:false,certainty:'unknown',mayContainPointers:true});
    }
    for (let i=fp;i<8;i++) {
      const source=possibleRegisterSource(`v${i}`,128,'variadic-unknown-fp-vector');
      srcs.push(source);
      possibleRegisterInputs.push(source);
      arguments_.push({index:null,location:'register',reg:`v${i}`,bits:128,abiClass:'variadic-unknown-fp-vector',possible:true,mustUse:false,exact:false,certainty:'unknown'});
    }
  }
  return {
    srcs, arguments:arguments_, stackArguments,
    stackArgsUnknown:variadic||allocationUncertain,
    stackArgsMayContainPointers:stackArgsMayContainPointers||variadic||allocationUncertain,
    possibleRegisterInputs,
    partial:variadic||unsupported.length>0,
    evidence:unsupported.some((entry)=>entry.scalable)?'partial-aapcs64-unsupported-sve':allocationUncertain?'partial-aapcs64-unproven-layout':unsupported.length?'partial-aapcs64-unsupported-sve':variadic?'prototype-aapcs64-variadic':'prototype-aapcs64',
    unsupported:unsupported.length>0,
    unsupportedArguments:unsupported,
  };
}

function scalableReturnClass(proto, type, cls) {
  return scalableAAPCS64Class(type, cls) || scalableAAPCS64Class(type, String(proto?.returnKind || proto?.resultKind || '').toLowerCase());
}

function returnBitsOf(...values) {
  const raw = values.find((value) => value != null);
  if (raw == null) return 64;
  const bits = Number(raw);
  return Number.isFinite(bits) && Number.isInteger(bits) && bits > 0 ? bits : null;
}

function explicitReturnBitsOf(...values) {
  const raw = values.find((value) => value != null);
  if (raw == null) return null;
  const bits = Number(raw);
  return Number.isSafeInteger(bits) && bits > 0 ? bits : null;
}

function homogeneousReturnInfo(proto, cls, returnBits, layoutEvidence = null, complexType = null, longDoubleBits = 128) {
  const returnAggregate = nestedRecord(proto?.returnAggregate) ? proto.returnAggregate : null;
  const hfaMeta = aggregateBoolean(proto, 'hfa');
  const hvaMeta = aggregateBoolean(proto, 'hva');
  if (hfaMeta.value === null || hvaMeta.value === null) return { invalid:true, metadataInvalid:true };
  const inferred = complexType === null && !hfaMeta.present && !hvaMeta.present && !/hfa|hva|homogeneous/.test(cls)
    ? inferNestedUnionHomogeneousKind(layoutEvidence,longDoubleBits) : null;
  const homogeneous = hfaMeta.value === true || hvaMeta.value === true
    || cls.includes('hfa') || cls.includes('hva') || cls.includes('homogeneous') || inferred !== null;
  if (complexType !== null) {
    const base=complexBaseType(complexType);
    const width=({float:32,double:64,'long double':longDoubleBits===64?64:128})[base];
    if (!complexLayoutMatches(complexType,layoutEvidence,longDoubleBits) || !Number.isInteger(width) ||
      (hfaMeta.present && !hfaMeta.value) || hvaMeta.value!==false || cls.includes('hva') || returnBits!==width*2) return {invalid:true};
    return {kind:'hfa',members:2,elementBits:width,bits:returnBits,bytes:width/4,elementBytes:width/8};
  }
  if (!homogeneous) return null;
  const rawMembers = proto?.members ?? proto?.memberCount ?? proto?.elements
    ?? proto?.count ?? proto?.hfaCount ?? proto?.hvaCount
    ?? returnAggregate?.members ?? returnAggregate?.memberCount ?? returnAggregate?.elements
    ?? returnAggregate?.count ?? returnAggregate?.hfaCount ?? returnAggregate?.hvaCount
    ?? layoutEvidence?.members;
  // #9993: nested returns allocate by homogeneous leaf count from the
  // canonical layout when proven; top-level member counts/widths apply only
  // to the legacy no-layout path.
  const leafMembers = layoutEvidence ? (layoutEvidence.leafMembers ?? layoutEvidence.members ?? null) : null;
  const members = leafMembers ? leafMembers.length
    : Array.isArray(rawMembers) ? rawMembers.length : Number(rawMembers);
  const rawElementBits = proto?.elementBits ?? proto?.memberBits ?? proto?.returnElementBits
    ?? (leafMembers ? leafMembers[0]?.bits ?? leafMembers[0]?.sizeBits
      : Array.isArray(rawMembers) ? rawMembers[0]?.bits ?? rawMembers[0]?.sizeBits : null)
    ?? returnAggregate?.elementBits ?? returnAggregate?.memberBits ?? returnAggregate?.returnElementBits
    ?? layoutEvidence?.members?.[0]?.bits;
  const elementBits = Number(rawElementBits);
  // HFA/HVA is exact only when the member count, member type width, and total
  // layout agree.  In particular, do not turn absent metadata into a
  // one-element homogeneous aggregate.
  if (!Number.isSafeInteger(members) || members < 1 || members > 4
    || !Number.isSafeInteger(elementBits) || elementBits <= 0
    || !Number.isSafeInteger(returnBits) || returnBits !== members * elementBits) {
    return { invalid:true };
  }
  const kind = hvaMeta.value === true || cls.includes('hva') || inferred === 'hva' ? 'hva' : 'hfa';
  if (!(kind === 'hva' ? [64,128] : [16,32,64,128]).includes(elementBits)) return { invalid:true };
  const elementBytes = leafMembers?.[0]?.bytes ?? layoutEvidence?.members?.[0]?.bytes ?? Math.ceil(elementBits / 8);
  const bytes = layoutEvidence?.bytes ?? elementBytes * members;
  if (layoutEvidence && (leafMembers.length !== members
    || !Number.isSafeInteger(elementBytes) || elementBytes <= 0
    || leafMembers.some((member, index) => member.bits !== elementBits
      || member.bytes !== elementBytes || member.byteOffset !== index * elementBytes)
    || bytes !== elementBytes * members
    || (kind === 'hfa' && (layoutEvidence.members.some(member => memberTreeFpWidthMismatch(member, longDoubleBits)) || layoutEvidence.members.some(member => memberTreeExplicitNonFp(member)) || (layoutEvidence.members.some(member => nestedMemberTreeSome(member, () => true)) && layoutEvidence.members.some(member => nestedVectorLeafNode(member) || nestedMemberTreeSome(member, nestedVectorLeafNode)))))
    || (kind === 'hva' && nestedHvaLayoutInvalid(layoutEvidence, true, elementBits))
    || hfaMeta.value === null || hvaMeta.value === null
    || (hfaMeta.value === true && hvaMeta.value === true))) return { invalid:true };
  return { kind, members, elementBits, bits:returnBits, bytes, elementBytes };
}

function aggregateReturnLayout(proto, returnBits = null) {
  const normalized = { ...proto };
  if (Number.isSafeInteger(returnBits) && returnBits > 0) normalized.bits = returnBits;
  // canonicalAggregateLayout compares top-level and returnAggregate aliases;
  // spreading the nested object here would erase conflicts before validation.
  return canonicalAggregateLayout(normalized);
}

function aggregateReturnPieces(bits, abiClass = 'aggregate') {
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits > 128) return null;
  const count = Math.ceil(bits / 64);
  return Array.from({ length:count }, (_unused, index) => {
    const pieceBits = Math.min(64, bits - index * 64);
    return {
      pieceIndex:index, order:index, reg:`x${index}`, abiClass,
      /* Each x-register is an eight-byte physical lane; the logical final
       * lane may contain fewer payload bits but still occupies the full slot. */
      bits:pieceBits, bytes:8, byteOffset:index * 8,
    };
  });
}

function homogeneousReturnPieces(info) {
  return Array.from({ length:info.members }, (_unused, index) => ({
    pieceIndex:index, order:index, reg:`v${index}`, abiClass:info.kind,
    bits:info.elementBits, bytes:info.bytes / info.members, byteOffset:index * (info.bytes / info.members),
  }));
}

// Standard C complex returns have a canonical two-FP-component ABI shape
// even when the producer has no member list. Explicit contradictory evidence
// must still be rejected; a supplied physical layout takes the normal path.
function complexReturnWithoutLayout(proto, type, cls, opts, explicitBits, functionReturn = false) {
  const longDoubleBits = opts?.longDoubleBits === 64 ? 64 : 128;
  const elem = ({float:32,double:64,'long double':longDoubleBits})[complexBaseType(type)];
  const bits = elem * 2;
  const bytes = bits / 8;
  const alignment = aggregateAlignmentEvidence(proto);
  const naturalAlign = elem / 8;
  const hfa = aggregateBoolean(proto, 'hfa');
  const hva = aggregateBoolean(proto, 'hva');
  const widths = [functionReturn ? opts?.returnBits : undefined, proto?.returnBits, proto?.bits, proto?.sizeBits].filter(v => v != null);
  const sizes = ['bytes','sizeBytes'].filter(k => Object.hasOwn(proto ?? {},k)).map(k => proto[k]);
  const metadataInvalid = hfa.value === null || hva.value === null;
  const alignOk = alignment === undefined || (alignment !== null &&
    (longDoubleBits === 64 ? alignment >= naturalAlign && bytes % alignment === 0 : alignment === naturalAlign));
  if (metadataInvalid || !elem || widths.length + sizes.length === 0 ||
      !widths.every(v => v === bits) || !sizes.every(v => v === bytes) || !alignOk ||
      (hfa.present && !hfa.value) || hva.value === true || cls.includes('hva') ||
      ['members','fields','elements','memberCount','count','elementBits','memberBits','returnElementBits','hfaCount','hvaCount'].some(k => Object.hasOwn(proto ?? {},k))) {
    return { reg:null, regs:[], bits:explicitBits, aggregate:true, partial:true,
      ...(metadataInvalid ? {abiClass:'aggregate-metadata-unproven'} : {}),
      reason:metadataInvalid ? 'aapcs64-return-hfa-hva-metadata-invalid' : 'aapcs64-homogeneous-return-layout-not-proven' };
  }
  const pieces = homogeneousReturnPieces({kind:'hfa',members:2,elementBits:elem,bytes});
  return { reg:pieces[0].reg, regs:pieces.map(piece => piece.reg), pieces,
    bits, bytes, aggregate:true, abiClass:'hfa', members:2, elementBits:elem, homogeneousLayoutProven:true };
}

function indirectReturnResult(pointerBits = 64) {
  return {
    reg:null, regs:[], bits:pointerBits, aggregate:true, indirect:true,
    resultLocation:'memory', abiClass:'indirect-result', pointerBits,
    hiddenResultPointer:'x8',
  };
}

// A structured return alias is not evidence for either x0 or x8 when
// its explicit kind tag is malformed. Match the native ABI bridge.
function invalidStructuredReturnKind(proto) {
  if (!nestedRecord(proto?.returnAggregate)) return null;
  const invalid = ['aggregate', 'isAggregate', 'pointer', 'isPointer']
    .some((key) => proto[key] != null && typeof proto[key] !== 'boolean');
  if (!invalid) return null;
  return {reg:null,partial:true,exact:false,certainty:'unknown',reason:'abi-prototype-metadata-invalid'};
}

// PR #10198: struct vector { uint64_t a, b; } returns in x0/x1. Only
// scalars can select v0 by spelling after the homogeneous layout checks.
// Regression: arm64-abi-wasm-js-conformance.test.mjs.
function scalarFpReturn(type, cls, isPointer, aggregate) {
  return !isPointer && !aggregate && (cls.includes('fp') || cls.includes('float')
    || cls.includes('vector') || arm64VectorSpelling(type) || arm64FpSpelling(type));
}

export function classifyAAPCS64CallReturn(insn, opts = {}) {
  const convention = opts?.callingConvention || insn?.callingConvention
    || (opts?.abiMetadata?.aarch64VariantPcs || insn?.abiMetadata?.aarch64VariantPcs ? 'aarch64-variant-pcs' : null);
  if (isUnsupportedAAPCS64VariantPCS(convention)) {
    return { reg: null, regs: [], partial: true, unsupported: true, callingConvention: convention, reason: 'aapcs64-variant-pcs-unsupported' };
  }
  const proto = callPrototypeOf(insn, opts);
  if (!proto) return null;
  const invalidKind = invalidStructuredReturnKind(proto);
  if (invalidKind) return invalidKind;
  const protoConvention = proto?.callingConvention;
  if (isUnsupportedAAPCS64VariantPCS(protoConvention)) {
    return { reg: null, regs: [], partial: true, unsupported: true, callingConvention: protoConvention, reason: 'aapcs64-variant-pcs-unsupported' };
  }
  const pointerBits = Number(opts?.pointerBits) || (opts?.dataModel === 'ilp32' ? 32 : 64);
  const type = String(proto.returnType || proto.ret || proto.result || '').toLowerCase();
  const cls = String(proto.returnClass || proto.abiClass || proto.resultClass || '').toLowerCase();
  const isPointer = opts?.pointer === true || opts?.isPointer === true || hasAAPCS64PointerEvidence(proto, type, cls, true);
  if (proto.void === true || type === 'void' || cls === 'void') return null;
  const returnAggregate = proto.returnAggregate && typeof proto.returnAggregate === 'object'
    && !Array.isArray(proto.returnAggregate) ? proto.returnAggregate : null;
  const malformedReturnAggregate = Object.hasOwn(proto, 'returnAggregate')
    && proto.returnAggregate != null && typeof proto.returnAggregate !== 'boolean'
    && !returnAggregate;
  const isComplex = complexTypeSpelling(type, cls, aggregateLayoutDescriptorPresent(proto) || proto?.aggregate === true || proto?.isAggregate === true);
  const aggregate=!isPointer&&(proto.aggregate===true||proto.isAggregate===true||!!returnAggregate
    || aggregateLayoutDescriptorPresent(proto)
    || malformedReturnAggregate
    || isComplex
    ||/\b(?:aggregate|struct|union|record|array|composite)\b/.test(type+' '+cls));
  const explicitReturnBits = explicitReturnBitsOf(proto.returnBits, proto.bits);
  if (!isPointer && isComplex && !aggregateLayoutDescriptorPresent(proto) && !malformedReturnAggregate) {
    if (proto?.indirectResult === true || cls === 'indirect') return explicitReturnBits != null ? indirectReturnResult(pointerBits) : { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true, reason:'aapcs64-aggregate-return-size-not-proven' };
    return complexReturnWithoutLayout(proto, type, cls, opts, explicitReturnBits);
  }
  const aggregateLayout = aggregate ? aggregateReturnLayout(proto, explicitReturnBits) : null;
  if (aggregate && !aggregateLayout) {
    return { reg:null, regs:[], bits:explicitReturnBits, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-layout-unproven' };
  }
  if ((proto.indirectResult === true || cls === 'indirect') && aggregate && explicitReturnBits == null) {
    return { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-not-proven' };
  }
  if (proto.indirectResult === true || cls === 'indirect') return indirectReturnResult(pointerBits);
  if (!isPointer && scalableReturnClass(proto,type,cls)) return null;
  const isLongDouble = !isPointer && !aggregate && /\blong\s+double\b/.test(type);
  const returnBits = aggregate
    ? explicitReturnBits ?? aggregateLayout?.bits ?? null
    : returnBitsOf(proto.returnBits, proto.bits, isPointer ? pointerBits : (isLongDouble ? 128 : null));
  if (aggregate && returnBits == null) {
    return { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-not-proven' };
  }
  if (!isPointer) {
    const hfaMeta = aggregateBoolean(proto, 'hfa');
    const hvaMeta = aggregateBoolean(proto, 'hva');
    if (hfaMeta.value === null || hvaMeta.value === null) {
      return { reg:null, regs:[], bits:returnBits, aggregate, partial:true,
        abiClass:'aggregate-metadata-unproven', reason:'aapcs64-return-hfa-hva-metadata-invalid' };
    }
  }
  // Direct register-return pieces currently describe payload lanes, not a
  // padding-only lane.  Refuse a padded aggregate return rather than
  // collapsing its physical extent to the logical width.
  if (aggregate && aggregateLayout?.bytes > Math.ceil(returnBits / 8)) {
    if (aggregateLayout.bytes > 16) return indirectReturnResult(pointerBits);
    return { reg:null, regs:[], bits:returnBits, bytes:aggregateLayout.bytes, aggregate:true, partial:true,
      reason:'aapcs64-padded-aggregate-return-layout-not-represented' };
  }
  if (returnBits == null) return null;
  const homogeneous = !isPointer ? homogeneousReturnInfo(proto, cls, returnBits, aggregateLayout, isComplex ? type : null, opts?.longDoubleBits === 64 ? 64 : 128) : null;
  if (homogeneous?.metadataInvalid) {
    return { reg:null, regs:[], bits:returnBits, aggregate, partial:true,
      abiClass:'aggregate-metadata-unproven', reason:'aapcs64-return-hfa-hva-metadata-invalid' };
  }
  if (homogeneous?.invalid) return { reg:null, regs:[], bits:returnBits, aggregate:true, partial:true, reason:'aapcs64-homogeneous-return-layout-not-proven' };
  if (homogeneous) {
    const pieces = homogeneousReturnPieces(homogeneous);
    return {
      reg:pieces[0].reg, regs:pieces.map((piece) => piece.reg), pieces,
      bits:returnBits, bytes:homogeneous.bytes, aggregate:true,
      abiClass:homogeneous.kind, members:homogeneous.members,
      elementBits:homogeneous.elementBits, homogeneousLayoutProven:true,
    };
  }
  if (scalarFpReturn(type, cls, isPointer, aggregate)) {
    const fpBits = (explicitReturnBits == null && /^(?:(?:const|volatile|restrict)\s+)*(?:long\s+double|_float128|__float128)\b/.test(type)) ? 128 : returnBits;
    return { reg:'v0', bits:fpBits };
  }
  const wideInteger=!aggregate&&(/(?:unsigned\s+)?__int128|int128_t|uint128_t/.test(type+' '+cls)||returnBits===128);
  if (aggregate && returnBits>128) return indirectReturnResult(pointerBits);
  if ((aggregate && returnBits>64) || wideInteger) {
    const pieces = aggregateReturnPieces(returnBits);
    if (!pieces) return { reg:null, partial:true, aggregate:true, reason:'aapcs64-aggregate-return-width-not-proven' };
    return { reg:'x0',regs:pieces.map((piece) => piece.reg),bits:returnBits,bytes:pieces.length * 8,aggregate,wideInteger,pieces };
  }
  if (aggregate) {
    const pieces = aggregateReturnPieces(returnBits);
    return { reg:'x0', regs:['x0'], bits:returnBits, bytes:8, aggregate:true,
      abiClass:'integer-aggregate', pieces:pieces || [] };
  }
  if (type || cls || proto.returnsValue === true) return { reg:'x0', bits:returnBits };
  return null;
}

export function classifyAAPCS64FunctionReturn(opts = {}, swiftAggregateEvidence = false) {
  const proto = opts?.functionPrototype || opts?.prototype || null;
  const invalidKind = invalidStructuredReturnKind(proto);
  if (invalidKind) return invalidKind;
  const convention = opts?.callingConvention || proto?.callingConvention
    || (opts?.abiMetadata?.aarch64VariantPcs ? 'aarch64-variant-pcs' : null);
  if (isUnsupportedAAPCS64VariantPCS(convention)) {
    return { reg: null, regs: [], partial: true, unsupported: true, callingConvention: convention, reason: 'aapcs64-variant-pcs-unsupported' };
  }
  const pointerBits = Number(opts?.pointerBits) || (opts?.dataModel === 'ilp32' ? 32 : 64);
  const type = String(opts?.returnType || proto?.returnType || proto?.ret || proto?.result || '').toLowerCase();
  const cls = String(opts?.returnClass || proto?.returnClass || proto?.abiClass || proto?.resultClass || '').toLowerCase();
  const isPointer = opts?.pointer === true || opts?.isPointer === true || hasAAPCS64PointerEvidence(proto, type, cls, true);
  if (opts?.returnsValue === false || proto?.returnsValue === false || proto?.void === true || type === 'void' || cls === 'void') return null;
  const returnAggregate = proto?.returnAggregate && typeof proto.returnAggregate === 'object'
    && !Array.isArray(proto.returnAggregate) ? proto.returnAggregate : null;
  const malformedReturnAggregate = Object.hasOwn(proto || {}, 'returnAggregate')
    && proto?.returnAggregate != null && typeof proto.returnAggregate !== 'boolean'
    && !returnAggregate;
  const isComplex = complexTypeSpelling(type, cls, swiftAggregateEvidence === true ||
    aggregateLayoutDescriptorPresent(proto) || proto?.aggregate === true || proto?.isAggregate === true);
  const aggregate=!isPointer&&(proto?.aggregate===true||proto?.isAggregate===true||!!returnAggregate
    || aggregateLayoutDescriptorPresent(proto)
    || malformedReturnAggregate
    || isComplex
    ||/\b(?:aggregate|struct|union|record|array|composite)\b/.test(type+' '+cls));
  const explicitReturnBits = explicitReturnBitsOf(opts?.returnBits, proto?.returnBits, proto?.bits);
  if (!isPointer && isComplex && !aggregateLayoutDescriptorPresent(proto) && !malformedReturnAggregate) {
    if (proto?.indirectResult === true || cls === 'indirect') return explicitReturnBits != null ? indirectReturnResult(pointerBits) : { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true, reason:'aapcs64-aggregate-return-size-not-proven' };
    return complexReturnWithoutLayout(proto, type, cls, opts, explicitReturnBits, true);
  }
  const aggregateLayout = aggregate ? aggregateReturnLayout(proto, explicitReturnBits) : null;
  if (aggregate && !aggregateLayout) {
    return { reg:null, regs:[], bits:explicitReturnBits, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-layout-unproven' };
  }
  if ((proto?.indirectResult === true || cls === 'indirect') && aggregate && explicitReturnBits == null) {
    return { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-not-proven' };
  }
  if (proto?.indirectResult === true || cls === 'indirect') return indirectReturnResult(pointerBits);
  if (!isPointer && scalableReturnClass(proto,type,cls)) return null;
  const isLongDouble = !isPointer && !aggregate && /\blong\s+double\b/.test(type);
  const returnBits = aggregate
    ? explicitReturnBits ?? aggregateLayout?.bits ?? null
    : returnBitsOf(opts?.returnBits, proto?.returnBits, proto?.bits, isPointer ? pointerBits : (isLongDouble ? 128 : null));
  if (aggregate && returnBits == null) {
    return { reg:null, regs:[], bits:null, bytes:null, aggregate:true, partial:true,
      reason:'aapcs64-aggregate-return-size-not-proven' };
  }
  if (!isPointer) {
    const hfaMeta = aggregateBoolean(proto, 'hfa');
    const hvaMeta = aggregateBoolean(proto, 'hva');
    if (hfaMeta.value === null || hvaMeta.value === null) {
      return { reg:null, regs:[], bits:returnBits, aggregate, partial:true,
        abiClass:'aggregate-metadata-unproven', reason:'aapcs64-return-hfa-hva-metadata-invalid' };
    }
  }
  if (aggregate && aggregateLayout?.bytes > Math.ceil(returnBits / 8)) {
    if (aggregateLayout.bytes > 16) return indirectReturnResult(pointerBits);
    return { reg:null, regs:[], bits:returnBits, bytes:aggregateLayout.bytes, aggregate:true, partial:true,
      reason:'aapcs64-padded-aggregate-return-layout-not-represented' };
  }
  if (returnBits == null) return null;
  const homogeneous = !isPointer ? homogeneousReturnInfo(proto, cls, returnBits, aggregateLayout, isComplex ? type : null, opts?.longDoubleBits === 64 ? 64 : 128) : null;
  if (homogeneous?.metadataInvalid) {
    return { reg:null, regs:[], bits:returnBits, aggregate, partial:true,
      abiClass:'aggregate-metadata-unproven', reason:'aapcs64-return-hfa-hva-metadata-invalid' };
  }
  if (homogeneous?.invalid) return { reg:null, regs:[], bits:returnBits, aggregate:true, partial:true, reason:'aapcs64-homogeneous-return-layout-not-proven' };
  if (homogeneous) {
    const pieces = homogeneousReturnPieces(homogeneous);
    return {
      reg:pieces[0].reg, regs:pieces.map((piece) => piece.reg), pieces,
      bits:returnBits, bytes:homogeneous.bytes, aggregate:true,
      abiClass:homogeneous.kind, members:homogeneous.members,
      elementBits:homogeneous.elementBits, homogeneousLayoutProven:true,
    };
  }
  if (scalarFpReturn(type, cls, isPointer, aggregate)) {
    const fpBits = (explicitReturnBits == null && /^(?:(?:const|volatile|restrict)\s+)*(?:long\s+double|_float128|__float128)\b/.test(type)) ? 128 : returnBits;
    return { reg:'v0', bits:fpBits };
  }
  if (type || cls || opts?.returnsValue === true || proto?.returnsValue === true) {
    const wideInteger=!aggregate&&(/(?:unsigned\s+)?__int128|int128_t|uint128_t/.test(type+' '+cls)||returnBits===128);
    if (aggregate && returnBits>128) return indirectReturnResult(pointerBits);
    if ((aggregate && returnBits>64) || wideInteger) {
      const pieces = aggregateReturnPieces(returnBits);
      if (!pieces) return { reg:null, partial:true, aggregate:true, reason:'aapcs64-aggregate-return-width-not-proven' };
      return {reg:'x0',regs:pieces.map((piece) => piece.reg),bits:returnBits,bytes:pieces.length * 8,aggregate,wideInteger,pieces};
    }
    if (aggregate) {
      const pieces = aggregateReturnPieces(returnBits);
      return { reg:'x0', regs:['x0'], bits:returnBits, bytes:8, aggregate:true,
        abiClass:'integer-aggregate', pieces:pieces || [] };
    }
    return { reg:'x0', bits:returnBits };
  }
  return null;
}

const CALLER_SAVED_BASE = Object.freeze(['x0','x1','x2','x3','x4','x5','x6','x7','x8','x9','x10','x11','x12','x13','x14','x15','x16','x17','x30','nzcv',
  ...Array.from({length:8},(_x,i)=>`v${i}`), ...Array.from({length:16},(_x,i)=>`v${i+16}`)]);
const CALLER_SAVED_WITH_X18 = Object.freeze(['x0','x1','x2','x3','x4','x5','x6','x7','x8','x9','x10','x11','x12','x13','x14','x15','x16','x17','x18','x30','nzcv',
  ...Array.from({length:8},(_x,i)=>`v${i}`), ...Array.from({length:16},(_x,i)=>`v${i+16}`)]);
const CALLEE_SAVED = Object.freeze(['x19','x20','x21','x22','x23','x24','x25','x26','x27','x28','x29', ...Array.from({length:8},(_x,i)=>`v${i+8}`)]);
const APPLE_X18_RESERVED = new Set(['apple','darwin','macos','macosx','ios','ipados','tvos','watchos','visionos','maccatalyst','ios-simulator','tvos-simulator','watchos-simulator','visionos-simulator']);

function platformFromContext(context = {}) {
  return String(context?.platform || context?.image?.platform || context?.target?.platform || context?.binary?.platform || 'unknown').trim().toLowerCase();
}

function callerSavedFor(context = {}) {
  return APPLE_X18_RESERVED.has(platformFromContext(context)) ? CALLER_SAVED_BASE : CALLER_SAVED_WITH_X18;
}

export const AAPCS64_ABI = new ABIPlugin({
  id:'aapcs64', semanticVersion:'2', architectureId:'arm64',
  platformPredicate:({ platform }) => !platform || platform === 'linux' || platform === 'android' || platform === 'unknown',
  callingConventions:()=>Object.freeze(['aapcs64', 'aarch64-variant-pcs']),
  classifyArguments:classifyAAPCS64Arguments,
  classifyCallReturn:classifyAAPCS64CallReturn,
  classifyFunctionReturn:classifyAAPCS64FunctionReturn,
  // v0-v7 are the FP/SIMD argument/result bank of the same call
  // assignment the argument classifier already uses; narrow views are
  // canonicalized to their v-register.
  classifyEntryRegister:(reg) => {
    const text = String(reg || '').trim().toLowerCase();
    const integerArgument = /^x([0-7])$/.exec(text);
    if (integerArgument) return { kind:'argument', reg:text, index:Number(integerArgument[1]), abiClass:'integer' };
    const vectorArgument = /^v([0-7])$/.exec(text);
    if (vectorArgument) return {
      kind:'argument', reg:`v${Number(vectorArgument[1])}`, index:8 + Number(vectorArgument[1]),
      view:'vector', abiClass:'fp-vector',
    };
    const viewArgument = /^(?:[qbdsh])([0-7])$/.exec(text);
    if (viewArgument) return {
      kind:'argument', reg:`v${Number(viewArgument[1])}`, index:8 + Number(viewArgument[1]),
      view:text.slice(0, 1), abiClass:'fp-vector',
    };
    return { kind:'incoming-register-state', reg:text };
  },
  callerSaved:(context)=>callerSavedFor(context),
  calleeSaved:()=>CALLEE_SAVED,
  stackRules:()=>Object.freeze({ alignment:16, stackGrows:'down', argumentSlotBytes:8, variadicRegisterSaveAreas:true }),
  redZone:()=>0,
  unwindRules:()=>Object.freeze({ framePointer:'x29', linkRegister:'x30' }),
  defaultUnknownCallEffects:(context)=>Object.freeze({ registerClobbers:callerSavedFor(context), memoryEffects:'unknown', mayThrow:true, stackArguments:'unknown', stackArgsMayContainPointers:true }),
});

export const AAPCS64_ILP32_ABI = new ABIPlugin({
  id:'aapcs64-ilp32', semanticVersion:'1', architectureId:'arm64',
  platformPredicate:({ platform }) => !platform || platform === 'linux' || platform === 'android' || platform === 'unknown',
  callingConventions:()=>Object.freeze(['aapcs64-ilp32', 'ilp32']),
  classifyArguments:(insn, opts = {}) => classifyAAPCS64Arguments(insn, { ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyCallReturn:(insn, opts = {}) => classifyAAPCS64CallReturn(insn, { ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyFunctionReturn:(opts = {}) => classifyAAPCS64FunctionReturn({ ...opts, dataModel:'ilp32', pointerBits:32 }),
  classifyEntryRegister:AAPCS64_ABI.classifyEntryRegister,
  callerSaved:(context)=>callerSavedFor(context),
  calleeSaved:()=>CALLEE_SAVED,
  stackRules:()=>Object.freeze({ alignment:16, stackGrows:'down', argumentSlotBytes:8, variadicRegisterSaveAreas:true }),
  redZone:()=>0,
  unwindRules:()=>Object.freeze({ framePointer:'x29', linkRegister:'x30' }),
  defaultUnknownCallEffects:(context)=>Object.freeze({ registerClobbers:callerSavedFor(context), memoryEffects:'unknown', mayThrow:true, stackArguments:'unknown', stackArgsMayContainPointers:true }),
});
