import { createManagedValidationReport } from '../shared/validation.js';
import { cilStackValueWidth } from './stack-width.js';

function safeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function stackValue(value) {
  return Object.freeze({ bits: cilStackValueWidth(value) });
}

// #8715: stack cells are immutable (`stackValue` freezes them and merges only
// ever rebuild the vector), so a snapshot must share the cell objects and the
// vector itself instead of re-materializing the whole attacker-shaped stack
// for every switch/branch target.
function cloneStack(stack) {
  return [...stack];
}

// Aggregate verifier-state budget (#8715): retained frame vectors are charged
// once per distinct array (structurally shared switch-target states cost one
// snapshot, not one per target), and every merge allocation is charged as
// work even when it is discarded. Callers may lower the budget, never
// disable it; exhaustion stops the pass before further fan-out is retained.
const DEFAULT_VERIFIER_STATE_CELLS = 4_000_000;

class VerifierStateBudget {
  constructor(configured) {
    this.limit = Number.isSafeInteger(configured) && configured > 0
      ? Math.min(configured, DEFAULT_VERIFIER_STATE_CELLS)
      : DEFAULT_VERIFIER_STATE_CELLS;
    this.used = 0;
    this.exceeded = false;
    this.charged = new WeakSet();
  }

  chargeRetained(arr) {
    if (this.charged.has(arr)) return true;
    if (this.used + arr.length > this.limit) {
      this.exceeded = true;
      return false;
    }
    this.charged.add(arr);
    this.used += arr.length;
    return true;
  }

  chargeWork(length) {
    const amount = Number.isSafeInteger(length) && length > 0 ? length : 0;
    if (this.used + amount > this.limit) {
      this.exceeded = true;
      return false;
    }
    this.used += amount;
    return true;
  }
}

function mergeStacks(existing, incoming) {
  if (existing.length !== incoming.length) return { ok:false, reason:'cil-stack-height-merge-mismatch' };
  const merged = [];
  let imprecise = false;
  for (let i = 0; i < existing.length; i++) {
    const leftCell = existing[i];
    const left = leftCell?.bits ?? null;
    const right = incoming[i]?.bits ?? null;
    if (left != null && right != null && left !== right) return { ok:false, reason:'cil-stack-type-merge-mismatch' };
    const bits = left === right ? left : null;
    if (bits == null && left !== right) imprecise = true;
    merged.push(left === right && leftCell ? leftCell : { bits });
  }
  return { ok:true, stack:merged, imprecise };
}

function handlerEndOffset(region) {
  if (region?.handlerEndOffset != null) {
    return safeInteger(region.handlerEndOffset) ? region.handlerEndOffset : null;
  }
  if (region?.handlerLength != null && safeInteger(region?.handlerOffset) && safeInteger(region.handlerLength)) {
    const end = region.handlerOffset + region.handlerLength;
    return Number.isSafeInteger(end) ? end : null;
  }
  return null;
}

function regionMembership(regions, offset) {
  const membership = [];
  for (const region of regions) {
    const id = region?.id ?? 'unknown-region';
    if (safeInteger(region?.startOffset) && safeInteger(region?.endOffset)
      && offset >= region.startOffset && offset < region.endOffset) {
      membership.push(`${id}:try`);
    }
    const handlerEnd = handlerEndOffset(region);
    if (safeInteger(region?.handlerOffset) && safeInteger(handlerEnd)
      && offset >= region.handlerOffset && offset < handlerEnd) {
      membership.push(`${id}:handler:${region?.handlerKind ?? 'unknown'}`);
    }
    if (region?.handlerKind === 'filter' && safeInteger(region?.filterOffset) && safeInteger(region?.handlerOffset)
      && offset >= region.filterOffset && offset < region.handlerOffset) {
      membership.push(`${id}:filter`);
    }
  }
  return membership.sort();
}

function sameMembership(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function membershipSubset(subset, superset) {
  const allowed = new Set(superset);
  return subset.every((value) => allowed.has(value));
}

function leaveSourceForbidden(regions, offset) {
  for (const region of regions) {
    const handlerEnd = handlerEndOffset(region);
    if (region?.handlerKind === 'filter' && safeInteger(region?.filterOffset) && safeInteger(region?.handlerOffset)
      && offset >= region.filterOffset && offset < region.handlerOffset) {
      return true;
    }
    if ((region?.handlerKind === 'finally' || region?.handlerKind === 'fault')
      && safeInteger(region?.handlerOffset) && safeInteger(handlerEnd)
      && offset >= region.handlerOffset && offset < handlerEnd) {
      return true;
    }
  }
  return false;
}

function rangeInteger(value) {
  if (safeInteger(value)) return value;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : null;
}

function instructionEndOffset(bundle) {
  const offset = bundle?.bytecodeOffset;
  if (!safeInteger(offset)) return null;
  const range = bundle?.origin?.byteRanges?.[0];
  const start = rangeInteger(range?.start);
  const end = rangeInteger(range?.end);
  if (start != null && end != null && end > start) {
    let baseOffset = offset;
    const meta = bundle?.metadata;
    if (meta && typeof meta === 'object') {
      for (const k of ['volatile', 'readonly', 'unaligned', 'constrained', 'tail']) {
        const mo = meta[k]?.bytecodeOffset;
        if (safeInteger(mo) && mo < baseOffset) baseOffset = mo;
      }
    }
    return baseOffset + (end - start);
  }
  return offset + 1;
}

function branchEdges(bundle) {
  const edges = [];
  for (const effect of bundle.controlEffects || []) {
    if (effect?.kind === 'branch' || effect?.kind === 'conditional-branch' || effect?.kind === 'leave') {
      if (safeInteger(effect.targetOffset)) edges.push({ kind:effect.kind, targetOffset:effect.targetOffset });
      if (effect?.kind === 'conditional-branch' && safeInteger(effect.falseTargetOffset)) {
        edges.push({ kind:effect.kind, targetOffset:effect.falseTargetOffset });
      }
    } else if (effect?.kind === 'switch' && Array.isArray(effect.targetOffsets)) {
      for (const targetOffset of effect.targetOffsets) {
        if (safeInteger(targetOffset)) edges.push({ kind:'switch', targetOffset });
      }
    }
  }
  return edges;
}

function isTerminal(bundle) {
  return (bundle.controlEffects || []).some((effect) =>
    effect?.kind === 'return'
    || effect?.kind === 'throw'
    || effect?.kind === 'rethrow'
    || effect?.kind === 'endfinally'
    || effect?.kind === 'endfilter');
}

function hasUnconditionalTransfer(bundle) {
  return (bundle.controlEffects || []).some((effect) => effect?.kind === 'branch' || effect?.kind === 'leave');
}

function handlerEntryStack(region, bits = 64) {
  if (region?.handlerKind === 'catch' || region?.handlerKind === 'filter') return [{ bits }];
  return [];
}

export function validateCilEffectFunction(decoded, context = {}) {
  const bundles = Array.isArray(decoded?.bundles) ? decoded.bundles : [];
  const methodId = decoded?.methodId;
  const errors = [];
  const warnings = [];
  const verifierFacts = [];
  const offsets = new Map();
  let endOffset = 0;

  for (let i = 0; i < bundles.length; i++) {
    const offset = bundles[i]?.bytecodeOffset;
    if (!safeInteger(offset) || offsets.has(offset)) {
      errors.push({ code:'cil-invalid-instruction-boundary', operationId:bundles[i]?.operationId ?? null, offset });
      continue;
    }
    offsets.set(offset, i);
    const meta = bundles[i]?.metadata;
    if (meta && typeof meta === 'object') {
      let prefixStart = offset;
      for (const k of ['volatile', 'readonly', 'unaligned', 'constrained', 'tail']) {
        const mo = meta[k]?.bytecodeOffset;
        if (safeInteger(mo) && mo < prefixStart) prefixStart = mo;
      }
      if (prefixStart < offset && !offsets.has(prefixStart)) offsets.set(prefixStart, i);
    }
    endOffset = Math.max(endOffset, instructionEndOffset(bundles[i]) ?? (offset + 1));
  }

  const maxStack = decoded?.entryState?.maxStack;
  const maxStackKnown = safeInteger(maxStack);
  if (!maxStackKnown) warnings.push({ code:'cil-max-stack-unavailable' });

  if (bundles.length === 0) {
    errors.push({ code:'cil-empty-method-body' });
  }

  const regions = Array.isArray(decoded?.exceptionRegions) ? decoded.exceptionRegions : [];
  const validBoundary = (offset, allowEnd = false) => safeInteger(offset) && (offsets.has(offset) || (allowEnd && offset === endOffset));
  for (const region of regions) {
    const handlerEnd = handlerEndOffset(region);
    if (!validBoundary(region?.startOffset) || !validBoundary(region?.endOffset, true)
      || !validBoundary(region?.handlerOffset) || !validBoundary(handlerEnd, true)
      || region.endOffset <= region.startOffset || handlerEnd <= region.handlerOffset) {
      errors.push({ code:'cil-invalid-exception-region-boundary', regionId:region?.id ?? null });
    } else if (region.startOffset < handlerEnd && region.handlerOffset < region.endOffset) {
      errors.push({ code:'cil-invalid-exception-region-overlap', regionId:region?.id ?? null });
    }
    if (region?.filterOffset != null
      && (!validBoundary(region.filterOffset) || !safeInteger(region?.handlerOffset) || region.filterOffset >= region.handlerOffset)) {
      errors.push({ code:'cil-invalid-filter-boundary', regionId:region?.id ?? null, offset:region.filterOffset });
    }
  }

  const states = new Map();
  const queue = [];
  let queueHead = 0;
  const stateBudget = new VerifierStateBudget(context?.maxVerifierStateCells);
  const enqueue = (offset, stack, source) => {
    if (!offsets.has(offset)) {
      errors.push({ code:'cil-invalid-branch-target', sourceOffset:source ?? null, targetOffset:offset });
      return;
    }
    const previous = states.get(offset);
    if (!previous) {
      // Adopt the caller's vector: sibling switch targets receiving the same
      // stack share one structural snapshot, and the identity-based charge
      // bills that shared retention once, not once per target (#8715). The
      // adopted vector must not be mutated after this point.
      if (!stateBudget.chargeRetained(stack)) return;
      states.set(offset, stack);
      queue.push(offset);
      return;
    }
    if (!stateBudget.chargeWork(previous.length)) return;
    const merged = mergeStacks(previous, stack);
    if (!merged.ok) {
      errors.push({ code:merged.reason, sourceOffset:source ?? null, targetOffset:offset,
        existingHeight:previous.length, incomingHeight:stack.length });
      return;
    }
    const changed = merged.stack.some((value, index) => value.bits !== previous[index]?.bits);
    if (merged.imprecise) warnings.push({ code:'cil-stack-type-merge-imprecise', targetOffset:offset });
    if (changed && stateBudget.chargeRetained(merged.stack)) {
      states.set(offset, merged.stack);
      queue.push(offset);
    }
  };

  const is32NativeVal = (v) => (v?.stackType === 'object-ref' || v?.stackType === 'native-int') && v?.bits === 32;
  const has32BitNative = (decoded?.bundles || []).some((b) =>
    (b.consumedValues || []).some(is32NativeVal)
    || (b.producedValues || []).some(is32NativeVal)
  );
  const nativePointerBits = decoded?.nativePointerBits
    ?? decoded?.metadata?.nativePointerBits
    ?? (decoded?.image?.requires32Bit ? 32 : null)
    ?? (context?.requires32Bit ? 32 : null)
    ?? (context?.nativePointerBits ?? (has32BitNative ? 32 : 64));
  const handlerBits = nativePointerBits === 32 || has32BitNative ? 32 : 64;

  if (bundles.length > 0 && safeInteger(bundles[0]?.bytecodeOffset)) enqueue(bundles[0].bytecodeOffset, [], null);
  for (const region of regions) {
    if (safeInteger(region?.handlerOffset) && offsets.has(region.handlerOffset)) {
      const entryStack = handlerEntryStack(region, handlerBits);
      if (maxStackKnown && entryStack.length > maxStack) {
        errors.push({ code:'cil-max-stack-exceeded', operationId:null, bytecodeOffset:region.handlerOffset,
          stackHeight:entryStack.length, maxStack });
      }
      enqueue(region.handlerOffset, entryStack, null);
    }
    if (safeInteger(region?.filterOffset) && offsets.has(region.filterOffset)) {
      if (maxStackKnown && 1 > maxStack) {
        errors.push({ code:'cil-max-stack-exceeded', operationId:null, bytecodeOffset:region.filterOffset,
          stackHeight:1, maxStack });
      }
      enqueue(region.filterOffset, [{ bits: handlerBits }], null);
    }
  }

  const needsReturnShape = bundles.some((bundle) =>
    (bundle?.controlEffects || []).some((effect) => effect?.kind === 'return'));
  // A parsed enclosing MethodDef signature is authoritative. Explicit context
  // remains a compatibility fallback only for synthetic/legacy images that do
  // not carry resolvable signature metadata (#7268).
  const signatureReturnStackSlots = decoded?.entryState?.returnStackSlots;
  const returnStackSlots = safeInteger(signatureReturnStackSlots)
    ? signatureReturnStackSlots
    : context?.returnStackSlots;
  const returnShapeKnown = !needsReturnShape || safeInteger(returnStackSlots);
  if (!returnShapeKnown) warnings.push({ code:'cil-return-stack-shape-unavailable' });

  const processed = new Set();
  const stackShapeIdByArray = new WeakMap();
  const stackShapesByHash = new Map();
  let nextShapeId = 1;
  const resolveStackShapeId = (stack) => {
    if (!Array.isArray(stack) || stack.length === 0) return 0;
    const cached = stackShapeIdByArray.get(stack);
    if (cached !== undefined) return cached;
    let hash = 0x811c9dc5;
    for (let i = 0; i < stack.length; i++) {
      hash = Math.imul(hash ^ (stack[i]?.bits ?? 0), 0x01000193) >>> 0;
    }
    const bucketKey = `${stack.length}:${hash}`;
    let bucket = stackShapesByHash.get(bucketKey);
    if (!bucket) {
      bucket = [];
      stackShapesByHash.set(bucketKey, bucket);
    }
    for (const entry of bucket) {
      if (entry.stack.length !== stack.length) continue;
      let same = true;
      for (let i = 0; i < stack.length; i++) {
        if ((entry.stack[i]?.bits ?? null) !== (stack[i]?.bits ?? null)) {
          same = false;
          break;
        }
      }
      if (same) {
        stackShapeIdByArray.set(stack, entry.id);
        return entry.id;
      }
    }
    const id = nextShapeId++;
    bucket.push({ id, stack });
    stackShapeIdByArray.set(stack, id);
    return id;
  };
  const unanalyzedAfterCall = new Set();
  while (queueHead < queue.length && !stateBudget.exceeded) {
    const offset = queue[queueHead++];
    const storedState = states.get(offset) || [];
    const shapeId = resolveStackShapeId(storedState);
    const stateKey = `${offset}:${shapeId}`;
    if (processed.has(stateKey)) continue;
    if (!stateBudget.chargeWork(stateKey.length)) break;
    processed.add(stateKey);
    const index = offsets.get(offset);
    const bundle = bundles[index];
    if (!bundle) continue;
    let stack = cloneStack(storedState);
    const consumed = Array.isArray(bundle.consumedValues) ? bundle.consumedValues : [];
    const produced = Array.isArray(bundle.producedValues) ? bundle.producedValues : [];

    if (stack.length < consumed.length) {
      errors.push({ code:'cil-stack-underflow', operationId:bundle.operationId ?? null, bytecodeOffset:offset,
        stackHeight:stack.length, required:consumed.length });
      continue;
    }
    for (const requirement of consumed) {
      const actual = stack.pop();
      const expectedBits = safeInteger(requirement?.bits) && requirement.bits > 0 ? requirement.bits : null;
      const int32ForNativeIndex = requirement?.stackType === 'native-int'
        && (requirement?.id === 'length' || requirement?.id === 'index')
        && actual?.bits === 32 && actual?.stackType !== 'float' && actual?.type?.kind !== 'float';
      if (expectedBits != null && actual?.bits != null && actual.bits !== expectedBits && !int32ForNativeIndex) {
        errors.push({ code:'cil-stack-type-mismatch', operationId:bundle.operationId ?? null, bytecodeOffset:offset,
          expectedBits, actualBits:actual.bits });
      }
    }
    for (const value of produced) stack.push(stackValue(value));
    if (maxStackKnown && stack.length > maxStack) {
      errors.push({ code:'cil-max-stack-exceeded', operationId:bundle.operationId ?? null, bytecodeOffset:offset,
        stackHeight:stack.length, maxStack });
    }

    const controls = Array.isArray(bundle.controlEffects) ? bundle.controlEffects : [];
    for (const effect of controls) {
      if (effect?.kind === 'branch' || effect?.kind === 'conditional-branch' || effect?.kind === 'leave') {
        if (!safeInteger(effect.targetOffset)) {
          errors.push({ code:'cil-invalid-branch-target', operationId:bundle.operationId ?? null,
            sourceOffset:offset, targetOffset:effect?.targetOffset ?? null });
        }
        if (effect.kind === 'conditional-branch' && effect.falseTargetOffset !== undefined && !safeInteger(effect.falseTargetOffset)) {
          errors.push({ code:'cil-invalid-branch-target', operationId:bundle.operationId ?? null,
            sourceOffset:offset, targetOffset:effect.falseTargetOffset ?? null });
        }
      } else if (effect?.kind === 'switch') {
        if (!Array.isArray(effect.targetOffsets)) {
          errors.push({ code:'cil-invalid-branch-target', operationId:bundle.operationId ?? null,
            sourceOffset:offset, targetOffset:null });
        } else {
          for (const targetOffset of effect.targetOffsets) {
            if (!safeInteger(targetOffset)) {
              errors.push({ code:'cil-invalid-branch-target', operationId:bundle.operationId ?? null,
                sourceOffset:offset, targetOffset });
            }
          }
        }
      }
    }

    if ((bundle.callEffects || []).some((effect) => effect?.signatureResolved !== true)) {
      warnings.push({ code:'cil-call-stack-effect-unresolved', operationId:bundle.operationId ?? null, bytecodeOffset:offset });
      for (const edge of branchEdges(bundle)) unanalyzedAfterCall.add(edge.targetOffset);
      if (!hasUnconditionalTransfer(bundle) && !isTerminal(bundle)) {
        const next = bundles[index + 1]?.bytecodeOffset;
        if (safeInteger(next)) unanalyzedAfterCall.add(next);
      }
      continue;
    }

    if (controls.some((effect) => effect?.kind === 'return')) {
      // The return shape is the evaluation-stack height at the `ret`, i.e.
      // before the return operand is consumed by the lifter (#7268). Comparing
      // post-consumption height would misclassify every non-void method.
      const returnShapeHeight = stack.length + consumed.length;
      if (safeInteger(returnStackSlots) && returnShapeHeight !== returnStackSlots) {
        errors.push({ code:'cil-return-stack-shape-invalid', operationId:bundle.operationId ?? null,
          bytecodeOffset:offset, stackHeight:returnShapeHeight, expected:returnStackSlots });
      }
      continue;
    }
    if (controls.some((effect) =>
      effect?.kind === 'throw'
      || effect?.kind === 'rethrow'
      || effect?.kind === 'endfinally'
      || effect?.kind === 'endfilter')) {
      continue;
    }

    const fallthroughNext = bundles[index + 1]?.bytecodeOffset;
    for (const edge of branchEdges(bundle)) {
      const sourceMembership = regionMembership(regions, offset);
      const targetMembership = regionMembership(regions, edge.targetOffset);
      let legal = sameMembership(sourceMembership, targetMembership);
      if (edge.kind === 'leave') {
        legal = !leaveSourceForbidden(regions, offset)
          && membershipSubset(targetMembership, sourceMembership);
      } else if (!legal && edge.kind === 'conditional-branch' && safeInteger(fallthroughNext) && edge.targetOffset === fallthroughNext) {
        const targetSet = new Set(targetMembership);
        const sourceSet = new Set(sourceMembership);
        const exitsRegion = sourceMembership.some((entry) => !targetSet.has(entry));
        const entersNonTry = targetMembership.some((entry) => !sourceSet.has(entry) && !entry.endsWith(':try'));
        legal = !exitsRegion && !entersNonTry;
      }
      if (!legal) {
        errors.push({ code:'cil-branch-crosses-protected-region', operationId:bundle.operationId ?? null,
          sourceOffset:offset, targetOffset:edge.targetOffset });
      }
      enqueue(edge.targetOffset, edge.kind === 'leave' ? [] : stack, offset);
    }

    if (!hasUnconditionalTransfer(bundle) && !isTerminal(bundle)) {
      const next = bundles[index + 1]?.bytecodeOffset;
      if (!safeInteger(next)) {
        errors.push({ code:'cil-method-fallthrough', operationId:bundle.operationId ?? null, bytecodeOffset:offset });
      } else {
        const sourceMembership = regionMembership(regions, offset);
        const targetMembership = regionMembership(regions, next);
        const targetSet = new Set(targetMembership);
        const sourceSet = new Set(sourceMembership);
        const exitsRegion = sourceMembership.some((entry) => !targetSet.has(entry));
        const entersNonTry = targetMembership.some((entry) => !sourceSet.has(entry) && !entry.endsWith(':try'));
        if (exitsRegion || entersNonTry) {
          errors.push({ code:'cil-branch-crosses-protected-region', operationId:bundle.operationId ?? null,
            sourceOffset:offset, targetOffset:next });
        }
        enqueue(next, stack, offset);
      }
    }
  }

  const semanticPartial = bundles.some((bundle) => bundle?.completeness === 'unknown' || bundle?.completeness === 'partial');
  const resolutionPartial = warnings.some((warning) => warning.code === 'cil-call-stack-effect-unresolved');
  const authorityPartial = !maxStackKnown || !returnShapeKnown || stateBudget.exceeded;
  if (stateBudget.exceeded) warnings.push({ code:'cil-verifier-state-budget-exceeded' });
  const status = errors.length > 0 ? 'invalid' : semanticPartial || resolutionPartial || authorityPartial ? 'partial' : 'valid';
  verifierFacts.push({
    code:'cil-stack-dataflow-validated',
    reachedBlocks:states.size,
    retainedStateCells:stateBudget.used,
    maxStack: maxStackKnown ? maxStack : null,
    returnStackSlots: returnShapeKnown && needsReturnShape ? returnStackSlots : null,
    unanalyzedAfterCall:[...unanalyzedAfterCall].sort((left, right) => left - right),
  });

  return createManagedValidationReport({
    targetId:methodId,
    profileId:decoded?.profileId ?? null,
    status,
    errors,
    warnings,
    verifierFacts,
    completeness:{
      structural: errors.some((error) => error.code.includes('boundary') || error.code === 'cil-invalid-branch-target') ? 'partial' : 'complete',
      specValidation: errors.length > 0 ? 'failed' : (resolutionPartial || authorityPartial ? 'partial' : 'valid'),
      semanticEffect: semanticPartial ? 'partial' : 'complete',
      resolution: resolutionPartial ? 'partial' : 'complete',
    },
  });
}
