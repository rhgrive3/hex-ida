// PR #9993 lane J2 replay for js/semantics/ir/from-machine-effects.js rows 425 (B7) / 426 (B8).
// Executes production lowerMachineEffectBundleToSemanticIr on single-instruction bundles.
// Usage: node docs/audit/repro-pr-9993-j2-lowering.mjs [rootDirWithJsTree]
//   branch2      an unconditional branch with two targets is not representable as a
//                one-target branch node -> explicit control unknown, no `branch` node.
//   condTargets2 a conditional branch whose arms are `targets[0..1]` (no fallthrough
//                field) must lower to a 2-target conditional-branch node, not get a
//                third synthesized fallthrough-continuation that makes it unknown.
//   arity        a binary value opcode with one input must not produce a malformed
//                1-input binary node; it becomes a partial intrinsic + issue.
//   undefConst   a constant materialized for an operation carrying undefinedResult
//                does not inherit the undefinedResult attribute (B7 hunk 1).
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(`${process.argv[2].replace(/\/$/, '')}/`) : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const { createInstructionId } = await load('js/core/identity/index.js');
const { createMachineEffectBundle } = await load('js/semantics/effects/index.js');
const { lowerMachineEffectBundleToSemanticIr } = await load('js/semantics/ir/from-machine-effects.js');

let address = 0x5000n;
function bundle(overrides) {
  const instructionId = createInstructionId({ binaryId: 'bin_j2_lowering', sliceId: 'slice_j2_lowering', virtualAddress: address,
    decodeMode: 'opaque-mode', decoderSemanticVersion: '1' });
  address += 4n;
  return createMachineEffectBundle({ instructionId, architectureId: 'opaque-test-target', mode: 'opaque-mode', operations: [],
    controlEffect: { kind: 'fallthrough' }, possibleFaults: [],
    origin: { instructionIds: [instructionId], virtualRanges: [{ imageId: 'image_fixture', start: address - 4n, end: address }] },
    completeness: 'exact', ...overrides });
}
const lower = (b, suffix) => lowerMachineEffectBundleToSemanticIr(b, { functionId: `function_${suffix}`, blockId: `block_${suffix}`, addressWidthBits: 64 });
const target = (value) => ({ kind: 'bitvector', widthBits: 64, value: String(value) });
const reasons = (ir) => [...new Set([...(ir.unknowns ?? []).map((u) => u.reason), ...ir.nodes.map((n) => n.unknown?.reason).filter(Boolean)])].sort();
const kinds = (ir) => ir.nodes.map((n) => n.kind);

const checks = {
  branch2() {
    const ir = lower(bundle({ controlEffect: { kind: 'branch', targets: [target(0x6000), target(0x7000)] } }), 'branch2');
    assert.equal(kinds(ir).includes('branch'), false, 'two-target branch lowered as a branch node');
    assert.ok(reasons(ir).some((r) => /branch-(target-cardinality|multiple-targets-not-representable)/.test(r)), JSON.stringify(reasons(ir)));
    return reasons(ir);
  },
  condTargets2() {
    const ir = lower(bundle({ controlEffect: { kind: 'conditional-branch', targets: [target(0x6000), target(0x5004)],
      condition: { kind: 'bitvector', widthBits: 1, value: '1' } } }), 'cond2');
    const node = ir.nodes.find((n) => n.kind === 'conditional-branch');
    assert.ok(node, `no conditional-branch node: ${JSON.stringify(reasons(ir))}`);
    assert.equal(node.targets.length, 2);
    assert.equal(reasons(ir).includes('conditional-branch-not-fully-representable'), false);
    return { targets: node.targets.length, reasons: reasons(ir) };
  },
  arity() {
    const ir = lower(bundle({ operations: [
      { id: 'op.read', kind: 'register-read', register: { kind: 'register', registerId: 'r0', widthBits: 32 },
        value: { kind: 'temporary', temporaryId: 'a', valueType: { kind: 'bitvector', widthBits: 32 } } },
      { id: 'op.add', kind: 'value', opcode: 'add', inputs: [{ kind: 'temporary', temporaryId: 'a', valueType: { kind: 'bitvector', widthBits: 32 } }],
        outputs: [{ kind: 'temporary', temporaryId: 'b', valueType: { kind: 'bitvector', widthBits: 32 } }] },
    ] }), 'arity');
    const binary = ir.nodes.filter((n) => n.kind === 'binary');
    assert.deepEqual(binary.map((n) => n.inputs.length), [], 'malformed 1-input binary node emitted');
    assert.ok(reasons(ir).includes('value-operation-arity-mismatch'), JSON.stringify(reasons(ir)));
    return reasons(ir);
  },
  undefConst() {
    const ir = lower(bundle({ operations: [
      { id: 'op.read', kind: 'memory-read', access: { space: 'memory', addressExpr: target(0x9000), widthBits: 32, endian: 'little' },
        value: { kind: 'temporary', temporaryId: 'm', valueType: { kind: 'bitvector', widthBits: 32 } },
        undefinedResult: { widthBits: 32, mask: '0xffffffff', class: 'fully', reason: 'fixture-undefined' } },
    ] }), 'undef');
    const consts = ir.nodes.filter((n) => n.kind === 'const');
    assert.ok(consts.length >= 1, 'fixture must materialize the constant address');
    assert.deepEqual(consts.filter((n) => n.attributes?.machineEffects?.undefinedResult != null).map((n) => n.id), [],
      'constant operand inherited undefinedResult');
    return { consts: consts.length };
  },
};
let failures = 0;
const out = {};
for (const [name, run] of Object.entries(checks)) {
  try { out[name] = { ok: true, detail: run() }; }
  catch (error) { failures += 1; out[name] = { ok: false, error: String(error?.message ?? error).split('\n')[0] }; }
}
console.log(JSON.stringify({ root: root.href, checks: Object.keys(checks).length, failures, out }, null, 1));
process.exitCode = failures ? 1 : 0;
