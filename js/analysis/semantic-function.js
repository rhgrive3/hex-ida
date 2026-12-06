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
  wasmDecompileX86_64Function,
  wasmDecompileX86_64SemanticFunction,
} from '../core/hex-engine-bridge.js';
import {
  SEMANTIC_FUNCTION_ROUTE,
  canonicalDecodedInstructions,
  decompilerSnapshot,
  decompileSemanticProjection,
  createSemanticCallPrototypeAuthority,
  isSemanticCallPrototypeAuthority,
  normalizeSemanticEndianness,
  semanticMachineEffectsContext,
  semanticAbiAdapter,
  semanticControlUnknowns,
} from './semantic-function-base.js';

function abortIfRequested(signal) {
  if (!signal?.aborted) return;
  const error = signal.reason instanceof Error ? signal.reason : new Error('semantic-function-analysis-cancelled');
  error.name = 'AbortError';
  throw error;
}

// Shared strict geometry contract with semantic-function-base.js: structured
// instruction address/length must not launder into CFG authority via BigInt().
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

function directTarget(plugin, instruction) {
  try {
    const target = plugin.directControlTarget?.(instruction);
    if (target == null) return null;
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

function callPrototypeAuthorityFor(instructions, architecturePlugin, options = {}) {
  if (isSemanticCallPrototypeAuthority(options?.callPrototypeAuthority)) return options.callPrototypeAuthority;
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

export function partitionDecodedFunction(instructions, architecturePlugin, options = {}) {
  const { instructions: ordered, byAddress } = canonicalDecodedInstructions(instructions);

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
  recoveredSwitches = [...switchByAddress.values()];

  const callPrototypeAuthority = callPrototypeAuthorityFor(ordered, architecturePlugin, options);
  const controlByAddress = new Map();
  for (const instruction of ordered) {
    const address = addressOf(instruction);
    const kind = controlKind(architecturePlugin, instruction);
    const target = directTarget(architecturePlugin, instruction);
    const switchTable = switchByAddress.get(address.toString()) ?? null;
    const callPrototype = kind === 'call' ? callPrototypeAuthority.prototypeForInstruction(instruction) : null;
    controlByAddress.set(address.toString(), {
      kind,
      target,
      switchTable,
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
    for (const switchTarget of control.switchTable?.targets ?? []) starts.add(switchTarget.toString());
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
    const switchTable = controlByAddress.get(address.toString()).switchTable;
    current.instructions.push({
      decoded:instruction,
      ...(switchTable ? {
        switchTable,
      } : {}),
    });
  }

  const byStart = new Map(blocks.map((block) => [block.startAddress.toString(), block]));
  for (const block of blocks) {
    const instruction = block.instructions.at(-1).decoded;
    const control = controlByAddress.get(addressOf(instruction).toString());
    const { kind, target } = control;
    if (control.switchTable) {
      for (const switchTarget of control.switchTable.targets) {
        const targetBlock = byStart.get(switchTarget.toString());
        if (!targetBlock) throw new TypeError('semantic-function-switch-target-block-not-found');
        block.successors.push({ to:targetBlock.key, kind:'switch-case' });
      }
      continue;
    }
    const targetBlock = target == null ? null : byStart.get(target.toString());
    const fallthroughBlock = byStart.get(endOf(instruction).toString()) || null;
    if (kind === 'conditional-branch') {
      if (targetBlock) block.successors.push({ to:targetBlock.key, kind:'conditional-true' });
      if (fallthroughBlock && fallthroughBlock.key !== targetBlock?.key) {
        block.successors.push({ to:fallthroughBlock.key, kind:'conditional-false' });
      }
    } else if (kind === 'branch') {
      if (targetBlock) block.successors.push({ to:targetBlock.key, kind:'branch' });
    } else if (!['return','unknown'].includes(kind) && !control.noreturn && fallthroughBlock) {
      block.successors.push({ to:fallthroughBlock.key, kind:'fallthrough' });
    }
  }
  SWITCH_TABLES_BY_PARTITION.set(blocks, Object.freeze(recoveredSwitches.slice()));
  return blocks;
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

function addressWidthBitsFor(architecturePlugin) {
  let descriptors = [];
  try { descriptors = architecturePlugin.registerFile() || []; } catch { descriptors = []; }
  const stack = descriptors.find((descriptor) => String(descriptor?.kind ?? '') === 'stack-pointer');
  const bits = Number(stack?.bits ?? 0);
  return Number.isSafeInteger(bits) && bits > 0 ? bits : 64;
}

export function assertRequiredString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`semantic-function-${label}-required`);
  }
  return value.trim();
}

function normalizedProtocolSelector(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  const text = value.trim().toLowerCase();
  if (!text) throw new TypeError(code);
  return text;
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
  const architectureId = normalizedProtocolSelector(input.architecture, 'semantic-function-architecture-required');
  const architecturePlugin = architecturePluginV2(architectureId);
  if (!architecturePlugin || architecturePlugin.id !== architectureId) throw new TypeError('semantic-function-architecture-not-registered');
  if (typeof architecturePlugin.liftExact !== 'function') throw new TypeError('semantic-function-architecture-lifter-required');
  const endianness = normalizeSemanticEndianness(input, architecturePlugin);
  const abiPlugin = resolveABIPlugin({ architecture:architectureId, platform:input.platform, abiId:input.abiId });
  if (!abiPlugin?.supported) throw new TypeError('semantic-function-supported-abi-required');
  if (abiPlugin.architectureId !== architectureId) throw new TypeError('semantic-function-abi-architecture-mismatch');
  const decoderSemanticVersion = assertRequiredString(input.decoderSemanticVersion, 'decoder-semantic-version');
  const binaryId = assertRequiredString(input.binaryId, 'binary-id');
  const sliceId = assertRequiredString(input.sliceId, 'slice-id');
  const orderedInstructions = canonicalDecodedInstructions(input.instructions).instructions;
  const callPrototypeAuthority = callPrototypeAuthorityFor(orderedInstructions, architecturePlugin, {
    callPrototype:input.callPrototype ?? null,
    callPrototypeFor:input.callPrototypeFor,
  });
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
          route: SEMANTIC_FUNCTION_ROUTE,
          version: String(input.analysisVersion ?? options.analysisVersion ?? '1'),
          architectureId,
          architectureSemanticVersion: architecturePlugin.semanticVersion,
          abiId: abiPlugin.id,
          abiSemanticVersion: abiPlugin.semanticVersion,
          decoderSemanticVersion,
          analysisContext: Object.freeze({
            dataEndianness: endianness.dataEndianness,
            instructionEndianness: endianness.instructionEndianness,
            architectureProfile: input.architectureProfile ?? null,
          }),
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
    }, { signal:options.signal, abiAdapter,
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
        route: SEMANTIC_FUNCTION_ROUTE,
        version: String(input.analysisVersion ?? options.analysisVersion ?? '1'),
        architectureId,
        architectureSemanticVersion: architecturePlugin.semanticVersion,
        abiId: abiPlugin.id,
        abiSemanticVersion: abiPlugin.semanticVersion,
        decoderSemanticVersion,
        analysisContext: Object.freeze({
          dataEndianness: endianness.dataEndianness,
          instructionEndianness: endianness.instructionEndianness,
          architectureProfile: input.architectureProfile ?? null,
        }),
        pipeline: pipelineSnapshot(pipeline),
        decompiler: null,
        projection: 'canonical-only',
      });
    }
    const decompiler = decompileCanonicalPipeline(pipeline, orderedInstructions, input, abiAdapter, { shouldAbort:() => options.signal?.aborted === true });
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
