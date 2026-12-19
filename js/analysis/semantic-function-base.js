import { architecturePluginV2 } from '../targets/architecture/index.js';
import {
  resolveABIPlugin,
  SEMANTIC_FUNCTION_ROUTE,
  prototypeNoreturnState,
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
