import { architecturePluginV2 } from '../targets/architecture/index.js';
import {
  resolveABIPlugin,
  SEMANTIC_FUNCTION_ROUTE,
  createSemanticCallPrototypeAuthority,
  isSemanticCallPrototypeAuthority,
  semanticAbiAdapter,
} from '../targets/abi/index.js';
export {
  SEMANTIC_FUNCTION_ROUTE,
  createSemanticCallPrototypeAuthority,
  isSemanticCallPrototypeAuthority,
  semanticAbiAdapter,
};
import { buildSemanticV2CompatibilityPipeline } from '../semantics/compat/index.js';
import { decompileSemantic } from '../decompiler/semantic.js';
import { enhanceSemanticDecompilation } from '../decompiler/pipeline.js';
import { eliminateAvoidableGotos } from '../decompiler/goto-closure.js';
import { buildRenderProvenance } from '../decompiler/phase8/render-provenance.js';
import {
  abortIfRequested,
  addressOf,
  canonicalDecodedInstructions,
  decodedControlKind,
  normalizedProtocolString,
  partitionCanonicalInstructions,
  prepareSemanticFunction,
  semanticPipelineInput,
} from './semantic-function-core.js';
export { canonicalDecodedInstructions, semanticControlUnknowns, semanticMachineEffectsContext } from './semantic-function-core.js';
export { decompilerSnapshot } from './semantic-function-projection.js';
import { legacyPresentationModel, semanticFunctionResult } from './semantic-function-projection.js';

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
export function partitionDecodedFunction(instructions, architecturePlugin, options = {}) {
  const decoded = canonicalDecodedInstructions(instructions);
  return partitionCanonicalInstructions(decoded, architecturePlugin, options, decodedControlKind);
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
  const prepared = prepareSemanticFunction({ input, architectureId, architecturePlugin, abiPlugin, endianness }, decodedControlKind);
  const { orderedInstructions, callPrototypeAuthority, decoderSemanticVersion, binaryId, sliceId } = prepared;
  const cfgOptions = { callPrototypeAuthority };
  const blocks = partitionDecodedFunction(orderedInstructions, architecturePlugin, cfgOptions);
  const pipelineInput = semanticPipelineInput(prepared, blocks, cfgOptions);
  const { abiAdapter } = pipelineInput;
  const pipeline = buildSemanticV2CompatibilityPipeline(pipelineInput, {
    signal:options.signal, snapshotId:input.snapshotId ?? options.snapshotId, abiAdapter,
  });
  abortIfRequested(options.signal);
  const model = legacyPresentationModel(pipeline, orderedInstructions, input);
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
  return semanticFunctionResult(prepared, options, pipeline, decompiler);
}
