/*
 * Canonical aggregate layout evidence shared by ABI profiles.
 *
 * A declared bit width is a type-width hint, not a physical layout proof. An
 * aggregate can be padded, reordered, or otherwise placed differently by the
 * selected ABI. Exact classification therefore requires an explicit ordered
 * member layout (or an equivalent layout descriptor) with byte spans that
 * cover the complete object. This module validates only that evidence; it
 * does not select registers or implement any ABI's placement rules.
 */

function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

function positiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeEnd(offset, bytes) {
  const end = offset + bytes;
  return Number.isSafeInteger(end) && end > offset ? end : null;
}

const AMBIGUOUS = Symbol('ambiguous-aggregate-layout-field');

function descriptorPresent(parameter, layout, aliases) {
  return [parameter, layout].some((owner) => record(owner)
    && aliases.some((alias) => Object.hasOwn(owner, alias)));
}

function descriptorPresentMany(parameter, layouts, aliases) {
  return [parameter, ...layouts].some((owner) => record(owner)
    && aliases.some((alias) => Object.hasOwn(owner, alias)));
}

function aggregateNestedLayouts(parameter) {
  if (!record(parameter)) return [];
  const owners = [];
  const add = (owner) => {
    if (!record(owner) || owners.includes(owner)) return;
    owners.push(owner);
    // A returnAggregate/layout wrapper may itself carry a nested layout. Keep
    // every spelling in the same comparison set so one alias cannot hide a
    // contradictory physical descriptor.
    if (record(owner.layout)) add(owner.layout);
  };
  if (record(parameter.layout)) add(parameter.layout);
  if (record(parameter.returnAggregate)) add(parameter.returnAggregate);
  return owners;
}

/**
 * Whether an aggregate carries an explicit physical layout descriptor.  This
 * is intentionally separate from `canonicalAggregateLayout`: a null result
 * can mean either "no layout was supplied" (for example a SysV eightbyte
 * class proof) or "a supplied layout is malformed".  Profile classifiers use
 * this bit to reject the latter without rejecting their legacy class proofs.
 */
export function aggregateLayoutDescriptorPresent(parameter) {
  if (!record(parameter)) return false;
  // An explicitly supplied non-record/null layout is malformed evidence, not
  // an omitted optional field.  Keep this distinguishable from a legacy
  // aggregate that proves placement through ABI-specific class metadata.
  if (Object.hasOwn(parameter, 'layout')) return true;
  if (Object.hasOwn(parameter, 'returnAggregate')) {
    // `returnAggregate: true/false` is the legacy result-kind marker, not a
    // physical descriptor. Only a record contributes layout evidence; null
    // and booleans must not manufacture a malformed descriptor, while any
    // other explicit value remains malformed and is rejected below.
    if (!record(parameter.returnAggregate)) {
      return parameter.returnAggregate != null
        && typeof parameter.returnAggregate !== 'boolean';
    }
    return true;
  }
  const nestedLayouts = aggregateNestedLayouts(parameter);
  const hasPhysicalField = (owner) => {
    if (!record(owner)) return false;
    if (['padding', 'paddings', 'paddingBytes'].some((alias) => Object.hasOwn(owner, alias))) return true;
    // Numeric members/elements/count values are legacy logical HFA/HVA
    // metadata. They do not establish a physical layout by themselves; an
    // array/object descriptor does, and must survive canonical validation.
    return ['members', 'fields', 'elements'].some((alias) => {
      if (!Object.hasOwn(owner, alias)) return false;
      const value = owner[alias];
      return Array.isArray(value) || record(value);
    });
  };
  return [parameter, ...nestedLayouts].some(hasPhysicalField);
}

function enumerableDataDescriptors(value) {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors).filter((key) => typeof key === 'string' && descriptors[key].enumerable);
  const hiddenKeys = Reflect.ownKeys(descriptors).filter((key) => typeof key !== 'string'
    || !descriptors[key].enumerable
    || (Object.hasOwn(descriptors[key], 'get') || Object.hasOwn(descriptors[key], 'set')));
  if (hiddenKeys.length > 0) return null;
  if (keys.some((key) => !Object.hasOwn(descriptors[key], 'value'))) return null;
  return { descriptors, keys:keys.sort() };
}

function enumerableArrayDataDescriptors(value) {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const lengthDescriptor = descriptors.length;
  if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value')
    || !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0) return null;
  const keys = Reflect.ownKeys(descriptors).filter((key) => typeof key === 'string' && descriptors[key].enumerable);
  const hiddenKeys = Reflect.ownKeys(descriptors).filter((key) => key !== 'length'
    && (typeof key !== 'string'
      || !descriptors[key].enumerable
      || Object.hasOwn(descriptors[key], 'get')
      || Object.hasOwn(descriptors[key], 'set')));
  if (hiddenKeys.length > 0) return null;
  if (keys.length !== lengthDescriptor.value) return null;
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    if (keys[index] !== key || !Object.hasOwn(descriptors[key], 'value')) return null;
  }
  return { descriptors, length:lengthDescriptor.value };
}

function sameDescriptorValue(left, right, activeLeft = new WeakSet(), activeRight = new WeakSet()) {
  if (Object.is(left, right) && (left == null || typeof left !== 'object')) return true;
  if (left == null || right == null || typeof left !== typeof right) return false;
  if (typeof left !== 'object') return false;
  let leftArray;
  let rightArray;
  try {
    leftArray = Array.isArray(left);
    rightArray = Array.isArray(right);
  } catch {
    return false;
  }
  if (leftArray !== rightArray) return false;
  if (activeLeft.has(left) || activeRight.has(right)) return false;
  activeLeft.add(left);
  activeRight.add(right);
  try {
    if (leftArray) {
      const leftData = enumerableArrayDataDescriptors(left);
      const rightData = enumerableArrayDataDescriptors(right);
      if (!leftData || !rightData || leftData.length !== rightData.length) return false;
      for (let index = 0; index < leftData.length; index += 1) {
        const key = String(index);
        if (!sameDescriptorValue(
          leftData.descriptors[key].value,
          rightData.descriptors[key].value,
          activeLeft,
          activeRight,
        )) return false;
      }
      return true;
    }
    const leftData = enumerableDataDescriptors(left);
    const rightData = enumerableDataDescriptors(right);
    if (!leftData || !rightData || leftData.keys.length !== rightData.keys.length) return false;
    for (let index = 0; index < leftData.keys.length; index += 1) {
      const key = leftData.keys[index];
      if (key !== rightData.keys[index]
        || !sameDescriptorValue(
          leftData.descriptors[key].value,
          rightData.descriptors[key].value,
          activeLeft,
          activeRight,
        )) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    activeLeft.delete(left);
    activeRight.delete(right);
  }
}

/*
 * A nested layout is an alternate spelling of the same canonical descriptor,
 * not a second source of truth.  If both spellings are present they must agree
 * before a classifier is allowed to consume either one.
 */
function descriptorValue(parameter, layout, aliases, extraLayouts = []) {
  const find = (owner) => {
    if (!record(owner)) return { present:false, value:undefined };
    const values = aliases.filter((alias) => Object.hasOwn(owner, alias)).map((alias) => owner[alias]);
    if (!values.length) return { present:false, value:undefined };
    const value = values[0];
    return {
      present:true,
      value:values.slice(1).some((candidate) => !sameDescriptorValue(candidate, value))
        ? AMBIGUOUS : value,
    };
  };
  const values = [parameter, layout, ...extraLayouts].map(find);
  if (values.some(({ value }) => value === AMBIGUOUS)) return AMBIGUOUS;
  const present = values.filter(({ present:hasValue }) => hasValue);
  if (present.length > 1 && present.slice(1).some(({ value }) => !sameDescriptorValue(value, present[0].value))) {
    return AMBIGUOUS;
  }
  if (present.length) return present[0].value;
  return undefined;
}

function memberList(parameter) {
  const nestedLayouts = aggregateNestedLayouts(parameter);
  let selected;
  let selectedPresent = false;
  for (const owner of [parameter, ...nestedLayouts]) {
    if (!record(owner)) continue;
    for (const alias of ['members', 'fields', 'elements']) {
      if (!Object.hasOwn(owner, alias)) continue;
      const value = owner[alias];
      if (!selectedPresent) {
        selected = value;
        selectedPresent = true;
        continue;
      }
      if (sameDescriptorValue(selected, value)) continue;
      // Legacy classifier metadata sometimes carries only a numeric member
      // count beside a nested physical member array.  The count is accepted
      // solely as a consistency check; it never supplies physical fields.
      if (Array.isArray(value) && Number.isSafeInteger(selected)
        && selected >= 0 && selected === value.length) {
        selected = value;
        continue;
      }
      if (Array.isArray(selected) && Number.isSafeInteger(value)
        && value >= 0 && value === selected.length) continue;
      return AMBIGUOUS;
    }
  }
  return Array.isArray(selected) && selected.length > 0 ? selected : null;
}

function memberBits(member) {
  const layout = record(member?.layout) ? member.layout : null;
  const raw = descriptorValue(member, layout, ['bits', 'sizeBits', 'widthBits']);
  return raw === AMBIGUOUS ? null : positiveInteger(raw);
}

function memberBytes(member, bits) {
  const layout = record(member?.layout) ? member.layout : null;
  const declared = descriptorValue(member, layout, ['bytes', 'sizeBytes', 'length']);
  if (declared === AMBIGUOUS) return null;
  if (declared == null && descriptorPresent(member, layout, ['bytes', 'sizeBytes', 'length'])) return null;
  if (declared != null) return positiveInteger(declared);
  return bits == null ? null : Math.ceil(bits / 8);
}

function memberOffset(member) {
  const layout = record(member?.layout) ? member.layout : null;
  const raw = descriptorValue(member, layout, ['byteOffset', 'offsetBytes', 'offset']);
  return raw === AMBIGUOUS ? null : nonNegativeInteger(raw);
}

function paddingList(parameter) {
  const nestedLayouts = aggregateNestedLayouts(parameter);
  const layout = nestedLayouts[0] ?? null;
  const padding = descriptorValue(parameter, layout, ['padding', 'paddings', 'paddingBytes'], nestedLayouts.slice(1));
  if (padding === AMBIGUOUS) return AMBIGUOUS;
  if (Array.isArray(padding)) return padding;
  if (padding === undefined
    && !descriptorPresentMany(parameter, nestedLayouts, ['padding', 'paddings', 'paddingBytes'])) return [];
  if (padding == null) return null;
  // A scalar/object/string padding descriptor has no proven physical list.
  // Preserve the malformed state instead of normalizing it to []: when members
  // already cover the object, [] would incorrectly establish exact evidence.
  return null;
}

function paddingSpan(entry) {
  if (!record(entry)) return null;
  if (Object.hasOwn(entry, 'layout') && !record(entry.layout)) return null;
  const layout = record(entry.layout) ? entry.layout : null;
  const rawBytes = descriptorValue(entry, layout, ['bytes', 'sizeBytes', 'length']);
  if (rawBytes === AMBIGUOUS) return null;
  const bytes = positiveInteger(rawBytes);
  if (bytes == null) return null;
  const rawOffset = descriptorValue(entry, layout, ['byteOffset', 'offsetBytes', 'offset']);
  if (rawOffset === AMBIGUOUS) return null;
  const offset = rawOffset == null ? null : nonNegativeInteger(rawOffset);
  const end = offset == null ? null : safeEnd(offset, bytes);
  return Object.freeze({ offset, bytes, end });
}

function explicitTotalBytes(parameter, bits) {
  const nestedLayouts = aggregateNestedLayouts(parameter);
  const layout = nestedLayouts[0] ?? null;
  const declared = descriptorValue(parameter, layout, ['bytes', 'sizeBytes'], nestedLayouts.slice(1));
  if (declared === AMBIGUOUS) return null;
  if (declared == null && descriptorPresentMany(parameter, nestedLayouts, ['bytes', 'sizeBytes'])) return null;
  if (declared != null) return positiveInteger(declared);
  return bits == null ? null : Math.ceil(bits / 8);
}

/**
 * Return normalized aggregate layout evidence, or null when no complete
 * physical member layout is proven.
 */
function canonicalAggregateLayoutWithAlign(parameter, depth = 0, allowLegacyHomogeneousPlacementAlignment = false) {
  if (depth > 16) return null;
  if (!record(parameter)) return null;
  if (Object.hasOwn(parameter, 'layout') && !record(parameter.layout)) return null;
  if (Object.hasOwn(parameter, 'returnAggregate')
    && parameter.returnAggregate != null
    && typeof parameter.returnAggregate !== 'boolean'
    && !record(parameter.returnAggregate)) return null;
  const members = memberList(parameter);
  if (members === AMBIGUOUS || !members) return null;
  const nestedLayouts = aggregateNestedLayouts(parameter);
  const layout = nestedLayouts[0] ?? null;
  const rawBits = descriptorValue(parameter, layout, ['bits', 'sizeBits', 'returnBits'], nestedLayouts.slice(1));
  if (rawBits === AMBIGUOUS) return null;
  const bits = positiveInteger(rawBits);
  if (bits == null) return null;
  const totalBytes = explicitTotalBytes(parameter, bits);
  if (totalBytes == null || Math.ceil(bits / 8) > totalBytes) return null;

  // Extract valid power-of-two parent alignment (direct precedence over nested)
  // solely to reject impossible layouts where parentAlign < childMaxAlign, without
  // breaking callers that fall back on zero/malformed/aliased top-level alignment.
  let paramAlignNum = null;
  const directAlign = descriptorValue(parameter, null, ['alignment', 'align', 'alignmentBytes']);
  const candidateAlign = directAlign != null && directAlign !== AMBIGUOUS
    ? directAlign
    : descriptorValue(null, layout, ['alignment', 'align', 'alignmentBytes'], nestedLayouts.slice(1));
  if (candidateAlign != null && candidateAlign !== AMBIGUOUS) {
    const parsedAlign = positiveInteger(candidateAlign);
    if (parsedAlign != null) {
      const exactParamAlign = BigInt(parsedAlign);
      if ((exactParamAlign & (exactParamAlign - 1n)) === 0n) {
        paramAlignNum = parsedAlign;
      }
    }
  }

  // A nested C union occupies one physical span. Its alternatives overlap
  // by definition; do not apply struct field-overlap rules to them. Keep
  // the complete member tree for type-evidence checks by ABI consumers.
  const unionType = typeof parameter.type === 'string' &&
    /^(?:(?:const|volatile|restrict|__restrict|__restrict__)\s+)*union(?:\s|$)/i.test(parameter.type.trim()) &&
    !parameter.type.includes('*');
  const nestedUnion = depth > 0 && unionType;
  const unionVariants = [];
  let unionExtent = 0;
  const normalizedMembers = [];
  // Flattened canonical leaves with absolute offsets (#9993): a nested HFA/HVA
  // allocates by its homogeneous leaf count, not by immediate member count.
  // Leaves are the normalized members produced by the same recursive
  // canonical validation above (subRes), never a parallel re-walk, so every
  // ABI consuming this layout sees one physical truth.
  const leafMembers = [];
  const spans = [];
  let memberBitsTotal = 0;
  let maxMemberAlignment = 0;
  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    if (!record(member)) return null;
    if (Object.hasOwn(member, 'layout') && !record(member.layout)) return null;
    const bitsForMember = memberBits(member);
    const bytes = memberBytes(member, bitsForMember);
    const byteOffset = memberOffset(member);
    if (bitsForMember == null || bytes == null || byteOffset == null
      || Math.ceil(bitsForMember / 8) > bytes) return null;
    const end = safeEnd(byteOffset, bytes);
    if (end == null || end > totalBytes) return null;
    if (nestedUnion ? byteOffset !== 0 : spans.some(([start, finish]) => byteOffset < finish && start < end)) return null;
    // The member list is canonical order. Do not silently sort it and thereby
    // launder an adapter that emitted the wrong order.
    if (index > 0 && byteOffset < normalizedMembers[index - 1].byteOffset) return null;
    const memberLayout = record(member.layout) ? member.layout : null;
    const alignment = descriptorValue(member, memberLayout, ['alignment', 'align', 'alignmentBytes']);
    if (alignment === AMBIGUOUS) return null;
    if (alignment == null && descriptorPresent(member, memberLayout, ['alignment', 'align', 'alignmentBytes'])) return null;
    const alignmentNumber = alignment == null ? null : positiveInteger(alignment);
    if (alignment != null) {
      if (alignmentNumber == null || byteOffset % alignmentNumber !== 0) return null;
      const exactAlignment = BigInt(alignmentNumber);
      if ((exactAlignment & (exactAlignment - 1n)) !== 0n) return null;
    }
    const subMembers = memberList(member);
    if (subMembers === AMBIGUOUS) return null;
    let effectiveMemberAlign = alignmentNumber ?? 0;
    let memberLeafMembers = null;
    if (subMembers != null) {
      const subRes = canonicalAggregateLayoutWithAlign({ ...member, bits: bitsForMember, bytes }, depth + 1);
      if (!subRes) return null;
      if (alignmentNumber != null && subRes.maxMemberAlignment > alignmentNumber) return null;
      if (subRes.maxMemberAlignment > effectiveMemberAlign) {
        effectiveMemberAlign = subRes.maxMemberAlignment;
      }
      memberLeafMembers = subRes.layout.leafMembers.map((leaf) =>
        Object.freeze({ ...leaf, byteOffset: byteOffset + leaf.byteOffset }));
    }
    if (effectiveMemberAlign > 0 && byteOffset % effectiveMemberAlign !== 0) return null;
    if (effectiveMemberAlign > maxMemberAlignment) {
      maxMemberAlignment = effectiveMemberAlign;
    }
    const normalizedMember = Object.freeze({ ...member, bits:bitsForMember, bytes, byteOffset });
    normalizedMembers.push(normalizedMember);
    const variantLeaves = memberLeafMembers ?? [normalizedMember];
    leafMembers.push(...variantLeaves);
    if (nestedUnion) {
      unionVariants.push({leaves:variantLeaves, bytes});
      unionExtent = Math.max(unionExtent, end);
      memberBitsTotal = Math.max(memberBitsTotal, bitsForMember);
    } else {
      spans.push([byteOffset, end]);
      memberBitsTotal += bitsForMember;
    }
    if (!Number.isSafeInteger(memberBitsTotal)) return null;
  }

  if (nestedUnion) {
    spans.push([0, unionExtent]);
    // For homogeneous classification, a union contributes the maximum
    // number of identical base lanes, not the sum across alternatives.
    // If shapes differ, retain overlapping leaves so the homogeneous
    // classifier cannot accidentally publish a register allocation.
    const largest = unionVariants.reduce((best, variant) =>
      variant.leaves.length > best.leaves.length ? variant : best);
    const first = largest.leaves[0];
    const sameShape = !!first && unionVariants.every(({leaves, bytes}) =>
      leaves.length > 0 && leaves.length * first.bytes === bytes &&
      leaves.every((leaf, i) => leaf.bits === first.bits &&
        leaf.bytes === first.bytes && leaf.byteOffset === i * first.bytes));
    if (sameShape && largest.bytes === totalBytes) {
      leafMembers.length = 0;
      leafMembers.push(...largest.leaves);
    }
  }

  const rawPaddings = paddingList(parameter);
  if (rawPaddings === AMBIGUOUS || !Array.isArray(rawPaddings)) return null;
  const paddings = rawPaddings.map(paddingSpan);
  // Every padding span must carry an exact physical offset. Accepting one
  // unlocated trailing span (or ignoring duplicate unknown spans) makes two
  // contradictory layouts serialize to the same "exact" aggregate.
  if (paddings.some((padding) => !padding || padding.offset == null || padding.end == null)) return null;
  const covered = [...spans.map(([offset, end]) => ({ offset, end, kind:'member' })),
    ...paddings.map(({ offset, end }) => ({ offset, end, kind:'padding' }))]
    .sort((left, right) => left.offset - right.offset || left.end - right.end);
  let cursor = 0;
  for (const span of covered) {
    if (span.offset !== cursor || span.end <= span.offset) return null;
    cursor = span.end;
  }
  if (cursor !== totalBytes) return null;
  if (memberBitsTotal > bits) return null;
  // Member alignment describes the effective field alignment, including packing.
  // A C object's storage size must be a multiple of its effective alignment.
  // AAPCS64's legacy homogeneous argument placement accepts a separate
  // stack-alignment hint (#2111); it is not ordinary C object alignment.
  // Only that caller can opt out of the root member-alignment comparison.
  // Nested descriptors always retain their physical alignment constraints.
  const allowRootMemberMismatch = allowLegacyHomogeneousPlacementAlignment && depth === 0 && paramAlignNum != null;
  if (paramAlignNum != null && (totalBytes % paramAlignNum !== 0 ||
      (!allowRootMemberMismatch && maxMemberAlignment > paramAlignNum))) return null;
  if (!allowRootMemberMismatch && maxMemberAlignment > 0 && totalBytes % maxMemberAlignment !== 0) return null;

  const effectiveMaxMemberAlignment = Math.max(maxMemberAlignment, paramAlignNum ?? 0);
  return {
    layout: Object.freeze({
      bits,
      bytes:totalBytes,
      members:Object.freeze(normalizedMembers),
      leafMembers:Object.freeze(leafMembers),
      padding:Object.freeze(paddings),
      maxMemberAlignment:effectiveMaxMemberAlignment,
    }),
    maxMemberAlignment: effectiveMaxMemberAlignment,
  };
}

export function canonicalAggregateLayout(parameter, depth = 0, { allowLegacyHomogeneousPlacementAlignment = false } = {}) {
  const res = canonicalAggregateLayoutWithAlign(parameter, depth, allowLegacyHomogeneousPlacementAlignment);
  return res ? res.layout : null;
}

export function aggregateLayoutIsProven(parameter) {
  return canonicalAggregateLayout(parameter) != null;
}

// #9993: shared nested-member traversal and contradictory-HVA classification.
// These helpers were exact duplicates in aapcs64-core.js and darwin-arm64.js;
// they now live once in aggregate-layout.js so the new traversal and nested
// HVA guard cannot drift between ABIs. Per-ABI scalar/parameter logic (e.g.
// complexLayoutMatches/complexBaseType and longDoubleBits handling) stays in
// each ABI file. Failing inputs and rationale are recorded beside the guards
// below (nested enum/integer/FP-width leaves must be unproven; valid nested
// vector lanes stay register-allocated). See
// tests/abi/issue-9993-complex-type-names.test.mjs for the regressions.
function explicitNonFpMember(member) {
  const names = [member.type,member.abiClass,member.class,member.kind].filter(v=>v!=null).map(v=>String(v).toLowerCase().trim());
  // #9993: an explicit enum member is integral and cannot occupy an HFA lane.
  return names.some(v => /\*|^enum(?: |$)|^(?:u?int(?:8|16|32|64|128)?(?:_t)?|u?long(?: long)?(?: int)?|(?:un)?signed(?: (?:char|short|int|long|long long)(?: int)?)?|short(?: int)?|char|bool|_bool|integer|pointer|ptr|gp|vector|hva|__int128)$/.test(v.replace(/\b(?:const|volatile|restrict)\b/g,' ').trim().replace(/\s+/g,' ')));
}

function explicitFpWidthMismatch(member, longDoubleBits) {
  const raw = member.type;
  if (typeof raw !== 'string') return false;
  const spelling = raw.toLowerCase().replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g, ' ').trim().replace(/\s+/g, ' ');
  let width;
  if (/^(?:_float16|__fp16|float16_t|half|fp16|f16)$/.test(spelling)) width = 16;
  else if (/^(?:float|float_t|float32_t|f32|binary32)$/.test(spelling)) width = 32;
  else if (/^(?:double|double_t|float64_t|f64|binary64)$/.test(spelling)) width = 64;
  else if (spelling === 'long double') width = longDoubleBits;
  else if (/^(?:_float128|__float128|float128_t|f128|binary128)$/.test(spelling)) width = 128;
  return width !== undefined && (member.bits !== width || member.bytes !== width / 8);
}

// #9993 B6eaK (review PRRT_kwDOTzQT387B6eaK): canonicalAggregateLayout
// validates nested spans but returns only top-level members; nested
// descriptors stay raw under members/fields/elements, possibly on a
// layout alias. HFA proof must walk the whole member tree: a nested
// enum/integer leaf is integral and cannot occupy an FP lane even though
// its outer struct member looks homogeneous. Failing input: outer
// members at offsets 0/8, each holding one double leaf at offset 0, the
// second leaf tagged kind:'enum' (or type:'enum Result'/integer, or an
// FP spelling whose width contradicts its bits) must be hfa-unproven,
// not v0/v1. The field `name` is never consulted here: {name:'enum'}
// with a double type is an ordinary FP field (valid control, stays
// v0/v1); only type/abiClass/class/kind evidence on a real member or
// leaf node counts.
function layoutChildMembers(member) {
  // Traverse the same layout aliases as the physical layout validator.
  const owners = [member, ...aggregateNestedLayouts(member)];
  const children = [];
  for (const owner of owners) {
    for (const alias of ['members', 'fields', 'elements']) {
      if (Array.isArray(owner?.[alias])) children.push(...owner[alias]);
    }
  }
  return children;
}

function memberTreeSome(member, predicate, seen = new Set()) {
  if (!record(member) || seen.has(member)) return false;
  seen.add(member);
  if (predicate(member)) return true;
  return layoutChildMembers(member).some((child) => memberTreeSome(child, predicate, seen));
}

function layoutSizedMember(member) {
  // Mirror canonicalAggregateLayout memberBits/memberBytes: width and span
  // may live on the member or its layout alias, and bytes derive from
  // bits. Top-level canonical members are already normalized; nested raw
  // leaves are not, so a {type:'float',bits:32} leaf without bytes must
  // not be misread as a width mismatch.
  const owners = [member];
  if (record(member?.layout)) owners.push(member.layout);
  const pick = (keys) => {
    for (const owner of owners) {
      for (const key of keys) {
        if (Object.hasOwn(owner, key)) return owner[key];
      }
    }
    return undefined;
  };
  const bits = pick(['bits', 'sizeBits', 'widthBits']);
  const bytes = pick(['bytes', 'sizeBytes', 'length'])
    ?? (Number.isSafeInteger(bits) && bits > 0 ? Math.ceil(bits / 8) : undefined);
  return { ...member, bits, bytes };
}

export function memberTreeExplicitNonFp(member) {
  return memberTreeSome(member, (node) => explicitNonFpMember(node));
}

export function memberTreeFpWidthMismatch(member, longDoubleBits) {
  return memberTreeSome(member, (node) => explicitFpWidthMismatch(layoutSizedMember(node), longDoubleBits));
}

// #9993 nested HVA guard: leaf-count flattening newly accepted v0,v1 for
// a nested HVA whose float32x4_t leaf carried kind:'enum' (exact baseline:
// JS v0 partial, native hva-unproven), for kind:'integer', for a
// uint64_t leaf sized 128 bits, and for double scalar leaves under
// hva:true. The HFA predicates above cannot be reused verbatim for HVA:
// kind:'vector'/'hva' is explicitNonFp evidence yet is correct HVA lane
// evidence, while a known FP/integer scalar type or a vector spelling
// whose implied width contradicts its sized bits is a non-vector lane.
// This guard fires only when a top-level member has nested members, so
// flat legacy descriptors keep their prior behavior unchanged. Valid
// nested lanes: vector spellings at their implied width (float32x4_t,
// int32x4_t, ...), unnamed shape-proven 64/128-bit leaves, and vector
// kind evidence. The field `name` is never consulted.
function explicitNonVectorMember(member) {
  const names = [member.type,member.abiClass,member.class,member.kind].filter(v=>v!=null).map(v=>String(v).toLowerCase().trim());
  return names.some(v => /\*|^enum(?: |$)|^(?:u?int(?:8|16|32|64|128)?(?:_t)?|u?long(?: long)?(?: int)?|(?:un)?signed(?: (?:char|short|int|long|long long)(?: int)?)?|short(?: int)?|char|bool|_bool|integer|pointer|ptr|gp|__int128)$/.test(v.replace(/\b(?:const|volatile|restrict)\b/g,' ').trim().replace(/\s+/g,' ')));
}
function normalizedTypeSpelling(raw) {
  return typeof raw === 'string'
    ? raw.toLowerCase().replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ')
    : null;
}
function knownFpScalarSpelling(member) {
  const s = normalizedTypeSpelling(member.type);
  return s !== null && /^(?:_float16|__fp16|float16_t|half|fp16|f16|bfloat16_t|__bf16|float|float_t|float32_t|f32|binary32|_float32|double|double_t|float64_t|f64|binary64|_float64|long double|_float128|__float128|float128_t|f128|binary128)$/.test(s);
}
const SIMD_VECTOR_LANE_WIDTHS = Object.freeze({
  simd_char8:64, simd_uchar8:64, simd_short4:64, simd_ushort4:64, simd_half4:64,
  simd_int2:64, simd_uint2:64, simd_float2:64, simd_long1:64, simd_ulong1:64, simd_double1:64,
  simd_char16:128, simd_uchar16:128, simd_short8:128, simd_ushort8:128, simd_half8:128,
  simd_int4:128, simd_uint4:128, simd_float4:128, simd_long2:128, simd_ulong2:128, simd_double2:128,
});
function knownVectorLaneWidth(member) {
  const s = normalizedTypeSpelling(member.type);
  if (!s) return undefined;
  const counted = /^(?:u?int|float|bfloat|poly)(8|16|32|64)x(1|2|4|8|16)_t$/.exec(s);
  if (counted) return Number(counted[1]) * Number(counted[2]);
  if (/^(?:v|vec|vector)(64|128)$/.test(s)) return Number(s.match(/(\d+)$/)[1]);
  if (s === '__n128' || s === '__simd128_t') return 128;
  if (s === '__simd64_t') return 64;
  return SIMD_VECTOR_LANE_WIDTHS[s];
}
function nestedHvaContradictionNode(node) {
  if (explicitNonVectorMember(node)) return true;
  if (layoutChildMembers(node).length) return false;
  if (knownFpScalarSpelling(node)) return true;
  const vectorWidth = knownVectorLaneWidth(node);
  return vectorWidth !== undefined && layoutSizedMember(node).bits !== vectorWidth;
}
export function nestedMemberTreeSome(member, predicate) {
  return layoutChildMembers(member).length > 0 && memberTreeSome(member, predicate);
}
export function nestedVectorLeafNode(node) {
  return layoutChildMembers(node).length === 0 && knownVectorLaneWidth(node) !== undefined;
}
// ARM64-ABI-R1-002: a complete flat {float a,b,c} supplies an HFA
// without a hint. Equal widths without typed leaves do not establish a bank
// (arm64-abi-wasm-js-conformance.test.mjs).
export function inferNestedUnionHomogeneousKind(layout, longDoubleBits = 128) {
  if (!layout || layout.padding.length || !layout.leafMembers.length || layout.leafMembers.length > 4) return null;
  let hasUnion = false;
  let fp = true, vec = true;
  const seen = new Set();
  function visit(node) {
    if (!record(node) || seen.has(node)) return;
    seen.add(node);
    const children = layoutChildMembers(node);
    if (children.length) {
      if (/^(?:(?:const|volatile|restrict|__restrict|__restrict__)\s+)*union(?:\s|$)/i.test(String(node.type ?? '').trim()) && !String(node.type).includes('*')) hasUnion = true;
      if (explicitNonFpMember(node)) fp = false;
      if (explicitNonVectorMember(node)) vec = false;
      children.forEach(visit);
      return;
    }
    const leaf = layoutSizedMember(node);
    const spelling = normalizedTypeSpelling(leaf.type);
    fp = fp && !!spelling && /^(?:_float16|__fp16|float16_t|half|fp16|f16|float|float_t|float32_t|f32|binary32|double|double_t|float64_t|f64|binary64|long double|_float128|__float128|float128_t|f128|binary128)$/.test(spelling)
      && !explicitFpWidthMismatch(leaf,longDoubleBits) && !explicitNonFpMember(leaf);
    vec = vec && (leaf.bits === 64 || leaf.bits === 128) && knownVectorLaneWidth(leaf) === leaf.bits && !explicitNonVectorMember(leaf);
  }
  layout.members.forEach(visit);
  const first = layout.leafMembers[0];
  const flatFp = fp && layout.members.every(member => layoutChildMembers(member).length === 0);
  if ((!hasUnion && !flatFp) || layout.bits !== first.bits * layout.leafMembers.length ||
      layout.bytes !== first.bytes * layout.leafMembers.length ||
      first.bits !== first.bytes * 8 ||
      !layout.leafMembers.every((m,i)=>m.bits===first.bits && m.bytes===first.bytes && m.byteOffset===i*first.bytes)) return null;
  return fp ? 'hfa' : vec ? 'hva' : null;
}
export function nestedHvaLayoutInvalid(layoutEvidence, hva, elementBits) {
  if (!hva || !layoutEvidence || !Array.isArray(layoutEvidence.members)) return false;
  if (!layoutEvidence.members.some((member) => layoutChildMembers(member).length > 0)) return false;
  if (elementBits !== 64 && elementBits !== 128) return true;
  // A nested aggregate must check direct siblings as well as nested leaves.
  return layoutEvidence.members.some((member) => memberTreeSome(member, nestedHvaContradictionNode));
}

/**
 * AAPCS64 and Darwin ARM64 use physical aggregate size for the
 * by-value/indirect-copy boundary.
 */
export function aggregateRequiresIndirectCopy(aggregateBytes) {
  return positiveInteger(aggregateBytes) != null && aggregateBytes > 16;
}
