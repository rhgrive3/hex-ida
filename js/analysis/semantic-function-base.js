import { architecturePluginV2 } from '../targets/architecture/index.js';
import {
  resolveABIPlugin, isRegisteredABIPlugin, abiPluginRegistryDigest,
  abiPluginRegistryGeneration,
} from '../targets/abi/index.js';
import {
  abiInvalidState, abiResultInvalidState, canonicalAbiEvidence, canonicalAbiHiddenResult,
  normalizeAbiPieces, abiPhysicalIntervalsValid,
} from '../targets/abi/evidence.js';
import { buildSemanticV2CompatibilityPipeline } from '../semantics/compat/index.js';
import { decompileSemantic } from '../decompiler/semantic.js';
import { enhanceSemanticDecompilation } from '../decompiler/pipeline.js';
import { eliminateAvoidableGotos } from '../decompiler/goto-closure.js';
import { buildRenderProvenance } from '../decompiler/phase8/render-provenance.js';

/**
 * Architecture-neutral function-level semantic analysis driver.
 *
 * This is the single shared route from decoded instructions to the decompiler:
 *
 *   decoded instructions
 *     -> architecture MachineEffects lifter
 *     -> Semantic IR
 *     -> CFG -> SSA -> MemorySSA -> alias/dataflow
 *     -> v1 compatibility projection
 *     -> shared decompiler
 *
 * Everything architecture-specific is reached through the ArchitecturePluginV2
 * and ABIPlugin boundaries: `liftExact`, `classifyControlFlow`,
 * `directControlTarget`, `registerFile`, `modes`. This module never inspects a
 * mnemonic, an operand-shape, a register name, or an architecture id to decide
 * behaviour, which is what makes "same middle-end" a checkable property rather
 * than a claim.
 *
 * `SEMANTIC_FUNCTION_ROUTE` is the identity of this route, not of an
 * architecture; x86-64 and RISC-V64 both travel it, and the architecture is
 * reported separately as `architectureId`.
 */
export const SEMANTIC_FUNCTION_ROUTE = 'phase5-shadow-v2';

// Identity records cross several cache/publication boundaries.  Copying and
// recursively freezing the profile keeps the producer's nested evidence from
// becoming an accidental mutable second source of ABI truth.
function frozenAbiRecord(value, seen = new WeakMap()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? [] : {};
  seen.set(value, copy);
  for (const [key, child] of Object.entries(value)) copy[key] = frozenAbiRecord(child, seen);
  return Object.freeze(copy);
}

function optionalIdentity(value, label) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`semantic-function-abi-${label}-invalid`);
  }
  return value;
}

// Preservation hooks establish register-clobber truth. A throwing hook, a
// non-array result, or a non-string member is a provider failure and must
// never become a proven empty clobber set (#8910). A nullish result keeps
// the historical empty meaning (the registry default is () => []).
function canonicalPreservationRegs(plugin, hookName, options) {
  let raw;
  try {
    raw = plugin?.[hookName]?.(options);
  } catch {
    return { ok: false, regs: null };
  }
  if (raw == null) return { ok: true, regs: Object.freeze([]) };
  if (!Array.isArray(raw)) return { ok: false, regs: null };
  const regs = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0) return { ok: false, regs: null };
    regs.push(entry);
  }
  return { ok: true, regs: Object.freeze(regs) };
}

function canonicalPartialVectorClobbers(plugin, options) {
  let rawEffects;
  try {
    rawEffects = plugin?.defaultUnknownCallEffects?.(options);
  } catch {
    return Object.freeze([]);
  }
  const rawList = rawEffects?.partialVectorClobbers;
  if (!Array.isArray(rawList) || rawList.length === 0) return Object.freeze([]);
  const normalized = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const physicalId = typeof entry.physicalId === 'string' && entry.physicalId.trim() ? entry.physicalId.trim() : '';
    const architecturalReg = typeof entry.architecturalReg === 'string' && entry.architecturalReg.trim() ? entry.architecturalReg.trim() : '';
    const preservedLowBits = Number(entry.preservedLowBits);
    const clobberedUpperLsb = Number(entry.clobberedUpperLsb);
    const clobberedUpperBits = Number(entry.clobberedUpperBits);
    if (!physicalId || !Number.isSafeInteger(preservedLowBits) || preservedLowBits <= 0) continue;
    normalized.push(Object.freeze({
      architecturalReg: architecturalReg || null,
      physicalId,
      preservedLowBits,
      clobberedUpperLsb: Number.isSafeInteger(clobberedUpperLsb) && clobberedUpperLsb >= preservedLowBits ? clobberedUpperLsb : preservedLowBits,
      clobberedUpperBits: Number.isSafeInteger(clobberedUpperBits) && clobberedUpperBits > 0 ? clobberedUpperBits : null,
    }));
  }
  return Object.freeze(normalized);
}

function abiEvidenceState(options = {}, call = null, adapter = null) {
  const optionState = abiResultInvalidState(options);
  if (optionState) return optionState;
  const adapterState = abiResultInvalidState(adapter);
  if (adapterState) return adapterState;
  if (options.cancelled === true || options.canceled === true || options.signal?.aborted === true
    || call?.cancelled === true || call?.canceled === true || call?.signal?.aborted === true) return 'cancelled';
  if (options.deadlineExceeded === true || options.deadlineExpired === true
    || call?.deadlineExceeded === true || call?.deadlineExpired === true) return 'deadline-exceeded';
  if (options.truncated === true || options.truncatedRun === true || call?.truncated === true) return 'truncated';
  if (options.budgetExhausted === true || options.resourceBudgetExhausted === true
    || call?.budgetExhausted === true || call?.resourceBudgetExhausted === true) return 'budget-exhausted';
  if (options.budgetLimited === true || options.resourceBudgetLimited === true
    || call?.budgetLimited === true || call?.resourceBudgetLimited === true) return 'budget-limited';
  if (options.callerCalleeConflict === true || options.callerCalleeAgreement === false
    || call?.callerCalleeConflict === true || call?.callerCalleeAgreement === false) return 'conflict';
  if (options.malformedEvidence === true || options.classifierFailed === true
    || call?.malformedEvidence === true || call?.classifierFailed === true) return 'malformed';
  const callState = abiResultInvalidState(call && {
    unsupported:call.unsupported,
    partial:call.partial,
    malformed:call.malformed,
    malformedEvidence:call.malformedEvidence,
    cancelled:call.cancelled,
    canceled:call.canceled,
    cancellation:call.cancellation,
    deadlineExceeded:call.deadlineExceeded,
    deadlineExpired:call.deadlineExpired,
    truncated:call.truncated,
    truncatedRun:call.truncatedRun,
    budgetExhausted:call.budgetExhausted,
    resourceBudgetExhausted:call.resourceBudgetExhausted,
    budgetLimited:call.budgetLimited,
    resourceBudgetLimited:call.resourceBudgetLimited,
    status:call.abiStatus,
    analysisStatus:call.abiAnalysisStatus,
    completeness:call.abiCompleteness,
    evidenceStatus:call.abiEvidenceStatus,
    abiIdentity:call.abiIdentity,
    provenance:call.abiProvenance,
    invalidation:call.abiInvalidation,
  });
  if (callState) return callState;
  for (const value of [
    options.status, options.analysisStatus, options.completeness, options.evidenceStatus,
    // A call summary's completeness describes callee effects (memory/state),
    // not the ABI classifier's placement evidence. Keep ABI argument
    // candidates available as explicitly-uncertain inputs while the call
    // effects remain unknown; ABI exactness is still governed by the
    // classifier result below. ABI-specific status fields, when present, are
    // still fail-closed here.
    call?.abiStatus, call?.abiAnalysisStatus, call?.abiCompleteness, call?.abiEvidenceStatus,
    adapter?.status, adapter?.analysisStatus, adapter?.completeness,
    adapter?.invalidation?.status, adapter?.invalidation?.state, adapter?.invalidation?.completeness,
  ]) {
    const state = abiInvalidState(value);
    if (state) return state;
  }
  return null;
}

function abortIfRequested(signal) {
  if (!signal?.aborted) return;
  const error = signal.reason instanceof Error ? signal.reason : new Error('semantic-function-analysis-cancelled');
  error.name = 'AbortError';
  throw error;
}

function normalizedProtocolString(value, code, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new TypeError(code);
  const text = value.trim().toLowerCase();
  if (!allowEmpty && !text) throw new TypeError(code);
  return text;
}

function firstSemanticEndiannessAlias(source, aliases) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  for (const alias of aliases) if (source[alias] != null) return source[alias];
  return null;
}

function validateSemanticEndianness(value, code, supported) {
  if (value == null) return null;
  const normalized = normalizedProtocolString(value, code);
  // `unknown` is an explicit fail-open-to-unknown selector used by the
  // decoder contract. It must not become a target-support claim merely
  // because one entrypoint validates it before the other.
  if (normalized !== 'unknown' && supported.length && !supported.includes(normalized)) {
    const kind = code.endsWith('instruction-endianness') ? 'instruction' : 'memory';
    throw new TypeError(`semantic-function-unsupported-${kind}-endianness:${normalized}`);
  }
  return normalized;
}

/**
 * Canonical selector contract shared by both function-level semantic APIs.
 * More specific fields win over compatibility aliases; an explicit machine
 * context is only a fallback and is normalized through the same target
 * capability check so it cannot smuggle an unsupported endian into the
 * lifter.
 */
export function normalizeSemanticEndianness(input = {}, architecturePlugin) {
  const context = input?.machineEffectsContext;
  const contextInstruction = firstSemanticEndiannessAlias(context, [
    'instructionEndianness', 'endianness', 'endian',
  ]);
  const contextMemory = firstSemanticEndiannessAlias(context, [
    'dataEndianness', 'memoryEndianness', 'endianness', 'endian',
  ]);
  const instruction = firstSemanticEndiannessAlias(input, [
    'instructionEndianness', 'endianness', 'endian',
  ]);
  const memory = firstSemanticEndiannessAlias(input, [
    'dataEndianness', 'memoryEndianness', 'endianness', 'endian',
  ]);
  const supportedInstruction = architecturePlugin?.supportedInstructionEndianness ?? [];
  const supportedMemory = architecturePlugin?.supportedMemoryEndianness ?? [];
  // Validate explicit context independently even when a top-level selector is
  // present. A conflicting unsupported context must fail closed rather than
  // be hidden by a more specific alias that happens to win publication.
  const normalizedContextInstruction = validateSemanticEndianness(
    contextInstruction, 'semantic-function-invalid-instruction-endianness', supportedInstruction,
  );
  const normalizedContextMemory = validateSemanticEndianness(
    contextMemory, 'semantic-function-invalid-memory-endianness', supportedMemory,
  );
  return Object.freeze({
    dataEndianness: validateSemanticEndianness(
      memory ?? normalizedContextMemory, 'semantic-function-invalid-memory-endianness', supportedMemory,
    ),
    instructionEndianness: validateSemanticEndianness(
      instruction ?? normalizedContextInstruction, 'semantic-function-invalid-instruction-endianness', supportedInstruction,
    ),
  });
}

export function semanticMachineEffectsContext(input = {}, endianness) {
  const explicit = input?.machineEffectsContext;
  // Leave malformed explicit contexts untouched so the compatibility pipeline
  // remains the authority for its existing object-shape error contract.
  if (explicit != null && (typeof explicit !== 'object' || Array.isArray(explicit))) return explicit;
  const context = explicit == null ? {} : { ...explicit };
  if (endianness?.dataEndianness != null) context.dataEndianness = endianness.dataEndianness;
  if (endianness?.instructionEndianness != null) context.instructionEndianness = endianness.instructionEndianness;
  return context;
}

// Instruction geometry decides block keys and fallthrough edges: it is CFG
// authority. Only primitive representations (bigint, safe integer number, or a
// canonical integer string) may define it; structured values fail closed.
function canonicalInstructionAddress(value, code) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    if (parsed >= 0n) return parsed;
  }
  throw new TypeError(code);
}

function addressOf(instruction) {
  return canonicalInstructionAddress(instruction.address, 'semantic-function-instruction-address-invalid');
}
function instructionLengthOf(instruction) {
  const length = canonicalInstructionAddress(
    instruction.length ?? instruction.size,
    'semantic-function-instruction-length-invalid',
  );
  if (length === 0n) throw new TypeError('semantic-function-instruction-length-invalid');
  return length;
}
function endOf(instruction) {
  return addressOf(instruction) + instructionLengthOf(instruction);
}
function keyOf(address) { return `block-${BigInt(address).toString(16)}`; }

function controlKind(plugin, instruction) {
  try { return String(plugin.classifyControlFlow?.(instruction) || 'fallthrough'); }
  catch { return 'unknown'; }
}

function directTarget(plugin, instruction) {
  try {
    const target = plugin.directControlTarget?.(instruction);
    if (target == null) return null;
    // Blank strings coerce to 0n and would mint a fake direct edge to address
    // 0 (#5741). Use the same strict non-negative integer contract as
    // instruction addresses; anything else means "no direct target".
    if (typeof target === 'string' && target !== target.trim()) return null;
    return canonicalInstructionAddress(target, 'semantic-function-direct-control-target-invalid');
  } catch { return null; }
}

function prototypeNoreturnState(prototype) {
  if (!prototype || typeof prototype !== 'object') return 'unknown';
  if (prototype.noreturn === true || prototype.returns === false) return true;
  if (prototype.noreturn === false || prototype.returns === true) return false;
  return 'unknown';
}

const SEMANTIC_CALL_PROTOTYPE_AUTHORITIES = new WeakSet();

function authorityAddressKey(value) {
  if (typeof value === 'bigint' && value >= 0n) return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value).toString();
  if (typeof value === 'string' && /^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(value.trim())) {
    try {
      const parsed = BigInt(value.trim());
      return parsed >= 0n ? parsed.toString() : null;
    } catch { return null; }
  }
  return null;
}

/**
 * Build one stable callsite -> prototype authority shared by CFG and ABI consumers.
 * Callers provide already-classified callsites so each architecture route retains
 * its own strict control/target validation while prototype precedence and caching
 * stay identical. Resolver results (including null) are evaluated at most once
 * per callsite and the exact object identity is reused by every downstream stage.
 */
export function createSemanticCallPrototypeAuthority(callsites, options = {}) {
  if (!Array.isArray(callsites)) throw new TypeError('semantic-function-callsite-list-required');
  const entries = [];
  const byAddress = new Map();
  const byInstruction = new WeakMap();
  for (const raw of callsites) {
    if (!raw || typeof raw !== 'object' || !raw.instruction || typeof raw.instruction !== 'object') {
      throw new TypeError('semantic-function-callsite-invalid');
    }
    const addressKey = authorityAddressKey(raw.address ?? raw.instruction.address);
    if (addressKey == null || byAddress.has(addressKey)) throw new TypeError('semantic-function-callsite-address-invalid');
    const address = BigInt(addressKey);
    const entry = {
      instruction:raw.instruction,
      address,
      target:raw.target ?? null,
      call:null,
    };
    entry.call = Object.freeze({
      instruction:entry.instruction,
      address:entry.address,
      target:entry.target,
      callTarget:entry.target,
    });
    Object.freeze(entry);
    entries.push(entry);
    byAddress.set(addressKey, entry);
    byInstruction.set(entry.instruction, entry);
  }

  const resolver = typeof options?.callPrototypeFor === 'function' ? options.callPrototypeFor : null;
  const globalPrototype = options?.callPrototype ?? null;
  const cache = new Map();

  const resolveEntry = (entry) => {
    const key = entry.address.toString();
    if (cache.has(key)) return cache.get(key);
    let prototype = entry.instruction?.callPrototype ?? null;
    if (prototype == null && resolver) {
      try { prototype = resolver(entry.target, entry.call) ?? null; }
      catch { prototype = null; }
    }
    if (prototype == null && entries.length === 1) prototype = globalPrototype;
    cache.set(key, prototype);
    return prototype;
  };

  const entryForNode = (node, call = null) => {
    const matched = new Set();
    for (const range of node?.origin?.virtualRanges ?? []) {
      const key = authorityAddressKey(range?.start);
      if (key != null && byAddress.has(key)) matched.add(byAddress.get(key));
    }
    if (matched.size === 1) return [...matched][0];
    if (matched.size > 1) return null;
    const callKey = authorityAddressKey(call?.address);
    if (callKey != null && byAddress.has(callKey)) return byAddress.get(callKey);
    return entries.length === 1 ? entries[0] : null;
  };

  const authority = Object.freeze({
    callSiteCount:entries.length,
    prototypeForInstruction(instruction) {
      const entry = instruction && typeof instruction === 'object' ? byInstruction.get(instruction) : null;
      return entry ? resolveEntry(entry) : null;
    },
    prototypeForNode(node, call = null) {
      const entry = entryForNode(node, call);
      return entry ? { matched:true, prototype:resolveEntry(entry), address:entry.address, target:entry.target }
        : { matched:false, prototype:null, address:null, target:null };
    },
  });
  SEMANTIC_CALL_PROTOTYPE_AUTHORITIES.add(authority);
  return authority;
}

export function isSemanticCallPrototypeAuthority(value) {
  return !!value && typeof value === 'object' && SEMANTIC_CALL_PROTOTYPE_AUTHORITIES.has(value);
}

function canonicalCallPrototypeAuthority(value) {
  return isSemanticCallPrototypeAuthority(value) ? value : null;
}

function callPrototypeAuthorityFor(instructions, architecturePlugin, options = {}) {
  const supplied = canonicalCallPrototypeAuthority(options?.callPrototypeAuthority);
  if (supplied) return supplied;
  const callsites = [];
  for (const instruction of instructions) {
    if (controlKind(architecturePlugin, instruction) !== 'call') continue;
    callsites.push({
      instruction,
      address:addressOf(instruction),
      target:directTarget(architecturePlugin, instruction),
    });
  }
  return createSemanticCallPrototypeAuthority(callsites, options);
}

/**
 * Convert decoder-proven instruction starts into discovery facts for the shared
 * semantic pipeline. This is architecture-front-end work: generic CFG/SSA never
 * inspect register names or mnemonics.
 */
export function canonicalDecodedInstructions(instructions) {
  if (!Array.isArray(instructions) || !instructions.length) throw new TypeError('semantic-function-decoded-instructions-required');
  const ordered = instructions.slice().sort((left, right) => addressOf(left) < addressOf(right) ? -1 : addressOf(left) > addressOf(right) ? 1 : 0);
  const byAddress = new Map();
  let previousEnd = null;
  for (const instruction of ordered) {
    const address = addressOf(instruction);
    instructionLengthOf(instruction);
    if (byAddress.has(address.toString())) throw new TypeError('semantic-function-duplicate-instruction-address');
    // Sorted neighbors must not overlap byte ranges: [start,end) intervals of
    // a linear decoded stream are disjoint geometry (#5821). Overlapping
    // ranges would launder the same bytes into one linear path twice.
    const end = endOf(instruction);
    if (previousEnd != null && address < previousEnd) {
      throw new TypeError('semantic-function-instruction-range-overlap');
    }
    previousEnd = end;
    byAddress.set(address.toString(), instruction);
  }
  return { instructions: ordered, byAddress };
}

export function partitionDecodedFunction(instructions, architecturePlugin, options = {}) {
  const { instructions: ordered, byAddress } = canonicalDecodedInstructions(instructions);

  const callPrototypeAuthority = callPrototypeAuthorityFor(ordered, architecturePlugin, options);
  const controlByAddress = new Map();
  for (const instruction of ordered) {
    const address = addressOf(instruction);
    const kind = controlKind(architecturePlugin, instruction);
    const target = directTarget(architecturePlugin, instruction);
    const callPrototype = kind === 'call' ? callPrototypeAuthority.prototypeForInstruction(instruction) : null;
    controlByAddress.set(address.toString(), {
      kind,
      target,
      callPrototype,
      noreturn: kind === 'call' && prototypeNoreturnState(callPrototype) === true,
    });
  }

  const starts = new Set([addressOf(ordered[0]).toString()]);
  for (let index = 0; index < ordered.length; index++) {
    const instruction = ordered[index];
    const control = controlByAddress.get(addressOf(instruction).toString());
    const { kind, target } = control;
    if (target != null && byAddress.has(target.toString()) && ['branch','conditional-branch'].includes(kind)) starts.add(target.toString());
    if (ordered[index + 1] && addressOf(ordered[index + 1]) !== endOf(instruction)) {
      starts.add(addressOf(ordered[index + 1]).toString());
    }
    if ((['branch','conditional-branch','return','unknown'].includes(kind) || control.noreturn) && ordered[index + 1]) {
      starts.add(addressOf(ordered[index + 1]).toString());
    }
  }

  const blocks = [];
  let current = null;
  for (const instruction of ordered) {
    const address = addressOf(instruction);
    if (!current || starts.has(address.toString())) {
      current = { key:keyOf(address), startAddress:address, instructions:[], successors:[] };
      blocks.push(current);
    }
    current.instructions.push({ decoded:instruction });
  }
  const byStart = new Map(blocks.map((block) => [block.startAddress.toString(), block]));
  for (const block of blocks) {
    const instruction = block.instructions.at(-1).decoded;
    const control = controlByAddress.get(addressOf(instruction).toString());
    const { kind, target } = control;
    const targetBlock = target == null ? null : byStart.get(target.toString());
    const fallthroughBlock = byStart.get(endOf(instruction).toString()) || null;
    if (kind === 'conditional-branch') {
      if (targetBlock) block.successors.push({ to:targetBlock.key, kind:'conditional-true' });
      if (fallthroughBlock && (!targetBlock || fallthroughBlock.key !== targetBlock.key)) {
        block.successors.push({ to:fallthroughBlock.key, kind:'conditional-false' });
      }
    } else if (kind === 'branch') {
      if (targetBlock) block.successors.push({ to:targetBlock.key, kind:'branch' });
    } else if (!['return','unknown'].includes(kind) && !control.noreturn && fallthroughBlock) {
      block.successors.push({ to:fallthroughBlock.key, kind:'fallthrough' });
    }
  }
  return blocks;
}

export function semanticControlUnknowns(blocks, architecturePlugin, options = {}) {
  if (!Array.isArray(blocks)) throw new TypeError('semantic-function-blocks-required');
  const instructions = blocks.flatMap((block) => (block.instructions || []).map((entry) => entry?.decoded).filter(Boolean));
  const callPrototypeAuthority = callPrototypeAuthorityFor(instructions, architecturePlugin, options);
  const blockStarts = new Set(blocks.map((block) => BigInt(block.startAddress).toString()));
  let spanStart = null;
  let spanEnd = null;
  for (const instruction of instructions) {
    const start = addressOf(instruction);
    const end = endOf(instruction);
    if (spanStart === null || start < spanStart) spanStart = start;
    if (spanEnd === null || end > spanEnd) spanEnd = end;
  }
  const unknowns = [];
  for (const block of blocks) {
    const instruction = block.instructions?.at(-1)?.decoded;
    if (!instruction) continue;
    const kind = controlKind(architecturePlugin, instruction);
    const callPrototype = kind === 'call' ? callPrototypeAuthority.prototypeForInstruction(instruction) : null;
    // #9005: a known direct target that is provably inside this function's local
    // decoded span but absent from the decoded block set is an internal coverage
    // hole. The partitioner only mints a successor when the target already exists,
    // so without this check the empty placeholder is laundered into a `complete`
    // artifact. Fail closed for BOTH unconditional and conditional direct branches,
    // independently of physical-fallthrough completeness, while a target outside the
    // local span stays a legitimate external/tail destination.
    if (kind === 'branch' || kind === 'conditional-branch') {
      const target = directTarget(architecturePlugin, instruction);
      if (target != null && !blockStarts.has(target.toString())
          && spanStart != null && target >= spanStart && target < spanEnd) {
        unknowns.push({
          reason: 'semantic-cfg-missing-direct-target',
          categories: ['control'],
          detail: {
            blockKey: block.key,
            instructionAddress: addressOf(instruction).toString(),
            missingTarget: target.toString(),
          },
        });
      }
    }
    if (kind === 'branch' || kind === 'return' || kind === 'unknown'
        || (kind === 'call' && prototypeNoreturnState(callPrototype) === true)) continue;
    const expectedAddress = endOf(instruction);
    if (blockStarts.has(expectedAddress.toString())) continue;
    unknowns.push({
      reason: 'semantic-cfg-missing-fallthrough',
      categories: ['control'],
      detail: {
        blockKey: block.key,
        instructionAddress: addressOf(instruction).toString(),
        expectedAddress: expectedAddress.toString(),
      },
    });
  }
  return unknowns;
}

export function semanticAbiAdapter(abiPlugin, options = {}, internalOptions = {}) {
  const callPrototypeAuthority = canonicalCallPrototypeAuthority(internalOptions?.callPrototypeAuthority);
  const plugin = abiPlugin && typeof abiPlugin === 'object' ? abiPlugin : null;
  const registryRegistered = isRegisteredABIPlugin(plugin);
  const registryDigest = registryRegistered ? abiPluginRegistryDigest(plugin) : null;
  const registryGeneration = registryRegistered ? abiPluginRegistryGeneration(plugin) : null;
  const pluginId = String(plugin?.id || 'unknown');
  const semanticVersion = plugin?.semanticVersion == null ? null : String(plugin.semanticVersion);
  const semanticIdentity = plugin?.semanticIdentity == null ? null : String(plugin.semanticIdentity);
  const architectureId = plugin?.architectureId == null ? null : String(plugin.architectureId);
  const targetArchitecture = options?.architectureId || options?.architecture
    || options?.architectureProfile?.architectureId || architectureId;
  const platformId = options?.platformId || options?.platform || null;
  const profileIdentity = String(options?.profileIdentity
    || options?.architectureProfile?.semanticIdentity
    || options?.architectureProfile?.abiSemanticIdentity
    || semanticIdentity || '');
  const schemaVersion = options?.schemaVersion ?? options?.semanticIrSchemaVersion
    ?? options?.semanticIRSchemaVersion ?? null;
  const snapshotId = options?.snapshotId ?? options?.analysisSnapshotId ?? null;
  const analyzerId = options?.analyzerId ?? options?.analysisAnalyzerId ?? null;
  const analyzerVersion = options?.analyzerVersion ?? options?.analysisAnalyzerVersion ?? null;
  const binaryId = options?.binaryId ?? null;
  const sliceId = options?.sliceId ?? null;
  const functionId = options?.functionId ?? null;
  const targetArchitectureText = targetArchitecture == null ? '' : String(targetArchitecture).trim().toLowerCase();
  const architectureMatches = !targetArchitectureText
    || targetArchitectureText === String(architectureId || '').trim().toLowerCase()
    || (targetArchitectureText === 'arm64e' && String(architectureId || '').trim().toLowerCase() === 'arm64');
  const platformMatches = (pluginId === 'darwin-arm64' || pluginId === 'darwin-swift-arm64') ? (() => {
    try {
      return plugin?.platformPredicate?.({
        architecture:targetArchitectureText || String(architectureId || '').trim().toLowerCase(),
        platform:platformId == null ? null : String(platformId).trim().toLowerCase(),
      }) === true;
    } catch { return false; }
  })() : !platformId || (() => {
    try {
      return plugin?.platformPredicate?.({
        architecture:targetArchitectureText || String(architectureId || '').trim().toLowerCase(),
        platform:String(platformId).trim().toLowerCase(),
      }) === true;
    } catch { return false; }
  })();
  // Share the registry's platform-qualified arm64e mapping, including its
  // supported simulator profiles; a second platform list drifts independently.
  const arm64eProfileMatches = targetArchitectureText !== 'arm64e'
    || resolveABIPlugin({ abiId:pluginId, architecture:targetArchitectureText, platform:platformId }) === plugin;
  const supported = !!plugin && registryRegistered && !!registryDigest
    && plugin.supported !== false && pluginId !== 'unknown'
    && !!semanticVersion && !!semanticIdentity && !!architectureId
    && architectureMatches && platformMatches && arm64eProfileMatches;
  // A profile descriptor is an identity record, not a placement classifier.
  // Supplying it here makes every adapter carry an explicit canonical profile
  // even when a legacy caller omitted target metadata.  arm64e still requires
  // a real Apple platform at the consumer validation boundary.
  const architectureProfile = frozenAbiRecord({
    ...(options?.architectureProfile && typeof options.architectureProfile === 'object'
      ? options.architectureProfile : {}),
    id:options?.architectureProfile?.id ?? profileIdentity,
    profileIdentity:options?.architectureProfile?.profileIdentity ?? profileIdentity,
    semanticIdentity:options?.architectureProfile?.semanticIdentity ?? semanticIdentity,
    abiSemanticIdentity:options?.architectureProfile?.abiSemanticIdentity ?? semanticIdentity,
    abiId:options?.architectureProfile?.abiId ?? pluginId,
    architectureId:options?.architectureProfile?.architectureId
      ?? (targetArchitecture == null ? null : String(targetArchitecture)),
    architecture:options?.architectureProfile?.architecture
      ?? (targetArchitecture == null ? null : String(targetArchitecture)),
    platform:options?.architectureProfile?.platform ?? (platformId == null ? null : String(platformId)),
    platformId:options?.architectureProfile?.platformId ?? (platformId == null ? null : String(platformId)),
  });
  const identity = Object.freeze({
    id:pluginId,
    semanticVersion,
    semanticIdentity,
    architectureId,
    targetArchitecture:targetArchitecture == null ? null : String(targetArchitecture),
    platform:platformId == null ? null : String(platformId),
    profileIdentity,
    abiId:pluginId,
    registryDigest,
    registryGeneration,
    schemaVersion:schemaVersion == null ? null : String(schemaVersion),
    snapshotId:optionalIdentity(snapshotId, 'snapshot-id'),
    analyzerId:optionalIdentity(analyzerId, 'analyzer-id'),
    analyzerVersion:optionalIdentity(analyzerVersion, 'analyzer-version'),
    binaryId:optionalIdentity(binaryId, 'binary-id'),
    sliceId:optionalIdentity(sliceId, 'slice-id'),
    functionId:optionalIdentity(functionId, 'function-id'),
    architectureProfile,
  });
  const provenance = Object.freeze({
    source:registryRegistered ? 'canonical-abi-registry' : 'unregistered-abi-adapter',
    abiId:pluginId,
    registryDigest,
    registryGeneration,
    semanticIdentity,
    semanticVersion,
    architectureId,
    profileIdentity,
    targetArchitecture:identity.targetArchitecture,
    platformId:identity.platform,
    schemaVersion:identity.schemaVersion,
    snapshotId:identity.snapshotId,
    analyzerId:identity.analyzerId,
    analyzerVersion:identity.analyzerVersion,
    binaryId:identity.binaryId,
    sliceId:identity.sliceId,
    functionId:identity.functionId,
    architectureProfile,
  });
  const invalidation = Object.freeze({
    abiSemanticIdentity:semanticIdentity,
    abiSemanticVersion:semanticVersion,
    architectureId,
    targetArchitecture:identity.targetArchitecture,
    architectureProfile,
    profileIdentity,
    abiId:pluginId,
    registryDigest,
    registryGeneration,
    platformId:identity.platform,
    schemaVersion:identity.schemaVersion,
    snapshotId:identity.snapshotId,
    analyzerId:identity.analyzerId,
    analyzerVersion:identity.analyzerVersion,
    binaryId:identity.binaryId,
    sliceId:identity.sliceId,
    functionId:identity.functionId,
    status:options?.invalidation?.status ?? options?.status ?? null,
    semanticFunctionRoute:SEMANTIC_FUNCTION_ROUTE,
  });
  const stackRules = (() => { try { return plugin?.stackRules?.() ?? {}; } catch { return {}; } })();
  const unwindRules = (() => { try { return plugin?.unwindRules?.() ?? {}; } catch { return {}; } })();

  /*
   * Canonical producers expose a complete stack argument in both public
   * arrays.  Give that intentional projection an internal marker before the
   * global interval validator runs; an unmarked duplicate (including a direct
   * scalar object supplied to abiPhysicalIntervalsValid) remains invalid.
   * Keep the marker non-enumerable so it cannot become a second public ABI
   * field or a serialization key.
   */
  function prepareCanonicalStackMirrors(result) {
    if (!result || typeof result !== 'object'
      || !Array.isArray(result.arguments) || !Array.isArray(result.stackArguments)) return result;
    const stackEntries = new Set(result.stackArguments);
    const mirrors = new Map();
    const mark = (entry) => {
      if (!stackEntries.has(entry) || String(entry?.location || '').toLowerCase() !== 'stack') return entry;
      if (mirrors.has(entry)) return mirrors.get(entry);
      const marked = { ...entry };
      Object.defineProperty(marked, 'canonicalStackMirror', { value:true, enumerable:false });
      mirrors.set(entry, marked);
      return marked;
    };
    const arguments_ = result.arguments.map(mark);
    if (!mirrors.size) return result;
    const stackArguments = result.stackArguments.map((entry) => mirrors.get(entry) ?? entry);
    return { ...result, arguments:arguments_, stackArguments };
  }

  function annotateCanonicalResult(result) {
    if (!result || typeof result !== 'object') return result || null;
    const prepared = prepareCanonicalStackMirrors(result);
    const physicalEvidenceValid = abiPhysicalIntervalsValid(prepared);
    const annotated = {
      ...prepared,
      ...(supported ? {} : { status:'unsupported', completeness:'unsupported', unsupported:true }),
      ...(!physicalEvidenceValid ? {
        malformedEvidence:true, status:'malformed', completeness:'malformed',
        evidence:'canonical ABI physical stack interval validation failed',
      } : {}),
      abiId:pluginId,
      abiSemanticVersion:semanticVersion,
      abiSemanticIdentity:semanticIdentity,
      profileIdentity,
      abiIdentity:identity,
      registryDigest,
      provenance,
      invalidation,
    };
    if (annotated.indirect === true) {
      const pointer = typeof annotated.hiddenResultPointer === 'string'
        ? { input:annotated.hiddenResultPointer }
        : annotated.hiddenResultPointer;
      if (pointer && typeof pointer === 'object') {
        annotated.resultLocation = annotated.resultLocation ?? 'memory';
        annotated.hiddenResultPointer = {
          ...pointer,
          // Preserve the register selected by the canonical producer.  The
          // input field is part of the proof, not an adapter-controlled hint:
          // a copied result with a different pointer register must not become
          // a new exact hidden-sret placement at a consumer boundary.
          canonicalInput:pointer.canonicalInput ?? pointer.input ?? null,
          location:pointer.location ?? 'register',
          pointerBits:pointer.pointerBits ?? 64,
          profileIdentity,
          abiSemanticIdentity:semanticIdentity,
          abiId:pluginId,
          registryDigest,
          abiIdentity:identity,
          provenance,
          invalidation,
        };
      }
    }
    return annotated;
  }

  function matchesScopedCallPrototype(proto, call) {
    if (!proto || !call) return false;
    const protoTarget = proto.target ?? proto.callTarget ?? proto.address ?? null;
    const callTarget = call.target ?? call.callTarget ?? null;
    if (protoTarget != null) {
      if (callTarget == null) return false;
      try {
        if (BigInt(protoTarget) !== BigInt(callTarget)) return false;
      } catch {
        if (String(protoTarget) !== String(callTarget)) return false;
      }
      return true;
    }
    if (typeof proto.name === 'string' && proto.name.trim() !== '') {
      const callName = typeof call.name === 'string' ? call.name.trim()
        : (typeof call.symbol === 'string' ? call.symbol.trim() : '');
      return callName !== '' && callName === proto.name.trim();
    }
    return true;
  }

  function resolveCallPrototype(call = null, node = null) {
    if (callPrototypeAuthority) {
      const resolved = callPrototypeAuthority.prototypeForNode(node, call);
      if (resolved.matched) return resolved.prototype;
    }
    if (call?.callPrototype != null) return call.callPrototype;
    if (typeof options?.callPrototypeFor === 'function') {
      try {
        const mapped = options.callPrototypeFor(call?.target ?? call?.callTarget ?? null, call);
        if (mapped != null) return mapped;
      } catch {
        // Fall through to scoped options.callPrototype check if applicable.
      }
    }
    if (call != null && options?.callPrototype != null && matchesScopedCallPrototype(options.callPrototype, call)) {
      return options.callPrototype;
    }
    return null;
  }

  function classifyCanonicalArguments({ functionPrototype = null, call = null, resolvePrototype = true } = {}) {
    if (!registryRegistered || !plugin?.classifyArguments) return null;
    if (abiEvidenceState(options, call, plugin)) return null;
    const prototype = call == null
      ? (functionPrototype ?? null)
      : (functionPrototype ?? call?.callPrototype ?? (resolvePrototype ? resolveCallPrototype(call) : null));
    const instruction = {
      callTarget:call?.target ?? call?.callTarget ?? null,
      callPrototype:prototype,
    };
    const classifyOptions = { ...options, callPrototype:prototype };
    try { return annotateCanonicalResult(plugin.classifyArguments(instruction, classifyOptions) || null); }
    catch { return null; }
  }

  function classifyCanonicalFunctionReturn({ functionPrototype = null, ...returnOptions } = {}) {
    if (!registryRegistered || !plugin?.classifyFunctionReturn) return null;
    if (abiEvidenceState({ ...options, ...returnOptions }, null, plugin)) return null;
    const prototype = functionPrototype ?? options?.functionPrototype ?? null;
    try {
      return annotateCanonicalResult(plugin.classifyFunctionReturn({
        functionPrototype:prototype,
        prototype,
        ...returnOptions,
      }) || null);
    } catch { return null; }
  }

  function canonicalReturnLocations(classified) {
    if (!classified || classified.partial === true || classified.unsupported === true
      || abiResultInvalidState(classified) || !canonicalAbiEvidence(classified)
      || !abiPhysicalIntervalsValid(classified)) return [];
    if (classified.indirect === true) {
      // Hidden sret is a complete indirect-return proof, never an ordinary
      // aggregate lane list.  Check it before inspecting pieces so a copied
      // result cannot smuggle direct lanes alongside an invalid pointer proof.
      const hidden = classified.hiddenResultPointer;
      const hiddenReg = hidden && typeof hidden === 'object' ? hidden.input : null;
      if (classified.resultLocation === 'memory' && typeof hiddenReg === 'string'
        && canonicalAbiHiddenResult(classified, hidden)) {
        return [{
          kind:'indirect', reg:hiddenReg, role:'result-address',
        }];
      }
      return [];
    }
    const pieces = Array.isArray(classified.pieces) && classified.pieces.length
      ? classified.pieces
      : Array.isArray(classified.parts) && classified.parts.length
        ? classified.parts
        : null;
    if (pieces) {
      const normalizedPieces = normalizeAbiPieces(classified, pieces, {
        defaultAbiClass:classified.aggregate === true ? 'aggregate-piece' : null,
      });
      if (!normalizedPieces) return [];
      const locations = normalizedPieces.map((piece, index) => {
        const rawReg = piece?.reg ?? null;
        const stackOffset = piece?.stackOffset ?? null;
        const kind = rawReg ? 'register' : 'stack';
        return {
          kind,
          ...(kind === 'register' ? { reg:String(rawReg) } : {}),
          abiClass:piece.abiClass,
          pieceIndex:piece.pieceIndex,
          bits:piece.bits,
          byteOffset:piece.byteOffset,
          ...(stackOffset == null ? {} : { stackOffset }),
          bytes:piece.bytes,
          order:piece.order ?? index,
          aggregate:classified.aggregate === true || pieces.length > 1,
        };
      });
      return locations;
    }
    const rawRegisters = Array.isArray(classified.regs) && classified.regs.length
      ? classified.regs
      : typeof classified.reg === 'string' && classified.reg.length ? [classified.reg] : [];
    const aggregate = classified.aggregate === true || rawRegisters.length > 1;
    if (aggregate) {
      // A register list is not an aggregate layout.  The producer must carry
      // the per-piece widths, physical byte spans, classes, and positions; do
      // not derive missing lanes from register count or total width.
      const aggregatePieces = Array.isArray(classified.pieces) && classified.pieces.length
        ? classified.pieces
        : Array.isArray(classified.parts) && classified.parts.length ? classified.parts : null;
      if (!aggregatePieces) return [];
      const normalizedPieces = normalizeAbiPieces(classified, aggregatePieces, {
        defaultAbiClass:'aggregate-piece',
      });
      if (!normalizedPieces) return [];
      return normalizedPieces.map((piece) => ({
        kind:'register',
        reg:String(piece.reg),
        abiClass:piece.abiClass,
        pieceIndex:piece.pieceIndex,
        bits:piece.bits,
        bytes:piece.bytes,
        byteOffset:piece.byteOffset,
        order:piece.order,
        aggregate:true,
      }));
    }
    // Exact return placement requires primitive width identity. Number()
    // would launder structured values like ['32'] into a canonical width and
    // publish a malformed schema value as exact ABI evidence (#5814).
    if (typeof classified.bits !== 'number'
      || (classified.bytes != null && typeof classified.bytes !== 'number')) return [];
    const scalarBits = classified.bits;
    const scalarBytes = classified.bytes == null ? Math.ceil(scalarBits / 8) : classified.bytes;
    if (!Number.isSafeInteger(scalarBits) || scalarBits <= 0
      || !Number.isSafeInteger(scalarBytes) || scalarBytes <= 0) return [];
    const locations = rawRegisters.map((rawReg, index) => {
      if (typeof rawReg !== 'string' || !rawReg.length) return null;
      return {
        kind:'register',
        reg:String(rawReg),
        abiClass:classified.abiClass ?? null,
        pieceIndex:rawRegisters.length > 1 ? index : null,
        bits:scalarBits,
        byteOffset:null,
        stackOffset:null,
        bytes:scalarBytes,
        order:index,
        aggregate:false,
      };
    });
    if (locations.every(Boolean) && (locations.length || classified.indirect !== true)) return locations;
    const hidden = typeof classified.hiddenResultPointer === 'string'
      ? classified.hiddenResultPointer
      : classified.hiddenResultPointer?.input;
    return hidden ? [{ kind:'indirect', reg:String(hidden), role:'result-address', aggregate:true }] : [];
  }

  return Object.freeze({
    id:pluginId,
    semanticVersion,
    semanticIdentity,
    architectureId,
    targetArchitecture:identity.targetArchitecture,
    platformId:identity.platform,
    architectureProfile:identity.architectureProfile,
    profileIdentity,
    abiId:pluginId,
    registryDigest,
    registryGeneration,
    schemaVersion:identity.schemaVersion,
    snapshotId:identity.snapshotId,
    analyzerId:identity.analyzerId,
    analyzerVersion:identity.analyzerVersion,
    binaryId:identity.binaryId,
    sliceId:identity.sliceId,
    functionId:identity.functionId,
    supported,
    // Keep the actual registry object attached to the adapter. Matching an id
    // and digest is insufficient: an unregistered classifier can copy both
    // fields while implementing different placement rules.
    registryPlugin:registryRegistered ? plugin : null,
    identity,
    provenance,
    invalidation,
    completeness:supported ? 'canonical' : 'unsupported',
    stackRules:() => stackRules,
    unwindRules:() => unwindRules,
    callerSaved:() => {
      const resolved = canonicalPreservationRegs(plugin, 'callerSaved', options);
      if (!resolved.ok) throw new TypeError('abi-callerSaved-unavailable');
      return resolved.regs;
    },
    calleeSaved:() => {
      const resolved = canonicalPreservationRegs(plugin, 'calleeSaved', options);
      if (!resolved.ok) throw new TypeError('abi-calleeSaved-unavailable');
      return resolved.regs;
    },
    partialVectorClobbers:() => canonicalPartialVectorClobbers(plugin, options),
    /**
     * Canonical ABI classification entry points.  These deliberately return
     * the registry classifier's evidence object unchanged: the adapter carries
     * identity/provenance around the one ABI truth, but never reimplements
     * placement or aggregate classification.
     */
    classifyArguments:classifyCanonicalArguments,
    classifyFunctionReturn:classifyCanonicalFunctionReturn,
    classifyEntryRegister(reg) {
      try { return plugin?.classifyEntryRegister?.(reg) || null; }
      catch { return null; }
    },
    /**
     * Physical register that carries a returned value of `returnType`, or null
     * when the ABI does not designate one. Generic decompiler code must ask for
     * this rather than assume a register name: AArch64's result register `x0`
     * is RISC-V's hardwired *zero* register, so a hardcoded name is not merely
     * imprecise, it reads the wrong location.
     */
    returnLocations({ classified = null, functionPrototype = null, returnType = null, ...returnOptions } = {}) {
      if (abiEvidenceState({ ...options, ...returnOptions }, null, plugin)) return Object.freeze([]);
      const prototype = functionPrototype ?? (returnType == null ? null : {
        returnType, returnsValue:true,
      });
      const result = classified ?? classifyCanonicalFunctionReturn({
        functionPrototype:prototype,
        returnType,
        ...returnOptions,
      });
      return Object.freeze(canonicalReturnLocations(result));
    },
    returnRegister(returnOptions = {}) {
      const type = String(returnOptions?.returnType
        ?? returnOptions?.functionPrototype?.returnType
        ?? returnOptions?.functionPrototype?.type
        ?? '').trim();
      if (!type || type.toLowerCase() === 'void') return null;
      const functionPrototype = returnOptions?.functionPrototype
        ?? (returnOptions && typeof returnOptions === 'object' ? returnOptions : null);
      if (abiEvidenceState({ ...options, ...returnOptions }, null, plugin)) return null;
      const classified = classifyCanonicalFunctionReturn({
        ...returnOptions, functionPrototype, returnType:type,
      });
      const locations = canonicalReturnLocations(classified);
      return locations.length === 1 && locations[0]?.kind === 'register' ? locations[0].reg : null;
    },
    /**
     * Ordered physical registers that carry incoming integer arguments. Generic
     * type recovery must ask the ABI for these: assuming `x0..x7` is an AAPCS64
     * fact, and on RISC-V those ids are the zero register, the return address,
     * the stack pointer, and the temporaries, so the assumption does not just
     * lose arguments, it reports the stack pointer as one.
     */
    argumentLocations({ functionPrototype = null } = {}) {
      const classified = classifyCanonicalArguments({ functionPrototype });
      // Physical argument locations are publishable only from the canonical
      // identity-bearing result.  Keep a producer's explicitly uncertain
      // fixed-prefix entries available (for example a known variadic prefix),
      // but never expose placements from a stale/partial-status result or an
      // unwrapped adapter object.
      const classifiedState = abiResultInvalidState(classified);
      const knownVariadicPartial = classified?.partial === true
        && classified?.unsupported !== true && functionPrototype != null
        && (functionPrototype?.variadic === true || functionPrototype?.varargs === true)
        && classifiedState === 'partial';
      const unknownPrototypePartial = classified?.partial === true
        && classified?.unsupported !== true && functionPrototype == null
        && classifiedState === 'partial';
      if (abiEvidenceState(options, null, plugin)
        || !classified || !canonicalAbiEvidence(classified)) return Object.freeze([]);
      // A classifier result flagged partial/unsupported is a whole-result
      // publication veto ONLY for hard terminal states (stale/malformed/
      // cancelled/deadline/truncated/budget). A soft uncertainty carried by
      // canonical, identity-bearing evidence may still expose a proof-bearing
      // fixed prefix; withhold everything from the first unproven argument on
      // (#8817). Whole-ABI-unsupported results carry no arguments and so
      // still publish nothing below.
      const softPrefixPublish = knownVariadicPartial || unknownPrototypePartial
        || (classified?.partial === true && functionPrototype != null
          && (classifiedState === 'partial' || classifiedState === 'unsupported'));
      // The new relaxation this batch introduces (partial-with-prototype whose
      // state is only 'partial'/'unsupported', neither known-variadic nor
      // unknown-prototype) still needs to publish *nothing* when there is no
      // proof-bearing prefix at all: malformed descriptors that surface as
      // `partial:true` without any exact entry must not gain an unknown
      // candidate list they did not have before (#8817 acceptance rule 5).
      const newPrefixCase = !knownVariadicPartial && !unknownPrototypePartial
        && classified?.partial === true && functionPrototype != null
        && (classifiedState === 'partial' || classifiedState === 'unsupported');
      if (classifiedState && !softPrefixPublish) return Object.freeze([]);
      const uncertain = classified.partial === true;
      // Uncertainty frontier: entries before the first unproven argument are
      // proof-bearing; entries at or after it must never be published as an
      // exact placement even if they individually look provable, because a
      // preceding aggregate / hidden-sret / stack spill can shift later
      // register allocation (#8817).
      let frontierReached = false;
      let provenPrefixCount = 0;
      const provenEntry = (entry) => !unknownPrototypePartial && !frontierReached
        && entry?.partial !== true && entry?.possible !== true
        && entry?.mustUse !== false && entry?.exact !== false
        && entry?.named !== false && entry?.variadic !== true;
      const locations = [];
      const seen = new Set();
      for (const entry of classified?.arguments ?? []) {
        const isRegisterSlot = !!entry && ['register','registers'].includes(entry.location);
        const entryProven = !unknownPrototypePartial
          && entry?.partial !== true && entry?.possible !== true
          && entry?.mustUse !== false && entry?.exact !== false
          && entry?.named !== false && entry?.variadic !== true;
        if (!frontierReached && entryProven) provenPrefixCount += 1;
        if (!entryProven) frontierReached = true;
        if (!isRegisterSlot) continue;
        const publishable = !uncertain || provenEntry(entry);
        // Physical argument locations are canonical middle-end authority. Structured
        // values must not launder into register identities or indices via
        // String()/Number() coercion; malformed plugin output fails closed.
        const registers = Array.isArray(entry.regs)
          ? entry.regs.filter((reg) => typeof reg === 'string' && reg.trim() !== '')
          : typeof entry.reg === 'string' && entry.reg.trim() !== '' ? [entry.reg] : [];
        for (const register of registers) {
          const reg = register;
          const explicitIndex = typeof entry.index === 'number' && Number.isSafeInteger(entry.index) ? entry.index : null;
          const key = String(explicitIndex ?? locations.length) + ':' + reg;
          if (seen.has(key)) continue;
          seen.add(key);
          locations.push(Object.freeze({
            index: explicitIndex ?? locations.length,
            reg,
            abiClass:entry.abiClass ?? null,
            aggregate:entry.aggregate === true || Array.isArray(entry.pieces) || registers.length > 1,
            possible:!publishable,
            mustUse:publishable,
            exact:publishable,
            ...(!publishable ? { certainty:'unknown' } : {}),
            pieceIndex:Array.isArray(entry.pieces)
              ? (entry.pieces.findIndex((piece) => String(piece?.reg || '') === reg) >= 0
                ? entry.pieces.findIndex((piece) => String(piece?.reg || '') === reg)
                : null)
              : null,
            pieces:Array.isArray(entry.pieces) ? entry.pieces : null,
          }));
        }
      }
      // A soft partial-with-prototype result that carries no proof-bearing
      // prefix at all (e.g. a malformed argument descriptor that surfaces as
      // `partial:true` with only unknown candidates) must keep publishing
      // nothing, exactly as before this relaxation (#8817 acceptance rule 5).
      if (newPrefixCase && provenPrefixCount === 0) return Object.freeze([]);
      return Object.freeze(locations);
    },
    argumentRegisters(options = {}) {
      return Object.freeze(this.argumentLocations(options).map((location) => location.reg));
    },
    /**
     * Registers whose spill/restore is pure call-frame bookkeeping rather than
     * program data: the frame pointer and the return address.
     */
    frameBookkeepingRegisters() {
      const named = [
        unwindRules.framePointer, stackRules.framePointer,
        unwindRules.returnAddressRegister, stackRules.returnAddressRegister,
        unwindRules.linkRegister, stackRules.linkRegister,
      ].filter((value) => typeof value === 'string' && value.length > 0);
      return Object.freeze([...new Set(named)]);
    },
    classifyCall({ node = null, call = null } = {}) {
      const callPrototype = resolveCallPrototype(call, node);
      const classified = classifyCanonicalArguments({ call, functionPrototype:callPrototype, resolvePrototype:false });
      // A call without a source prototype has no parameter grouping proof.
      // Keep even an over-eager/custom classifier conservative at this shared
      // boundary; a callback-based prototype resolver is the one exception
      // because the canonical producer can bind the call to source evidence.
      const unknownCallPrototype = callPrototype == null;
      const instruction = {
        callTarget:call?.target ?? null,
        callPrototype,
      };
      let returned = null;
      try { returned = annotateCanonicalResult(plugin?.classifyCallReturn?.(instruction, { ...options, callPrototype:instruction.callPrototype }) ?? null); }
      catch { returned = null; }
      const evidenceState = abiEvidenceState(options, call, plugin);
      const classifierState = abiResultInvalidState(classified);
      const returnState = abiResultInvalidState(returned);
      // A classifier's partial result may still carry a conservative set of
      // possible input candidates.  Keep those candidates explicitly
      // uncertain, while treating every other terminal state as hard invalid
      // and withholding all exact placements.  In particular, `partial` must
      // not turn an exact-looking return lane into a publication.
      const hardEvidence = evidenceState && evidenceState !== 'partial';
      const hardClassifier = classifierState && classifierState !== 'partial';
      const hardInvalid = hardEvidence || classified == null || classified?.unsupported === true || hardClassifier;
      const candidateReturnPublish = !unknownCallPrototype && !hardEvidence && !hardClassifier && !returnState
        && classified != null && classified?.partial !== true && classified?.unsupported !== true
        && returned != null && returned?.partial !== true && returned?.unsupported !== true;
      const candidateReturnLocations = candidateReturnPublish ? canonicalReturnLocations(returned) : [];
      const returnProofMissing = candidateReturnPublish && candidateReturnLocations.length === 0;
      // Preservation failure is call-boundary authority failure: it forces
      // partial even when every other classifier is exact (#8910).
      const preservation = canonicalPreservationRegs(plugin, 'callerSaved', options);
      const partial = !!hardInvalid || unknownCallPrototype || classified?.partial === true || !!returnState
        || returned?.partial === true || returned?.unsupported === true || returnProofMissing || !preservation.ok;
      const markUncertain = (entry) => ({
        ...entry,
        possible:true,
        mustUse:false,
        exact:false,
        certainty:'unknown',
      });
      const provenArgument = (entry) => !unknownCallPrototype
        && entry?.partial !== true && entry?.possible !== true
        && entry?.mustUse !== false && entry?.exact !== false
        && entry?.named !== false && entry?.variadic !== true;
      const explicitArguments = hardInvalid ? null : Array.isArray(classified?.arguments)
        ? (partial ? (() => {
          let frontierReached = false;
          return classified.arguments.map((entry) => {
            if (frontierReached || !provenArgument(entry)) {
              frontierReached = true;
              return markUncertain(entry);
            }
            return entry;
          });
        })() : classified.arguments)
        : null;
      const implicitInputs = hardInvalid ? [] : Array.isArray(classified?.implicitInputs)
        ? classified.implicitInputs.map((input, index) => Object.freeze({
          ...input,
          index:`implicit:${index}`,
          location:input.location ?? 'register',
          abiClass:input.abiClass ?? 'abi-implicit-input',
          implicit:true,
          variadicVectorRegisterCount:classified?.variadicVectorRegisterCount ?? null,
          countKnown:Number.isSafeInteger(classified?.variadicVectorRegisterCount),
          ...(partial ? { possible:true, mustUse:false, exact:false, certainty:'unknown' } : {}),
        }))
        : [];
      const publishableReturn = candidateReturnPublish && !returnProofMissing;
      const returnLocations = publishableReturn ? candidateReturnLocations : [];
      const returnRegister = returnLocations.length === 1 && returnLocations[0]?.kind === 'register'
        ? returnLocations[0].reg : null;
      return {
        arguments:hardInvalid ? null : explicitArguments == null ? (implicitInputs.length ? implicitInputs : null) : [...explicitArguments, ...implicitInputs],
        explicitArguments,
        implicitInputs,
        variadicVectorRegisterCount:classified?.variadicVectorRegisterCount ?? null,
        partial,
        completeness:evidenceState || classifierState || returnState || (!preservation.ok ? 'partial' : null)
          || (returnProofMissing ? 'malformed' : classified == null || classified?.unsupported === true ? 'unknown' : partial ? 'partial' : 'complete'),
        stackArguments:hardInvalid || partial ? null : classified?.stackArguments ?? null,
        stackArgsUnknown:hardInvalid || partial ? true : classified?.stackArgsUnknown ?? true,
        stackArgsMayContainPointers:hardInvalid || partial ? true : classified?.stackArgsMayContainPointers ?? true,
        argumentEvidence:classified?.evidence ?? `abi-${pluginId}`,
        clobbers:preservation.ok ? preservation.regs : Object.freeze([]),
        partialVectorClobbers:preservation.ok ? canonicalPartialVectorClobbers(plugin, options) : Object.freeze([]),
        clobberEvidence:preservation.ok ? `abi-${pluginId}` : 'unavailable',
        returnReg:returnRegister,
        returnBits:publishableReturn ? returned?.bits ?? null : null,
        returnBytes:publishableReturn ? returned?.bytes ?? null : null,
        returnEvidence:publishableReturn && returned != null ? `abi-${pluginId}-return` : null,
        returnLocations,
        returnPieces:publishableReturn && Array.isArray(returned?.pieces) ? returned.pieces : publishableReturn && Array.isArray(returned?.parts) ? returned.parts : null,
        returnAggregate:publishableReturn && returned?.aggregate === true,
        returnIndirect:publishableReturn && returned?.indirect === true,
        returnHiddenResultPointer:publishableReturn ? returned?.hiddenResultPointer ?? null : null,
        noreturn:prototypeNoreturnState(callPrototype),
        abiId:pluginId,
        registryDigest,
        abiSemanticVersion:semanticVersion,
        abiSemanticIdentity:semanticIdentity,
        abiIdentity:identity,
        provenance,
        invalidation,
      };
    },
  });
}

function legacyProjectionSnapshot(legacy) {
  return {
    name:legacy.name,
    functionId:legacy.functionId,
    startAddress:legacy.startAddress,
    truncated:legacy.truncated === true,
    entry:legacy.entry,
    instructions:(legacy.instructions || []).map((instruction) => ({
      id:instruction.id,
      op:instruction.op,
      sub:instruction.sub ?? null,
      row:instruction.row,
      address:instruction.address ?? null,
      block:instruction.block,
      args:(instruction.args || []).map((arg) => ({
        valueId:arg?.value?.semanticSsaValueId ?? arg?.value?.semanticValueId ?? arg?.value?.id ?? null,
        bits:arg?.bits ?? arg?.value?.bits ?? null,
      })),
      semanticNodeId:instruction.semanticNodeId ?? null,
      sourceInstructionIds:instruction.sourceInstructionIds ?? [],
      origin:instruction.origin ?? null,
    })),
    blocks:(legacy.blocks || []).map((block) => ({
      index:block.index,
      semanticBlockId:block.semanticBlockId,
      startRow:block.startRow,
      endRow:block.endRow,
      succ:block.succ ?? [],
      successorEdges:block.successorEdges ?? [],
      pred:block.pred ?? [],
      isEntry:block.isEntry === true,
      isExit:block.isExit === true,
      origin:block.origin ?? null,
    })),
    origin:legacy.origin,
    compat:{
      projection:legacy.compat?.projection,
      version:legacy.compat?.version,
      semanticFunctionId:legacy.compat?.semanticFunctionId,
      scalarSsa:legacy.compat?.scalarSsa === true,
      memorySsa:legacy.compat?.memorySsa === true,
      origins:legacy.compat?.origins ?? {},
    },
  };
}

function pipelineSnapshot(pipeline) {
  return {
    mode:pipeline.mode,
    pipelineVersion:pipeline.pipelineVersion,
    path:pipeline.path,
    semanticSchemaVersion:pipeline.semanticSchemaVersion,
    architectureId:pipeline.architectureId,
    architectureSemanticVersion:pipeline.architectureSemanticVersion,
    decoderSemanticVersion:pipeline.decoderSemanticVersion,
    scalarSsaPassVersion:pipeline.scalarSsaPassVersion,
    memorySsaPassVersion:pipeline.memorySsaPassVersion,
    binaryId:pipeline.binaryId,
    sliceId:pipeline.sliceId,
    functionId:pipeline.functionId,
    machineEffects:pipeline.machineEffects,
    semanticIr:pipeline.semanticIr,
    cfg:pipeline.cfg,
    ssa:pipeline.ssa,
    regions:pipeline.regions,
    memorySsa:pipeline.memorySsa,
    legacyV1:legacyProjectionSnapshot(pipeline.legacyV1),
    instrumentation:pipeline.instrumentation,
  };
}

// Public presentation data only: never publish the private IR/context or its
// executable observers through the structured-clone query boundary.
export function decompilerSnapshot(result) {
  return {
    semantic:result.semantic === true,
    signature:result.signature,
    summary:result.summary,
    pseudocode:result.pseudocode,
    lines:result.lines,
    evidence:result.evidence,
    warnings:result.warnings,
    ...(result.completeness != null ? { completeness:result.completeness } : {}),
    ...(result.partial === true ? { partial:true } : {}),
    ...(Array.isArray(result.lossReasons) && result.lossReasons.length ? { lossReasons:result.lossReasons.slice() } : {}),
    labels:[...(result.labels || [])],
    coverage:result.coverage,
    ...(result.renderProvenance ? { renderProvenance:result.renderProvenance } : {}),
    unknownInstructions:result.ctx?.unknownInstructions ?? 0,
  };
}

/**
 * The shared x86-64 / RISC-V64 presentation boundary publishes the same
 * finished line array the ARM64 public boundary does, so it owns the same two
 * invariants: the jumps a structured execution of the text proves redundant are
 * removed, and the index-keyed render-provenance map describes the text that is
 * actually published.  The map is rebuilt once, after the final lines, and only
 * when the closure changed them; a failed rebuild keeps the previous map rather
 * than publishing an unbound one over a different line array.
 */
function closeSharedPresentationOutput(result, options) {
  if (!result?.lines?.length) return result;
  let linesChanged = false;
  const withoutJumps = eliminateAvoidableGotos(result, {
    shouldAbort: options.shouldAbort,
    onLinesChanged: () => { linesChanged = true; },
  });
  if (!linesChanged) return withoutJumps;
  const previous = withoutJumps.renderProvenance ?? null;
  if (!previous) return withoutJumps;
  try {
    withoutJumps.renderProvenance = buildRenderProvenance({
      result: withoutJumps,
      snapshotId: previous.snapshotId ?? null,
      budget: options.renderProvenanceBudget,
      shouldAbort: options.shouldAbort,
    });
  } catch {
    // Keep the previous observation rather than publishing a silently unbound
    // map for the changed line array.
    withoutJumps.renderProvenance = previous;
  }
  return withoutJumps;
}

/** The shared presentation boundary is the contract the shared C output depends on. */
export function closeSharedPresentationOutputForTesting(result, options = {}) {
  return closeSharedPresentationOutput(result, options);
}

export function decompileSemanticProjection(model, options = {}) {
  const result = decompileSemantic(model, options);
  if (!result) return result;
  const enhanced = enhanceSemanticDecompilation(result, model, { ...options, renderProvenance:options.renderProvenance ?? true });
  return closeSharedPresentationOutput(enhanced, options);
}

function addressWidthBitsFor(architecturePlugin) {
  let descriptors = [];
  try { descriptors = architecturePlugin.registerFile() || []; } catch { descriptors = []; }
  const stack = descriptors.find((descriptor) => String(descriptor?.kind ?? '') === 'stack-pointer');
  const bits = Number(stack?.bits ?? 0);
  return Number.isSafeInteger(bits) && bits > 0 ? bits : 64;
}

function assertRequiredString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`semantic-function-${label}-required`);
  }
  return value.trim();
}

export function analyzeDecodedSemanticFunction(input = {}, options = {}) {
  abortIfRequested(options.signal);
  if (!input || typeof input !== 'object') throw new TypeError('semantic-function-input-object-required');
  if (!Array.isArray(input.instructions)) throw new TypeError('semantic-function-decoded-instructions-required');
  const architectureId = normalizedProtocolString(input.architecture, 'semantic-function-architecture-required');
  const architecturePlugin = architecturePluginV2(architectureId);
  if (!architecturePlugin) throw new TypeError(`semantic-function-unsupported-architecture:${architectureId}`);
  const endianness = normalizeSemanticEndianness(input, architecturePlugin);
  const abiPlugin = resolveABIPlugin({
    architecture:architectureId,
    platform:input.platform,
    abiId:input.abiId,
    callingConvention:input.callingConvention ?? input.functionPrototype?.callingConvention ?? null,
  });
  if (!abiPlugin?.supported) throw new TypeError('semantic-function-supported-abi-required');
  const abiArchMatches = abiPlugin.architectureId === architectureId
    || (architectureId === 'arm64e' && abiPlugin.architectureId === 'arm64' && (abiPlugin.id === 'darwin-arm64' || abiPlugin.id === 'darwin-swift-arm64'));
  if (!abiArchMatches) throw new TypeError('semantic-function-abi-architecture-mismatch');
  const decoderSemanticVersion = assertRequiredString(input.decoderSemanticVersion, 'decoder-semantic-version');
  const binaryId = assertRequiredString(input.binaryId, 'binary-id');
  const sliceId = assertRequiredString(input.sliceId, 'slice-id');
  const orderedInstructions = canonicalDecodedInstructions(input.instructions).instructions;
  const callPrototypeAuthority = callPrototypeAuthorityFor(orderedInstructions, architecturePlugin, {
    callPrototype:input.callPrototype ?? null,
    callPrototypeFor:input.callPrototypeFor,
  });
  const cfgOptions = { callPrototypeAuthority };
  const blocks = partitionDecodedFunction(orderedInstructions, architecturePlugin, cfgOptions);
  const controlUnknowns = semanticControlUnknowns(blocks, architecturePlugin, cfgOptions);
  const abiAdapter = semanticAbiAdapter(abiPlugin, input, { callPrototypeAuthority });
  let defaultMode = null;
  try { defaultMode = architecturePlugin.modes()?.[0] ?? null; } catch { defaultMode = null; }
  const pipeline = buildSemanticV2CompatibilityPipeline({
    architecturePlugin,
    decoderSemanticVersion,
    binaryId,
    sliceId,
    addressWidthBits:addressWidthBitsFor(architecturePlugin),
    mode:input.mode ?? defaultMode ?? 'default',
    entryBlockKey:blocks[0].key,
    blocks,
    completeness: controlUnknowns.length ? 'partial' : 'complete',
    unknowns: controlUnknowns,
    functionPrototype:input.functionPrototype ?? null,
    abiAdapter,
    machineEffectsContext:semanticMachineEffectsContext(input, endianness),
  }, { signal:options.signal, snapshotId:input.snapshotId ?? options.snapshotId, abiAdapter });
  abortIfRequested(options.signal);
  const decodedByInstructionId = new Map(pipeline.machineEffects.map((bundle, index) => [bundle.instructionId, orderedInstructions[index]]));
  const legacyRows = new Map();
  for (const legacy of pipeline.legacyV1.instructions) {
    const candidates = (legacy.origin?.instructionIds || []).map((id) => decodedByInstructionId.get(id)).filter(Boolean);
    const decoded = candidates.sort((left, right) => addressOf(left) < addressOf(right) ? -1 : addressOf(left) > addressOf(right) ? 1 : 0)[0] ?? orderedInstructions[0];
    if (!legacyRows.has(legacy.row)) legacyRows.set(legacy.row, {
      row:legacy.row,
      address:legacy.address == null ? addressOf(decoded) : BigInt(legacy.address),
      size:Number(decoded.length ?? decoded.size),
      mn:String(decoded.mnemonic || decoded.instructionFamily || ''),
      ops:String(decoded.opStr || ''),
    });
  }
  for (const block of pipeline.legacyV1.blocks) {
    const proven = (block.insts || []).map((instruction) => instruction.address).filter((address) => address != null).map(BigInt)
      .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)[0];
    if (proven == null) continue;
    const prior = legacyRows.get(block.startRow);
    legacyRows.set(block.startRow, { ...(prior || { row:block.startRow, size:0, mn:'', ops:'' }), address:proven });
  }
  let maximumRow = -1;
  for (const key of legacyRows.keys()) { if (key > maximumRow) maximumRow = key; }
  const model = {
    name:String(input.name || `sub_${addressOf(orderedInstructions[0]).toString(16)}`),
    instructions:Array.from({ length:maximumRow + 1 }, (_unused, row) => legacyRows.get(row) ?? {
      row, address:addressOf(orderedInstructions[0]), size:0, mn:'', ops:'',
    }),
    switches:[],
  };
  const decompiler = decompileSemanticProjection(model, {
    ir:pipeline.legacyV1,
    abiAdapter,
    decoderSemanticVersion,
    binaryId,
    sliceId,
    addr:addressOf(orderedInstructions[0]),
    name:model.name,
    functionPrototype:input.functionPrototype ?? null,
    deterministicTransforms:options.deterministicTransforms === true,
    shouldAbort:() => options.signal?.aborted === true,
  });
  if (!decompiler) throw new Error('semantic-function-shared-decompiler-produced-no-result');
  return Object.freeze({
    route:SEMANTIC_FUNCTION_ROUTE,
    version:String(input.analysisVersion ?? options.analysisVersion ?? '1'),
    architectureId,
    architectureSemanticVersion:architecturePlugin.semanticVersion,
    abiId:abiPlugin.id,
    abiSemanticVersion:abiPlugin.semanticVersion,
    decoderSemanticVersion,
    analysisContext:Object.freeze({
      dataEndianness:endianness.dataEndianness,
      instructionEndianness:endianness.instructionEndianness,
      architectureProfile:input.architectureProfile ?? null,
    }),
    pipeline:pipelineSnapshot(pipeline),
    decompiler:decompilerSnapshot(decompiler),
  });
}
