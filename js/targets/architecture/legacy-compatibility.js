// @ts-check
/**
 * @typedef {{registerView?: 'zero-extend-32-to-64' | 'low-32-of-64',
 * packedLane?: {index: number, width: number, sourceWidth: number},
 * integerLaneOp?: 'signed-move' | 'plain-move' | 'negate'}} CompatibilityHints
 * @typedef {{architectureId?: string, operationKind?: string,
 * operationMetadata?: {writePolicy?: string, reason?: string, fromBits?: number, toBits?: number,
 * sourceWidthBits?: number, laneIndex?: number, laneWidthBits?: number}}} MachineAttributes
 * @typedef {{machineEffects?: MachineAttributes, machineIntrinsicId?: string, machineValueOpcode?: string}} NodeAttributes
 * @typedef {{kind?: string, operator?: string, attributes?: NodeAttributes}} ProjectionNode
 */

// Normalize only the target facts needed by the legacy compatibility renderer.
// These hints affect display projection, not the canonical effects contract.
/**
 * @param {ProjectionNode} node
 * @param {NodeAttributes} attrs
 * @param {MachineAttributes} machine
 * @returns {CompatibilityHints | null}
 */
function arm64CompatibilityHints(node, attrs, machine) {
  if (machine.operationKind === 'intrinsic' && node.kind === 'intrinsic' &&
      typeof node.operator === 'string' && attrs.machineIntrinsicId === node.operator) {
    return ARM64_INTEGER_LANE_OPS.get(node.operator) ?? null;
  }
  // The register view tag alone is not proof: ingress may include public
  // serialized semantic records. Require the corresponding machine value
  // operation and its exact opcode, then validate geometry and widths.
  const opcode = attrs.machineValueOpcode;
  if (machine.operationKind !== 'value' || opcode !== node.operator) return null;
  const meta = machine.operationMetadata;
  if (node.kind === 'zext' && (opcode === 'zext' || opcode === 'zero-extend') &&
      (meta?.writePolicy === 'zero-extend-w-write' || meta?.reason === 'a64-w-register-write-zeroes-upper-32') &&
      meta.fromBits === 32 && meta.toBits === 64) {
    return ARM64_REGISTER_WRITE;
  }
  if (node.kind === 'trunc' && (opcode === 'trunc' || opcode === 'truncate') &&
      meta?.reason === 'a64-w-register-read-is-low-32-of-physical-x' &&
      meta.fromBits === 64 && meta.toBits === 32) {
    return ARM64_REGISTER_READ;
  }
  if (node.kind === 'extract' && opcode === 'extract-lane' && meta?.sourceWidthBits === 128) {
    const { laneIndex, laneWidthBits } = meta;
    if (typeof laneWidthBits === 'number' && typeof laneIndex === 'number' &&
        [8, 16, 32, 64].includes(laneWidthBits) && Number.isInteger(laneIndex) &&
        laneIndex >= 0 && laneIndex < 128 / laneWidthBits) {
      return { packedLane: { index: laneIndex, width: laneWidthBits, sourceWidth: 128 } };
    }
  }
  return null;
}

const ARM64_REGISTER_WRITE = Object.freeze({ registerView: 'zero-extend-32-to-64' });
const ARM64_REGISTER_READ = Object.freeze({ registerView: 'low-32-of-64' });
const SIGN_LANE_MOVE = Object.freeze({ integerLaneOp: 'signed-move' });
const PLAIN_LANE_MOVE = Object.freeze({ integerLaneOp: 'plain-move' });
/** @type {Map<string, CompatibilityHints>} */
const ARM64_INTEGER_LANE_OPS = new Map(/** @type {Array<[string, CompatibilityHints]>} */ ([
  ['arm64.simd.smov.lane-extract', SIGN_LANE_MOVE],
  ['arm64.simd.umov.lane-extract', PLAIN_LANE_MOVE],
  ['arm64.simd.mov.lane-extract', PLAIN_LANE_MOVE],
  ['arm64.simd.neg', Object.freeze({ integerLaneOp: 'negate' })],
]));

const adapters = new Map([['arm64', arm64CompatibilityHints]]);

/** @param {ProjectionNode | null | undefined} node */
export function architectureCompatibilityHints(node) {
  const attrs = node?.attributes;
  const machine = attrs?.machineEffects;
  if (!node || !attrs || !machine || typeof machine.architectureId !== 'string') return null;
  return adapters.get(machine.architectureId)?.(node, attrs, machine) ?? null;
}
