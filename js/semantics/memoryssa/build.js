import { wasmMemoryFlow } from './flow-wasm.js';
import {
  deepFreeze,
  jsonSafe,
  stableDigest,
  stableStringify,
} from '../../core/identity/index.js';
import {
  appendTransform,
  createTransformRecord,
} from '../../core/identity/origin.js';
import {
  deterministicTraversal,
  reachableBlocks,
} from '../cfg/index.js';
import {
  MEMORY_SSA_ALIAS_RELATIONS,
  MEMORY_SSA_CONTRACT_VERSION,
  MEMORY_SSA_DEFAULT_BUDGET,
  canonicalSnapshotId,
  createMemoryRegionRef,
  createMemorySsaContract,
} from './contract.js';
import {
  canonicalAccessProof,
  canonicalAccessBinding,
  canonicalAliasProof,
  bindMemorySsaProducerVerifier,
  canonicalIdentityDigest,
  canonicalMemorySsaDigest,
  registerPublishedMemorySsaCaches,
  canonicalStoreValueProof,
  isCanonicalAccessProvider,
  MEMORY_SSA_PROOF_VERSION,
} from './proof.js';

export const MEMORY_SSA_BUILD_VERSION = '1.0.2';
export const MEMORY_SSA_BUILD_DEFAULT_BUDGET = Object.freeze({
  ...MEMORY_SSA_DEFAULT_BUDGET,
  maxAliasQueries: 1048576,
  maxWorkItems: 4194304,
});

const ALIAS_RELATIONS = new Set(MEMORY_SSA_ALIAS_RELATIONS);
class CanonicalMemorySsaArtifact {
  #producerBrand = true;
  #semanticIrSource;
  #canonicalDigest;

  constructor(payload, semanticIrSource = null) {
    for (const key of Object.keys(payload)) this[key] = payload[key];
    this.#semanticIrSource = semanticIrSource;
    this.#canonicalDigest = typeof payload.canonicalDigest === 'string' ? payload.canonicalDigest : null;
    Object.setPrototypeOf(this, Object.prototype);
  }

  static has(value) {
    try {
      return value !== null && typeof value === 'object' && #producerBrand in value;
    } catch {
      return false;
    }
  }

  static matchesSemanticIr(value, ir) {
    try {
      return value !== null && typeof value === 'object' && #producerBrand in value
        && value.#semanticIrSource === ir;
    } catch {
      return false;
    }
  }

  static canonicalDigest(value) {
    try {
      return value !== null && typeof value === 'object' && #producerBrand in value
        ? value.#canonicalDigest : null;
    } catch {
      return null;
    }
  }
}

export function isCanonicalMemorySsaProducerArtifact(artifact) {
  return !Array.isArray(artifact) && CanonicalMemorySsaArtifact.has(artifact);
}
bindMemorySsaProducerVerifier(isCanonicalMemorySsaProducerArtifact);

export function canonicalMemorySsaProducerMatchesSemanticIr(artifact, ir) {
  return !Array.isArray(artifact) && CanonicalMemorySsaArtifact.matchesSemanticIr(artifact, ir);
}

export function canonicalMemorySsaProducerDigest(artifact) {
  return !Array.isArray(artifact) ? CanonicalMemorySsaArtifact.canonicalDigest(artifact) : null;
}

function fail(code) { throw new TypeError(code); }
function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('memory-ssa-build-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}
function positiveInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}
function budgetLimit(options, key, fallback = MEMORY_SSA_BUILD_DEFAULT_BUDGET[key]) {
  if (options?.budget?.[key] == null) return fallback;
  return positiveInteger(options.budget[key], `memory-ssa-build-invalid-budget-${key}`);
}
function createCounter(options, key) {
  const maximum = budgetLimit(options, key);
  let used = 0;
  return () => {
    assertNotAborted(options);
    if (++used > maximum) fail(`memory-ssa-build-budget-exceeded-${key}`);
  };
}
function entityId(prefix, payload) {
  return `${prefix}_${stableDigest({ version: MEMORY_SSA_BUILD_VERSION, ...payload })}`;
}

function memoryInteger(value) {
  if (value == null) return null;
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
    const text = String(value).trim();
    if (!/^[+-]?(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) return null;
    const negative = text.startsWith('-');
    const body = negative || text.startsWith('+') ? text.slice(1) : text;
    const magnitude = BigInt(body);
    return negative ? -magnitude : magnitude;
  } catch {
    return null;
  }
}

function memoryRegionDomain(region) {
  if (!region || typeof region !== 'object') return null;
  const identity = { kind: region.kind };
  let hasScope = false;
  for (const key of ['binaryId', 'functionId', 'rootEntityId', 'addressSpace', 'rootIdentity']) {
    if (region[key] == null) continue;
    identity[key] = key === 'rootIdentity' ? region[key] : String(region[key]);
    hasScope = true;
  }
  return hasScope ? stableStringify(identity) : null;
}

function memoryRegionBase(region) {
  if (!region || typeof region !== 'object') return null;
  if (region.address != null) return memoryInteger(region.address);
  if (region.offset != null) return memoryInteger(region.offset);
  return null;
}

function memoryRegionByteRange(region) {
  const widthBits = Number(region?.widthBits);
  const base = memoryRegionBase(region);
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0 || widthBits % 8 !== 0 || base == null) return null;
  const domain = memoryRegionDomain(region);
  if (domain == null) return null;
  return {
    domain,
    start: base,
    end: base + BigInt(widthBits / 8),
  };
}

function memoryDescriptorDisplacement(node) {
  const machineEffects = node?.attributes?.machineEffects;
  const raw = machineEffects?.operationMetadata?.addressing?.addressDisplacement
    ?? machineEffects?.bundleMetadata?.addressing?.addressDisplacement;
  return raw == null ? 0n : memoryInteger(raw);
}

function memoryAccessDisplacement(region, node) {
  if (region?.metadata?.canonicalAddressIncludesOperationDisplacement === true) return 0n;
  return memoryDescriptorDisplacement(node);
}

function memoryAddressExpr(memory) {
  if (memory?.addressExpr && typeof memory.addressExpr === 'object'
      && !Array.isArray(memory.addressExpr)) return memory.addressExpr;
  if (memory?.addressValueId != null && String(memory.addressValueId).trim()) {
    return { valueId: String(memory.addressValueId) };
  }
  return null;
}

function memoryByteRange(region, memory, node) {
  const widthBits = Number(memory?.widthBits);
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0 || widthBits % 8 !== 0) return null;
  const domain = memoryRegionDomain(region);
  const base = memoryRegionBase(region);
  const displacement = memoryAccessDisplacement(region, node);
  if (domain == null || base == null || displacement == null) return null;
  const start = base + displacement;
  return {
    domain,
    start: start.toString(),
    end: (start + BigInt(widthBits / 8)).toString(),
  };
}
function memoryRangeProof(memorySsaEntityId, sourceEntityId, regionId, range, memory, node, region = null) {
  if (range == null) return null;
  const rawAddressExpr = memoryAddressExpr(memory);
  if (!rawAddressExpr || typeof rawAddressExpr !== 'object' || Array.isArray(rawAddressExpr)) return null;
  const addressExpr = jsonSafe(rawAddressExpr);
  const addressValueId = addressExpr.valueId == null ? null : String(addressExpr.valueId);
  const addressDigest = stableDigest(addressExpr);
  const displacement = memoryAccessDisplacement(region, node);
  return {
    kind: 'canonical-memory-byte-range',
    version: MEMORY_SSA_PROOF_VERSION,
    memorySsaEntityId,
    sourceEntityId,
    regionId,
    range,
    addressValueId,
    addressDigest,
    addressExpr: jsonSafe(addressExpr),
    addressSpace: memory.addressSpace,
    addressDisplacement: displacement == null ? null : displacement.toString(),
    widthBits: Number(memory.widthBits),
    endian: memory.endian,
    rangeDigest: stableDigest({
      range: {
        domain: String(range.domain),
        start: String(range.start),
        end: String(range.end),
      },
      addressValueId,
      addressDigest,
      addressDisplacement: displacement == null ? null : displacement.toString(),
      widthBits: Number(memory.widthBits),
      endian: memory.endian,
    }),
  };
}

function canonicalStackNoEscapeProof(identity, functionId, useId, nodeId, regionId, precomputedIdentityDigest = null) {
  const identityDigest = precomputedIdentityDigest ?? stableDigest(identity ?? null);
  const proof = {
    kind: 'canonical-memory-stack-no-escape',
    version: MEMORY_SSA_PROOF_VERSION,
    functionId: String(functionId),
    useId: String(useId),
    nodeId: String(nodeId),
    regionId: String(regionId),
    identityDigest,
    evidence: {
      source: 'canonical-semantic-stack-root',
      root: 'canonical-stack-root',
      scope: 'function-local-stack',
    },
  };
  return {
    ...proof,
    proofDigest: stableDigest(proof),
  };
}
function transformOrigin(origin, { ruleId, consumedEntityIds, producedEntityIds, proofKind }) {
  return appendTransform(origin, createTransformRecord({
    passId: 'semantic-memoryssa',
    passVersion: MEMORY_SSA_BUILD_VERSION,
    ruleId,
    consumedEntityIds,
    producedEntityIds,
    preconditions: [],
    proofKind,
  }));
}
function functionAndCfgMatch(irFunction, cfg) {
  if (!irFunction || typeof irFunction !== 'object') fail('memory-ssa-build-ir-required');
  if (!cfg || typeof cfg !== 'object') fail('memory-ssa-build-cfg-required');
  const irFunctionId = irFunction.functionId;
  const cfgFunctionId = cfg.functionId;
  if (typeof irFunctionId !== 'string'
      || typeof cfgFunctionId !== 'string'
      || irFunctionId.length === 0
      || cfgFunctionId.length === 0
      || irFunctionId.trim() !== irFunctionId
      || cfgFunctionId.trim() !== cfgFunctionId
      || irFunctionId !== cfgFunctionId) {
    fail('memory-ssa-build-function-mismatch');
  }
}
function nodeOrder(irFunction, cfg, options) {
  const nodeById = new Map(irFunction.nodes.map((node) => [node.id, node]));
  const blockById = new Map(irFunction.blocks.map((block) => [block.id, block]));
  const ordered = [];
  for (const blockId of deterministicTraversal(cfg, { signal: options.signal, includeUnreachable: true })) {
    const block = blockById.get(blockId);
    if (!block) fail('memory-ssa-build-cfg-ir-block-mismatch');
    for (const nodeId of block.nodeIds) {
      const node = nodeById.get(nodeId);
      if (!node) fail('memory-ssa-build-dangling-node');
      ordered.push(node);
    }
  }
  return ordered;
}
function defaultUnknownRegion(functionId) {
  return createMemoryRegionRef({
    id: entityId('memoryregion', { functionId, kind: 'default-unknown' }),
    kind: 'unknown',
    functionId,
    uncertaintyIdentity: { source: 'generic-memoryssa-default' },
    metadata: { precision: 'conservative-default' },
  });
}
function normalizeResolution(raw, fallback) {
  const values = raw == null ? [fallback] : Array.isArray(raw) ? raw : [raw];
  const regions = [];
  for (const value of values) {
    if (value == null) continue;
    const candidate = value && typeof value === 'object' && value.region ? value.region : value;
    regions.push(createMemoryRegionRef(candidate));
  }
  if (!regions.length) regions.push(fallback);
  const byId = new Map();
  for (const region of regions) {
    const prior = byId.get(region.id);
    if (prior && stableStringify(prior) !== stableStringify(region)) fail('memory-ssa-build-conflicting-region-id');
    byId.set(region.id, region);
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
}
function callResolver(resolver, memory, context, fallback) {
  if (typeof resolver !== 'function') return [fallback];
  const value = resolver(memory, context);
  if (value && typeof value.then === 'function') fail('memory-ssa-build-async-region-resolver-unsupported');
  return normalizeResolution(value, fallback);
}
function normalizeAliasResult(raw) {
  const relation = typeof raw === 'string' ? raw : raw?.relation ?? raw?.aliasRelation;
  if (relation != null && typeof relation !== 'string') fail('memory-ssa-build-invalid-alias-relation');
  const normalized = relation ?? 'unknown';
  if (!ALIAS_RELATIONS.has(normalized)) fail('memory-ssa-build-invalid-alias-relation');
  const proof = raw && typeof raw === 'object' && !Array.isArray(raw)
    && raw.proof && typeof raw.proof === 'object' && !Array.isArray(raw.proof)
    ? jsonSafe(raw.proof)
    : null;
  return {
    relation: normalized,
    reasonCodes: raw && typeof raw === 'object' && Array.isArray(raw.reasonCodes)
      ? raw.reasonCodes.map(String).sort() : [],
    evidenceIds: raw && typeof raw === 'object' && Array.isArray(raw.evidenceIds)
      ? raw.evidenceIds.map(String).sort() : [],
    proof,
  };
}
function combineAliasResults(results) {
  if (!results.length) return { relation: 'unknown', proof: null };
  const relations = results.map((result) => result.relation);
  let relation;
  if (relations.every((value) => value === 'no')) relation = 'no';
  else if (relations.every((value) => value === 'must')) relation = 'must';
  else if (relations.includes('unknown')) relation = 'unknown';
  else relation = 'may';
  return {
    relation,
    reasonCodes: [...new Set(results.flatMap((result) => result.reasonCodes ?? []))].sort(),
    evidenceIds: [...new Set(results.flatMap((result) => result.evidenceIds ?? []))].sort(),
    proof: jsonSafe({ alternatives: results.map((result) => ({ relation: result.relation, proof: result.proof })) }),
  };
}

function disjointIntervalReason(leftRegion, rightRegion) {
  const kinds = new Set([leftRegion?.kind, rightRegion?.kind].filter(Boolean));
  const isStack = [...kinds].some((k) => String(k).startsWith('stack'));
  const isGlobal = [...kinds].some((k) => String(k).startsWith('global'));
  const isField = [...kinds].some((k) => String(k).startsWith('rooted'));
  if (kinds.size === 1 && isStack) return 'disjoint-stack-interval';
  if (kinds.size === 1 && isGlobal) return 'disjoint-global-interval';
  if (kinds.size === 1 && isField) return 'disjoint-field-interval';
  if (isStack && (isGlobal || isField)) {
    return 'disjoint-storage-domains';
  }
  return 'disjoint-memory-ranges';
}

// #9993: 4-byte loads through T+0 and T+16 leave a hole at T+8.
// A hull invents a clobber there; using the declared root instead loses
// real overlaps at T+16. Keep the exact union of observed half-open spans.
// Unknown/broad accesses disable this refinement for the whole region.
function observedByteRange(entry, domain, tick) {
  if (entry.unbounded || domain == null || !entry.spans.length) return null;
  const spans = entry.spans;
  if (spans.length === 1) return { domain, start: spans[0].start, end: spans[0].end };
  spans.sort((a, b) => {
    tick();
    return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
  });
  let last = 0;
  for (let i = 1; i < spans.length; i += 1) {
    tick();
    const span = spans[i];
    if (span.start > spans[last].end) spans[++last] = span;
    else if (span.end > spans[last].end) spans[last].end = span.end;
  }
  spans.length = last + 1;
  return { domain, start: spans[0].start, end: spans[last].end, spans: last ? spans : null };
}

function overlapsObservedRange(range, start, end) {
  if (end <= range.start || range.end <= start) return false;
  if (!range.spans) return true;
  // Merged intervals are disjoint, so their ends are increasing too.
  // Locate the first possible overlap without scanning each descriptor.
  let lo = 0;
  let hi = range.spans.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (range.spans[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo < range.spans.length && range.spans[lo].start < end;
}

function rangeDisjointAlias(
  descriptor,
  sourceRegion,
  targetRegion,
  relation,
  purpose,
  identity,
  functionId,
  regionMetaById = null,
  skipProofIfNo = false,
) {
  // Region identity is the canonical storage root.  For a non-identical
  // precise region, however, an instruction displacement can place the
  // actual access wholly outside that root's interval.  Refine only this
  // positive, independently computed byte-range fact; unknown/broad regions
  // remain conservative and an identity (`must`) answer is never weakened.
  if (relation?.relation === 'must' || !descriptor?.memory || descriptor.broad) return relation;
  const sourceMeta = regionMetaById?.get(sourceRegion.id) ?? null;
  const targetMeta = regionMetaById?.get(targetRegion.id) ?? null;
  const sourceBase = sourceMeta ? sourceMeta.base : memoryRegionBase(sourceRegion);
  const sourceWidthBits = Number(descriptor.memory.widthBits);
  const sourceDomain = sourceMeta ? sourceMeta.domain : memoryRegionDomain(sourceRegion);
  const targetRange = targetMeta ? targetMeta.byteRange : memoryRegionByteRange(targetRegion);
  if (sourceBase == null || sourceDomain == null || !targetRange
      || sourceDomain !== targetRange.domain
      || !Number.isSafeInteger(sourceWidthBits) || sourceWidthBits <= 0 || sourceWidthBits % 8 !== 0) {
    return relation;
  }
  const displacement = memoryAccessDisplacement(sourceRegion, descriptor.node);
  if (displacement == null) return relation;
  const sourceStart = sourceBase + displacement;
  const sourceEnd = sourceStart + BigInt(sourceWidthBits / 8);
  if (overlapsObservedRange(targetRange, sourceStart, sourceEnd)) return relation;
  const reason = disjointIntervalReason(sourceRegion, targetRegion);
  if (reason == null) return relation;
  const reasonCodes = [reason];
  const evidenceIds = ['canonical-memory-byte-range-disjoint'];
  if (skipProofIfNo) {
    return {
      relation: 'no',
      reasonCodes,
      evidenceIds,
      proof: null,
    };
  }
  const provider = {
    analyzerId: 'phase7.alias.a1-region',
    analyzerVersion: '1.0.0',
    completeness: 'complete',
    stopReason: null,
    relation: 'no',
    reasonCodes,
    evidenceIds,
  };
  const proof = canonicalAliasProof({
    result: { relation: 'no', reasonCodes, evidenceIds, proof: provider },
    identity,
    functionId,
    leftRegionId: sourceRegion.id,
    rightRegionId: targetRegion.id,
    sourceEntityIds: [descriptor.node?.id],
    purpose,
  });
  return {
    relation: 'no',
    reasonCodes,
    evidenceIds,
    proof,
  };
}
function scopeNeedsBroadAccess(node, summary) {
  return node.kind === 'call' && summary.completeness !== 'complete';
}
function memoryUnknown(node) {
  if (node.kind === 'unknown-memory-effect') return true;
  if (node.kind !== 'incomplete') return false;
  return (node.unknown?.categories ?? []).some((category) => String(category).toLowerCase().includes('memory'))
    || (node.unknown?.missing ?? []).some((category) => String(category).toLowerCase().includes('memory'));
}
function descriptorKey(node, role, sourceKind, index, suffix = '') {
  return `${node.id}\u0000${role}\u0000${sourceKind}\u0000${index}\u0000${suffix}`;
}
function makeDescriptor(node, role, sourceKind, index, memory, extra = {}) {
  return {
    key: descriptorKey(node, role, sourceKind, index, extra.suffix ?? ''),
    node,
    role,
    sourceKind,
    index,
    memory,
    broad: Boolean(extra.broad),
    scope: extra.scope ?? null,
    summary: extra.summary ?? null,
    regions: [],
  };
}

/*
 * A complete call summary may still have an unknown/all memory write scope.
 * A caller-local stack region is nevertheless safe across that call when the
 * canonical Semantic IR contains no stack-derived argument. Keep this proof
 * in the producer: compatibility consumers must not reconstruct it by walking
 * projected legacy instructions (the removed private stack-flow fallback did
 * exactly that). The walk follows only canonical value definitions and the
 * machine address expression metadata emitted by the Semantic IR builder.
 */
/*
 * Canonical stack/frame pointer identities across the owned architectures.
 * The pre-existing heuristic spelled one target family's names; the x86-64 canonical
 * names are now recognized too (base pointer + stack pointer spellings with
 * their `r`-prefixed long forms). A stack-derived proof that misses an
 * architecture's canonical names silently drops unknown-call stack clobbers
 * for that target. Canonical register identity comes from the target
 * registers-core tables; this set only re-states the frame/stack root names
 * those tables already normalize.
 */
function compareText(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  return a < b ? -1 : a > b ? 1 : 0;
}

const FRAME_POINTER_REGISTER_IDS = new Set(['fp', 'x29', 'rbp', 'ebp', 's0']);
const STACK_POINTER_ONLY_REGISTER_IDS = new Set(['sp', 'rsp', 'esp', 'x2']);
const STACK_POINTER_REGISTER_IDS = new Set([...STACK_POINTER_ONLY_REGISTER_IDS, ...FRAME_POINTER_REGISTER_IDS]);
const STACK_POINTER_REGISTER_SUFFIXES = ['_sp', '_fp'];

const NUMBERED_STACK_POINTER_IDS = new Set(['x2']);
const NUMBERED_FRAME_POINTER_IDS = new Set(['x8']);
const NAMED_STACK_FRAME_MARKERS = new Set(['sp', 'wsp', 'x29', 'x30']);

function functionAllowsNumberedFramePointer(irFunction) {
  let sawNumberedSp = false;
  let sawNamedMarker = false;
  const checkReg = (raw) => {
    const r = String(raw ?? '').toLowerCase();
    if (NUMBERED_STACK_POINTER_IDS.has(r)) sawNumberedSp = true;
    else if (NAMED_STACK_FRAME_MARKERS.has(r)) sawNamedMarker = true;
  };
  for (const node of irFunction?.nodes ?? []) {
    checkReg(node?.variable?.physicalIdentity?.registerId);
    const addr = node?.memory?.addressExpr;
    if (addr && typeof addr === 'object') {
      checkReg(addr.registerId ?? addr.physicalId ?? addr.name);
      checkReg(addr.base?.registerId ?? addr.base?.physicalId);
      checkReg(addr.left?.registerId ?? addr.left?.physicalId);
    }
  }
  for (const val of irFunction?.values ?? []) {
    if (val?.metadata?.machineValue?.kind === 'register') {
      checkReg(val.metadata.machineValue.registerId ?? val.metadata.machineValue.physicalId);
    }
  }
  return sawNumberedSp && !sawNamedMarker;
}

function isFramePointerRegisterId(registerId, allowNumberedFp = false) {
  return FRAME_POINTER_REGISTER_IDS.has(registerId)
    || registerId.endsWith('_fp')
    || (allowNumberedFp && NUMBERED_FRAME_POINTER_IDS.has(registerId));
}

function isStackPointerOrFrameRegisterId(registerId, allowNumberedFp = false) {
  return STACK_POINTER_REGISTER_IDS.has(registerId)
    || STACK_POINTER_REGISTER_SUFFIXES.some((suffix) => registerId.endsWith(suffix))
    || (allowNumberedFp && NUMBERED_FRAME_POINTER_IDS.has(registerId));
}

/*
 * x86-64 ABI argument register slots (SysV order; Win64 is a subset). Slot
 * numbering is a dedup identity only; every recognized register independently
 * blocks the no-escape claim when its latest definition is unknown or
 * stack-derived. Names are matched by position index + register class so the
 * MemorySSA core stays free of architecture token tables: the accepted
 * spellings are exactly the six integer argument registers of the two owned
 * 64-bit ABIs, each mapping to its parameter slot.
 */
const X86_64_ARGUMENT_REGISTER_SLOTS = new Map([
  ['rdi', 'arg0'], ['edi', 'arg0'], ['di', 'arg0'], ['dil', 'arg0'],
  ['rsi', 'arg1'], ['esi', 'arg1'], ['si', 'arg1'], ['sil', 'arg1'],
  ['rdx', 'arg2'], ['edx', 'arg2'], ['dx', 'arg2'], ['dl', 'arg2'], ['dh', 'arg2'],
  ['rcx', 'arg3'], ['ecx', 'arg3'], ['cx', 'arg3'], ['cl', 'arg3'], ['ch', 'arg3'],
  ['r8', 'arg4'], ['r8d', 'arg4'], ['r8w', 'arg4'], ['r8b', 'arg4'],
  ['r9', 'arg5'], ['r9d', 'arg5'], ['r9w', 'arg5'], ['r9b', 'arg5'],
]);
const X86_64_PARTIAL_ARGUMENT_REGISTERS = new Set([
  'di', 'dil', 'si', 'sil', 'dx', 'dl', 'dh', 'cx', 'cl', 'ch', 'r8w', 'r8b', 'r9w', 'r9b',
]);
const RISCV_INT_ARGUMENT_REGISTER_SLOTS = new Map([
  ['x10', 'arg0'], ['x11', 'arg1'], ['x12', 'arg2'], ['x13', 'arg3'],
  ['x14', 'arg4'], ['x15', 'arg5'], ['x16', 'arg6'], ['x17', 'arg7'],
]);
const RISCV_FP_ARGUMENT_REGISTER_SLOTS = new Map([
  ['f10', 'arg0'], ['f11', 'arg1'], ['f12', 'arg2'], ['f13', 'arg3'],
  ['f14', 'arg4'], ['f15', 'arg5'], ['f16', 'arg6'], ['f17', 'arg7'],
]);

function expressionContainsStackRegister(expression, active = new Set(), allowX8FramePointer = false) {
  if (!expression || typeof expression !== 'object' || active.has(expression)) return false;
  active.add(expression);
  const kind = String(expression.kind ?? '').toLowerCase();
  const role = String(expression.role ?? expression.storageRole ?? '').toLowerCase();
  const registerId = String(expression.physicalId ?? expression.registerId ?? expression.name ?? '').toLowerCase();
  if (kind === 'register' && (role === 'stack-pointer' || role === 'frame-pointer' || isStackPointerOrFrameRegisterId(registerId, allowX8FramePointer))) {
    active.delete(expression);
    return true;
  }
  for (const value of Object.values(expression)) {
    if (expressionContainsStackRegister(value, active, allowX8FramePointer)) {
      active.delete(expression);
      return true;
    }
  }
  active.delete(expression);
  return false;
}

function stackDerivedValueIds(irFunction) {
  const allowX8FramePointer = functionAllowsNumberedFramePointer(irFunction);
  const valuesById = new Map((irFunction.values ?? []).map((value) => [String(value.id), value]));
  const nodesById = new Map((irFunction.nodes ?? []).map((node) => [String(node.id), node]));

  // Monotone least-fixed-point propagation in O(V + E) time:
  // Avoids exponential re-traversal of cyclic state-read/state-write/phi graphs
  // while remaining exact on cycles (no stale false memoization).
  const derived = new Set();
  const queue = [];
  const markDerived = (key) => {
    if (!key || derived.has(key)) return;
    derived.add(key);
    queue.push(key);
  };

  // Reverse dependency graph: sourceKey -> Array<targetKey>.
  // Real value IDs use `v:${id}`; virtual hubs for state-write groups use
  // `k:${varKey}` and `r:${regId}` so M reads x W writes stays O(M + W).
  const dependents = new Map();
  const addEdge = (fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    let list = dependents.get(fromKey);
    if (!list) { list = []; dependents.set(fromKey, list); }
    list.push(toKey);
  };

  for (const node of irFunction.nodes ?? []) {
    if (node?.kind !== 'state-write' || !Array.isArray(node.inputs)) continue;
    const varKey = node.variable?.key;
    const regId = String(node.variable?.physicalIdentity?.registerId ?? '').toLowerCase();
    for (const input of node.inputs) {
      const inId = String(input ?? '');
      if (!inId) continue;
      if (varKey != null) addEdge(`v:${inId}`, `k:${String(varKey)}`);
      if (regId) addEdge(`v:${inId}`, `r:${regId}`);
    }
  }

  const stackStores = [];
  const storeWaiters = new Map();
  const registerStoreWaiter = (valId, storeIdx) => {
    const key = `v:${valId}`;
    let list = storeWaiters.get(key);
    if (!list) { list = []; storeWaiters.set(key, list); }
    list.push(storeIdx);
  };
  const recordStore = (addressValueId, storedValueId) => {
    const addrStr = addressValueId == null ? '' : String(addressValueId);
    const storedStr = storedValueId == null ? '' : String(storedValueId);
    if (!addrStr || !storedStr) return;
    const idx = stackStores.length;
    stackStores.push({ addrKey: `v:${addrStr}`, storedKey: `v:${storedStr}` });
    registerStoreWaiter(addrStr, idx);
    registerStoreWaiter(storedStr, idx);
  };
  for (const node of irFunction.nodes ?? []) {
    if (node?.kind === 'store') {
      recordStore(memoryAddressExpr(node.memory)?.valueId ?? node.inputs?.[0], node.inputs?.[1]);
    } else if (node?.intrinsic?.memoryWrite?.accesses) {
      for (const access of node.intrinsic.memoryWrite.accesses) {
        recordStore(access.addressExpr?.valueId, access.valueId ?? null);
      }
    }
  }

  const loadNodes = [];
  const loadsByAddr = new Map();

  for (const [id, value] of valuesById) {
    const targetKey = `v:${id}`;
    const machineValue = value?.metadata?.machineValue;
    let isBase = expressionContainsStackRegister(machineValue, new Set(), allowX8FramePointer);
    isBase = isBase || expressionContainsStackRegister(value?.metadata?.machineAddressExpression, new Set(), allowX8FramePointer);
    const definition = value?.definitionNodeId == null
      ? null : nodesById.get(String(value.definitionNodeId));
    if (!isBase && definition?.variable?.physicalIdentity) {
      const registerId = String(definition.variable.physicalIdentity.registerId ?? '').toLowerCase();
      isBase = isStackPointerOrFrameRegisterId(registerId, allowX8FramePointer);
    }
    if (isBase) {
      markDerived(targetKey);
      continue;
    }
    if (definition?.kind === 'state-read') {
      const varKey = definition.variable?.key;
      const regId = String(definition.variable?.physicalIdentity?.registerId ?? '').toLowerCase();
      if (varKey != null) addEdge(`k:${String(varKey)}`, targetKey);
      if (regId) addEdge(`r:${regId}`, targetKey);
    }
    if (definition?.kind === 'load') {
      const loadAddrId = memoryAddressExpr(definition.memory)?.valueId ?? definition.inputs?.[0];
      const addrStr = loadAddrId == null ? '' : String(loadAddrId);
      if (addrStr) {
        const addrKey = `v:${addrStr}`;
        loadNodes.push({ targetKey, addrKey });
        let list = loadsByAddr.get(addrKey);
        if (!list) { list = []; loadsByAddr.set(addrKey, list); }
        list.push(targetKey);
      }
    }
    if (Array.isArray(definition?.inputs)) {
      for (const input of definition.inputs) {
        const inId = String(input ?? '');
        if (inId) addEdge(`v:${inId}`, targetKey);
      }
    }
  }

  let hasStackStore = false;
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    const nextList = dependents.get(cur);
    if (nextList) {
      for (let i = 0; i < nextList.length; i += 1) {
        markDerived(nextList[i]);
      }
    }
    if (!hasStackStore) {
      const waitingStores = storeWaiters.get(cur);
      if (waitingStores) {
        for (let i = 0; i < waitingStores.length; i += 1) {
          const st = stackStores[waitingStores[i]];
          if (derived.has(st.addrKey) && derived.has(st.storedKey)) {
            hasStackStore = true;
            for (let j = 0; j < loadNodes.length; j += 1) {
              if (derived.has(loadNodes[j].addrKey)) {
                markDerived(loadNodes[j].targetKey);
              }
            }
            break;
          }
        }
      }
    } else {
      const waitingLoads = loadsByAddr.get(cur);
      if (waitingLoads) {
        for (let i = 0; i < waitingLoads.length; i += 1) {
          markDerived(waitingLoads[i]);
        }
      }
    }
  }

  const derives = (valueId) => {
    const id = String(valueId ?? '');
    return id ? derived.has(`v:${id}`) : false;
  };
  return {
    derives,
    valuesById,
    nodesById,
    allowX8FramePointer,
    nodeHasStackDerivedArgument: (node) => [
      ...(node?.inputs ?? []),
      ...(node?.call?.targetValueIds ?? []),
      ...(node?.call?.arguments ?? []),
      ...(node?.call?.memoryRead?.accesses ?? []).map((access) => access.addressExpr?.valueId),
      ...(node?.call?.memoryWrite?.accesses ?? []).map((access) => access.addressExpr?.valueId),
      ...(node?.intrinsic?.inputs ?? []),
      ...(node?.intrinsic?.memoryRead?.accesses ?? []).map((access) => access.addressExpr?.valueId),
      ...(node?.intrinsic?.memoryWrite?.accesses ?? []).map((access) => access.addressExpr?.valueId),
    ].some((input) => derives(input)),
  };
}

const FP_SIMD_ARGUMENT_REGISTER_PATTERN = /^(?:v|d|s|q|h|b|f|fa|xmm|ymm|zmm)([0-7])$/;
const INT_ARGUMENT_REGISTER_PATTERN = /^(?:arg|param|[a-z])([0-7])$/;
const INDIRECT_RESULT_REGISTER_PATTERN = /^[xw]8$/;

function argumentRegisterSlot(candidate) {
  if (candidate?.kind !== 'state-write') return null;
  const rawRegisterId = String(candidate.variable?.physicalIdentity?.registerId ?? '').toLowerCase();
  // legacy `argN`/`paramN`/`xN` spellings map to `int:argN`; FP/SIMD registers
  // (`v0`..`v7`, `d0`..`d7`, `xmm0`..`xmm7`, etc.) map to `fp:argN` so they
  // never collide with or kill integer argument slots; x86-64 SysV integer
  // argument registers map to their positional `int:argN` slot; indirect
  // result buffer pointer registers (`x8` and its 32-bit lower alias) map to
  // `int:sret` so passing a local stack buffer address blocks no-escape.
  const x86IntSlot = X86_64_ARGUMENT_REGISTER_SLOTS.get(rawRegisterId);
  if (x86IntSlot != null) return `int:${x86IntSlot}`;
  const riscvIntSlot = RISCV_INT_ARGUMENT_REGISTER_SLOTS.get(rawRegisterId);
  if (riscvIntSlot != null) return `int:${riscvIntSlot}`;
  const riscvFpSlot = RISCV_FP_ARGUMENT_REGISTER_SLOTS.get(rawRegisterId);
  if (riscvFpSlot != null) return `fp:${riscvFpSlot}`;
  if (INDIRECT_RESULT_REGISTER_PATTERN.test(rawRegisterId)) return 'int:sret';
  const fpMatch = rawRegisterId.match(FP_SIMD_ARGUMENT_REGISTER_PATTERN);
  if (fpMatch) return `fp:arg${fpMatch[1]}`;
  const intMatch = rawRegisterId.match(INT_ARGUMENT_REGISTER_PATTERN);
  if (intMatch) return `int:arg${intMatch[1]}`;
  return null;
}

function isPartialArgumentRegisterWrite(candidate) {
  if (candidate?.kind !== 'state-write') return false;
  const rawRegisterId = String(candidate.variable?.physicalIdentity?.registerId ?? '').toLowerCase();
  return X86_64_PARTIAL_ARGUMENT_REGISTERS.has(rawRegisterId);
}

function stateWriteMayExposeStack(candidate, stackValues) {
  const valueId = candidate.inputs?.[0];
  const value = stackValues.valuesById.get(String(valueId));
  return stackValues.derives(valueId)
    || value == null
    || value.kind === 'unknown'
    || value.kind === 'undef'
    || stackValues.nodesById.get(String(value.definitionNodeId))?.completeness !== 'complete';
}

function buildStackEscapeCfgIndex(irFunction, cfg, stackValues) {
  const cfgBlockById = new Map((cfg?.blocks ?? []).map((block) => [String(block.id), block]));
  const irBlockById = new Map((irFunction?.blocks ?? []).map((block) => [String(block.id), block]));
  const lastArgWriteByBlock = new Map();
  const writtenArgRegisters = new Set();
  const nodePosByBlock = new Map();
  const firstStackPublishPosByBlock = new Map();
  const blockHasStackPublish = new Set();
  for (const block of irFunction?.blocks ?? []) {
    const blockId = String(block.id);
    const writes = new Map();
    const posMap = new Map();
    const nodeIds = block.nodeIds ?? [];
    for (let index = 0; index < nodeIds.length; index++) {
      const nodeIdStr = String(nodeIds[index]);
      if (!posMap.has(nodeIdStr)) posMap.set(nodeIdStr, index);
      const candidate = stackValues.nodesById.get(nodeIdStr);
      if (!firstStackPublishPosByBlock.has(blockId) && nodePublishesStackAddress(candidate, stackValues)) {
        firstStackPublishPosByBlock.set(blockId, index);
        blockHasStackPublish.add(blockId);
      }
      const register = argumentRegisterSlot(candidate);
      if (register == null) continue;
      writtenArgRegisters.add(register);
      const exposes = stateWriteMayExposeStack(candidate, stackValues);
      if (isPartialArgumentRegisterWrite(candidate)) {
        const prev = writes.get(register);
        writes.set(register, {
          exposed: Boolean(prev?.exposed || exposes),
          killsPrior: Boolean(prev?.killsPrior),
        });
      } else {
        writes.set(register, { exposed: exposes, killsPrior: true });
      }
    }
    nodePosByBlock.set(blockId, posMap);
    if (writes.size > 0) lastArgWriteByBlock.set(blockId, writes);
  }
  const forwardSuccessors = new Map();
  if (blockHasStackPublish.size > 0 || writtenArgRegisters.size > 0) {
    for (const [blockId, cfgBlock] of cfgBlockById) {
      for (const pred of cfgBlock.predecessors ?? []) {
        const predId = String(pred);
        let list = forwardSuccessors.get(predId);
        if (!list) { list = []; forwardSuccessors.set(predId, list); }
        list.push(blockId);
      }
    }
  }
  const stackPublishReachesBlockEntry = new Set();
  if (blockHasStackPublish.size > 0) {
    const queue = [];
    for (const publisherBlockId of blockHasStackPublish) {
      for (const succId of forwardSuccessors.get(publisherBlockId) ?? []) {
        if (!stackPublishReachesBlockEntry.has(succId)) {
          stackPublishReachesBlockEntry.add(succId);
          queue.push(succId);
        }
      }
    }
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor];
      for (const succId of forwardSuccessors.get(current) ?? []) {
        if (!stackPublishReachesBlockEntry.has(succId)) {
          stackPublishReachesBlockEntry.add(succId);
          queue.push(succId);
        }
      }
    }
  }
  const argExposeAtEntryByRegister = new Map();
  const getArgExposeAtEntry = (register) => {
    let exposed = argExposeAtEntryByRegister.get(register);
    if (exposed) return exposed;
    exposed = new Set();
    const queue = [];
    for (const [blockId, writes] of lastArgWriteByBlock) {
      if (writes.get(register)?.exposed === true) {
        for (const succId of forwardSuccessors.get(blockId) ?? []) {
          if (!exposed.has(succId)) {
            exposed.add(succId);
            if (lastArgWriteByBlock.get(succId)?.get(register)?.killsPrior !== true) queue.push(succId);
          }
        }
      }
    }
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor];
      for (const succId of forwardSuccessors.get(current) ?? []) {
        if (!exposed.has(succId)) {
          exposed.add(succId);
          if (lastArgWriteByBlock.get(succId)?.get(register)?.killsPrior !== true) queue.push(succId);
        }
      }
    }
    argExposeAtEntryByRegister.set(register, exposed);
    return exposed;
  };
  return {
    cfgBlockById,
    irBlockById,
    lastArgWriteByBlock,
    writtenArgRegisters,
    nodePosByBlock,
    firstStackPublishPosByBlock,
    stackPublishReachesBlockEntry,
    getArgExposeAtEntry,
    callExposeCache: new Map(),
  };
}

function callMayExposeStackAddress(node, stackValues, escapeCfgIndex) {
  if (node?.kind !== 'call') return false;
  const nodeKey = String(node.id);
  const cached = escapeCfgIndex.callExposeCache.get(nodeKey);
  if (cached !== undefined) return cached;
  const finish = (result) => {
    escapeCfgIndex.callExposeCache.set(nodeKey, result);
    return result;
  };
  const explicitArguments = [
    ...(node.call?.arguments ?? []),
    ...(node.call?.memoryRead?.accesses ?? []).map((access) => access.addressExpr?.valueId),
    ...(node.call?.memoryWrite?.accesses ?? []).map((access) => access.addressExpr?.valueId),
  ];
  if (explicitArguments.some((valueId) => stackValues.derives(valueId))) return finish(true);
  if (escapeCfgIndex.writtenArgRegisters.size === 0) return finish(false);
  const callBlockId = node.blockId == null ? null : String(node.blockId);
  const callCfgBlock = callBlockId == null ? null : escapeCfgIndex.cfgBlockById.get(callBlockId);
  const callIrBlock = callBlockId == null ? null : escapeCfgIndex.irBlockById.get(callBlockId);
  const callPos = callBlockId == null ? -1 : (escapeCfgIndex.nodePosByBlock.get(callBlockId)?.get(nodeKey) ?? -1);
  if (!callCfgBlock || !callIrBlock || callPos < 0) return finish(true);
  // A canonical call summary may omit ABI arguments.  Recover only the
  // reaching argument definitions from canonical Semantic IR + scalar SSA
  // state-write nodes along CFG predecessors; this is still producer
  // evidence, not a projected instruction walk.  A non-stack overwrite only
  // kills earlier definitions on that path, never across sibling branches.
  const killedInCallBlock = new Set();
  for (let index = callPos - 1; index >= 0; index--) {
    const candidate = stackValues.nodesById.get(String(callIrBlock.nodeIds[index]));
    const register = argumentRegisterSlot(candidate);
    if (register == null || killedInCallBlock.has(register)) continue;
    if (stateWriteMayExposeStack(candidate, stackValues)) return finish(true);
    if (!isPartialArgumentRegisterWrite(candidate)) killedInCallBlock.add(register);
  }
  for (const register of escapeCfgIndex.writtenArgRegisters) {
    if (killedInCallBlock.has(register)) continue;
    if (escapeCfgIndex.getArgExposeAtEntry(register).has(callBlockId)) return finish(true);
  }
  return finish(false);
}

function constantSignedOffset(valueId, stackValues) {
  const value = stackValues.valuesById.get(String(valueId ?? ''));
  const def = value?.definitionNodeId == null ? null : stackValues.nodesById.get(String(value.definitionNodeId));
  if (def?.kind !== 'const') return null;
  const raw = def.attributes?.bitvectorValue?.value;
  if (raw == null) return null;
  const widthBits = def.attributes?.bitvectorValue?.widthBits ?? value?.machineType?.widthBits;
  if (!Number.isInteger(widthBits) || widthBits <= 0) return null;
  try {
    return BigInt.asIntN(widthBits, BigInt(raw));
  } catch {
    return null;
  }
}

function stackRootRegisterKind(identity, allowX8FramePointer = false) {
  if (!identity || typeof identity !== 'object') return null;
  const role = String(identity.role ?? identity.storageRole ?? '').toLowerCase();
  if (role === 'frame-pointer') return 'frame-pointer';
  if (role === 'stack-pointer') return 'stack-pointer';
  const registerId = String(identity.physicalId ?? identity.registerId ?? identity.name ?? '').toLowerCase();
  if (isFramePointerRegisterId(registerId, allowX8FramePointer)) return 'frame-pointer';
  if (STACK_POINTER_ONLY_REGISTER_IDS.has(registerId) || registerId.endsWith('_sp')) return 'stack-pointer';
  return null;
}

function provenStackRootOffset(valueId, stackValues, active = new Set()) {
  if (valueId == null) return null;
  const id = String(valueId);
  if (!id || active.has(id)) return null;
  const value = stackValues.valuesById.get(id);
  if (!value) return null;
  const def = value.definitionNodeId == null ? null : stackValues.nodesById.get(String(value.definitionNodeId));
  if (def == null) {
    if (value.kind === 'entry' && value.metadata?.machineValue?.kind === 'register') {
      const rootKind = stackRootRegisterKind(value.metadata.machineValue, stackValues.allowX8FramePointer);
      if (rootKind != null) return { rootKind, offset: 0n };
    }
    return null;
  }
  if (def.kind === 'state-read') {
    const rootKind = stackRootRegisterKind(def.variable?.physicalIdentity, stackValues.allowX8FramePointer);
    if (rootKind != null) return { rootKind, offset: 0n };
  }
  if (def.kind === 'binary' && Array.isArray(def.inputs) && def.inputs.length === 2
    && (def.operator === 'add' || def.operator === 'sub')) {
    const offset = constantSignedOffset(def.inputs[1], stackValues);
    if (offset == null) return null;
    active.add(id);
    const base = provenStackRootOffset(def.inputs[0], stackValues, active);
    active.delete(id);
    if (base == null) return null;
    return {
      rootKind: base.rootKind,
      offset: def.operator === 'add' ? base.offset + offset : base.offset - offset,
    };
  }
  return null;
}

function isProvenLocalFrameSlot(addressValueId, stackValues) {
  const root = provenStackRootOffset(addressValueId, stackValues);
  if (root == null) return false;
  // On downward-growing stacks, only negative offsets from a frame pointer
  // (fp/rbp/ebp/x29) are proven to lie inside the current local frame.
  // Negative offsets from a stack pointer (sp/rsp/esp, i.e. sp - k) reach
  // below the active stack top into callee/red-zone/push space, and
  // non-negative offsets (sp + k) can reach outgoing stack arguments.
  return root.rootKind === 'frame-pointer' && root.offset < 0n;
}

function nodePublishesStackAddress(upstream, stackValues) {
  if (!upstream) return false;
  if (upstream.kind === 'unknown-state-write') return true;
  const stores = [
    ...(upstream.kind === 'store' ? [{ addressValueId: memoryAddressExpr(upstream.memory)?.valueId ?? upstream.inputs?.[0], storedValueId: upstream.inputs?.[1] }] : []),
    ...(upstream.intrinsic?.memoryWrite?.accesses ?? []).map((access) => ({
      addressValueId: access.addressExpr?.valueId,
      storedValueId: access.valueId ?? null,
    })),
  ];
  for (const store of stores) {
    const stored = store.storedValueId;
    if (stored == null || !stackValues.derives(stored)) continue;
    if (!stackValues.derives(store.addressValueId) || !isProvenLocalFrameSlot(store.addressValueId, stackValues)) {
      return true;
    }
  }
  return false;
}

function stackAddressPublishedBeforeCall(node, stackValues, escapeCfgIndex) {
  const callBlockId = node?.blockId == null ? null : String(node.blockId);
  const callCfgBlock = callBlockId == null ? null : escapeCfgIndex.cfgBlockById.get(callBlockId);
  const callIrBlock = callBlockId == null ? null : escapeCfgIndex.irBlockById.get(callBlockId);
  const callPos = callBlockId == null ? -1 : (escapeCfgIndex.nodePosByBlock.get(callBlockId)?.get(String(node.id)) ?? -1);
  if (!callCfgBlock || !callIrBlock || callPos < 0) return true;
  const firstPublishPos = escapeCfgIndex.firstStackPublishPosByBlock.get(callBlockId);
  if (firstPublishPos !== undefined && firstPublishPos < callPos) return true;
  if (escapeCfgIndex.stackPublishReachesBlockEntry.has(callBlockId)) return true;
  return false;
}

function discoverDescriptors(irFunction, cfg, options, fallbackRegion, orderedNodes = null) {
  const descriptors = [];
  const readsByNode = new Map();
  const writesByNode = new Map();
  const add = (descriptor) => {
    descriptors.push(descriptor);
    const target = descriptor.role === 'read' ? readsByNode : writesByNode;
    if (!target.has(descriptor.node.id)) target.set(descriptor.node.id, []);
    target.get(descriptor.node.id).push(descriptor);
  };
  const addSummaryScope = (node, summary, scope, role, sourceKind) => {
    const forceBroad = scopeNeedsBroadAccess(node, summary);
    if (forceBroad || scope.scope === 'all' || scope.scope === 'unknown') {
      add(makeDescriptor(node, role, sourceKind, 0, null, { broad: true, scope, summary, suffix: forceBroad ? 'incomplete-call' : scope.scope }));
      return;
    }
    if (scope.scope !== 'accesses') return;
    scope.accesses.forEach((memory, index) => add(makeDescriptor(node, role, sourceKind, index, memory, { scope, summary })));
  };

  const nodes = orderedNodes ?? nodeOrder(irFunction, cfg, options);
  for (const node of nodes) {
    if (node.kind === 'load') add(makeDescriptor(node, 'read', 'load', 0, node.memory));
    if (node.kind === 'store') add(makeDescriptor(node, 'write', 'store', 0, node.memory));
    if (node.kind === 'call') {
      addSummaryScope(node, node.call, node.call.memoryRead, 'read', 'call');
      addSummaryScope(node, node.call, node.call.memoryWrite, 'write', 'call');
    }
    if (node.kind === 'intrinsic') {
      addSummaryScope(node, node.intrinsic, node.intrinsic.memoryRead, 'read', 'intrinsic');
      addSummaryScope(node, node.intrinsic, node.intrinsic.memoryWrite, 'write', 'intrinsic');
    }
    if (memoryUnknown(node)) {
      add(makeDescriptor(node, 'read', 'unknown-memory-effect', 0, null, { broad: true, suffix: 'unknown-read' }));
      add(makeDescriptor(node, 'write', 'unknown-memory-effect', 0, null, { broad: true, suffix: 'unknown-write' }));
    } else if (node.completeness !== 'complete'
      && node.kind === 'store'
      && (node.unknown?.categories ?? []).some((category) => String(category).toLowerCase().includes('memory'))) {
      add(makeDescriptor(node, 'write', 'unknown-memory-effect', 1, null, { broad: true, suffix: 'partial-store' }));
    }
  }

  const stackValues = stackDerivedValueIds(irFunction);
  let escapeCfgIndex = null;
  const getEscapeCfgIndex = () => {
    if (escapeCfgIndex == null) escapeCfgIndex = buildStackEscapeCfgIndex(irFunction, cfg, stackValues);
    return escapeCfgIndex;
  };
  for (const descriptor of descriptors) {
    if (descriptor.role === 'write' && descriptor.broad
        && (descriptor.sourceKind === 'call'
          || (descriptor.sourceKind === 'unknown-memory-effect' && descriptor.node?.kind === 'call'))
        && !stackValues.nodeHasStackDerivedArgument(descriptor.node)
        && !callMayExposeStackAddress(descriptor.node, stackValues, getEscapeCfgIndex())
        && !stackAddressPublishedBeforeCall(descriptor.node, stackValues, getEscapeCfgIndex())) {
      descriptor.noEscapeStack = true;
    }
  }

  for (const descriptor of descriptors) {
    assertNotAborted(options);
    if (descriptor.broad) {
      descriptor.regions = [fallbackRegion];
      continue;
    }
    descriptor.regions = callResolver(options.resolveRegion, descriptor.memory, {
      function: irFunction,
      cfg,
      node: descriptor.node,
      role: descriptor.role,
      sourceKind: descriptor.sourceKind,
      accessIndex: descriptor.index,
      signal: options.signal,
    }, fallbackRegion);
  }
  return { descriptors, readsByNode, writesByNode };
}
function addRegion(regionById, region) {
  const normalized = createMemoryRegionRef(region);
  const prior = regionById.get(normalized.id);
  if (prior && stableStringify(prior) !== stableStringify(normalized)) fail('memory-ssa-build-conflicting-region-id');
  regionById.set(normalized.id, normalized);
}
function unreachableComponents(cfg, options) {
  const reachable = new Set(reachableBlocks(cfg, cfg.entryBlockId, { signal: options.signal }));
  const unreachable = cfg.blocks.map((block) => block.id).filter((id) => !reachable.has(id)).sort();
  const unreachableSet = new Set(unreachable);
  const byId = new Map(cfg.blocks.map((block) => [block.id, block]));
  const roots = new Set([cfg.entryBlockId]);
  const componentSeedByBlock = new Map();
  const seen = new Set();
  for (const seed of unreachable) {
    if (seen.has(seed)) continue;
    roots.add(seed);
    const stack = [seed];
    seen.add(seed);
    componentSeedByBlock.set(seed, seed);
    while (stack.length) {
      const id = stack.pop();
      const block = byId.get(id);
      const neighbors = [
        ...block.predecessors,
        ...block.successors.map((edge) => edge.to),
      ].filter((value) => unreachableSet.has(value)).sort().reverse();
      for (const next of neighbors) {
        if (seen.has(next)) continue;
        seen.add(next);
        componentSeedByBlock.set(next, seed);
        stack.push(next);
      }
    }
  }
  return Object.freeze({ roots, componentSeedByBlock });
}
function createIndexMinHeap() {
  const heap = [];
  const push = (value) => {
    heap.push(value);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (heap[index] >= heap[parent]) break;
      const tmp = heap[index];
      heap[index] = heap[parent];
      heap[parent] = tmp;
      index = parent;
    }
  };
  const pop = () => {
    if (heap.length === 0) return -1;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && heap[left] < heap[smallest]) smallest = left;
        if (right < heap.length && heap[right] < heap[smallest]) smallest = right;
        if (smallest === index) break;
        const tmp = heap[index];
        heap[index] = heap[smallest];
        heap[smallest] = tmp;
        index = smallest;
      }
    }
    return top;
  };
  return {
    push,
    pop,
    get size() { return heap.length; },
  };
}
function effectSummary(descriptor, relation) {
  const memory = descriptor.memory == null ? null : jsonSafe(descriptor.memory);
  const sequencing = descriptor.memory == null ? null : jsonSafe({
    volatility: descriptor.memory.volatility,
    atomic: descriptor.memory.atomic,
    ordering: descriptor.memory.ordering,
    alignment: descriptor.memory.alignment,
  });
  const out = {
    sourceKind: descriptor.sourceKind,
    role: descriptor.role,
    accessIndex: descriptor.index,
    broad: descriptor.broad,
    relation,
    memory,
    sequencing,
    ...(descriptor.noEscapeStack === true ? { noEscapeStack: true } : {}),
  };
  if (descriptor.scope != null) out.memoryScope = jsonSafe(descriptor.scope);
  if (descriptor.summary != null) {
    if (descriptor.sourceKind === 'call') {
      out.summarySource = descriptor.summary.summarySource;
      out.completeness = descriptor.summary.completeness;
    } else {
      out.determinism = descriptor.summary.determinism;
    }
  }
  return jsonSafe(out);
}
function memoryAccessProof(descriptor, options, identity) {
  const provider = options?.accessProofForDescriptor;
  const raw = isCanonicalAccessProvider(provider) ? provider(descriptor) : null;
  return canonicalAccessProof({
    raw,
    descriptor,
    identity,
    functionId: identity?.functionId ?? descriptor?.node?.functionId ?? null,
    providerCallback: provider,
  });
}

function canonicalConstantValue(semanticValue) {
  const raw = semanticValue?.metadata?.constant ?? null;
  if (raw?.kind !== 'bitvector' || raw.value == null) return null;
  const widthBits = Number(raw.widthBits ?? semanticValue?.machineType?.widthBits);
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0 || widthBits % 8 !== 0) return null;
  const value = memoryInteger(raw.value);
  if (value == null) return null;
  const unsigned = BigInt.asUintN(widthBits, value);
  const signed = BigInt.asIntN(widthBits, value);
  if (value !== unsigned && value !== signed) return null;
  return { value: unsigned, widthBits, semanticValue };
}

/*
 * A memory store often receives a register view (for example the 32-bit
 * narrowed view of a 64-bit constant), so the store operand itself is not a
 * literal Semantic IR value.  Resolve only canonical scalar-SSA edges and
 * simple width-preserving projections.  This is deliberately a producer-side
 * proof: the compatibility layer must not infer a value from projected
 * instructions or recreate a second data-flow engine.
 */
/*
 * Index scalar-SSA renamed uses by source entity and renamed definitions by
 * value id once per build so store-proof resolution does not rescan the full
 * arrays for every store (issue #8982).  The maps keep exactly the same
 * first-match-in-array-order and proof-kind predicates as the previous linear
 * `find` scans; they only make them O(1) per lookup.
 */
function buildScalarSsaIndex(scalarSsa) {
  const usesBySource = new Map();
  for (const use of scalarSsa?.uses ?? []) {
    if (use?.proof?.kind !== 'renamed-use') continue;
    const key = String(use.sourceEntityId);
    if (!usesBySource.has(key)) usesBySource.set(key, use);
  }
  const definitionsByValue = new Map();
  for (const definition of scalarSsa?.definitions ?? []) {
    if (definition?.kind !== 'definition' || definition?.proof?.kind !== 'renamed-definition') continue;
    const key = String(definition.valueId);
    if (!definitionsByValue.has(key)) definitionsByValue.set(key, definition);
  }
  return { usesBySource, definitionsByValue };
}

function canonicalScalarConstant(valueId, valuesById, nodesById, scalarSsa, active = new Set(), scalarIndex = null) {
  const id = String(valueId ?? '');
  if (!id || active.has(id)) return null;
  active.add(id);
  const semanticValue = valuesById.get(id) ?? null;
  const direct = canonicalConstantValue(semanticValue);
  if (direct) {
    active.delete(id);
    return direct;
  }
  const definition = nodesById?.get?.(String(semanticValue?.definitionNodeId)) ?? null;
  if (!definition) {
    active.delete(id);
    return null;
  }
  if (definition.kind === 'state-read') {
    const index = scalarIndex ?? buildScalarSsaIndex(scalarSsa);
    const scalarUse = scalarSsa?.uses == null ? null : index.usesBySource.get(String(definition.id)) ?? null;
    const scalarDefinition = scalarUse == null || scalarSsa?.definitions == null ? null
      : index.definitionsByValue.get(String(scalarUse.valueId)) ?? null;
    const sourceSemanticValueId = scalarDefinition?.proof?.sourceSemanticValueId ?? null;
    const source = sourceSemanticValueId == null ? null : valuesById.get(String(sourceSemanticValueId));
    const sourceConstant = source == null ? null
      : canonicalScalarConstant(source.id, valuesById, nodesById, scalarSsa, active, scalarIndex ?? index);
    if (sourceConstant) {
      active.delete(id);
      return {
        ...sourceConstant,
        scalarSsaUseId: scalarUse.useId,
        scalarSsaDefinitionId: scalarDefinition.definitionId,
        scalarSsaDigest: null,
      };
    }
    active.delete(id);
    return null;
  }
  const projectionKinds = new Set(['trunc', 'truncate', 'zext', 'zero-extend', 'sext', 'sign-extend', 'extend', 'copy', 'move', 'bitcast', 'identity']);
  if (!projectionKinds.has(String(definition.kind).toLowerCase()) || !Array.isArray(definition.inputs)
      || definition.inputs.length !== 1) {
    active.delete(id);
    return null;
  }
  const input = canonicalScalarConstant(definition.inputs[0], valuesById, nodesById, scalarSsa, active, scalarIndex);
  if (!input) {
    active.delete(id);
    return null;
  }
  const outputWidth = Number(semanticValue?.machineType?.widthBits);
  if (!Number.isSafeInteger(outputWidth) || outputWidth <= 0 || outputWidth % 8 !== 0) {
    active.delete(id);
    return null;
  }
  let value = input.value;
  const kind = String(definition.kind).toLowerCase();
  if (kind === 'sext' || kind === 'sign-extend') value = BigInt.asIntN(input.widthBits, value);
  value = BigInt.asUintN(outputWidth, value);
  active.delete(id);
  return { ...input, value, widthBits: outputWidth };
}

function canonicalStoreOperand(node, valuesById, identity, functionId, memorySsaEntityId, scalarSsa = null, nodesById = null, scalarIndex = null) {
  if (node?.kind !== 'store' || !Array.isArray(node.inputs) || node.inputs.length !== 2) return null;
  const addressValueId = memoryAddressExpr(node.memory)?.valueId ?? null;
  if (addressValueId == null || String(node.inputs[0]) !== String(addressValueId)) return null;
  const valueId = node.inputs[1];
  const semanticValue = valuesById.get(String(valueId)) ?? null;
  const widthBits = Number(node.memory?.widthBits);
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0 || widthBits % 8 !== 0 || !semanticValue) return null;
  if (semanticValue.machineType?.kind === 'address') {
    if (Number(semanticValue.machineType?.widthBits) !== widthBits) return null;
    return canonicalStoreValueProof({
      semanticValue,
      memorySsaEntityId,
      valueId,
      sourceEntityId: node.id,
      value: null,
      widthBits,
      identity,
      functionId,
    });
  }
  if (semanticValue.machineType?.kind !== 'bitvector'
      || Number(semanticValue.machineType?.widthBits) !== widthBits) return null;
  const resolved = canonicalScalarConstant(valueId, valuesById, nodesById, scalarSsa, new Set(), scalarIndex);
  if (!resolved || resolved.widthBits !== widthBits) return null;
  return canonicalStoreValueProof({
    semanticValue,
    memorySsaEntityId,
    valueId,
    sourceEntityId: node.id,
    value: resolved.value,
    widthBits,
    identity,
    functionId,
    ...(resolved.semanticValue?.id === semanticValue.id ? {} : {
      resolvedSemanticValue: resolved.semanticValue,
      resolvedValueId: resolved.semanticValue.id,
      scalarSsaDefinitionId: resolved.scalarSsaDefinitionId,
      scalarSsaUseId: resolved.scalarSsaUseId,
      scalarSsaDigest: identity?.scalarSsaDigest ?? resolved.scalarSsaDigest,
    }),
  });
}
function eventKind(descriptor, relation) {
  if (descriptor.sourceKind === 'call') return 'call-clobber';
  if (descriptor.sourceKind === 'intrinsic') return 'intrinsic-clobber';
  if (descriptor.sourceKind === 'unknown-memory-effect') return 'unknown-clobber';
  if (relation === 'must') return 'memory-def';
  if (relation === 'may') return 'may-alias-clobber';
  return 'unknown-clobber';
}
function definitionRelation(kind, relation) {
  if (kind === 'unknown-clobber') return 'unknown';
  return relation;
}

export function buildMemorySsa(irFunction, cfg, options = {}) {
  assertNotAborted(options);
  functionAndCfgMatch(irFunction, cfg);
  const tick = createCounter(options, 'maxWorkItems');
  const aliasTick = createCounter(options, 'maxAliasQueries');
  const fallbackRegion = defaultUnknownRegion(irFunction.functionId);
  const orderedNodes = nodeOrder(irFunction, cfg, options);
  const { descriptors, readsByNode, writesByNode } = discoverDescriptors(irFunction, cfg, options, fallbackRegion, orderedNodes);
  const nodeOrderById = new Map(orderedNodes.map((node, index) => [node.id, index]));
  const semanticValueById = new Map((irFunction.values ?? []).map((value) => [String(value.id), value]));
  const irNodeById = new Map((irFunction.nodes ?? []).map((candidate) => [String(candidate.id), candidate]));
  const scalarSsaIndex = options.ssa == null ? null : buildScalarSsaIndex(options.ssa);

  const regionById = new Map();
  for (const region of options.regions ?? []) addRegion(regionById, region);
  for (const descriptor of descriptors) for (const region of descriptor.regions) addRegion(regionById, region);
  // Region identity belongs to the canonical resolver. A stack-derived
  // value may have a different root, a dynamic offset, or lost provenance.
  // Borrowing a region from another access based on displacement/width alone
  // would issue a false must-alias/forwarding proof (#4388). Access qualifiers
  // are established independently by the canonical access provider below.
  if (!regionById.size) addRegion(regionById, fallbackRegion);
  if (regionById.size > budgetLimit(options, 'maxRegions')) fail('memory-ssa-build-budget-exceeded-maxRegions');
  const regions = [...regionById.values()].sort((a, b) => compareText(a.id, b.id));
  const regionIds = regions.map((region) => region.id);
  // The serialized identity describes the canonical build, but is not an
  // authority for publication. The exact artifact object is bound privately
  // below; copying or re-signing its fields cannot copy that binding.
  // Snapshot provenance is validated before it is published or jsonSafe'd: the
  // identity block survives structured values, and a structured `snapshotId`
  // there would otherwise be re-coerced by every consumer that compares it
  // against the artifact (#8804).
  if (options.identity?.snapshotId != null) {
    canonicalSnapshotId(options.identity.snapshotId, 'memory-ssa-identity-snapshot-id-invalid');
  }
  const identity = deepFreeze(jsonSafe(options.identity ?? {
    functionId: irFunction.functionId,
    memorySsaBuildVersion: MEMORY_SSA_BUILD_VERSION,
    analyzerVersion: MEMORY_SSA_BUILD_VERSION,
  }));
  const identityDigest = canonicalIdentityDigest(identity);
  const accessProofCache = new Map();
  const cachedMemoryAccessProof = (descriptor) => {
    if (accessProofCache.has(descriptor)) return accessProofCache.get(descriptor);
    const proof = memoryAccessProof(descriptor, options, identity);
    accessProofCache.set(descriptor, proof);
    return proof;
  };

  // The Semantic IR access provider is the canonical producer for the
  // decoder's intentionally-unknown ordinary-access qualifiers. Normalize the
  // descriptor before publishing metadata so the proof and its sequencing
  // witness describe the same current access. No arbitrary callback may close
  // this gap: only the canonical family/provider shape is accepted.
  for (const descriptor of descriptors) {
    if (!descriptor.memory || descriptor.memory.addressSpace !== 'memory') continue;
    const proof = memoryAccessProof(descriptor, options, identity);
    if (!proof
        || proof.volatility !== false || proof.atomic !== false
        || (proof.ordering != null && proof.ordering !== 'unknown')) {
      accessProofCache.set(descriptor, proof);
      continue;
    }
    const alreadyNormalized = descriptor.memory.volatility === false
      && descriptor.memory.atomic === false
      && descriptor.memory.ordering != null;
    if (alreadyNormalized) {
      accessProofCache.set(descriptor, proof);
      continue;
    }
    descriptor.memory = {
      ...descriptor.memory,
      volatility: false,
      atomic: false,
      ordering: descriptor.memory.ordering ?? 'unknown',
    };
  }

  const regionAccessedBounds = new Map();
  for (const descriptor of descriptors) {
    tick();
    for (const region of descriptor.regions) {
      tick();
      let entry = regionAccessedBounds.get(region.id);
      if (!entry) {
        entry = { unbounded: false, spans: [] };
        regionAccessedBounds.set(region.id, entry);
      }
      if (entry.unbounded) continue;
      if (!descriptor.memory || descriptor.broad) {
        entry.unbounded = true;
        continue;
      }
      const base = memoryRegionBase(region);
      const widthBits = Number(descriptor.memory.widthBits);
      const disp = memoryAccessDisplacement(region, descriptor.node);
      if (base == null || disp == null || !Number.isSafeInteger(widthBits) || widthBits <= 0 || widthBits % 8 !== 0) {
        entry.unbounded = true;
        continue;
      }
      const start = base + disp;
      const end = start + BigInt(widthBits / 8);
      entry.spans.push({ start, end });
    }
  }
  const regionMetaById = new Map(regions.map((region) => {
    const base = memoryRegionBase(region);
    const domain = memoryRegionDomain(region);
    const bounds = regionAccessedBounds.get(region.id);
    const byteRange = bounds ? observedByteRange(bounds, domain, tick) : memoryRegionByteRange(region);
    return [region.id, { base, domain, byteRange }];
  }));
  const aliasCache = new Map();
  const aliasNoProofCache = new Map();
  const queryAlias = (left, right, purpose, skipProofIfNo = false) => {
    const key = `${left.key}\u0000${right.key}\u0000${purpose}`;
    if (aliasCache.has(key)) return aliasCache.get(key);
    if (skipProofIfNo && aliasNoProofCache.has(key)) return aliasNoProofCache.get(key);
    aliasTick();
    let raw = null;
    if (typeof options.querySpecialAlias === 'function') {
      raw = options.querySpecialAlias(left.region, right.region, {
        function: irFunction,
        cfg,
        left,
        right,
        purpose,
        signal: options.signal,
        ssa: options.ssa ?? null,
        rootDescriptorProvider: options.rootDescriptorProvider ?? null,
      });
      if (raw && typeof raw.then === 'function') fail('memory-ssa-build-async-special-alias-query-unsupported');
    }
    if (raw == null && typeof options.queryAlias === 'function') {
      raw = options.queryAlias(left.region, right.region, {
        function: irFunction,
        cfg,
        left,
        right,
        purpose,
        signal: options.signal,
        ssa: options.ssa ?? null,
        rootDescriptorProvider: options.rootDescriptorProvider ?? null,
      });
      if (raw && typeof raw.then === 'function') fail('memory-ssa-build-async-alias-query-unsupported');
    }
    if (raw == null) raw = 'unknown';
    const result = normalizeAliasResult(raw);
    if (skipProofIfNo && result.relation === 'no') {
      result.proof = null;
      aliasNoProofCache.set(key, result);
      return result;
    }
    const canonicalProof = canonicalAliasProof({
      result,
      identity,
      functionId: irFunction.functionId,
      leftRegionId: left?.region?.id,
      rightRegionId: right?.region?.id,
      sourceEntityIds: [left?.descriptor?.node?.id, right?.descriptor?.node?.id],
      purpose,
    });
    result.proof = canonicalProof;
    aliasCache.set(key, result);
    return result;
  };
  const descriptorToRegionAlias = (descriptor, targetRegion, purpose) => {
    const skipProofIfNo = purpose === 'write-region-impact' && descriptor.regions.length === 1;
    if (skipProofIfNo) {
      const sourceRegion = descriptor.regions[0];
      const queried = queryAlias(
        { key: `${descriptor.key}\u0000${sourceRegion.id}`, region: sourceRegion, descriptor },
        { key: `region\u0000${targetRegion.id}`, region: targetRegion, descriptor: null },
        purpose,
        true,
      );
      if (queried.relation === 'no') return queried;
      const refined = rangeDisjointAlias(
        descriptor,
        sourceRegion,
        targetRegion,
        queried,
        purpose,
        identity,
        irFunction.functionId,
        regionMetaById,
        true,
      );
      if (refined.relation === 'no') return refined;
      return combineAliasResults([refined]);
    }
    return combineAliasResults(
      descriptor.regions.map((sourceRegion) => {
        const queried = queryAlias(
          { key: `${descriptor.key}\u0000${sourceRegion.id}`, region: sourceRegion, descriptor },
          { key: `region\u0000${targetRegion.id}`, region: targetRegion, descriptor: null },
          purpose,
        );
        return rangeDisjointAlias(
          descriptor,
          sourceRegion,
          targetRegion,
          queried,
          purpose,
          identity,
          irFunction.functionId,
          regionMetaById,
        );
      }),
    );
  };
  const descriptorAlias = (leftDescriptor, rightDescriptor, purpose) => {
    const results = [];
    for (const leftRegion of leftDescriptor.regions) {
      for (const rightRegion of rightDescriptor.regions) {
        results.push(queryAlias(
          { key: `${leftDescriptor.key}\u0000${leftRegion.id}`, region: leftRegion, descriptor: leftDescriptor },
          { key: `${rightDescriptor.key}\u0000${rightRegion.id}`, region: rightRegion, descriptor: rightDescriptor },
          purpose,
        ));
      }
    }
    return combineAliasResults(results);
  };

  const eventsByNode = new Map();
  const eventById = new Map();
  for (const node of orderedNodes) {
    const writes = writesByNode.get(node.id) ?? [];
    for (const descriptor of writes) {
      for (const region of regions) {
        if (descriptor.noEscapeStack && String(region.kind).startsWith('stack')) continue;
        tick();
        const alias = descriptorToRegionAlias(descriptor, region, 'write-region-impact');
        if (alias.relation === 'no') continue;
        const kind = eventKind(descriptor, alias.relation);
        const id = entityId('memdef', {
          functionId: irFunction.functionId,
          nodeId: node.id,
          descriptorKey: descriptor.key,
          regionId: region.id,
          kind,
          relation: definitionRelation(kind, alias.relation),
        });
        const event = {
          id,
          kind,
          regionId: region.id,
          blockId: node.blockId,
          descriptor,
          aliasRelation: definitionRelation(kind, alias.relation),
          aliasProof: alias.proof,
        };
        if (!eventsByNode.has(node.id)) eventsByNode.set(node.id, []);
        eventsByNode.get(node.id).push(event);
        eventById.set(id, event);
      }
    }
  }
  for (const events of eventsByNode.values()) {
    events.sort((a, b) => a.descriptor.index - b.descriptor.index
      || compareText(a.descriptor.key, b.descriptor.key)
      || compareText(a.regionId, b.regionId)
      || compareText(a.id, b.id));
  }

  const entryDefinitionIds = new Map(regionIds.map((regionId) => [
    regionId,
    entityId('memdef', { functionId: irFunction.functionId, regionId, kind: 'entry' }),
  ]));
  const phiId = (blockId, regionId) => entityId('memphi', {
    functionId: irFunction.functionId,
    blockId,
    regionId,
  });
  const cfgBlockById = new Map(cfg.blocks.map((block) => [block.id, block]));
  const irBlockById = new Map(irFunction.blocks.map((block) => [block.id, block]));
  const traversal = deterministicTraversal(cfg, { signal: options.signal, includeUnreachable: true });
  const unreachableInfo = unreachableComponents(cfg, options);
  const syntheticRoots = unreachableInfo.roots;
  const componentSeedByBlock = unreachableInfo.componentSeedByBlock;
  const componentSeeds = [...new Set(componentSeedByBlock.values())].sort();
  const unreachableEntryDefinitionIds = new Map(componentSeeds.map((componentSeed) => [
    componentSeed,
    new Map(regionIds.map((regionId) => [
      regionId,
      entityId('memdef', {
        functionId: irFunction.functionId,
        regionId,
        blockId: componentSeed,
        kind: 'unreachable-entry',
      }),
    ])),
  ]));
  const seedDefinitionIdFor = (blockId, regionId) => {
    const componentSeed = componentSeedByBlock.get(blockId);
    return componentSeed == null
      ? entryDefinitionIds.get(regionId)
      : unreachableEntryDefinitionIds.get(componentSeed).get(regionId);
  };
  const blockCount = traversal.length;
  const regionCount = regionIds.length;
  const blockIndexById = new Map(traversal.map((blockId, index) => [blockId, index]));
  const regionIndexById = new Map(regionIds.map((regionId, index) => [regionId, index]));
  const predIndices = traversal.map((blockId) => cfgBlockById.get(blockId).predecessors.map((pred) => blockIndexById.get(pred)));
  const succSets = Array.from({ length: blockCount }, () => new Set());
  for (let b = 0; b < blockCount; b += 1) {
    const preds = predIndices[b];
    for (let p = 0; p < preds.length; p += 1) {
      const predIdx = preds[p];
      if (predIdx != null) succSets[predIdx].add(b);
    }
  }
  const succIndices = succSets.map((set) => [...set].sort((a, b) => a - b));
  const isSyntheticRoot = new Uint8Array(blockCount);
  const blockComponentSeed = new Array(blockCount);
  for (let b = 0; b < blockCount; b += 1) {
    const blockId = traversal[b];
    isSyntheticRoot[b] = syntheticRoots.has(blockId) ? 1 : 0;
    blockComponentSeed[b] = componentSeedByBlock.get(blockId) ?? null;
  }
  const hasUnreachableComponents = componentSeeds.length > 0;
  const blockWritesByRegion = Array.from({ length: regionCount }, () => new Map());
  for (let b = 0; b < blockCount; b += 1) {
    const irBlock = irBlockById.get(traversal[b]);
    for (const nodeId of irBlock.nodeIds) {
      for (const event of eventsByNode.get(nodeId) ?? []) {
        tick();
        blockWritesByRegion[regionIndexById.get(event.regionId)].set(b, event.id);
      }
    }
  }
  const seedDefForIndex = (bIdx, rIdx) => {
    const componentSeed = blockComponentSeed[bIdx];
    const regionId = regionIds[rIdx];
    return componentSeed == null
      ? entryDefinitionIds.get(regionId)
      : unreachableEntryDefinitionIds.get(componentSeed).get(regionId);
  };

  const maxRounds = budgetLimit(options, 'maxRounds', Math.max(32, cfg.blocks.length * 4 + 16));
  const regionInDefs = new Array(regionCount).fill(null);
  const regionOutDefs = new Array(regionCount).fill(null);
  const phiRegionsByBlock = Array.from({ length: blockCount }, () => []);
  const inCurrent = new Uint8Array(blockCount);
  const inNext = new Uint8Array(blockCount);
  const currentHeap = createIndexMinHeap();
  const phiSentinels = Array.from({ length: blockCount }, (_, b) => Symbol(b));
  const flow = wasmMemoryFlow(predIndices, succIndices, isSyntheticRoot, blockWritesByRegion,
    hasUnreachableComponents, seedDefForIndex, phiSentinels, maxRounds);

  for (let rIdx = 0; rIdx < regionCount; rIdx += 1) {
    const regionId = regionIds[rIdx];
    const writes = blockWritesByRegion[rIdx];
    if (writes.size === 0 && !hasUnreachableComponents) continue;
    const batch = flow?.get(rIdx);
    const inDefs = batch?.incoming ?? new Array(blockCount);
    const outDefs = batch?.outgoing ?? new Array(blockCount);
    if (batch) {
      // REG-MEMORY-FLOW: never skip cancellation or limit checks, including
      // the final no-change pass over cyclic phis. Tests cover exact counts.
      for (let i = 0; i < batch.ticks; i++) tick();
    } else {
      for (let b = 0; b < blockCount; b += 1) {
        const seed = seedDefForIndex(b, rIdx);
        inDefs[b] = seed;
        outDefs[b] = seed;
      }
      for (const b of writes.keys()) {
        if (!inCurrent[b]) {
          inCurrent[b] = 1;
          currentHeap.push(b);
        }
      }
      if (hasUnreachableComponents) {
        for (let b = 0; b < blockCount; b += 1) {
          if (inCurrent[b]) continue;
          const seed = outDefs[b];
          const preds = predIndices[b];
          for (let p = 0; p < preds.length; p += 1) {
            if (outDefs[preds[p]] !== seed) {
              inCurrent[b] = 1;
              currentHeap.push(b);
              break;
            }
          }
        }
      }
      if (currentHeap.size > 0) {
        let converged = false;
        let nextDirty = [];
        for (let round = 0; round < maxRounds; round += 1) {
          let roundChanged = false;
          while (currentHeap.size > 0) {
            const b = currentHeap.pop();
            inCurrent[b] = 0;
            tick();
            const preds = predIndices[b];
            let firstVal = null;
            let hasMultiple = false;
            for (let p = 0; p < preds.length; p += 1) {
              const val = outDefs[preds[p]];
              if (firstVal === null) firstVal = val;
              else if (val !== firstVal) {
                hasMultiple = true;
                break;
              }
            }
            if (!hasMultiple && (isSyntheticRoot[b] || preds.length === 0)) {
              const seed = seedDefForIndex(b, rIdx);
              if (firstVal === null) firstVal = seed;
              else if (seed !== firstVal) hasMultiple = true;
            }
            const merged = hasMultiple ? phiSentinels[b] : firstVal;
            inDefs[b] = merged;
            const nextOut = writes.get(b) ?? merged;
            if (nextOut !== outDefs[b]) {
              outDefs[b] = nextOut;
              roundChanged = true;
              const succs = succIndices[b];
              for (let s = 0; s < succs.length; s += 1) {
                const succ = succs[s];
                if (succ > b) {
                  if (!inCurrent[succ]) {
                    inCurrent[succ] = 1;
                    currentHeap.push(succ);
                  }
                } else if (!inNext[succ]) {
                  inNext[succ] = 1;
                  nextDirty.push(succ);
                }
              }
            }
          }
          if (!roundChanged || nextDirty.length === 0) {
            converged = true;
            break;
          }
          for (let i = 0; i < nextDirty.length; i += 1) {
            const idx = nextDirty[i];
            inNext[idx] = 0;
            if (!inCurrent[idx]) {
              inCurrent[idx] = 1;
              currentHeap.push(idx);
            }
          }
          nextDirty = [];
        }
        if (!converged) fail('memory-ssa-build-did-not-converge');
      }
      // Collapse any remaining trivial/cyclic self-referential phis (e.g. nested read-only loops).
      let simplifiedPhi = true;
      while (simplifiedPhi) {
        tick();
        simplifiedPhi = false;
        for (let b = 0; b < blockCount; b += 1) {
          tick();
          const selfPhi = phiSentinels[b];
          if (inDefs[b] !== selfPhi) continue;
          const preds = predIndices[b];
          let uniqueVal = null;
          let trivial = true;
          for (let p = 0; p < preds.length; p += 1) {
            tick();
            const val = outDefs[preds[p]];
            if (val === selfPhi) continue;
            if (uniqueVal === null) uniqueVal = val;
            else if (val !== uniqueVal) { trivial = false; break; }
          }
          if (trivial && (isSyntheticRoot[b] || preds.length === 0)) {
            const seed = seedDefForIndex(b, rIdx);
            if (uniqueVal === null) uniqueVal = seed;
            else if (seed !== uniqueVal) trivial = false;
          }
          if (trivial && uniqueVal !== null) {
            for (let k = 0; k < blockCount; k += 1) {
              tick();
              if (inDefs[k] === selfPhi) inDefs[k] = uniqueVal;
              if (outDefs[k] === selfPhi) outDefs[k] = uniqueVal;
            }
            simplifiedPhi = true;
          }
        }
      }
    }
    const phiIdBySentinel = new Map();
    for (let b = 0; b < blockCount; b += 1) {
      if (inDefs[b] === phiSentinels[b]) {
        const canonicalId = phiId(traversal[b], regionId);
        phiIdBySentinel.set(phiSentinels[b], canonicalId);
        phiRegionsByBlock[b].push(rIdx);
      }
    }
    if (phiIdBySentinel.size > 0) {
      for (let b = 0; b < blockCount; b += 1) {
        if (typeof inDefs[b] === 'symbol') inDefs[b] = phiIdBySentinel.get(inDefs[b]);
        if (typeof outDefs[b] === 'symbol') outDefs[b] = phiIdBySentinel.get(outDefs[b]);
      }
    }
    regionInDefs[rIdx] = inDefs;
    regionOutDefs[rIdx] = outDefs;
  }
  const getInDef = (bIdx, rIdx) => (regionInDefs[rIdx] ? regionInDefs[rIdx][bIdx] : seedDefForIndex(bIdx, rIdx));
  const getOutDef = (bIdx, rIdx) => (regionOutDefs[rIdx] ? regionOutDefs[rIdx][bIdx] : seedDefForIndex(bIdx, rIdx));

  const definitions = [];
  const definitionById = new Map();
  const addDefinition = (definition) => {
    if (definitionById.has(definition.id)) return;
    definitionById.set(definition.id, definition);
    definitions.push(definition);
  };
  for (const region of regions) {
    const id = entryDefinitionIds.get(region.id);
    addDefinition({
      id,
      kind: 'entry',
      regionId: region.id,
      // This is boundary memory, not an instruction in the CFG entry block.
      // It also seeds unreachable roots, which the live entry cannot dominate.
      // Keep real writes and phis pinned to their actual defining blocks.
      blockId: null,
      previousDefinitionIds: [],
      incoming: [],
      aliasRelation: null,
      sourceEntityId: irFunction.functionId,
      origin: transformOrigin(irFunction.origin, {
        ruleId: 'initial-memory-version',
        consumedEntityIds: [irFunction.functionId],
        producedEntityIds: [id],
        proofKind: 'initial-memory-version',
      }),
      proof: { kind: 'initial-memory-version' },
    });
  }
  for (const region of regions) {
    for (const componentSeed of componentSeeds) {
      const id = unreachableEntryDefinitionIds.get(componentSeed).get(region.id);
      addDefinition({
        id,
        kind: 'entry',
        regionId: region.id,
        blockId: null,
        previousDefinitionIds: [],
        incoming: [],
        aliasRelation: null,
        sourceEntityId: irFunction.functionId,
        origin: transformOrigin(irFunction.origin, {
          ruleId: 'unreachable-initial-memory-version',
          consumedEntityIds: [irFunction.functionId, componentSeed],
          producedEntityIds: [id],
          proofKind: 'unreachable-initial-memory-version',
        }),
        proof: { kind: 'unreachable-initial-memory-version', seedBlockId: componentSeed },
      });
    }
  }
  for (let bIdx = 0; bIdx < blockCount; bIdx += 1) {
    const blockId = traversal[bIdx];
    const block = cfgBlockById.get(blockId);
    const phiRegions = phiRegionsByBlock[bIdx];
    for (let p = 0; p < phiRegions.length; p += 1) {
      const rIdx = phiRegions[p];
      const regionId = regionIds[rIdx];
      const expectedPhiId = getInDef(bIdx, rIdx);
      const incoming = block.predecessors.map((pred) => ({
        predecessorBlockId: pred,
        definitionId: getOutDef(blockIndexById.get(pred), rIdx),
      }));
      const previousDefinitionIds = isSyntheticRoot[bIdx]
        ? [seedDefForIndex(bIdx, rIdx)]
        : [];
      const baseOrigin = irBlockById.get(blockId)?.origin ?? irFunction.origin;
      addDefinition({
        id: expectedPhiId,
        kind: 'memory-phi',
        regionId,
        blockId,
        previousDefinitionIds,
        incoming,
        aliasRelation: null,
        sourceEntityId: blockId,
        origin: transformOrigin(baseOrigin, {
          ruleId: 'memory-merge',
          consumedEntityIds: [...previousDefinitionIds, ...incoming.map((item) => item.definitionId)],
          producedEntityIds: [expectedPhiId],
          proofKind: 'cfg-memory-merge',
        }),
        proof: { kind: 'cfg-memory-merge', syntheticEntry: Boolean(isSyntheticRoot[bIdx]) },
      });
    }
  }
  for (let bIdx = 0; bIdx < blockCount; bIdx += 1) {
    const blockId = traversal[bIdx];
    const blockOverrides = new Map();
    const block = irBlockById.get(blockId);
    for (const nodeId of block.nodeIds) {
      for (const event of eventsByNode.get(nodeId) ?? []) {
        const prior = blockOverrides.has(event.regionId)
          ? blockOverrides.get(event.regionId)
          : getInDef(bIdx, regionIndexById.get(event.regionId));
        const id = event.id;
        addDefinition({
          id,
          kind: event.kind,
          regionId: event.regionId,
          blockId,
          previousDefinitionIds: prior == null ? [] : [prior],
          incoming: [],
          aliasRelation: event.aliasRelation,
          sourceEntityId: event.descriptor.node.id,
          origin: transformOrigin(event.descriptor.node.origin, {
            ruleId: event.kind,
            consumedEntityIds: [event.descriptor.node.id, ...(prior == null ? [] : [prior])],
            producedEntityIds: [id],
            proofKind: event.kind === 'memory-def' ? 'must-alias-memory-write' : 'conservative-memory-clobber',
          }),
          effectSummary: effectSummary(event.descriptor, event.aliasRelation),
          proof: {
            kind: event.kind === 'memory-def' ? 'must-alias-memory-write' : 'conservative-memory-clobber',
            version: MEMORY_SSA_PROOF_VERSION,
            aliasRelation: event.aliasRelation,
            providerProof: event.aliasProof,
          },
        });
        blockOverrides.set(event.regionId, id);
      }
    }
  }

  if (definitions.length > budgetLimit(options, 'maxDefinitions')) fail('memory-ssa-build-budget-exceeded-maxDefinitions');

  const sourceDescriptorByDefinitionId = new Map([...eventById.entries()].map(([id, event]) => [id, event.descriptor]));
  const reachingForRead = (readDescriptor, startDefinitionId) => {
    let definitionId = startDefinitionId;
    let v0 = null;
    let v1 = null;
    let v2 = null;
    let step = 0;
    let visited = null;
    while (definitionId != null) {
      tick();
      if (visited !== null) {
        if (visited.has(definitionId)) return { definitionId, relation: 'unknown' };
        visited.add(definitionId);
      } else if (step === 0) {
        v0 = definitionId;
        step = 1;
      } else if (step === 1) {
        if (definitionId === v0) return { definitionId, relation: 'unknown' };
        v1 = definitionId;
        step = 2;
      } else if (step === 2) {
        if (definitionId === v0 || definitionId === v1) return { definitionId, relation: 'unknown' };
        v2 = definitionId;
        step = 3;
      } else {
        if (definitionId === v0 || definitionId === v1 || definitionId === v2) {
          return { definitionId, relation: 'unknown' };
        }
        visited = new Set([v0, v1, v2, definitionId]);
      }
      const definition = definitionById.get(definitionId);
      if (!definition) fail('memory-ssa-build-missing-definition');
      const sourceDescriptor = sourceDescriptorByDefinitionId.get(definitionId);
      if (!sourceDescriptor) return { definitionId, relation: 'unknown' };
      const alias = descriptorAlias(readDescriptor, sourceDescriptor, 'read-reaches-write');
      if (alias.relation !== 'no') return { definitionId, relation: alias.relation, proof: alias.proof };
      if (definition.previousDefinitionIds.length !== 1) return { definitionId, relation: 'unknown', proof: alias.proof };
      definitionId = definition.previousDefinitionIds[0];
    }
    fail('memory-ssa-build-read-without-initial-definition');
  };

  const conservativeWriteRegionIds = new Set();
  for (let i = 0; i < descriptors.length; i += 1) {
    const descriptor = descriptors[i];
    if (descriptor.role !== 'write') continue;
    if ((descriptor.sourceKind === 'call'
        || (descriptor.sourceKind === 'unknown-memory-effect' && descriptor.node?.kind === 'call'))
      && descriptor.noEscapeStack === true) continue;
    for (let j = 0; j < descriptor.regions.length; j += 1) {
      conservativeWriteRegionIds.add(descriptor.regions[j].id);
    }
  }

  const descriptorSnapshots = new Map();
  const snapshotForDescriptor = (descriptor) => {
    let snap = descriptorSnapshots.get(descriptor);
    if (snap) return snap;
    const memory = descriptor.memory == null ? null : deepFreeze(jsonSafe(descriptor.memory));
    const sequencing = descriptor.memory == null ? null : deepFreeze(jsonSafe({
      volatility: descriptor.memory.volatility,
      atomic: descriptor.memory.atomic,
      ordering: descriptor.memory.ordering,
      alignment: descriptor.memory.alignment,
    }));
    const origin = deepFreeze(jsonSafe(descriptor.node.origin));
    snap = { memory, sequencing, origin };
    descriptorSnapshots.set(descriptor, snap);
    return snap;
  };

  const maxUsesBudget = budgetLimit(options, 'maxUses');
  const uses = [];
  const accessMetadata = [];
  const byteCoverage = [];
  for (let bIdx = 0; bIdx < blockCount; bIdx += 1) {
    const blockId = traversal[bIdx];
    const blockOverrides = new Map();
    const currentDefForRegion = (regionId) => (blockOverrides.has(regionId)
      ? blockOverrides.get(regionId)
      : getInDef(bIdx, regionIndexById.get(regionId)));
    const block = irBlockById.get(blockId);
    for (const nodeId of block.nodeIds) {
      const nodeReads = readsByNode.get(nodeId) ?? [];
      for (const descriptor of nodeReads) {
        let uniqueTargets;
        if (descriptor.broad) {
          uniqueTargets = regions;
        } else if (descriptor.regions.length <= 1) {
          uniqueTargets = descriptor.regions;
        } else {
          uniqueTargets = [...new Map(descriptor.regions.map((region) => [region.id, region])).values()].sort((a, b) => compareText(a.id, b.id));
        }
        const descriptorSnap = snapshotForDescriptor(descriptor);
        for (const region of uniqueTargets) {
          tick();
          const reaching = reachingForRead(descriptor, currentDefForRegion(region.id));
          const id = entityId('memuse', {
            functionId: irFunction.functionId,
            nodeId,
            descriptorKey: descriptor.key,
            regionId: region.id,
          });
          uses.push({
            id,
            regionId: region.id,
            reachingDefinitionId: reaching.definitionId,
            aliasRelation: reaching.relation === 'no' ? 'unknown' : reaching.relation,
            blockId,
            sourceEntityId: descriptor.node.id,
            origin: transformOrigin(descriptor.node.origin, {
              ruleId: 'memory-use',
              consumedEntityIds: [descriptor.node.id, reaching.definitionId],
              producedEntityIds: [id],
              proofKind: 'memory-use-def-link',
            }),
          });
          if (uses.length > maxUsesBudget) fail('memory-ssa-build-budget-exceeded-maxUses');
          const byteRange = memoryByteRange(region, descriptor.memory, descriptor.node);
          if (descriptor.sourceKind === 'load') {
            const stackRoot = descriptor.regions.some((r) => String(r.kind).startsWith('stack'));
            const regionAliases = new Array(regionCount);
            const regionStates = [];
            for (let rIdx = 0; rIdx < regionCount; rIdx += 1) {
              const candidate = regions[rIdx];
              let aliasState;
              if (stackRoot && candidate.kind === 'unknown' && !conservativeWriteRegionIds.has(candidate.id)) {
                aliasState = {
                  regionId: candidate.id,
                  aliasRelation: 'no',
                  aliasProof: canonicalStackNoEscapeProof(
                    identity,
                    irFunction.functionId,
                    id,
                    nodeId,
                    candidate.id,
                    identityDigest,
                  ),
                };
              } else {
                const alias = descriptorToRegionAlias(descriptor, candidate, 'load-byte-region');
                aliasState = {
                  regionId: candidate.id,
                  aliasRelation: alias.relation,
                  aliasProof: alias.proof,
                };
              }
              regionAliases[rIdx] = aliasState;
              if (aliasState.aliasRelation !== 'no') {
                const definitionId = currentDefForRegion(candidate.id) ?? null;
                const definition = definitionId == null ? null : definitionById.get(definitionId);
                regionStates.push({
                  regionId: candidate.id,
                  definitionId,
                  order: definition?.sourceEntityId == null
                    ? null
                    : nodeOrderById.get(definition.sourceEntityId) ?? null,
                  aliasRelation: aliasState.aliasRelation,
                  aliasProof: aliasState.aliasProof,
                });
              }
            }
            const coverageProof = {
              kind: 'memoryssa-byte-state',
              version: MEMORY_SSA_PROOF_VERSION,
              buildVersion: MEMORY_SSA_BUILD_VERSION,
              functionId: irFunction.functionId,
              useId: id,
              nodeId,
              regionId: region.id,
              loadRange: byteRange,
              identityDigest,
            };
            byteCoverage.push({
              useId: id,
              nodeId,
              regionId: region.id,
              loadRange: byteRange,
              coverageState: byteRange != null && regionStates.every((item) => item.definitionId != null)
                ? 'complete'
                : 'partial',
              regionAliasStates: regionAliases,
              regionStates,
              proof: coverageProof,
            });
          }
          accessMetadata.push({
            memorySsaEntityId: id,
            entityKind: 'use',
            nodeId,
            sourceEntityId: nodeId,
            regionId: region.id,
            sourceKind: descriptor.sourceKind,
            role: descriptor.role,
            accessIndex: descriptor.index,
            broad: descriptor.broad,
            memory: descriptorSnap.memory,
            sequencing: descriptorSnap.sequencing,
            aliasProof: reaching.proof ?? null,
            aliasRelation: reaching.relation === 'no' ? 'unknown' : reaching.relation,
            accessProof: cachedMemoryAccessProof(descriptor),
            origin: descriptorSnap.origin,
            byteRange,
            rangeProof: memoryRangeProof(
              id,
              nodeId,
              region.id,
              byteRange,
              descriptor.memory,
              descriptor.node,
              region,
            ),
            order: nodeOrderById.get(nodeId) ?? null,
          });
        }
      }
      for (const event of eventsByNode.get(nodeId) ?? []) blockOverrides.set(event.regionId, event.id);
    }
  }

  for (const event of eventById.values()) {
    const eventSnap = snapshotForDescriptor(event.descriptor);
    accessMetadata.push({
      memorySsaEntityId: event.id,
      entityKind: 'definition',
      nodeId: event.descriptor.node.id,
      sourceEntityId: event.descriptor.node.id,
      regionId: event.regionId,
      sourceKind: event.descriptor.sourceKind,
      role: event.descriptor.role,
      accessIndex: event.descriptor.index,
      broad: event.descriptor.broad,
      memory: eventSnap.memory,
      sequencing: eventSnap.sequencing,
      aliasProof: event.aliasProof,
      aliasRelation: event.aliasRelation,
      accessProof: cachedMemoryAccessProof(event.descriptor),
      ...(event.descriptor.role === 'write'
        ? (() => {
          const canonicalValue = canonicalStoreOperand(
            event.descriptor.node,
            semanticValueById,
            identity,
            irFunction.functionId,
            event.id,
            options.ssa,
            irNodeById,
            scalarSsaIndex,
          );
          return canonicalValue == null ? {} : { canonicalValue };
        })()
        : {}),
      origin: eventSnap.origin,
      ...(() => {
        const eventRegion = regionById.get(event.regionId);
        const byteRange = event.aliasRelation === 'may'
          ? null
          : memoryByteRange(eventRegion, event.descriptor.memory, event.descriptor.node);
        return {
          byteRange,
          rangeProof: memoryRangeProof(
            event.id,
            event.descriptor.node.id,
            event.regionId,
            byteRange,
            event.descriptor.memory,
            event.descriptor.node,
            eventRegion,
          ),
        };
      })(),
      order: nodeOrderById.get(event.descriptor.node.id) ?? null,
    });
  }



  const contract = createMemorySsaContract({
    functionId: irFunction.functionId,
    regions,
    definitions,
    uses,
  }, { signal: options.signal, budget: options.budget, cfg });
  const useDefLinks = contract.reachingDefinitionLinks.map((link) => ({ ...link }));
  const useIdsByDefinition = new Map(contract.definitions.map((definition) => [definition.id, []]));
  for (const link of useDefLinks) useIdsByDefinition.get(link.definitionId).push(link.useId);
  const defUseLinks = [...useIdsByDefinition.entries()]
    .map(([definitionId, useIds]) => ({ definitionId, useIds: useIds.sort() }))
    .sort((a, b) => compareText(a.definitionId, b.definitionId));
  const blockStates = traversal.map((blockId, bIdx) => ({
    blockId,
    entry: regionIds.map((regionId, rIdx) => ({ regionId, definitionId: getInDef(bIdx, rIdx) })),
    exit: regionIds.map((regionId, rIdx) => ({ regionId, definitionId: getOutDef(bIdx, rIdx) })),
  }));

  accessMetadata.sort((a, b) => compareText(a.memorySsaEntityId, b.memorySsaEntityId)
    || compareText(a.regionId, b.regionId));
  const canonicalAccessBindings = accessMetadata
    .map((metadata) => canonicalAccessBinding(metadata));
  const artifact = {
    ...contract,
    buildVersion: MEMORY_SSA_BUILD_VERSION,
    completeness: irFunction.completeness,
    unknowns: jsonSafe(irFunction.unknowns ?? []),
    ...(identity == null ? {} : { identity }),
    canonicalIrIdentity: jsonSafe(options.canonicalIrIdentity ?? {
      functionId: irFunction.functionId,
      semanticIrDigest: identity?.semanticIrDigest ?? null,
    }),
    ...(options.snapshotId == null ? {} : { snapshotId: canonicalSnapshotId(options.snapshotId) }),
    useDefLinks,
    defUseLinks,
    accessMetadata,
    canonicalAccessBindings,
    byteCoverage,
    blockStates,
  };
  const unpublished = {
    ...artifact,
    canonicalDigest: canonicalMemorySsaDigest(artifact),
  };
  const published = deepFreeze(new CanonicalMemorySsaArtifact(unpublished, irFunction));
  registerPublishedMemorySsaCaches(published, unpublished.canonicalDigest, published.accessMetadata, published.canonicalAccessBindings);
  return published;
}
