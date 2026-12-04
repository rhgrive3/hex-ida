import { createOriginSet } from '../../core/identity/origin.js';
import { createVMOperationId } from '../shared/identity.js';
import { createVMEffectBudgetTracker, createVMEffectBundle, createVMEffectFunction } from '../shared/vm-effects.js';
import { cilStackValueWidth } from './stack-width.js';
import {
  createCilCallSignatureResolver,
  createCilCallStackEffect,
  createCilLocalTypeResolver,
  createCilMethodSignatureResolver,
} from './call-signatures.js';
import { liftCilMethod as liftCilMethodCore } from './lifter-core.js';
import { isCilManagedFamilyInstruction, liftCilManagedFamilyInstruction } from './managed-family-overlay.js';

const CALL_MNEMONICS = new Set(['call', 'callvirt', 'newobj']);
const CIL_IMAGE_CACHE_OWNER = Symbol.for('hex.cil.imageCacheOwner');
const NATIVE_WIDTH_STACK_TYPES = new Set(['object-ref', 'native-int', 'managed-pointer']);

function attachNativeWidth(value, nativePointerBits) {
  if (nativePointerBits == null || !value || typeof value !== 'object') return value;
  if (value.bits != null || !NATIVE_WIDTH_STACK_TYPES.has(value.stackType)) return value;
  return Object.freeze({ ...value, bits: nativePointerBits });
}

function attachBundleNativeWidth(bundle, nativePointerBits) {
  if (nativePointerBits == null) return bundle;
  return {
    ...bundle,
    consumedValues:(bundle.consumedValues || []).map((value) => attachNativeWidth(value, nativePointerBits)),
    producedValues:(bundle.producedValues || []).map((value) => attachNativeWidth(value, nativePointerBits)),
  };
}

function shiftControlEffect(effect, baseOffset) {
  const shifted = { ...effect };
  for (const key of ['targetOffset','falseTargetOffset','defaultTargetOffset']) if (Number.isSafeInteger(shifted[key])) shifted[key] += baseOffset;
  if (Array.isArray(shifted.targetOffsets)) shifted.targetOffsets = shifted.targetOffsets.map((value) => Number.isSafeInteger(value) ? value + baseOffset : value);
  return shifted;
}

function shiftBundle(bundle, baseOffset) {
  if (baseOffset === 0) return bundle;
  const metadata = Object.fromEntries(Object.entries(bundle.metadata || {}).map(([key, value]) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [key, value];
    return [key, {
      ...value,
      ...(Number.isSafeInteger(value.bytecodeOffset) ? { bytecodeOffset:value.bytecodeOffset + baseOffset } : {}),
      ...(value.provenance && typeof value.provenance === 'object' ? {
        provenance:{
          ...value.provenance,
          ...(Number.isSafeInteger(value.provenance.start) ? { start:value.provenance.start + baseOffset } : {}),
          ...(Number.isSafeInteger(value.provenance.end) ? { end:value.provenance.end + baseOffset } : {}),
        },
      } : {}),
    }];
  }));
  const unknownEffects = (bundle.unknownEffects || []).map((effect) => (
    effect && typeof effect === 'object' && Number.isSafeInteger(effect.bytecodeOffset)
      ? { ...effect, bytecodeOffset: effect.bytecodeOffset + baseOffset }
      : effect
  ));
  return { ...bundle, bytecodeOffset:bundle.bytecodeOffset + baseOffset, controlEffects:(bundle.controlEffects || []).map((effect) => shiftControlEffect(effect, baseOffset)), unknownEffects, metadata };
}

function canonicalizeBundleIds(methodId, bundles, options) {
  return bundles.map((bundle, index) => {
    const operationId = createVMOperationId(methodId, bundle.bytecodeOffset, index + 1);
    const origin = createOriginSet({ operationIds:[operationId], byteRanges:bundle.origin?.byteRanges || [] });
    return createVMEffectBundle({ ...bundle, operationId, origin }, options);
  });
}

const MANAGED_FLOAT_PRIMITIVE_BITS = Object.freeze({ r4:32, r8:64 });
function managedFloatWidth(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.stackType === 'float') return MANAGED_FLOAT_PRIMITIVE_BITS[value.primitive] ?? null;
  if (value.type?.kind === 'float' && Number.isSafeInteger(value.type.widthBits)) return value.type.widthBits;
  return null;
}
function managedValueIsIntegral(value) {
  if (cilStackValueWidth(value) == null) return false;
  if (value.isNull === true || value.stringToken != null || value.stringRef != null) return false;
  if (value.pointee != null || value.typeToken != null || value.valueType != null || value.referenceKind != null) return false;
  if (value.floating === true || value.type?.kind === 'float') return false;
  if (value.stackType != null) return value.stackType === 'int32' || value.stackType === 'int64';
  return value.constant != null && (typeof value.constant === 'bigint' || Number.isSafeInteger(Number(value.constant)));
}
function advanceStackRunForBundle(run, bundle, nativePointerBits) {
  const consumed = bundle?.consumedValues || [];
  const produced = bundle?.producedValues || [];
  const hasCall = (bundle?.callEffects || []).length > 0;
  const hasControl = (bundle?.controlEffects || []).length > 0;
  if (hasCall || hasControl || consumed.length > run.pushWidthRun.length) {
    return { pushWidthRun: [], pushIntegerRun: [], pushFloatRun: [] };
  }
  const pushWidthRun = run.pushWidthRun.slice(0, run.pushWidthRun.length - consumed.length);
  const pushIntegerRun = run.pushIntegerRun.slice(0, run.pushIntegerRun.length - consumed.length);
  const pushFloatRun = run.pushFloatRun.slice(0, run.pushFloatRun.length - consumed.length);
  for (const raw of produced) {
    const value = attachNativeWidth(raw, nativePointerBits);
    pushWidthRun.push(cilStackValueWidth(value));
    pushIntegerRun.push(managedValueIsIntegral(value));
    pushFloatRun.push(managedFloatWidth(value));
  }
  return { pushWidthRun, pushIntegerRun, pushFloatRun };
}

function liftCilMethodWithManagedFamily(bodyIndex, cilImage, options, methodAuthority, nativePointerBits) {
  const originalBody = cilImage?.methodBodies?.[bodyIndex];
  if (!originalBody) return liftCilMethodCore(bodyIndex, cilImage, options, methodAuthority);
  const bytecode = originalBody.bytecode;
  const codeBase = originalBody.codeOffset ?? originalBody.headerOffset;
  const sharedBudget = createVMEffectBudgetTracker(options);
  let stackRun = { pushWidthRun: [], pushIntegerRun: [], pushFloatRun: [] };
  let baseOffset = 0;
  const merged = [];
  let template = null;
  while (baseOffset < bytecode.length) {
    sharedBudget.checkpoint();
    const segmentExceptionClauses = baseOffset === 0
      ? originalBody.exceptionClauses
      : (originalBody.exceptionClauses || [])
        .filter((cl) => Number.isSafeInteger(cl.handlerOffset) && cl.handlerOffset >= baseOffset)
        .map((cl) => ({
          ...cl,
          tryOffset: Math.max(0, (cl.tryOffset ?? 0) - baseOffset),
          handlerOffset: cl.handlerOffset - baseOffset,
          ...(cl.kind === 'filter' ? {
            classTokenOrFilter: Number.isSafeInteger(cl.classTokenOrFilter) && cl.classTokenOrFilter >= baseOffset
              ? cl.classTokenOrFilter - baseOffset
              : undefined,
          } : {}),
        }));
    const segmentBody = baseOffset === 0 ? originalBody : {
      ...originalBody,
      bytecode:bytecode.subarray(baseOffset),
      codeOffset:codeBase + baseOffset,
      headerOffset:(originalBody.headerOffset ?? codeBase) + baseOffset,
      exceptionClauses:segmentExceptionClauses,
    };
    const bodies = cilImage.methodBodies.slice();
    bodies[bodyIndex] = segmentBody;
    const segmentImage = baseOffset === 0
      ? cilImage
      : Object.assign({ ...cilImage, methodBodies:bodies }, { [CIL_IMAGE_CACHE_OWNER]: cilImage[CIL_IMAGE_CACHE_OWNER] ?? cilImage });
    const segmentState = {
      budget: sharedBudget,
      pushWidthRun: stackRun.pushWidthRun,
      pushIntegerRun: stackRun.pushIntegerRun,
      pushFloatRun: stackRun.pushFloatRun,
    };
    const segment = liftCilMethodCore(bodyIndex, segmentImage, options, methodAuthority, segmentState);
    template ||= segment;
    const shifted = segment.bundles.map((bundle) => shiftBundle(bundle, baseOffset));
    const last = shifted.at(-1);
    const prefixKeys = ['readonly', 'volatile', 'unaligned', 'constrained', 'tail'];
    const globalUnsupportedOffset = last?.bytecodeOffset;
    let innerUnsupportedOffset = globalUnsupportedOffset;
    if (last?.metadata) {
      for (const key of prefixKeys) {
        const end = last.metadata[key]?.provenance?.end;
        if (Number.isSafeInteger(end) && (innerUnsupportedOffset == null || end > innerUnsupportedOffset)) {
          innerUnsupportedOffset = end;
        }
      }
    }
    if (last && isCilManagedFamilyInstruction(bytecode, innerUnsupportedOffset)) {
      merged.push(...shifted.slice(0, -1));
      const operationId = createVMOperationId(segment.methodId, globalUnsupportedOffset, merged.length + 1);
      const lifted = liftCilManagedFamilyInstruction({
        bytecode, offset:innerUnsupportedOffset, codeBase, cilImage, methodId:segment.methodId,
        operationId, nativePointerBits, profileId:cilImage.vmSpecEdition, options,
      });
      let liftedBundle = lifted.bundle;
      const prefixMetadata = {};
      for (const key of prefixKeys) {
        if (last.metadata && last.metadata[key] != null) prefixMetadata[key] = last.metadata[key];
      }
      const prefixUnknowns = (last.unknownEffects || []).filter((effect) =>
        typeof effect?.reason === 'string' && effect.reason.startsWith('cil-prefix-modifier-unmodeled:'));
      if (Object.keys(prefixMetadata).length > 0 || prefixUnknowns.length > 0) {
        const lastRange = last.origin?.byteRanges?.[0];
        const liftedRange = liftedBundle.origin?.byteRanges?.[0];
        const mergedRanges = lastRange && liftedRange
          ? [{ start: Math.min(lastRange.start, liftedRange.start), end: Math.max(lastRange.end, liftedRange.end) }]
          : (liftedBundle.origin?.byteRanges || last.origin?.byteRanges || []);
        const volatileModifier = prefixMetadata.volatile;
        const readonlyModifier = prefixMetadata.readonly;
        const unalignedModifier = prefixMetadata.unaligned;
        const constrainedModifier = prefixMetadata.constrained;
        const tailModifier = prefixMetadata.tail;
        const memoryEffects = (volatileModifier || readonlyModifier || unalignedModifier)
          ? (liftedBundle.memoryEffects || []).map((effect, index) => index !== 0 ? effect : ({
            ...effect,
            ...(volatileModifier ? { volatile: true } : {}),
            ...(readonlyModifier ? { readonly: true } : {}),
            ...(unalignedModifier ? { alignment: unalignedModifier.alignment } : {}),
          }))
          : liftedBundle.memoryEffects;
        const callEffects = (constrainedModifier || tailModifier)
          ? (liftedBundle.callEffects || []).map((effect, index) => index !== 0 ? effect : ({
            ...effect,
            ...(tailModifier ? { tailCall: true } : {}),
            ...(constrainedModifier ? { constrainedTypeToken: constrainedModifier.typeToken } : {}),
          }))
          : liftedBundle.callEffects;
        liftedBundle = {
          ...liftedBundle,
          bytecodeOffset: globalUnsupportedOffset,
          metadata: { ...liftedBundle.metadata, ...prefixMetadata },
          origin: createOriginSet({ operationIds: [operationId], byteRanges: mergedRanges }),
          memoryEffects,
          callEffects,
          unknownEffects: [...(liftedBundle.unknownEffects || []), ...prefixUnknowns],
          completeness: liftedBundle.completeness === 'unknown' ? 'unknown' : 'partial',
        };
      }
      sharedBudget.chargeValues((liftedBundle.consumedValues?.length || 0) + (liftedBundle.producedValues?.length || 0));
      const preRun = segmentState.preUnsupportedStackRun || { pushWidthRun: [], pushIntegerRun: [], pushFloatRun: [] };
      stackRun = advanceStackRunForBundle(preRun, liftedBundle, nativePointerBits);
      merged.push(liftedBundle);
      baseOffset = lifted.end;
      continue;
    }
    merged.push(...shifted);
    break;
  }
  if (!template) return liftCilMethodCore(bodyIndex, cilImage, options, methodAuthority);
  const bundles = canonicalizeBundleIds(template.methodId, merged, options);
  const { bundles:_bundles, aggregateCompleteness:_aggregateCompleteness, ...rest } = template;
  return createVMEffectFunction({ ...rest, bundles }, options);
}

function enrichCallBundle(bundle, resolveSignature, nativePointerBits = null) {
  if (!CALL_MNEMONICS.has(bundle?.mnemonic)) return bundle;
  const kind = bundle.mnemonic;
  const primaryCall = bundle.callEffects?.[0] ?? null;
  const stackEffect = createCilCallStackEffect(kind, resolveSignature(primaryCall?.token));
  const callEffects = (bundle.callEffects || []).map((effect, index) => index !== 0 ? effect : ({
    ...effect,
    signatureResolved:stackEffect.complete,
    ...(stackEffect.complete ? {
      signatureProvenance:stackEffect.provenance,
      parameterCount:stackEffect.parameterCount,
      hasThis:stackEffect.hasThis,
      returnsValue:stackEffect.returnsValue,
      callTargetResolved:stackEffect.callTargetResolved,
      ...(stackEffect.callTargetResolved ? {} : { callTargetReason:stackEffect.callTargetReason }),
    } : { signatureReason:stackEffect.reason }),
  }));
  const producedValues = stackEffect.producedValues.map((value) => attachNativeWidth(value, nativePointerBits));
  if (stackEffect.complete) {
    const targetUnresolved = stackEffect.callTargetResolved === false;
    return {
      ...bundle,
      consumedValues:stackEffect.consumedValues,
      producedValues,
      callEffects,
      ...(targetUnresolved ? {
        completeness:bundle.completeness === 'unknown' ? 'unknown' : 'partial',
        unknownEffects:[...(bundle.unknownEffects || []), { category:'calls', reason:stackEffect.callTargetReason || 'cil-call-target-owner-external' }],
      } : {}),
    };
  }
  return {
    ...bundle,
    consumedValues:stackEffect.consumedValues,
    producedValues,
    callEffects,
    completeness:bundle.completeness === 'unknown' ? 'unknown' : 'partial',
    unknownEffects:[...(bundle.unknownEffects || []), { category:'stack', reason:stackEffect.reason }],
  };
}

export function liftCilMethod(bodyIndex, cilImage, options = {}, methodAuthority = null) {
  const methodBody = cilImage?.methodBodies?.[bodyIndex];
  const authority = methodAuthority != null && methodAuthority.bodyOffset === methodBody?.headerOffset
    ? methodAuthority
    : createCilMethodSignatureResolver(cilImage)(methodBody);
  const nativePointerBits = cilImage?.requires32Bit === true ? 32
    : cilImage?.requires64Bit === true ? 64
      : null;
  const lifted = liftCilMethodWithManagedFamily(bodyIndex, cilImage, options, authority, nativePointerBits);
  const hasCalls = lifted.bundles.some((bundle) => CALL_MNEMONICS.has(bundle.mnemonic));
  if (!hasCalls && nativePointerBits == null) return lifted;
  const resolveSignature = hasCalls ? createCilCallSignatureResolver(cilImage) : null;
  const bundles = lifted.bundles.map((bundle) => attachBundleNativeWidth(
    hasCalls ? enrichCallBundle(bundle, resolveSignature, nativePointerBits) : bundle,
    nativePointerBits,
  ));
  const { bundles:_bundles, aggregateCompleteness:_aggregateCompleteness, ...functionInput } = lifted;
  const metadata = nativePointerBits != null
    ? { ...(functionInput.metadata || {}), nativePointerBits }
    : functionInput.metadata;
  return createVMEffectFunction({ ...functionInput, metadata, bundles }, options);
}
