export * from './semantic-function-base.js';

import { architecturePluginV2 } from '../targets/architecture/index.js';
import { markUnprovenArm64WideReturn } from './arm64-wide-return-publication.js';
import { withholdUnmodeledArm64SimdConversion } from './arm64-simd-conversion-publication.js';
import { resolveABIPlugin } from '../targets/abi/index.js';
import { buildSemanticV2CompatibilityPipeline } from '../semantics/compat/index.js';
import {
  isCxxEvidenceProvider,
  normalizeCxxEvidenceInput,
} from './cxx/project.js';
import {
  getEngineMode,
  isWasmEngineAvailable,
  recordFallback,
  wasmDecompileX86_64SemanticFunction,
} from '../core/hex-engine-bridge.js';
import {
  canonicalDecodedInstructions,
  decompileSemanticProjection,
  normalizeSemanticEndianness,
  semanticAbiAdapter,
} from './semantic-function-base.js';
import {
  abortIfRequested,
  addressOf,
  assertRequiredString,
  canonicalInstructionAddress,
  directTarget,
  normalizedProtocolString,
  partitionCanonicalInstructions,
  prepareSemanticFunction,
  semanticPipelineInput,
} from './semantic-function-core.js';
export { assertRequiredString };
import { legacyPresentationModel, pipelineSnapshot, semanticFunctionMetadata, semanticFunctionResult } from './semantic-function-projection.js';

const CONTROL_FLOW_KINDS = new Set([
  'fallthrough',
  'call',
  'branch',
  'conditional-branch',
  'return',
  'unknown',
]);
const SWITCH_TABLES_BY_PARTITION = new WeakMap();

export function switchTablesForPartition(blocks) {
  return SWITCH_TABLES_BY_PARTITION.get(blocks) ?? Object.freeze([]);
}

function controlKind(plugin, instruction) {
  try {
    const kind = plugin.classifyControlFlow?.(instruction);
    if (kind == null || kind === '') return 'fallthrough';
    return typeof kind === 'string' && CONTROL_FLOW_KINDS.has(kind) ? kind : 'unknown';
  } catch { return 'unknown'; }
}

export function partitionDecodedFunction(instructions, architecturePlugin, options = {}) {
  const decoded = canonicalDecodedInstructions(instructions);
  const { instructions: ordered, byAddress } = decoded;

  let recoveredSwitches = [];
  try {
    const candidates = architecturePlugin.resolveSwitchTables?.(
      ordered,
      options.memorySegments,
      instruction => controlKind(architecturePlugin, instruction),
    );
    if (Array.isArray(candidates)) recoveredSwitches = candidates;
  } catch { /* Missing or malformed image evidence leaves indirect flow unknown. */ }
  const switchByAddress = new Map();
  for (const candidate of recoveredSwitches) {
    try {
      const branchAddress = canonicalInstructionAddress(candidate?.instructionAddress, 'semantic-function-switch-address-invalid');
      const source = byAddress.get(branchAddress.toString());
      const targets = Array.isArray(candidate?.targets) ? candidate.targets
        .map(target => canonicalInstructionAddress(target, 'semantic-function-switch-target-invalid')) : [];
      const cases = Array.isArray(candidate?.cases) ? candidate.cases : [];
      const caseAddresses = cases.map((entry) => canonicalInstructionAddress(entry?.address, 'semantic-function-switch-case-address-invalid'));
      if (!source || controlKind(architecturePlugin, source) !== 'branch' || directTarget(architecturePlugin, source) != null
          || targets.length === 0 || targets.some(target => !byAddress.has(target.toString()))
          || caseAddresses.length === 0 || caseAddresses.some(addr => !targets.some(target => target === addr))) continue;
      const uniqueTargets = [...new Set(targets.map(String))].map(BigInt);
      if (uniqueTargets.length !== new Set(caseAddresses.map(String)).size) continue;
      switchByAddress.set(branchAddress.toString(), Object.freeze({
        ...candidate,
        instructionAddress:branchAddress,
        targets:Object.freeze(uniqueTargets),
      }));
    } catch { /* A malformed resolver result never becomes CFG authority. */ }
  }
  const blocks = partitionCanonicalInstructions(decoded, architecturePlugin, options, controlKind, switchByAddress);
  SWITCH_TABLES_BY_PARTITION.set(blocks, Object.freeze([...switchByAddress.values()]));
  return blocks;
}

function extractContiguousInstructionBytes(orderedInstructions) {
  if (!Array.isArray(orderedInstructions) || orderedInstructions.length === 0) return null;
  const baseAddr = addressOf(orderedInstructions[0]);
  let expectedAddr = baseAddr;
  let totalBytes = 0;
  const chunks = [];
  for (const insn of orderedInstructions) {
    const addr = addressOf(insn);
    if (addr !== expectedAddr) return null;
    const raw = insn?.rawBytes ?? insn?.bytes;
    if (!(raw instanceof Uint8Array || Array.isArray(raw)) || raw.length === 0) return null;
    const len = Number(insn?.length ?? raw.length);
    if (!Number.isSafeInteger(len) || len !== raw.length) return null;
    chunks.push(raw);
    totalBytes += len;
    expectedAddr += BigInt(len);
  }
  if (totalBytes === 0) return null;
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, baseAddr };
}

export function analyzeSemanticFunction(input = {}, options = {}) {
  abortIfRequested(options.signal);
  const architectureId = normalizedProtocolString(input.architecture, 'semantic-function-architecture-required');
  const architecturePlugin = architecturePluginV2(architectureId);
  if (!architecturePlugin || architecturePlugin.id !== architectureId) throw new TypeError('semantic-function-architecture-not-registered');
  if (typeof architecturePlugin.liftExact !== 'function') throw new TypeError('semantic-function-architecture-lifter-required');
  const endianness = normalizeSemanticEndianness(input, architecturePlugin);
  const abiPlugin = resolveABIPlugin({ architecture:architectureId, platform:input.platform, abiId:input.abiId });
  if (!abiPlugin?.supported) throw new TypeError('semantic-function-supported-abi-required');
  if (abiPlugin.architectureId !== architectureId) throw new TypeError('semantic-function-abi-architecture-mismatch');
  const prepared = prepareSemanticFunction({ input, architectureId, architecturePlugin, abiPlugin, endianness }, controlKind);
  const { orderedInstructions, callPrototypeAuthority } = prepared;
  const cfgOptions = { callPrototypeAuthority, memorySegments:input.memorySegments };
  const blocks = partitionDecodedFunction(orderedInstructions, architecturePlugin, cfgOptions);
  const engineMode = getEngineMode(options);
  const x86FastPathEligible = new Set(['x86_64']).has(architectureId)
    && options.canonicalProjectionOnly !== true
    && !input.cxxEvidence
    && !input.cxxEvidenceProvider
    && !input.functionPrototype
    && !input.callPrototype
    && !input.callPrototypeFor
    && !input.memorySegments;

  if (x86FastPathEligible && engineMode !== 'js') {
    const supportedAbiId = abiPlugin.id === 'sysv-amd64'
      ? 0
      : ((abiPlugin.id === 'microsoft-x64' || abiPlugin.id === 'microsoft-vectorcall') ? 1 : -1);
    if (supportedAbiId < 0) {
      recordFallback('x86_64_decompile:unsupported_abi');
    } else {
      const contiguous = extractContiguousInstructionBytes(orderedInstructions);
      if (!contiguous) {
        recordFallback('x86_64_decompile:non_contiguous_bytes');
      } else {
        const funcName = typeof input.name === 'string' ? input.name : '';
        let wasmResult = !funcName
          ? wasmDecompileX86_64SemanticFunction({
            bytes: contiguous.bytes,
            baseAddr: contiguous.baseAddr,
            abiId: supportedAbiId,
            insns: orderedInstructions,
            _engine: options._engine ?? null,
          })
          : null;
        if (wasmResult) {
          abortIfRequested(options.signal);
          const cfg = {
            entryBlockId: blocks[0].key,
            blocks: blocks.map((block) => ({
              id: block.key,
              successors: block.successors.map((edge) => ({ to: edge.to, kind: edge.kind })),
            })),
          };
          return Object.freeze({
            ...semanticFunctionMetadata(prepared, options),
            pipeline: { cfg },
            decompiler: {
              semantic: true,
              wasmAccelerated: true,
              pseudocode: wasmResult.pseudocode,
              lines: wasmResult.lines,
              sourceMap: wasmResult.sourceMap,
              warnings: [],
              evidence: [],
              labels: [],
              unknownInstructions: [],
            },
          });
        }
      }
    }
  }

  const scopeJsEngine = engineMode === 'js';
  const hadPrevEngineMode = scopeJsEngine && Object.prototype.hasOwnProperty.call(globalThis, '__HEX_ENGINE_MODE__');
  const prevEngineMode = scopeJsEngine ? globalThis.__HEX_ENGINE_MODE__ : undefined;
  const hadPrevHexEngine = scopeJsEngine && Object.prototype.hasOwnProperty.call(globalThis, 'HEX_ENGINE');
  const prevHexEngine = scopeJsEngine ? globalThis.HEX_ENGINE : undefined;
  if (scopeJsEngine) {
    globalThis.__HEX_ENGINE_MODE__ = 'js';
    globalThis.HEX_ENGINE = 'js';
  }
  try {
    const pipelineInput = semanticPipelineInput(prepared, blocks, cfgOptions);
    const { abiAdapter } = pipelineInput;
    const pipeline = buildSemanticV2CompatibilityPipeline(pipelineInput, {
      signal:options.signal, abiAdapter,
      ...(options.canonicalProjectionOnly === true
        ? { snapshotId: assertRequiredString(input.snapshotId, 'snapshot-id') } : {}),
    });
    abortIfRequested(options.signal);
    // Opt-in first-party query transport: canonical owners have finished, but a
    // focused SSA/MSSA query does not need pseudocode or a presentation model.
    // The ordinary decompiler path below remains unchanged. No second lifter,
    // CFG, SSA, or MemorySSA is introduced by this projection-only return.
    if (options.canonicalProjectionOnly === true) {
      if (architectureId !== 'arm64') throw new TypeError('scoped-canonical-arm64-required');
      // Only an in-process first-party consumer can borrow the actual owner.
      // No message-supplied callback or serialized IR becomes an owner context.
      if (options.captureCanonicalOwner != null) {
        if (typeof options.captureCanonicalOwner !== 'function') throw new TypeError('scoped-owner-capture-callback');
        // The pipeline establishes the canonical function identity. Rebind the
        // SAME registered classifier through its existing adapter now that this
        // identity is known; do not patch serialized ABI result envelopes.
        const scopedAbiAdapter = semanticAbiAdapter(abiPlugin, { ...input, functionId: pipeline.functionId }, { callPrototypeAuthority });
        const owner = Object.freeze({ pipeline, abiAdapter: scopedAbiAdapter, decodedInstructions: input.instructions, snapshotId: input.snapshotId });
        SCOPED_DECOMPILER_OWNERS.set(owner, { input, orderedInstructions, signal:options.signal });
        options.captureCanonicalOwner(owner);
        abortIfRequested(options.signal);
      }
      return Object.freeze({
        ...semanticFunctionMetadata(prepared, options),
        pipeline: pipelineSnapshot(pipeline),
        decompiler: null,
        projection: 'canonical-only',
      });
    }
    const decompiler = decompileCanonicalPipeline(pipeline, orderedInstructions, input, abiAdapter, { shouldAbort:() => options.signal?.aborted === true });
    return semanticFunctionResult(prepared, options, pipeline, decompiler);
  } finally {
    if (scopeJsEngine) {
      if (hadPrevEngineMode) globalThis.__HEX_ENGINE_MODE__ = prevEngineMode;
      else delete globalThis.__HEX_ENGINE_MODE__;
      if (hadPrevHexEngine) globalThis.HEX_ENGINE = prevHexEngine;
      else delete globalThis.HEX_ENGINE;
    }
  }
}

// Owners are in-process capabilities, never deserialized protocol data.
const SCOPED_DECOMPILER_OWNERS = new WeakMap();
export function assertScopedCanonicalOwner(owner) {
  if (!SCOPED_DECOMPILER_OWNERS.has(owner)) throw new TypeError('scoped-canonical-issued-owner-required');
  return owner;
}
/**
 * Resolves the C++ object evidence this function's projection may render.
 *
 * This entrypoint does not derive evidence and does not scan the binary. It
 * accepts either a provider issued in this process (which projects from the
 * slice's already-built class index) or an already-projected canonical value,
 * and drops everything else. A serialized or hand-built look-alike therefore
 * renders exactly like no evidence at all, which is what keeps `this` from
 * being minted by anything but the canonical producer.
 */
function cxxEvidenceForProjection(input, pipeline, orderedInstructions, projectionOptions) {
  const functionId = pipeline.functionId ?? null;
  const functionAddress = addressOf(orderedInstructions[0]);
  const bound = (value) => {
    const normalized = normalizeCxxEvidenceInput(value);
    return normalized && receiverBindsToFunction(normalized.receiver, { functionId, functionAddress })
      ? normalized
      : null;
  };

  const explicit = bound(input?.cxxEvidence);
  if (explicit) return explicit;

  const provider = input?.cxxEvidenceProvider;
  if (isCxxEvidenceProvider(provider)) {
    const projected = bound(provider.projectForFunction({
      functionId,
      functionAddress,
      functionName: input.name ?? null,
      rawSymbol: input.rawSymbol ?? input.symbol ?? null,
      ir: pipeline.legacyV1,
      metadata: input.cxxMemberMetadata ?? {},
    }));
    if (projected) return projected;
  }
  return bound(projectionOptions?.cxxEvidence);
}

/**
 * Canonical evidence is issued per function. Being canonical is therefore not
 * enough to be usable here: evidence issued for function A must not be replayed
 * against function B, or a caller could turn an arbitrary argument into `this`.
 * Both identities must agree when both are known, and at least one must be
 * present at all.
 */
function receiverBindsToFunction(receiver, { functionId, functionAddress }) {
  if (!receiver) return true;
  const receiverId = typeof receiver.functionId === 'string' && receiver.functionId ? receiver.functionId : null;
  if (receiverId && functionId != null && String(functionId) !== receiverId) return false;
  if (receiver.functionAddress != null && functionAddress != null) {
    try {
      if (BigInt(receiver.functionAddress) !== BigInt(functionAddress)) return false;
    } catch {
      return false;
    }
  }
  return receiverId != null || receiver.functionAddress != null;
}

function decompileCanonicalPipeline(pipeline, orderedInstructions, input, abiAdapter, projectionOptions = {}) {
  const { decoderSemanticVersion, binaryId, sliceId } = input;
  const model = legacyPresentationModel(pipeline, orderedInstructions, input);
  // Record explicit structured fallback reason for the canonical semantic-v2
  // projection path so no silent fallback occurs while preserving 0-bit
  // provenance/evidence fidelity.
  const requestedEngine = projectionOptions?._engine ? String(projectionOptions._engine).toLowerCase() : null;
  if (requestedEngine === 'js' || getEngineMode() === 'js') {
    recordFallback('decompile:wasm_disabled');
  } else if (!isWasmEngineAvailable()) {
    recordFallback('decompile:wasm_unavailable');
  } else if (pipeline.architectureId !== 'arm64') {
    recordFallback(`decompile:non_arm64_arch:${pipeline.architectureId}`);
  } else {
    recordFallback('decompile:semantic_v2_canonical_projection');
  }
  const cxxEvidence = cxxEvidenceForProjection(input, pipeline, orderedInstructions, projectionOptions);
  const decompiler = decompileSemanticProjection(model, {
    ...projectionOptions,
    ...(cxxEvidence ? { cxxEvidence } : {}),
    ir:pipeline.legacyV1,
    abiAdapter,
    decoderSemanticVersion,
    binaryId,
    sliceId,
    addr:addressOf(orderedInstructions[0]),
    name:model.name,
    functionPrototype:input.functionPrototype ?? null,
  });
  if (!decompiler) throw new Error('semantic-function-shared-decompiler-produced-no-result');
  // The shared projection already enhances this exact canonical owner once.
  const published = withholdUnmodeledArm64SimdConversion(decompiler, orderedInstructions, pipeline.architectureId);
  return markUnprovenArm64WideReturn(published, input.functionPrototype, pipeline.architectureId);
}
/** Runs the SAME presentation pipeline over an issued canonical owner. No
 * relift, reconstructed SSA/MSSA, or user-supplied ownership flag is accepted.
 * Only the bounded transform-projection consumer uses this opt-in path.
 */
export function decompileScopedCanonicalOwner(owner, projectionOptions = {}) {
  const context = SCOPED_DECOMPILER_OWNERS.get(owner);
  if (!context) throw new TypeError('scoped-decompiler-issued-owner-required');
  abortIfRequested(context.signal);
  const result = decompileCanonicalPipeline(owner.pipeline, context.orderedInstructions, context.input, owner.abiAdapter, {
    ...projectionOptions,
    shouldAbort:() => context.signal?.aborted === true || projectionOptions.shouldAbort?.() === true,
  });
  abortIfRequested(context.signal);
  return result;
}
