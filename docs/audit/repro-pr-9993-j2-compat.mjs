// PR #9993 lane J2 replay for js/semantics/compat/** ledger rows.
// Executes the production buildSemanticV2CompatibilityPipeline (machine effects ->
// Semantic IR v2 -> legacy v1 projection + finalize) on small deterministic plugins.
// Usage: node docs/audit/repro-pr-9993-j2-compat.mjs [rootDirWithJsTree] [--only=<group>]
// A root other than the repository lets the same script run against a tree in which
// one file is replaced by its historical base/source blob.
//
//   group cond   rows 413 (B8) / 414 (B9), js/semantics/compat/index.js:
//     a conditional branch whose fallthrough is `targets[1]` (accepted as exact by
//     controlEffectIsSemanticallyComplete) must not get a synthesized
//     `fallthrough-continuation` appended -> no semantic-cfg-missing-fallthrough,
//     both conditional edges kept, projection not truncated.
//   group store  rows 421 (B8, third hunk) / 422 (B9), semantic-ir-v2-to-v1-nodes.js:
//     a store whose address value is also the stored value (`*(p) = p`) has
//     inputs [v, v]; only the address slot may be removed, so the v1 STORE keeps
//     exactly one stored argument.
//   group call   row 420 (B8), semantic-ir-v2-to-v1-finalize.js rebuildDefUse:
//     the indirect call target is referenced only through inst.extra.targetValueIds;
//     after finalize the target value must still list the CALL among its uses.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const only = process.argv.slice(2).find((arg) => arg.startsWith('--only='))?.slice(7) ?? null;
const root = positional[0] ? pathToFileURL(`${positional[0].replace(/\/$/, '')}/`) : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const { createMachineEffectBundle } = await load('js/semantics/effects/index.js');
const { buildSemanticV2CompatibilityPipeline } = await load('js/semantics/compat/index.js');
const { partitionDecodedFunction } = await load('js/analysis/semantic-function-base.js');

const address = (value) => ({ kind: 'absolute-address', value: `0x${BigInt(value).toString(16)}`, widthBits: 64 });
const register = (registerId) => ({ kind: 'register', registerId, widthBits: 64 });
function pipeline(plugin, decoded, binaryId) {
  const blocks = partitionDecodedFunction(decoded, plugin);
  return buildSemanticV2CompatibilityPipeline({
    architecturePlugin: plugin, decoderSemanticVersion: 'test-decoder-1', binaryId, sliceId: 'slice_j2',
    addressWidthBits: 64, entryBlockKey: 'block-1000', blocks,
  });
}
function testPlugin(liftBody) {
  return Object.freeze({
    id: 'test-architecture', semanticVersion: 'test-semantics-1', fixedInstructionSize: 4,
    classifyControlFlow: (instruction) => (instruction.kind === 'call' || instruction.kind === 'store' ? 'fallthrough' : instruction.kind),
    directControlTarget: (instruction) => instruction.target ?? null,
    liftExact(decoded) {
      const base = { instructionId: decoded.instructionId, architectureId: 'test-architecture', mode: decoded.mode, possibleFaults: [], origin: decoded.origin };
      const body = liftBody(decoded) ?? { operations: [], controlEffect: { kind: 'return' } };
      return createMachineEffectBundle({ ...base, ...body, completeness: 'exact' });
    },
  });
}

const checks = [];
const check = (group, name, run) => { if (!only || only === group) checks.push({ group, name, run }); };

for (const shape of ['target+fallthrough', 'targets2+fallthrough', 'targets2']) {
  check('cond', `conditional ${shape}`, () => {
    const plugin = testPlugin((decoded) => {
      if (decoded.kind !== 'conditional-branch') return null;
      const ft = address(decoded.address + decoded.length);
      const taken = address(decoded.target);
      const control = { kind: 'conditional-branch', condition: { kind: 'bitvector', widthBits: 1, value: '1' } };
      if (shape === 'targets2') control.targets = [taken, ft];
      else if (shape === 'targets2+fallthrough') { control.targets = [taken, ft]; control.fallthrough = ft; }
      else { control.target = taken; control.fallthrough = ft; }
      return { operations: [], controlEffect: control };
    });
    const result = pipeline(plugin, [
      { address: 0x1000n, length: 4n, mode: 'test', kind: 'conditional-branch', target: 0x2000n },
      { address: 0x1004n, length: 4n, mode: 'test', kind: 'return' },
      { address: 0x2000n, length: 4n, mode: 'test', kind: 'return' },
    ], `binary_j2_${shape.replace(/\W/g, '_')}`);
    const missing = result.semanticIr.unknowns.filter((u) => u.reason === 'semantic-cfg-missing-fallthrough').length;
    const edges = result.cfg.blocks.flatMap((b) => b.successors.map((e) => e.kind)).sort();
    assert.equal(missing, 0, 'exact fallthrough reported missing');
    assert.deepEqual(edges, ['conditional-false', 'conditional-true']);
    assert.equal(result.legacyV1.truncated, false);
    return { missing, edges };
  });
}

check('store', 'store of the address value itself keeps one stored argument', () => {
  const tmp = { kind: 'temporary', temporaryId: 't0', valueType: { kind: 'bitvector', widthBits: 64 } };
  const plugin = testPlugin((decoded) => (decoded.kind !== 'store' ? null : {
    operations: [
      { id: `${decoded.instructionId}:read`, kind: 'register-read', register: register('x0'), value: tmp },
      { id: `${decoded.instructionId}:write`, kind: 'memory-write',
        access: { space: 'memory', addressExpr: { kind: 'temporary', temporaryId: 't0', widthBits: 64 }, widthBits: 64, endian: 'little' },
        value: tmp },
    ],
    controlEffect: { kind: 'fallthrough' },
  }));
  const result = pipeline(plugin, [
    { address: 0x1000n, length: 4n, mode: 'test', kind: 'store' },
    { address: 0x1004n, length: 4n, mode: 'test', kind: 'return' },
  ], 'binary_j2_store_alias');
  const storeNode = result.semanticIr.nodes.find((n) => n.kind === 'store');
  assert.equal(storeNode.inputs.length, 2);
  assert.equal(storeNode.inputs[0], storeNode.inputs[1], 'fixture must alias address and data');
  const stores = result.legacyV1.instructions.filter((i) => i.op === 'store');
  assert.equal(stores.length, 1);
  const args = (stores[0].args || []).map((a) => a?.value?.semanticValueId ?? null);
  assert.deepEqual(args, [storeNode.inputs[0]], 'stored value dropped together with the address');
  return { storeInputs: storeNode.inputs.length, storeArgs: args.length };
});

check('call', 'indirect call target keeps its use after finalize', () => {
  const plugin = testPlugin((decoded) => (decoded.kind !== 'call' ? null
    : { operations: [], controlEffect: { kind: 'call', target: register('x1') } }));
  const result = pipeline(plugin, [
    { address: 0x1000n, length: 4n, mode: 'test', kind: 'call' },
    { address: 0x1004n, length: 4n, mode: 'test', kind: 'return' },
  ], 'binary_j2_call_target');
  const ir = result.legacyV1;
  const bySemantic = new Map();
  for (const value of ir.values) {
    if (value.semanticValueId) bySemantic.set(value.semanticValueId, value);
    if (value.semanticSsaValueId) bySemantic.set(value.semanticSsaValueId, value);
  }
  const calls = ir.instructions.filter((i) => i.op === 'call');
  assert.equal(calls.length, 1);
  const ids = calls[0].extra?.targetValueIds ?? [];
  assert.equal(ids.length, 1);
  const target = bySemantic.get(ids[0]);
  assert.equal(target?.reg, 'x1');
  assert.equal(target.uses.includes(calls[0]), true, 'call target lost its CALL use in rebuildDefUse');
  return { targetReg: target.reg, uses: target.uses.length };
});

let failures = 0;
const out = {};
for (const { group, name, run } of checks) {
  try { out[name] = { group, ok: true, detail: run() }; }
  catch (error) { failures += 1; out[name] = { group, ok: false, error: String(error?.message ?? error).split('\n')[0] }; }
}
console.log(JSON.stringify({ root: root.href, checks: checks.length, failures, out }, null, 1));
process.exitCode = failures ? 1 : 0;
