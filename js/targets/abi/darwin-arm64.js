import { ABIPlugin } from './registry.js';
import { arm64FpSpelling, arm64VectorSpelling, hasAAPCS64PointerEvidence } from './aapcs64-core.js';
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
import {
  AAPCS64_ABI,
  classifyAAPCS64CallReturn,
  classifyAAPCS64FunctionReturn,
} from './aapcs64.js';

const DARWIN_PLATFORMS = new Set(['darwin','apple','ios','ios-simulator','ipados','ipados-simulator','macos','macosx','maccatalyst','tvos','tvos-simulator','watchos','watchos-simulator','visionos','visionos-simulator']);
function isPowerOfTwoAlignment(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return false;
  const big = BigInt(value);
  return (big & (big - 1n)) === 0n;
}
const DARWIN_VARIADIC_STACK_SLOT_ALIGNMENT = 8;

function callPrototypeOf(insn, opts) {
  // Calls may arrive through the production functionPrototype field while
  // older callers still provide callPrototype. Normalize both to one source.
  let proto = insn?.callPrototype || insn?.functionPrototype || null;
  if (!proto) {
    try { proto = opts?.callPrototypeFor?.(insn?.callTarget ?? null, insn) || null; } catch { proto = null; }
  }
  return proto;
}

function parameterList(proto) {
  const list = proto && (proto.args || proto.parameters || proto.params || proto.arguments);
  return Array.isArray(list) ? list : null;
}

function nestedRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function descriptorBoolean(parameter, key) {
  const owners = [parameter];
  if (nestedRecord(parameter?.layout)) owners.push(parameter.layout);
  if (nestedRecord(parameter?.returnAggregate)) owners.push(parameter.returnAggregate);
  if (nestedRecord(parameter?.returnAggregate?.layout)) owners.push(parameter.returnAggregate.layout);
  const values = owners.filter((owner) => Object.hasOwn(owner, key)).map((owner) => owner[key]);
  if (!values.length) return { present:false, value:false };
  if (values.some((value) => typeof value !== 'boolean')) return { present:true, value:null };
  const normalized = values;
  return { present:true, value:normalized.every((value) => value === normalized[0]) ? normalized[0] : null };
}

function aggregateAlignmentEvidence(parameter, layoutEvidence) {
  const alignmentKeys = ['alignmentBytes', 'alignBytes', 'alignment'];
  const ownAlignment = (record) => {
    if (!nestedRecord(record)) return { present:false, value:null };
    const owners = [record];
    if (nestedRecord(record.layout)) owners.push(record.layout);
    const values = owners
      .filter((owner) => alignmentKeys.some((key) => Object.hasOwn(owner, key)))
      .map((owner) => alignmentKeys
        .filter((key) => Object.hasOwn(owner, key))
        .map((key) => {
          const value = owner[key];
          return isPowerOfTwoAlignment(value) ? value : null;
        }));
    if (!values.length) return { present:false, value:null };
    const flattened = values.flat();
    if (flattened.some((value) => value == null)
      || flattened.some((value) => value !== flattened[0])) return { present:true, value:null };
    return { present:true, value:flattened[0] };
  };
  const explicit = ownAlignment(parameter);
  if (explicit.present) return explicit.value == null
    ? { proven:false, alignment:1 } : { proven:true, alignment:explicit.value };
  if (!layoutEvidence?.members?.length) return { proven:false, alignment:1 };
  const memberAlignments = [];
  for (const member of layoutEvidence.members) {
    const evidence = ownAlignment(member);
    if (!evidence.present || evidence.value == null) return { proven:false, alignment:1 };
    memberAlignments.push(evidence.value);
  }
  return { proven:true, alignment:Math.max(1, ...memberAlignments) };
}

function pointerSpelling(value) {
  return /\*|(?:^|[^a-z0-9_])(?:pointer|ptr|object|class|block|closure)(?![a-z0-9_])/.test(String(value || '').toLowerCase());
}

function isComplexSpelling(value) {
  return /(?:^|[^a-z0-9_])(?:_complex|complex|__complex__|__complex)(?![a-z0-9_])/.test(String(value || '').toLowerCase());
}

function isAppleLongDoubleScalar(...values) {
  const text = values.map((value) => String(value || '')).join(' ').toLowerCase();
  return /(?:^|\s)long double(?:\s|$)/.test(text) && !pointerSpelling(text) && !isComplexSpelling(text);
}

function isAppleLongDoubleComplex(...values) {
  const text = values.map((value) => String(value || '')).join(' ').toLowerCase();
  return /(?:^|\s)long double(?:\s|$)/.test(text) && !pointerSpelling(text) && isComplexSpelling(text);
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

// PR #10198: int_least8_t sign-extends while InternalId zero-extends.
// Match infer_signed_from_type_desc on complete specifiers and aliases
// (arm64-abi-wasm-js-conformance.test.mjs).
function signedIntegerType(type) {
  const tokens = type.split(/\s+/).filter(token => token &&
    !/^(?:const|volatile|restrict|__restrict|__restrict__)$/.test(token));
  if (tokens.length === 1) {
    const [name] = tokens;
    if (/^int(?:_(?:least|fast))?(?:8|16|32|64)_t$/.test(name)
        || /^(?:__int128_t|int128_t|intptr_t|intmax_t|ssize_t|ptrdiff_t)$/.test(name)) return true;
  }
  const explicit = tokens.length === 2 && tokens.includes('signed');
  if (tokens.length === 1 || explicit) {
    const base = explicit && tokens[0] === 'signed' ? tokens[1] : tokens[0];
    if ((explicit && base === 'char') || /^__int(?:8|16|32|64|128)$/.test(base)) return true;
  }
  return tokens.length > 0 && tokens.every(token => /^(?:signed|short|int|long)$/.test(token));
}

function parameterClass(param) {
  const type = String(param?.type || param?.name || '').toLowerCase();
  const cls = String(param?.abiClass || param?.class || param?.kind || '').toLowerCase();
  const pointer = hasAAPCS64PointerEvidence(param, type, cls);
  const complex = !pointer && complexTypeSpelling(type, cls, aggregateLayoutDescriptorPresent(param) || param?.aggregate === true || param?.isAggregate === true);
  const appleLongDouble = !pointer && isAppleLongDoubleScalar(type, cls);
  const hfaMeta = descriptorBoolean(param, 'hfa');
  const hvaMeta = descriptorBoolean(param, 'hva');
  const aggregateMetadataInvalid = (hfaMeta.present && hfaMeta.value === null)
    || (hvaMeta.present && hvaMeta.value === null);
  const inferred = !pointer && !complex && !hfaMeta.present && !hvaMeta.present && !/hfa|hva|homogeneous/.test(cls) && aggregateLayoutDescriptorPresent(param)
    ? inferNestedUnionHomogeneousKind(canonicalAggregateLayout(param),64) : null;
  const hfa = !pointer && (hfaMeta.value === true || param?.hfa === true || cls.includes('hfa') || cls.includes('homogeneous')
    || complex || inferred === 'hfa');
  const hva = !pointer && (hvaMeta.value === true || cls.includes('hva') || inferred === 'hva');
  const homogeneous = hfa || hva;
  const aggregateDescriptorPresent = aggregateLayoutDescriptorPresent(param);
  const aggregateHint = param?.aggregate === true || param?.isAggregate === true
    || aggregateDescriptorPresent || /\b(?:aggregate|struct|union|record|array|composite)\b/.test(`${type} ${cls}`);
  const vector = !pointer && !aggregateHint && (param?.vector === true || cls.includes('vector') || arm64VectorSpelling(type));
  const aggregate = !pointer && !homogeneous && !appleLongDouble && aggregateHint;
  const fp = !pointer && !aggregate && (appleLongDouble || hfa || vector || cls.includes('float') || cls.includes('fp') || arm64FpSpelling(type));
  // A nested layout descriptor is the canonical aggregate source.  Resolve it
  // before reading legacy aliases so a classifier cannot publish bits/member
  // lanes from one descriptor while the validated physical layout comes from
  // another.
  const layoutEvidence = homogeneous || aggregate ? canonicalAggregateLayout(param) : null;
  if (complex && !aggregateDescriptorPresent) {
    const scalarBase = complexBaseType(type);
    const complexElemBits = scalarBase === 'float' ? 32 : (scalarBase === 'double' || scalarBase === 'long double') ? 64 : 0;
    const complexTotalBits = complexElemBits * 2;
    const complexTotalBytes = complexTotalBits / 8;
    const widths = ['bits', 'sizeBits'].filter((k) => Object.hasOwn(param || {}, k)).map((k) => param[k]);
    const sizes = ['bytes', 'sizeBytes'].filter((k) => Object.hasOwn(param || {}, k)).map((k) => param[k]);
    const widthMatches = complexElemBits > 0
      && widths.length + sizes.length > 0
      && widths.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v === complexTotalBits)
      && sizes.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v === complexTotalBytes);
    const hasCompetingAggregateMeta = ['members', 'elements', 'count', 'elementBits', 'memberBits']
      .some((k) => Object.hasOwn(param || {}, k));
    const alignKeys = ['alignmentBytes', 'alignBytes', 'alignment', 'align'];
    const presentAlignVals = alignKeys
      .filter((k) => Object.hasOwn(param || {}, k) && param[k] != null)
      .map((k) => param[k]);
    let complexAlignValid = true;
    let complexExplicitAlign = null;
    for (const rawA of presentAlignVals) {
      if (typeof rawA !== 'number' || !isPowerOfTwoAlignment(rawA)) {
        complexAlignValid = false;
        break;
      }
      if (complexExplicitAlign !== null && complexExplicitAlign !== rawA) {
        complexAlignValid = false;
        break;
      }
      complexExplicitAlign = rawA;
    }
    const naturalAlign = complexElemBits / 8;
    if (complexExplicitAlign != null && (complexExplicitAlign < naturalAlign || complexTotalBytes % complexExplicitAlign !== 0)) {
      complexAlignValid = false;
    }
    if (complexAlignValid && widthMatches && !hasCompetingAggregateMeta && !aggregateMetadataInvalid
      && !(hfaMeta.present && !hfaMeta.value) && hvaMeta.value !== true && !cls.includes('hva')) {
      const effectiveAlign = complexExplicitAlign != null ? Math.max(naturalAlign, complexExplicitAlign) : naturalAlign;
      return {
        pointer: false,
        hfa: true,
        hva: false,
        homogeneous: true,
        homogeneousLayoutProven: true,
        aggregateLayoutProven: true,
        appleLongDouble: false,
        appleLongDoubleWidthConflict: false,
        vector: false,
        aggregate: false,
        fp: true,
        bits: complexTotalBits,
        bytes: complexTotalBits / 8,
        declaredBits: complexTotalBits,
        explicitTotalBitsProven: true,
        members: 2,
        elementBits: complexElemBits,
        elementBytes: complexElemBits / 8,
        alignmentBytes: effectiveAlign,
        explicitAlignmentBytes: complexExplicitAlign,
        aggregateMetadataInvalid: false,
        aggregateLayout: null,
        mayContainPointers: false,
        signed: false,
      };
    }
  }
  const canonicalMembers = layoutEvidence?.members ?? null;
  // #9993: nested HFA/HVA allocates by homogeneous leaf count from the
  // canonical layout when proven (see aapcs64-core.js); legacy top-level or
  // numeric counts apply only without a canonical layout.
  const leafMembers = layoutEvidence ? (layoutEvidence.leafMembers ?? canonicalMembers) : null;
  const rawMembers = param?.members ?? param?.elements ?? canonicalMembers ?? param?.count;
  const memberArray = Array.isArray(rawMembers) ? rawMembers : null;
  const declaredMembers = memberArray ? memberArray.length : Number(rawMembers);
  const members = homogeneous && leafMembers ? leafMembers.length
    : homogeneous && Number.isSafeInteger(declaredMembers) && declaredMembers >= 1 && declaredMembers <= 4
    ? declaredMembers : homogeneous ? 0 : 1;
  const declaredBits = Number(layoutEvidence?.bits ?? param?.bits ?? param?.sizeBits);
  const firstMemberBits = memberArray?.length ? Number(memberArray[0]?.bits ?? memberArray[0]?.sizeBits) : null;
  const declaredElementBits = Number(leafMembers?.[0]?.bits ?? canonicalMembers?.[0]?.bits
    ?? param?.elementBits ?? param?.memberBits ?? firstMemberBits);
  const elementBits = homogeneous && Number.isSafeInteger(declaredElementBits) && declaredElementBits > 0
    ? declaredElementBits : homogeneous ? 0 : null;
  const explicitTotalBitsProven = Number.isSafeInteger(declaredBits) && declaredBits > 0;
  const homogeneousSizeMatches = !homogeneous || !explicitTotalBitsProven
    || (members > 0 && elementBits > 0 && declaredBits === members * elementBits);
  const homogeneousMembersMatch = !homogeneous || !!layoutEvidence
    && leafMembers.length === members
    && leafMembers.every((member) => member.bits === elementBits);
  const homogeneousElementBytes = homogeneous && leafMembers?.length
    ? leafMembers[0].bytes : null;
  const homogeneousBytesMatch = !homogeneous || !!homogeneousElementBytes
    && leafMembers.every((member) => member.bytes === homogeneousElementBytes);
  const homogeneousOffsetsMatch = !homogeneous || !!homogeneousElementBytes
    && leafMembers.every((member, index) => member.byteOffset === index * homogeneousElementBytes);
  const nestedHvaInvalid = nestedHvaLayoutInvalid(layoutEvidence, hva, elementBits);
  const nestedLayout = !!layoutEvidence && layoutEvidence.members.some(member => nestedMemberTreeSome(member, () => true));
  const nestedVectorLeafInvalid = nestedLayout && layoutEvidence.members.some(member => nestedVectorLeafNode(member) || nestedMemberTreeSome(member, nestedVectorLeafNode));
  const homogeneousLayoutProven = !homogeneous
    || (!!layoutEvidence && members >= 1 && members <= 4 && elementBits > 0 && homogeneousSizeMatches
      && homogeneousMembersMatch && homogeneousBytesMatch && homogeneousOffsetsMatch && (!nestedLayout || layoutEvidence.bytes === members * homogeneousElementBytes) && (!hfa || (!layoutEvidence.members.some(member => memberTreeFpWidthMismatch(member, 64)) && !layoutEvidence.members.some(member => memberTreeExplicitNonFp(member)) && !nestedVectorLeafInvalid)) && !nestedHvaInvalid && (!complex || (complexLayoutMatches(type,layoutEvidence,64) && !(hfaMeta.present && hfaMeta.value===false) && !hva))
      && hfaMeta.value !== null && hvaMeta.value !== null
      && !(hfaMeta.value === true && hvaMeta.value === true));
  const aggregateLayoutProven = !aggregateMetadataInvalid && (!aggregate || !!layoutEvidence);
  const bits = homogeneous && members > 0 && elementBits > 0
    ? homogeneousSizeMatches ? Math.max(8, Math.min(512, elementBits * members))
      : Math.max(8, Math.min(512, explicitTotalBitsProven ? declaredBits : 64))
    : aggregate ? aggregateLayoutProven ? Math.max(8, Math.min(512, declaredBits)) : 0
      : Math.max(8, Math.min(512, explicitTotalBitsProven ? declaredBits : 64));
  const bytes = homogeneous
    ? layoutEvidence?.bytes ?? (bits > 0 ? Math.max(1, Math.ceil(bits / 8)) : 0)
    : aggregate
    ? layoutEvidence?.bytes ?? (bits > 0 ? Math.max(1, Math.ceil(bits / 8)) : 0)
    : bits > 0 ? Math.max(1, Math.ceil(bits / 8)) : 0;
  const rawExplicitAlignment = param?.alignmentBytes || param?.alignBytes || param?.alignment || 0;
  const explicitAlignment = typeof rawExplicitAlignment === 'number' ? rawExplicitAlignment : 0;
  const explicitAlignmentBytes = isPowerOfTwoAlignment(explicitAlignment)
    ? explicitAlignment : null;
  const explicitAlignmentProven = isPowerOfTwoAlignment(explicitAlignment);
  const aggregateAlignment = aggregateAlignmentEvidence(param, layoutEvidence);
  let alignmentBytes = explicitAlignmentProven ? explicitAlignment : 1;
  if (!explicitAlignmentProven) {
    if (!aggregate && bytes >= 16) alignmentBytes = 16;
    else if (bytes >= 8) alignmentBytes = 8;
    else if (bytes >= 4) alignmentBytes = 4;
    else if (bytes >= 2) alignmentBytes = 2;
    if (aggregate && aggregateAlignment.proven) {
      alignmentBytes = Math.max(alignmentBytes, aggregateAlignment.alignment);
    }
  }
  const signed = Object.hasOwn(param ?? {}, 'signed') ? param.signed === true : signedIntegerType(type);
  return {
    pointer, hfa, hva, homogeneous, homogeneousLayoutProven, aggregateMetadataInvalid,
    aggregate, aggregateLayoutProven, aggregateAlignmentProven:!aggregate || aggregateAlignment.proven, aggregateLayout:layoutEvidence,
    aggregateBytes:aggregate ? bytes : null,
    vector, fp, members, elementBits,
    elementBytes:homogeneousElementBytes
      ?? (homogeneous && elementBits > 0 ? Math.ceil(elementBits / 8) : null),
    appleLongDouble,
    appleLongDoubleWidthConflict:appleLongDouble && explicitTotalBitsProven && bits !== 64,
    bits, bytes, declaredBits, explicitTotalBitsProven, alignmentBytes, explicitAlignmentBytes, signed,
  };
}

function alignUp(value, alignment) {
  const a = Math.max(1, Number(alignment) || 1);
  return Math.ceil(value / a) * a;
}

function registerSource(reg, bits) {
  return { t:'reg', reg, bits, possible:false, mustUse:true };
}

export function classifyDarwinArm64Arguments(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const params = parameterList(proto);
  const srcs = [];
  const arguments_ = [];
  const stackArguments = [];
  let gp = 0;
  let fp = 0;
  let stackOffset = 0;
  let stackArgsMayContainPointers = false;
  let aggregatePartial = false;
  let allocationUncertain = false;

  if (!params) {
    for (let i = 0; i < 8; i++) {
      srcs.push({ t:'reg', reg:`x${i}`, bits:64, possible:true, mustUse:false, exact:false, certainty:'unknown', abiClass:'unknown-gp' });
      arguments_.push({ index:i, location:'register', reg:`x${i}`, bits:64, abiClass:'unknown-gp', possible:true, mustUse:false, exact:false, certainty:'unknown', mayContainPointers:true });
    }
    for (let i = 0; i < 8; i++) {
      srcs.push({ t:'reg', reg:`v${i}`, bits:128, possible:true, mustUse:false, exact:false, certainty:'unknown', abiClass:'unknown-fp-vector' });
      arguments_.push({ index:8 + i, location:'register', reg:`v${i}`, bits:128, abiClass:'unknown-fp-vector', possible:true, mustUse:false, exact:false, certainty:'unknown' });
    }
    return {
      srcs,
      arguments:arguments_,
      stackArguments,
      stackArgsUnknown:true,
      stackArgsMayContainPointers:true,
      possibleRegisterInputs:srcs.slice(),
      partial:true,
      evidence:'conservative-darwin-arm64',
    };
  }

  for (let index = 0; index < params.length; index++) {
    const param = params[index];
    const c = parameterClass(param);
    const variadicProto = proto?.variadic === true || proto?.varargs === true;
    const fixedCount = Number.isSafeInteger(proto?.fixedParameterCount) && proto.fixedParameterCount >= 0
      ? proto.fixedParameterCount : null;
    const anonymousVararg = variadicProto && (
      param?.variadic === true || param?.unnamed === true || param?.named === false
      || (fixedCount != null && index >= fixedCount)
    );
    const forceStack = anonymousVararg === true;
    if (allocationUncertain) {
      aggregatePartial = true;
      arguments_.push({
        index, location:'unknown', abiClass:'argument-layout-unproven',
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'preceding-argument-layout-not-proven',
      });
      continue;
    }
    if (!c.homogeneous && !c.aggregate && !c.appleLongDouble && c.explicitTotalBitsProven
      && c.declaredBits > 64 && c.declaredBits !== 128) {
      aggregatePartial = true;
      allocationUncertain = true;
      const exceeds128 = !c.pointer && !c.vector && c.declaredBits > 128;
      arguments_.push({ index, location:'unknown', abiClass:'scalar-layout-unproven',
        bits:c.declaredBits, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:exceeds128 ? 'darwin-arm64-scalar-width-exceeds-128' : 'scalar-width-size-not-proven' });
      continue;
    }
    if (c.appleLongDoubleWidthConflict) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({ index, location:'unknown', abiClass:'darwin-long-double-width-conflict',
        bits:c.bits, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'darwin-arm64-long-double-width-conflicts-with-apple-binary64' });
      continue;
    }
    if (c.aggregateMetadataInvalid) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({ index, location:'unknown', abiClass:'aggregate-metadata-unproven', aggregate:true,
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'aggregate-hfa-hva-metadata-invalid' });
      continue;
    }
    if (c.homogeneous && !c.homogeneousLayoutProven) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({
        index, location:'unknown', abiClass:c.hfa ? 'hfa-unproven' : 'hva-unproven',
        aggregate:true, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'darwin-arm64-homogeneous-aggregate-layout-not-proven',
      });
      continue;
    }
    if (c.aggregate && !c.aggregateLayoutProven) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({
        index, location:'unknown', abiClass:'aggregate-unproven', aggregate:true,
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'darwin-arm64-aggregate-size-layout-not-proven',
      });
      continue;
    }
    if (c.aggregate && aggregateRequiresIndirectCopy(c.aggregateBytes)) {
      const reg = !forceStack && gp < 8 ? `x${gp++}` : null;
      const stackPointerOffset = reg ? null : alignUp(stackOffset, 8);
      const entry = reg
        ? {
          index, location:'register', reg, abiClass:'aggregate-indirect-copy', pointer:true, bits:64, bytes:8,
          pointeeBits:c.bits, aggregate:true, callerCopy:true,
          pieces:[{ pieceIndex:0, order:0, reg, bits:64, bytes:8, byteOffset:0, abiClass:'aggregate-indirect-copy' }],
          mayContainPointers:param?.mayContainPointers === true || param?.containsPointers === true,
          possible:false, mustUse:true,
        }
        : {
          index, location:'stack', offset:stackPointerOffset, bytes:8,
          abiClass:'aggregate-indirect-copy', pointer:true, bits:64,
          pointeeBits:c.bits, aggregate:true, callerCopy:true,
          pieces:[{ pieceIndex:0, order:0, stackOffset:stackPointerOffset, bits:64, bytes:8, byteOffset:0, abiClass:'aggregate-indirect-copy' }],
          mayContainPointers:param?.mayContainPointers === true || param?.containsPointers === true,
          possible:false, mustUse:true,
          ...(forceStack ? { variadicAnonymous:true } : {}),
        };
      if (reg) srcs.push(registerSource(reg, 64));
      else {
        stackArguments.push(entry);
        stackOffset = stackPointerOffset + 8;
        stackArgsMayContainPointers = true;
      }
      arguments_.push(entry);
      continue;
    }
    if (c.aggregate && !c.aggregateAlignmentProven) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({
        index, location:'unknown', abiClass:'aggregate-alignment-unproven', aggregate:true,
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'darwin-arm64-aggregate-alignment-not-proven',
      });
      continue;
    }
    if ((c.fp || c.hva) && !forceStack) {
      const regsNeeded = c.homogeneous ? c.members : 1;
      if (fp + regsNeeded <= 8) {
        const regs = [];
        for (let n = 0; n < regsNeeded; n++) {
          const reg = `v${fp++}`;
          regs.push(reg);
          srcs.push(registerSource(reg, c.homogeneous ? c.elementBits : c.vector ? Math.min(128, c.bits) : c.bits));
        }
        arguments_.push({
          index,
          location:'register',
          regs,
          reg:regs[0],
          abiClass:c.hfa ? 'hfa' : c.hva ? 'hva' : c.vector ? 'vector' : 'fp',
          pointer:c.pointer,
          bits:c.bits,
          bytes:c.bytes,
          ...(c.homogeneous ? {
            aggregate:true, members:c.members, memberCount:c.members, elementBits:c.elementBits,
            elementBytes:c.elementBytes, homogeneousLayoutProven:true,
            pieces:regs.map((reg,piece) => ({
              pieceIndex:piece, order:piece, reg, abiClass:c.hfa ? 'hfa' : 'hva',
              bits:c.elementBits, bytes:c.elementBytes, byteOffset:piece * c.elementBytes,
            })),
          } : regsNeeded > 1 ? {
            pieces:regs.map((reg,piece) => ({
              pieceIndex:piece, order:piece, reg, abiClass:'wide-integer',
              bits:Math.min(64, Math.max(1, c.bits - piece * 64)), bytes:8, byteOffset:piece * 8,
            })),
          } : {}),
          possible:false,
          mustUse:true,
        });
        continue;
      }
      /* AAPCS64 Stage C: an HFA/HVA that cannot fit the remaining SIMD/FP
       * registers sets NSRN to 8 before the stack allocation. Without this
       * cursor exhaustion a later scalar FP argument could re-enter the
       * v-register path with registers the spilled aggregate never used. */
      if (c.homogeneous) fp = 8;
    } else {
      const regsNeeded = Math.max(1, Math.ceil(c.bits / 64));
      // Apple Darwin ARM64 ABI does not round NGRN up to an even register for 16B alignment.
      // A padded aggregate needs a physical lane proof that differs from its
      // logical bit width.  Do not publish an invented register split until a
      // dedicated register-padding representation exists; the stack path
      // below carries the complete canonical extent exactly.
      // A composite occupies its physical size rounded to 8 bytes: a padded
      // aggregate that cannot fit the remaining GP registers goes to the
      // stack (PR #10016 review thread 4838360524).
      const physRegs = c.aggregate ? Math.max(regsNeeded, Math.ceil((c.aggregateBytes ?? 0) / 8)) : regsNeeded;
      if (c.aggregate && c.aggregateBytes > Math.ceil(c.bits / 8)
        && gp + physRegs <= 8 && !forceStack) {
        aggregatePartial = true;
        allocationUncertain = true;
        arguments_.push({ index, location:'unknown', abiClass:'aggregate-padding-register-layout-unproven',
          aggregate:true, partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
          reason:'aggregate-physical-padding-register-layout-not-represented' });
        continue;
      }
      // Keep physRegs in the fit check: a padded aggregate that cannot fit
      // physically must spill, even when its logical regsNeeded would fit.
      // The guard above handles padded aggregates that do fit physically.
      if (gp + physRegs <= 8 && !forceStack) {
        const regs = [];
        for (let n = 0; n < regsNeeded; n++) {
          const reg = `x${gp++}`;
          regs.push(reg);
          srcs.push(registerSource(reg, 64));
        }
        arguments_.push({
          index,
          location:'register',
          regs,
          reg:regs[0],
          abiClass:c.aggregate ? 'aggregate' : c.pointer ? 'pointer' : regsNeeded > 1 ? 'wide-integer' : 'integer',
          pointer:c.pointer,
          bits:c.bits,
          ...(c.aggregate || regsNeeded > 1 ? {
            bytes:regsNeeded * 8,
            pieces:regs.map((reg,piece) => ({
              pieceIndex:piece, order:piece, reg, abiClass:c.aggregate ? 'aggregate' : 'wide-integer',
              bits:Math.min(64, Math.max(1, c.bits - piece * 64)), bytes:8, byteOffset:piece * 8,
            })),
          } : {}),
          ...(c.aggregate ? { aggregate:true, alignmentBytes:c.alignmentBytes } : {}),
          possible:false,
          mustUse:true,
          ...(c.bits < 32 && !c.pointer && !c.aggregate ? {
            callerExtended:true,
            extension:c.signed ? 'sign-extend-to-32' : 'zero-extend-to-32',
          } : {}),
        });
        continue;
      }
      gp = 8;
    }

    const naturalStackAlignmentBytes = c.homogeneous
      ? Math.max(c.elementBytes ?? 1, c.explicitAlignmentBytes ?? 0, c.aggregateLayout?.maxMemberAlignment ?? 0)
      : (c.aggregate ? Math.max(8, c.alignmentBytes) : c.alignmentBytes);
    /* Apple ARM64 fixed stack arguments use compact natural alignment, but
     * the anonymous variadic area follows the Stage C word-slot cursor.  Once
     * an argument is proven anonymous, round its start to at least one LP64
     * word without changing the fixed-argument packing before the boundary. */
    // Do not invent stack offsets for unsupported over-alignment.
    if (naturalStackAlignmentBytes > 16) {
      aggregatePartial = true;
      allocationUncertain = true;
      arguments_.push({ index, location:'unknown', abiClass:'argument-layout-unproven',
        partial:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
        reason:'darwin-arm64-stack-overalignment-not-proven' });
      continue;
    }
    const stackAlignmentBytes = forceStack
      ? Math.max(DARWIN_VARIADIC_STACK_SLOT_ALIGNMENT, naturalStackAlignmentBytes)
      : naturalStackAlignmentBytes;
    stackOffset = alignUp(stackOffset, stackAlignmentBytes);
    /* Apple ARM64 stack arguments consume compact slots of their natural
     * layout, not 8-byte-padded registers ("Function arguments may consume
     * slots on the stack that are not multiples of 8 bytes"). An HFA/HVA that
     * spills keeps its canonical member packing (float[4] = 16 bytes at
     * offsets 0/4/8/12) and the next argument starts right after it, so the
     * per-member slot width is the element's own size, never a widened 8. */
    const homogeneousStackElementBytes = c.homogeneous ? (c.elementBytes ?? 0) : null;
    /* WO-1 E18 (verified against clang --target=arm64-apple-darwin -O1 -S):
     * Non-HFA composite (aggregate) arguments passed on the stack follow AAPCS64
     * C.13/C.14: NSAA is aligned to max(8, align) and the composite occupies
     * alignUp(size, 8) bytes on the stack (S3/S4 -> 8B, S12 -> 16B). Only
     * fundamental sub-word scalars and HFA/HVA members pack compactly. */
    const stackBytes = c.homogeneous ? Math.max(c.bytes ?? 0, homogeneousStackElementBytes * c.members)
      : c.aggregate ? alignUp(Math.max(1, c.aggregateBytes ?? c.bytes), 8)
        : c.bits > 64 ? Math.max(8, Math.ceil(c.bits / 64) * 8) : c.bytes;
    const stackSlotBytes = forceStack
      ? alignUp(stackBytes, DARWIN_VARIADIC_STACK_SLOT_ALIGNMENT)
      : stackBytes;
    const entry = {
      index,
      location:'stack',
      offset:stackOffset,
      bytes:stackBytes,
      alignmentBytes:stackAlignmentBytes,
      abiClass:c.aggregate ? 'aggregate' : c.hfa ? 'hfa' : c.hva ? 'hva' : c.vector ? 'vector' : c.fp ? 'fp' : c.pointer ? 'pointer' : 'integer',
      pointer:c.pointer,
      bits:c.bits,
      ...(c.aggregate ? { aggregate:true } : {}),
      ...(c.homogeneous ? {
        aggregate:true, members:c.members, memberCount:c.members, elementBits:c.elementBits,
        elementBytes:c.elementBytes, stackElementBytes:homogeneousStackElementBytes, homogeneousLayoutProven:true,
        pieces:Array.from({ length:c.members }, (_unused,piece) => ({
          pieceIndex:piece, order:piece, stackOffset:stackOffset + piece * homogeneousStackElementBytes,
          bits:c.elementBits, bytes:homogeneousStackElementBytes,
          byteOffset:piece * homogeneousStackElementBytes, abiClass:c.hfa ? 'hfa' : 'hva',
        })),
      } : c.aggregate || c.bits > 64 ? {
        pieces:c.aggregate ? [{
          pieceIndex:0, order:0, stackOffset, bits:c.bits, bytes:stackBytes, byteOffset:0,
          abiClass:'aggregate',
        }] : Array.from({ length:Math.max(1, Math.ceil(c.bits / 64)) }, (_unused,piece) => ({
          pieceIndex:piece, order:piece, stackOffset:stackOffset + piece * 8,
          bits:Math.min(64, Math.max(1, c.bits - piece * 64)), bytes:8, byteOffset:piece * 8,
          abiClass:c.hfa ? 'hfa' : c.hva ? 'hva' : c.vector ? 'vector' : 'wide-integer',
        })),
      } : {}),
      possible:false,
      mustUse:true,
      ...(forceStack ? { variadicAnonymous:true } : { compactDarwinSlot:true }),
    };
    stackArguments.push(entry);
    arguments_.push(entry);
    stackOffset += stackSlotBytes;
    if (c.pointer || param?.mayContainPointers === true || param?.containsPointers === true) stackArgsMayContainPointers = true;
  }

  const variadic = proto?.variadic === true || proto?.varargs === true;
  return {
    srcs,
    arguments:arguments_,
    stackArguments,
    stackArgsUnknown:variadic || allocationUncertain,
    stackArgsMayContainPointers:stackArgsMayContainPointers || variadic || allocationUncertain,
    possibleRegisterInputs:[],
    variadicTail:variadic ? {
      location:'stack',
      possible:true,
      mustUse:false,
      exact:false,
      certainty:'unknown',
      slotAlignmentBytes:8,
      mayContainPointers:true,
      reason:'darwin-arm64-variadic-stage-c-stack-only',
    } : null,
    partial:variadic || aggregatePartial,
    evidence:variadic ? 'prototype-darwin-arm64-variadic' : 'prototype-darwin-arm64',
  };
}

const DARWIN_CALLER_SAVED = Object.freeze(AAPCS64_ABI.callerSaved().filter((reg) => reg !== 'x18'));
const DARWIN_CALLEE_SAVED = Object.freeze(AAPCS64_ABI.calleeSaved().filter((reg) => reg !== 'x18'));

function normalizeAppleReturnType(proto, opts = {}) {
  const source = opts?.returnType || proto?.returnType || proto?.ret || proto?.result || '';
  const sourceClass = opts?.returnClass || proto?.returnClass || proto?.abiClass || proto?.resultClass || '';
  if (!isAppleLongDoubleScalar(source, sourceClass)) return proto;
  const normalized = { ...proto };
  delete normalized.ret;
  delete normalized.result;
  normalized.returnType = 'double';
  if (Object.hasOwn(normalized, 'returnClass') || Object.hasOwn(normalized, 'abiClass') || Object.hasOwn(normalized, 'resultClass')) normalized.returnClass = 'fp';
  return normalized;
}

function appleLongDoubleReturnConflict(proto, opts = {}) {
  const source = String(opts?.returnType || proto?.returnType || proto?.ret || proto?.result || '');
  const sourceClass = String(opts?.returnClass || proto?.returnClass || proto?.abiClass || proto?.resultClass || '');
  const isScalar = isAppleLongDoubleScalar(source, sourceClass);
  const isComplex = isAppleLongDoubleComplex(source, sourceClass);
  if (!isScalar && !isComplex) return null;
  if (opts?.returnsValue === false || proto?.returnsValue === false || proto?.void === true) return null;
  const raw = opts?.returnBits ?? proto?.returnBits ?? proto?.bits;
  const bits = Number(raw);
  const expectedBits = isComplex ? 128 : 64;
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits === expectedBits) return null;
  return { reg:null, regs:[], bits, bytes:null, partial:true, unsupported:true, possible:true, mustUse:false, exact:false, certainty:'unknown',
    reason:'darwin-arm64-long-double-width-conflicts-with-apple-binary64' };
}

function normalizeAppleReturnOptions(proto, opts = {}) {
  const source = opts?.returnType || proto?.returnType || proto?.ret || proto?.result || '';
  const sourceClass = opts?.returnClass || proto?.returnClass || proto?.abiClass || proto?.resultClass || '';
  if (!isAppleLongDoubleScalar(source, sourceClass)) return opts;
  const normalized = { ...opts };
  if (opts?.returnType || !proto) normalized.returnType = 'double';
  if (Object.hasOwn(normalized, 'returnClass')) normalized.returnClass = 'fp';
  return normalized;
}

function classifyDarwinArm64CallReturn(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const conflict = appleLongDoubleReturnConflict(proto, opts);
  if (conflict) return conflict;
  const normalized = normalizeAppleReturnType(proto, opts);
  const normalizedOpts = { ...normalizeAppleReturnOptions(proto, opts), longDoubleBits: 64 };
  if (normalized === proto && (!proto || insn?.callPrototype)) return classifyAAPCS64CallReturn(insn, normalizedOpts);
  return classifyAAPCS64CallReturn({ ...(insn || {}), callPrototype:normalized }, normalizedOpts);
}

function classifyDarwinArm64FunctionReturn(opts = {}, swiftAggregateEvidence = false) {
  const proto = opts?.functionPrototype || opts?.prototype || null;
  const conflict = appleLongDoubleReturnConflict(proto, opts);
  if (conflict) return conflict;
  const normalizedOpts = { ...normalizeAppleReturnOptions(proto, opts), longDoubleBits: 64 };
  const normalizedProto = normalizeAppleReturnType(proto, opts);
  if (normalizedProto === proto) return classifyAAPCS64FunctionReturn(normalizedOpts, swiftAggregateEvidence);
  return classifyAAPCS64FunctionReturn({ ...normalizedOpts, functionPrototype:normalizedProto }, swiftAggregateEvidence);
}

export const DARWIN_ARM64_ABI = new ABIPlugin({
  id:'darwin-arm64',
  semanticVersion:'2',
  semanticIdentity:'darwin-arm64@2',
  architectureId:'arm64',
  platformPredicate:({ platform }) => DARWIN_PLATFORMS.has(String(platform || '').toLowerCase()),
  callingConventions:()=>Object.freeze(['darwin-arm64','apple-arm64','aapcs64']),
  classifyArguments:classifyDarwinArm64Arguments,
  classifyCallReturn:classifyDarwinArm64CallReturn,
  classifyFunctionReturn:classifyDarwinArm64FunctionReturn,
  // v0-v7 and their b/h/s/d/q views are the FP/SIMD argument bank.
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
  callerSaved:()=>DARWIN_CALLER_SAVED,
  calleeSaved:()=>DARWIN_CALLEE_SAVED,
  stackRules:()=>Object.freeze({
    alignment:16,
    stackGrows:'down',
    compactArgumentSlots:true,
    argumentSlotBytes:null,
    variadicAnonymousArguments:'stack-only',
    variadicStackSlotAlignment:DARWIN_VARIADIC_STACK_SLOT_ALIGNMENT,
    reservedRegisters:Object.freeze(['x18']),
    narrowIntegerArguments:'caller-extends-to-32',
    vaListKind:'char-pointer',
    redZoneBytes:128,
  }),
  redZone:()=>128,
  unwindRules:()=>Object.freeze({ framePointer:'x29', linkRegister:'x30', redZoneBytes:128 }),
  defaultUnknownCallEffects:()=>Object.freeze({
    registerClobbers:DARWIN_CALLER_SAVED,
    memoryEffects:'unknown',
    mayThrow:true,
    stackArguments:'unknown',
    stackArgsMayContainPointers:true,
    reservedRegisters:Object.freeze(['x18']),
  }),
});

const SWIFT_CALLING_CONVENTIONS = Object.freeze([
  'darwin-swift-arm64', 'swiftcall', '__swiftcall', 'swiftcc', 'swiftasynccc', 'swift-arm64',
]);

function swiftParameterRole(param) {
  if (!param || typeof param !== 'object') return null;
  const role = String(param.swiftRole || param.abiClass || param.class || '').trim().toLowerCase();
  if (param.swiftSelf === true || param.swiftself === true || role === 'swiftself' || role === 'swift-self') return 'swiftself';
  if (param.swiftError === true || param.swifterror === true || role === 'swifterror' || role === 'swift-error') return 'swifterror';
  if (param.swiftAsync === true || param.swiftasync === true || role === 'swiftasync' || role === 'swift-async') return 'swiftasync';
  return null;
}

function swiftRoleDescriptor(role) {
  if (role === 'swiftself') return { reg:'x20', abiClass:'swift-self', swiftRole:'swiftself', pointer:true };
  if (role === 'swifterror') return { reg:'x21', abiClass:'swift-error', swiftRole:'swifterror', pointer:true };
  if (role === 'swiftasync') return { reg:'x22', abiClass:'swift-async', swiftRole:'swiftasync', pointer:true };
  return null;
}

export function classifyDarwinSwiftArm64Arguments(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const params = parameterList(proto);
  if (!params) {
    const base = classifyDarwinArm64Arguments(insn, opts);
    const extraSrcs = [
      { t:'reg', reg:'x20', bits:64, possible:true, mustUse:false, exact:false, certainty:'unknown', abiClass:'swift-self', swiftRole:'swiftself' },
      { t:'reg', reg:'x21', bits:64, possible:true, mustUse:false, exact:false, certainty:'unknown', abiClass:'swift-error', swiftRole:'swifterror' },
      { t:'reg', reg:'x22', bits:64, possible:true, mustUse:false, exact:false, certainty:'unknown', abiClass:'swift-async', swiftRole:'swiftasync' },
    ];
    const extraArgs = [
      { index:16, location:'register', reg:'x20', bits:64, abiClass:'swift-self', swiftRole:'swiftself', pointer:true, possible:true, mustUse:false, exact:false, certainty:'unknown', mayContainPointers:true },
      { index:17, location:'register', reg:'x21', bits:64, abiClass:'swift-error', swiftRole:'swifterror', pointer:true, possible:true, mustUse:false, exact:false, certainty:'unknown', mayContainPointers:true },
      { index:18, location:'register', reg:'x22', bits:64, abiClass:'swift-async', swiftRole:'swiftasync', pointer:true, possible:true, mustUse:false, exact:false, certainty:'unknown', mayContainPointers:true },
    ];
    return {
      ...base,
      srcs:[...base.srcs, ...extraSrcs],
      arguments:[...base.arguments, ...extraArgs],
      possibleRegisterInputs:[...(base.possibleRegisterInputs || []), ...extraSrcs],
      swiftSelfRegister:'x20',
      swiftErrorRegister:'x21',
      swiftAsyncRegister:'x22',
      evidence:'conservative-darwin-swift-arm64',
    };
  }

  // Separate dedicated Swift register parameters (x20 swiftself, x21 swifterror, x22 swiftasync)
  // so they do not consume general-purpose x0..x7 argument slots.
  const regularParams = [];
  const regularOrigIndices = [];
  const specialEntries = [];
  const specialSrcs = [];
  const seenSwiftRoles = new Set();
  let duplicateSwiftRole = false;
  let hasSwiftSelf = false;
  // PR #10198: swiftThrows:false with swift_throws:true still needs x21.
  // Any affirmative alias selects its dedicated input, including x22 for
  // swift_async (arm64-abi-wasm-js-conformance.test.mjs).
  let hasSwiftError = proto?.swiftThrows === true || proto?.throws === true || proto?.swift_throws === true;
  let hasSwiftAsync = proto?.swiftAsync === true || proto?.async === true || proto?.swift_async === true;
  const origFixedCount = Number.isInteger(proto?.fixedParameterCount) ? proto.fixedParameterCount : null;
  let extractedBeforeFixed = 0;

  for (let index = 0; index < params.length; index++) {
    const param = params[index];
    const role = swiftParameterRole(param);
    if (role) {
      if (origFixedCount != null && index < origFixedCount) extractedBeforeFixed += 1;
      if (seenSwiftRoles.has(role)) duplicateSwiftRole = true;
      seenSwiftRoles.add(role);
      const desc = swiftRoleDescriptor(role);
      if (role === 'swiftself') hasSwiftSelf = true;
      if (role === 'swifterror') hasSwiftError = true;
      if (role === 'swiftasync') hasSwiftAsync = true;
      specialSrcs.push({ t:'reg', reg:desc.reg, bits:64, possible:false, mustUse:true, abiClass:desc.abiClass, swiftRole:desc.swiftRole });
      specialEntries.push({
        index,
        location:'register',
        reg:desc.reg,
        bits:64,
        abiClass:desc.abiClass,
        swiftRole:desc.swiftRole,
        pointer:true,
        possible:false,
        mustUse:true,
        mayContainPointers:true,
      });
    } else {
      regularParams.push(param);
      regularOrigIndices.push(index);
    }
  }

  const regularProto = { ...proto };
  for (const key of ['args', 'parameters', 'params', 'arguments']) {
    if (Array.isArray(regularProto[key])) regularProto[key] = regularParams;
  }
  if (origFixedCount != null) {
    regularProto.fixedParameterCount = Math.max(0, origFixedCount - extractedBeforeFixed);
  }
  const baseInsn = insn ? { ...insn, callPrototype:regularProto } : { callPrototype:regularProto };
  const base = classifyDarwinArm64Arguments(baseInsn, { ...opts, functionPrototype:regularProto });

  const remappedByOrig = new Map();
  const remappedRegularArgs = base.arguments.map((entry, idx) => {
    const remapped = {
      ...entry,
      index:regularOrigIndices[idx] ?? entry.index,
    };
    remappedByOrig.set(entry, remapped);
    return remapped;
  });
  const remappedStackArgs = (base.stackArguments || []).map((entry) => remappedByOrig.get(entry) ?? entry);
  const allArgs = [...remappedRegularArgs, ...specialEntries].sort((a, b) => a.index - b.index);
  const allSrcs = [...base.srcs, ...specialSrcs];

  if (hasSwiftError && !specialEntries.some((e) => e.swiftRole === 'swifterror')) {
    allSrcs.push({ t:'reg', reg:'x21', bits:64, possible:false, mustUse:true, abiClass:'swift-error', swiftRole:'swifterror', implicit:true });
  }
  if (hasSwiftAsync && !specialEntries.some((e) => e.swiftRole === 'swiftasync')) {
    allSrcs.push({ t:'reg', reg:'x22', bits:64, possible:false, mustUse:true, abiClass:'swift-async', swiftRole:'swiftasync', implicit:true });
  }

  return {
    ...base,
    partial:Boolean(base.partial || duplicateSwiftRole),
    srcs:allSrcs,
    arguments:allArgs,
    stackArguments:remappedStackArgs,
    swiftSelf:hasSwiftSelf,
    swiftThrows:hasSwiftError,
    swiftAsync:hasSwiftAsync,
    swiftSelfRegister:hasSwiftSelf ? 'x20' : null,
    swiftErrorRegister:hasSwiftError ? 'x21' : null,
    swiftAsyncRegister:hasSwiftAsync ? 'x22' : null,
    evidence:'prototype-darwin-swift-arm64',
  };
}

// #10047: Match the native TypeDesc aggregate evidence used for named Swift
// return tuples. The canonical aggregate flag takes precedence over its alias;
// physical descriptors are evidence independently of the spelling of the name.
function swiftReturnAggregateEvidence(descriptor) {
  return descriptor?.aggregate === true
    || (!Object.hasOwn(descriptor || {}, 'aggregate') && descriptor?.isAggregate === true)
    || aggregateLayoutDescriptorPresent(descriptor);
}

function classifySwiftMultiRegReturn(proto, opts = {}, baseReturn) {
  const throwsError = proto?.swiftThrows === true || proto?.throws === true || opts?.swiftThrows === true || opts?.throws === true;
  const rawRetType = String(proto?.returnType ?? proto?.resultType ?? proto?.ret ?? proto?.result ?? opts?.returnType ?? '').trim().toLowerCase();
  if (rawRetType === 'void' || proto?.returnsValue === false || opts?.returnsValue === false || proto?.void === true || opts?.void === true || baseReturn?.abiClass === 'void') {
    if (baseReturn && throwsError) return { ...baseReturn, swiftThrows:true, swiftErrorReg:'x21' };
    return baseReturn;
  }
  if (baseReturn?.unsupported === true) {
    return baseReturn;
  }
  const protoRetAgg = proto?.returnAggregate;
  const optsRetAgg = opts?.returnAggregate;
  const protoRetClassNorm = String(proto?.returnClass ?? '').trim().toLowerCase();
  const optsRetClassNorm = String(opts?.returnClass ?? '').trim().toLowerCase();
  const retClassNorm = protoRetClassNorm || optsRetClassNorm;
  const protoAbiClassNorm = String(proto?.abiClass ?? protoRetAgg?.abiClass ?? '').trim().toLowerCase();
  const optsAbiClassNorm = String(opts?.abiClass ?? optsRetAgg?.abiClass ?? '').trim().toLowerCase();
  const baseReasonNorm = String(baseReturn?.reason ?? '').trim().toLowerCase();
  const isHomogeneousClass = (c) => c === 'hfa' || c === 'hva' || c.includes('homogeneous');
  const isExplicitIndirectOrNonTrivial = proto?.indirectResult === true
    || opts?.indirectResult === true
    || protoRetAgg?.indirectResult === true
    || optsRetAgg?.indirectResult === true
    || protoRetClassNorm === 'indirect'
    || optsRetClassNorm === 'indirect'
    || proto?.returnNonTrivialForCalls === true
    || proto?.nonTrivialForCalls === true
    || proto?.nonTrivial === true
    || proto?.returnTrivialForCalls === false
    || proto?.trivialForCalls === false
    || protoRetAgg?.returnNonTrivialForCalls === true
    || protoRetAgg?.nonTrivialForCalls === true
    || protoRetAgg?.nonTrivial === true
    || protoRetAgg?.returnTrivialForCalls === false
    || protoRetAgg?.trivialForCalls === false
    || opts?.returnNonTrivialForCalls === true
    || opts?.nonTrivialForCalls === true
    || opts?.nonTrivial === true
    || opts?.returnTrivialForCalls === false
    || opts?.trivialForCalls === false
    || optsRetAgg?.returnNonTrivialForCalls === true
    || optsRetAgg?.nonTrivialForCalls === true
    || optsRetAgg?.nonTrivial === true
    || optsRetAgg?.returnTrivialForCalls === false
    || optsRetAgg?.trivialForCalls === false;
  const isHomogeneousFpOrVec = baseReturn?.abiClass === 'hfa'
    || baseReturn?.abiClass === 'hva'
    || baseReasonNorm.includes('homogeneous')
    || proto?.hfa === true
    || proto?.hva === true
    || opts?.hfa === true
    || opts?.hva === true
    || protoRetAgg?.hfa === true
    || protoRetAgg?.hva === true
    || optsRetAgg?.hfa === true
    || optsRetAgg?.hva === true
    || isHomogeneousClass(protoRetClassNorm)
    || isHomogeneousClass(optsRetClassNorm)
    || isHomogeneousClass(protoAbiClassNorm)
    || isHomogeneousClass(optsAbiClassNorm);
  const explicitRetBytes = Number(proto?.returnBytes ?? protoRetAgg?.sizeBytes ?? protoRetAgg?.bytes ?? opts?.returnBytes ?? optsRetAgg?.sizeBytes ?? optsRetAgg?.bytes ?? 0);
  const rawRetBits = Number(proto?.returnBits ?? protoRetAgg?.bits ?? opts?.returnBits ?? optsRetAgg?.bits ?? 0);
  const retBytes = explicitRetBytes > 0
    ? explicitRetBytes
    : (Number.isSafeInteger(rawRetBits) && rawRetBits > 0 && rawRetBits % 8 === 0 ? rawRetBits / 8 : 0);
  const explicitNonAggregate = protoRetAgg === false || optsRetAgg === false;
  const isAggregate = !explicitNonAggregate
    && (Boolean(protoRetAgg || optsRetAgg) || swiftReturnAggregateEvidence(proto) || swiftReturnAggregateEvidence(opts) || retClassNorm === 'aggregate' || retClassNorm === 'tuple');
  if (baseReturn?.partial === true && baseReturn?.abiClass === 'aggregate-metadata-unproven') {
    if (throwsError) return { ...baseReturn, swiftThrows:true, swiftErrorReg:'x21' };
    return baseReturn;
  }
  if (isHomogeneousFpOrVec && !isExplicitIndirectOrNonTrivial) {
    if (baseReturn && throwsError) return { ...baseReturn, swiftThrows:true, swiftErrorReg:'x21' };
    return baseReturn;
  }
  const baseMissingAggLayout = baseReturn?.partial === true
    && (baseReasonNorm === 'aapcs64-aggregate-return-size-layout-unproven'
      || baseReasonNorm === 'aapcs64-aggregate-return-size-not-proven');
  if (isExplicitIndirectOrNonTrivial || (isAggregate && Number.isSafeInteger(retBytes) && retBytes > 32)) {
    if (baseReturn?.indirect === true || (baseReturn?.partial === true && !baseMissingAggLayout)) {
      if (throwsError) return { ...baseReturn, swiftThrows:true, swiftErrorReg:'x21' };
      return baseReturn;
    }
    return {
      reg:null,
      regs:[],
      bits:64,
      aggregate:true,
      indirect:true,
      resultLocation:'memory',
      abiClass:'indirect-result',
      pointerBits:64,
      hiddenResultPointer:'x8',
      ...(throwsError ? { swiftThrows:true, swiftErrorReg:'x21' } : {}),
    };
  }
  // Swift ARM64 direct return supports up to 4 GPRs (x0..x3, <= 32 bytes).
  // Also handle 1..16 byte Swift tuples/aggregates when AAPCS64 baseReturn lacked C struct layout or did not recognize them as aggregates.
  const needsSwiftDirectAggregate = isAggregate
    && Number.isSafeInteger(retBytes)
    && ((retBytes > 16 && retBytes <= 32)
      || (retBytes > 0 && retBytes <= 16 && baseMissingAggLayout)
      || (retBytes > 8 && retBytes <= 16 && baseReturn?.aggregate !== true && baseReturn?.partial !== true && baseReturn?.indirect !== true));
  if (needsSwiftDirectAggregate) {
    const regCount = Math.ceil(retBytes / 8);
    const regs = Array.from({ length:regCount }, (_, i) => `x${i}`);
    const abiClass = 'swift-direct-aggregate-return';
    return {
      reg:regs[0],
      regs,
      bits:retBytes * 8,
      bytes:retBytes,
      abiClass,
      aggregate:true,
      indirect:false,
      partial:false,
      pieces:regs.map((reg, piece) => ({
        pieceIndex:piece,
        order:piece,
        reg,
        abiClass,
        bits:Math.min(64, Math.max(1, retBytes * 8 - piece * 64)),
        bytes:Math.min(8, Math.max(1, retBytes - piece * 8)),
        byteOffset:piece * 8,
      })),
      ...(throwsError ? { swiftThrows:true, swiftErrorReg:'x21' } : {}),
    };
  }
  if (baseReturn && throwsError) {
    return { ...baseReturn, swiftThrows:true, swiftErrorReg:'x21' };
  }
  return baseReturn;
}

function classifyDarwinSwiftArm64CallReturn(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const base = classifyDarwinArm64CallReturn(insn, opts);
  return classifySwiftMultiRegReturn(proto, opts, base);
}

function classifyDarwinSwiftArm64FunctionReturn(opts = {}) {
  const proto = opts?.functionPrototype || opts?.prototype || null;
  // #10047: `Complex` can name a Swift tuple. Use Swift's explicit aggregate
  // evidence to disambiguate the name without supplying C member layout.
  // See tests/abi/arm64-abi-wasm-js-conformance.test.mjs.
  const swiftAggregateEvidence = !proto && swiftReturnAggregateEvidence(opts);
  const base = classifyDarwinArm64FunctionReturn(opts, swiftAggregateEvidence);
  return classifySwiftMultiRegReturn(proto, opts, base);
}

const DARWIN_SWIFT_CALLER_SAVED = Object.freeze([...DARWIN_CALLER_SAVED, 'x21']);
const DARWIN_SWIFT_CALLEE_SAVED = Object.freeze(DARWIN_CALLEE_SAVED.filter((reg) => reg !== 'x21'));

export const DARWIN_SWIFT_ARM64_ABI = new ABIPlugin({
  id:'darwin-swift-arm64',
  semanticVersion:'2',
  semanticIdentity:'darwin-swift-arm64@2',
  architectureId:'arm64',
  platformPredicate:({ platform }) => DARWIN_PLATFORMS.has(String(platform || '').toLowerCase()),
  callingConventions:()=>SWIFT_CALLING_CONVENTIONS,
  classifyArguments:classifyDarwinSwiftArm64Arguments,
  classifyCallReturn:classifyDarwinSwiftArm64CallReturn,
  classifyFunctionReturn:classifyDarwinSwiftArm64FunctionReturn,
  classifyEntryRegister:(reg) => {
    const text = String(reg || '').trim().toLowerCase();
    if (text === 'x20') return { kind:'argument', reg:'x20', index:16, abiClass:'swift-self', swiftRole:'swiftself', pointer:true };
    if (text === 'x21') return { kind:'argument', reg:'x21', index:17, abiClass:'swift-error', swiftRole:'swifterror', pointer:true };
    if (text === 'x22') return { kind:'argument', reg:'x22', index:18, abiClass:'swift-async', swiftRole:'swiftasync', pointer:true };
    return DARWIN_ARM64_ABI.classifyEntryRegister(text);
  },
  callerSaved:()=>DARWIN_SWIFT_CALLER_SAVED,
  calleeSaved:()=>DARWIN_SWIFT_CALLEE_SAVED,
  stackRules:()=>Object.freeze({
    ...DARWIN_ARM64_ABI.stackRules(),
    callingConvention:'swiftcall',
    swiftSelfRegister:'x20',
    swiftErrorRegister:'x21',
    swiftAsyncRegister:'x22',
    directReturnMaxRegisters:4,
  }),
  redZone:()=>128,
  unwindRules:()=>Object.freeze({ framePointer:'x29', linkRegister:'x30', redZoneBytes:128 }),
  defaultUnknownCallEffects:()=>Object.freeze({
    registerClobbers:DARWIN_SWIFT_CALLER_SAVED,
    memoryEffects:'unknown',
    mayThrow:true,
    stackArguments:'unknown',
    stackArgsMayContainPointers:true,
    reservedRegisters:Object.freeze(['x18']),
    swiftSelfRegister:'x20',
    swiftErrorRegister:'x21',
    swiftAsyncRegister:'x22',
  }),
});
