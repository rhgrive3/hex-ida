import {
  ABIPlugin, registerABIPlugin, abiPlugin, abiPlugins, findABIPlugin,
  isRegisteredABIPlugin, abiPluginRegistryDigest, abiPluginRegistryGeneration,
} from './registry.js';
import { AAPCS64_ABI, AAPCS64_ILP32_ABI } from './aapcs64.js';
import { DARWIN_ARM64_ABI, DARWIN_SWIFT_ARM64_ABI } from './darwin-arm64.js';
import { SYSV_AMD64_ABI, SYSV_AMD64_ILP32_ABI as BASE_SYSV_AMD64_ILP32_ABI } from './sysv-amd64.js';
import { MICROSOFT_X64_ABI } from './microsoft-x64.js';
import { MICROSOFT_VECTORCALL_ABI } from './microsoft-vectorcall.js';
import { RISCV_LP64_ABI, RISCV_LP64F_ABI, RISCV_LP64D_ABI } from './riscv-lp64.js';
import {
  abiInvalidState, abiResultInvalidState, canonicalAbiEvidence, canonicalAbiHiddenResult,
  normalizeAbiPieces, abiPhysicalIntervalsValid,
} from './evidence.js';

function normalizedType(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

function isX32LongLong(value) {
  return /^(?:(?:signed|unsigned) )?long long(?: int)?$/.test(normalizedType(value));
}

function x32ParameterWidth(parameter) {
  if (!parameter || typeof parameter !== 'object' || Array.isArray(parameter)) return parameter;
  const declaredType = parameter.type ?? parameter.name;
  if (!isX32LongLong(declaredType) || parameter.bits != null || parameter.sizeBits != null) return parameter;
  return { ...parameter, bits:64 };
}

function x32PrototypeWidths(prototype) {
  if (!prototype || typeof prototype !== 'object' || Array.isArray(prototype)) return prototype;
  const patched = { ...prototype };
  for (const key of ['args', 'parameters', 'params', 'arguments']) {
    if (Array.isArray(prototype[key])) patched[key] = prototype[key].map(x32ParameterWidth);
  }
  const returnType = prototype.returnType ?? prototype.ret ?? prototype.result;
  if (isX32LongLong(returnType) && prototype.returnBits == null && prototype.bits == null) patched.returnBits = 64;
  return patched;
}

function x32Options(options = {}) {
  const patched = { ...options };
  if (options.functionPrototype && typeof options.functionPrototype === 'object') {
    patched.functionPrototype = x32PrototypeWidths(options.functionPrototype);
  }
  if (options.prototype && typeof options.prototype === 'object') {
    patched.prototype = x32PrototypeWidths(options.prototype);
  }
  const returnType = options.returnType ?? options.ret ?? options.result;
  if (isX32LongLong(returnType) && options.returnBits == null && options.bits == null) patched.returnBits = 64;
  return patched;
}

function x32Instruction(instruction) {
  if (!instruction || typeof instruction !== 'object' || !instruction.callPrototype) return instruction;
  return { ...instruction, callPrototype:x32PrototypeWidths(instruction.callPrototype) };
}

// x32 keeps C `long` and pointers at 32 bits, but `long long` remains 64 bits.
// Bind that data-model distinction at the already-existing ABI registry boundary
// rather than introducing another production module (which would fall outside
// the userscript wrapper closure). The physical AMD64 carrier stays unchanged.
const SYSV_AMD64_ILP32_ABI = new ABIPlugin({
  id:'sysv-amd64-ilp32',
  semanticVersion:BASE_SYSV_AMD64_ILP32_ABI.semanticVersion,
  architectureId:BASE_SYSV_AMD64_ILP32_ABI.architectureId,
  platformPredicate:(...args) => BASE_SYSV_AMD64_ILP32_ABI.platformPredicate(...args),
  callingConventions:(...args) => BASE_SYSV_AMD64_ILP32_ABI.callingConventions(...args),
  classifyArguments:(instruction, options = {}) => BASE_SYSV_AMD64_ILP32_ABI.classifyArguments(
    x32Instruction(instruction), x32Options(options)),
  classifyCallReturn:(instruction, options = {}) => BASE_SYSV_AMD64_ILP32_ABI.classifyCallReturn(
    x32Instruction(instruction), x32Options(options)),
  classifyFunctionReturn:(options = {}) => BASE_SYSV_AMD64_ILP32_ABI.classifyFunctionReturn(x32Options(options)),
  classifyEntryRegister:(...args) => BASE_SYSV_AMD64_ILP32_ABI.classifyEntryRegister(...args),
  callerSaved:(...args) => BASE_SYSV_AMD64_ILP32_ABI.callerSaved(...args),
  calleeSaved:(...args) => BASE_SYSV_AMD64_ILP32_ABI.calleeSaved(...args),
  stackRules:(...args) => BASE_SYSV_AMD64_ILP32_ABI.stackRules(...args),
  redZone:(...args) => BASE_SYSV_AMD64_ILP32_ABI.redZone(...args),
  unwindRules:(...args) => BASE_SYSV_AMD64_ILP32_ABI.unwindRules(...args),
  defaultUnknownCallEffects:(...args) => BASE_SYSV_AMD64_ILP32_ABI.defaultUnknownCallEffects(...args),
});

const UNKNOWN_ABI = new ABIPlugin({
  id:'unknown', semanticVersion:'1', architectureId:'unknown', supported:false,
  platformPredicate:()=>true,
  classifyArguments:()=>({ srcs:[], arguments:[], stackArguments:[], stackArgsUnknown:true, stackArgsMayContainPointers:true, evidence:'unsupported-abi', unsupported:true }),
  classifyCallReturn:()=>null,
  classifyFunctionReturn:()=>null,
  classifyEntryRegister:(reg)=>({ kind:'incoming-register-state', reg:String(reg || '') }),
  callerSaved:()=>Object.freeze([]),
  calleeSaved:()=>Object.freeze([]),
  stackRules:()=>Object.freeze({ unknown:true }),
  redZone:()=>null,
  unwindRules:()=>Object.freeze({ unknown:true }),
  defaultUnknownCallEffects:()=>Object.freeze({ registerEffects:'unknown', memoryEffects:'unknown', mayThrow:true }),
});

registerABIPlugin(DARWIN_ARM64_ABI);
registerABIPlugin(DARWIN_SWIFT_ARM64_ABI);
registerABIPlugin(AAPCS64_ABI);
registerABIPlugin(AAPCS64_ILP32_ABI);
registerABIPlugin(SYSV_AMD64_ABI);
registerABIPlugin(SYSV_AMD64_ILP32_ABI);
registerABIPlugin(MICROSOFT_X64_ABI);
registerABIPlugin(MICROSOFT_VECTORCALL_ABI);
registerABIPlugin(RISCV_LP64_ABI);
registerABIPlugin(RISCV_LP64F_ABI);
registerABIPlugin(RISCV_LP64D_ABI);
registerABIPlugin(UNKNOWN_ABI);

export {
  ABIPlugin, registerABIPlugin, abiPlugin, abiPlugins, findABIPlugin,
  isRegisteredABIPlugin, abiPluginRegistryDigest, abiPluginRegistryGeneration,
  AAPCS64_ABI, AAPCS64_ILP32_ABI, DARWIN_ARM64_ABI, DARWIN_SWIFT_ARM64_ABI,
  SYSV_AMD64_ABI, SYSV_AMD64_ILP32_ABI, MICROSOFT_X64_ABI, MICROSOFT_VECTORCALL_ABI, UNKNOWN_ABI,
  RISCV_LP64_ABI, RISCV_LP64F_ABI, RISCV_LP64D_ABI,
};

function requestedCallingConvention(target = {}) {
  const prototype = target?.callPrototype || target?.functionPrototype || target?.prototype || null;
  return target?.callingConvention || target?.convention || target?.cc
    || prototype?.callingConvention || prototype?.convention || prototype?.cc || null;
}

export function resolveABIPlugin(target = {}, { legacyDefault = false } = {}) {
  if (target?.abiPlugin && typeof target.abiPlugin === 'object') {
    return isRegisteredABIPlugin(target.abiPlugin) ? target.abiPlugin : UNKNOWN_ABI;
  }
  if (target?.abi && typeof target.abi === 'object') {
    return isRegisteredABIPlugin(target.abi) ? target.abi : UNKNOWN_ABI;
  }
  const callingConvention = requestedCallingConvention(target);
  const explicit = target?.abiId || (typeof target?.abi === 'string' ? target.abi : null);
  const arch = String(target?.architectureId || target?.architecture || target?.arch || '').trim().toLowerCase();
  const bits = Number(target?.bits || target?.pointerBits || 0);
  const isIlp32 = bits === 32 || target?.dataModel === 'ilp32';
  if (explicit) {
    if (explicit === 'aapcs64' && isIlp32 && arch === 'arm64') {
      return findABIPlugin({
        id: 'aapcs64-ilp32',
        callingConvention,
        architecture: arch,
        platform: target?.platformId || target?.platform || target?.os,
      }) || UNKNOWN_ABI;
    }
    return findABIPlugin({
      id: explicit,
      callingConvention,
      architecture: target?.architectureId || target?.architecture || target?.arch,
      platform: target?.platformId || target?.platform || target?.os,
    }) || UNKNOWN_ABI;
  }
  if (arch === 'arm64' && isIlp32) {
    return findABIPlugin({
      id: 'aapcs64-ilp32',
      callingConvention,
      architecture: arch,
      platform: target?.platformId || target?.platform || target?.os,
    }) || UNKNOWN_ABI;
  }
  // x86-64 ILP32 ("x32"): the loader already proved ELFCLASS32 + EM_X86_64 with
  // pointerBits=32/dataModel=ilp32, so selecting the LP64 sysv-amd64 plugin would
  // publish 64-bit pointer/long ABI facts against a 32-bit data model (#8885).
  // Bind the ILP32 profile while keeping the AMD64 physical carrier. An explicit
  // abiId:'sysv-amd64' above still resolves to LP64 exactly.
  if (arch === 'x86_64' && isIlp32) {
    return findABIPlugin({
      id: 'sysv-amd64-ilp32',
      callingConvention,
      architecture: arch,
      platform: target?.platformId || target?.platform || target?.os,
    }) || UNKNOWN_ABI;
  }
  const found = findABIPlugin({
    architecture:target?.architectureId || target?.architecture || target?.arch,
    platform:target?.platformId || target?.platform || target?.os,
    callingConvention,
  });
  if (found?.supported) return found;
  if (legacyDefault && (!arch || arch === 'arm64') && !target?.platformId && !target?.platform && !target?.os && !callingConvention) return AAPCS64_ABI;
  return UNKNOWN_ABI;
}

// Relocated from js/analysis/semantic-function-base.js so js/ir-core.js can
// construct canonical ABI adapters without importing js/analysis/ (eliminates
// the 28-module ir-core -> semantic-function-base cycle;
// regression ID: lane2-ir-core-abi-adapter-cycle).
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

export function prototypeNoreturnState(prototype) {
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
    // #10091: the pieces path above supports both registers and stack
    // slots. A bare register list cannot establish an aggregate layout.
    if (aggregate) return [];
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

  const adapter = Object.freeze({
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
      return Object.freeze(adapter.argumentLocations(options).map((location) => location.reg));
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
      // #10091: a provider returning null for an int result or throwing
      // used to certify a complete call. Void and noreturn prototypes need
      // no return location. See issue-8910-callersaved-fail-closed.test.mjs.
      let returned = null;
      let returnUnavailable = false;
      try {
        // #10091: the fallback below uses the same optional return hints as the classifier.
        /** @type {typeof options & {callPrototype: typeof callPrototype, returnType?: unknown, returnClass?: unknown, returnsValue?: boolean}} */
        const returnOptions = { ...options, callPrototype };
        returned = annotateCanonicalResult(plugin?.classifyCallReturn?.(instruction, returnOptions) ?? null);
        if (returned == null && callPrototype != null) {
          // Read only data properties. A missing proof must not invoke a
          // prototype getter that the classifier deliberately rejected.
          const field = key => Object.getOwnPropertyDescriptor(callPrototype, key)?.value;
          // #10091: SysV returns null for {parameters:[]} with an explicit
          // void option. Match classifier precedence to retain exact arguments.
          const type = returnOptions.returnType || field('returnType') || field('ret') || field('result');
          const cls = returnOptions.returnClass || field('returnClass') || field('abiClass') || field('resultClass');
          returnUnavailable = returnOptions.returnsValue !== false
            && field('returnsValue') !== false && field('void') !== true
            && field('noreturn') !== true && field('returns') !== false
            && normalizedType(type) !== 'void' && normalizedType(cls) !== 'void';
        }
      } catch { returnUnavailable = true; }
      const evidenceState = abiEvidenceState(options, call, plugin);
      const classifierState = abiResultInvalidState(classified);
      const returnState = returnUnavailable ? 'partial' : abiResultInvalidState(returned);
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
  return adapter;
}
