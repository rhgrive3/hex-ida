// @ts-check
// Inputs shared by the decoded and public semantic-function entrypoints.
// Each route supplies its own classifier. Only the public route resolves switches.
import {
  createSemanticCallPrototypeAuthority,
  isSemanticCallPrototypeAuthority,
  prototypeNoreturnState,
  semanticAbiAdapter,
} from '../targets/abi/index.js';

export function abortIfRequested(signal) {
  if (!signal?.aborted) return;
  const error = signal.reason instanceof Error ? signal.reason : new Error('semantic-function-analysis-cancelled');
  error.name = 'AbortError';
  throw error;
}

export function normalizedProtocolString(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  const text = value.trim().toLowerCase();
  if (!text) throw new TypeError(code);
  return text;
}

/** @param {{machineEffectsContext?: object}} input */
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
export function canonicalInstructionAddress(value, code) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    if (parsed >= 0n) return parsed;
  }
  throw new TypeError(code);
}

export function addressOf(instruction) {
  return canonicalInstructionAddress(instruction.address, 'semantic-function-instruction-address-invalid');
}
export function compareInstructionAddresses(left, right) {
  return addressOf(left) < addressOf(right) ? -1 : addressOf(left) > addressOf(right) ? 1 : 0;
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

export function decodedControlKind(plugin, instruction) {
  try { return String(plugin.classifyControlFlow?.(instruction) || 'fallthrough'); }
  catch { return 'unknown'; }
}

export function directTarget(plugin, instruction) {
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

function callPrototypeAuthorityFor(instructions, architecturePlugin, options, controlKind) {
  const supplied = options?.callPrototypeAuthority;
  if (isSemanticCallPrototypeAuthority(supplied)) return supplied;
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
  const ordered = instructions.slice().sort(compareInstructionAddresses);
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

export function partitionCanonicalInstructions(
  { instructions: ordered, byAddress }, architecturePlugin, options, controlKind, switchByAddress = null,
) {
  const callPrototypeAuthority = callPrototypeAuthorityFor(ordered, architecturePlugin, options, controlKind);
  const controlByAddress = new Map();
  for (const instruction of ordered) {
    const address = addressOf(instruction);
    const kind = controlKind(architecturePlugin, instruction);
    const target = directTarget(architecturePlugin, instruction);
    const switchTable = switchByAddress?.get(address.toString()) ?? null;
    const callPrototype = kind === 'call' ? callPrototypeAuthority.prototypeForInstruction(instruction) : null;
    controlByAddress.set(address.toString(), {
      kind,
      target,
      switchTable,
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
    const switchTable = switchByAddress?.get(address.toString());
    current.instructions.push({
      decoded:instruction,
      ...(switchTable ? { switchTable } : {}),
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
  return blocks;
}

export function semanticControlUnknowns(blocks, architecturePlugin, options = {}) {
  if (!Array.isArray(blocks)) throw new TypeError('semantic-function-blocks-required');
  const instructions = blocks.flatMap((block) => (block.instructions || []).map((entry) => entry?.decoded).filter(Boolean));
  const callPrototypeAuthority = callPrototypeAuthorityFor(instructions, architecturePlugin, options, decodedControlKind);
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
    const kind = decodedControlKind(architecturePlugin, instruction);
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

export function prepareSemanticFunction(
  { input, architectureId, architecturePlugin, abiPlugin, endianness }, controlKind,
) {
  const decoderSemanticVersion = assertRequiredString(input.decoderSemanticVersion, 'decoder-semantic-version');
  const binaryId = assertRequiredString(input.binaryId, 'binary-id');
  const sliceId = assertRequiredString(input.sliceId, 'slice-id');
  const orderedInstructions = canonicalDecodedInstructions(input.instructions).instructions;
  const callPrototypeAuthority = callPrototypeAuthorityFor(orderedInstructions, architecturePlugin, {
    callPrototype:input.callPrototype ?? null,
    callPrototypeFor:input.callPrototypeFor,
  }, controlKind);
  return {
    input, architectureId, architecturePlugin, abiPlugin, endianness,
    decoderSemanticVersion, binaryId, sliceId, orderedInstructions, callPrototypeAuthority,
  };
}

export function semanticPipelineInput(prepared, blocks, cfgOptions) {
  const {
    input, architecturePlugin, abiPlugin, endianness,
    decoderSemanticVersion, binaryId, sliceId, callPrototypeAuthority,
  } = prepared;
  const controlUnknowns = semanticControlUnknowns(blocks, architecturePlugin, cfgOptions);
  const abiAdapter = semanticAbiAdapter(abiPlugin, input, { callPrototypeAuthority });
  let defaultMode = null;
  try { defaultMode = architecturePlugin.modes()?.[0] ?? null; } catch { defaultMode = null; }
  return {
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
  };
}
