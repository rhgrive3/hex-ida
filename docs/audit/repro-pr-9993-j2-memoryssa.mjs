// PR #9993 lane J2 replay for js/semantics/memoryssa/** ledger rows.
// Executes production buildMemorySsa / createMemorySsaContract.
// Usage: node docs/audit/repro-pr-9993-j2-memoryssa.mjs [rootDirWithJsTree] [--only=<group>]
//
//   group range      rows 429 (B4) / 430 (B7), build.js regionMetaById byte ranges.
//     Region T is declared at 0x4000 width 32; a LOAD through T carries
//     addressDisplacement 8, i.e. reads [0x4008,0x400c). A STORE through a
//     different region S (0x4008, disp 0) writes the same bytes. The alias oracle
//     answers `may`; byte-range refinement must not turn it into `no` using T's
//     declared [0x4000,0x4004) interval. Expected: the load reaches the store
//     (may-alias-clobber). Negative controls: load displacement 0 and 4 really are
//     disjoint and must still reach the entry definition.
//   group deadchain  rows 433 (B4 hunk 2) / 434 (B7) / 435 (B8), contract.js:
//     a store in an unreachable chain dead -> dead2 -> join produces a phi incoming
//     (dead2 <- def@dead). Entry-rooted dominance says nothing about dead blocks, so
//     buildMemorySsa must not throw memory-ssa-phi-incoming-edge-mismatch.
//   group contract   rows 433 (B4 hunks 1 and 3) / 434 (B7) contract cases.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const only = process.argv.slice(2).find((arg) => arg.startsWith('--only='))?.slice(7) ?? null;
const root = positional[0] ? pathToFileURL(`${positional[0].replace(/\/$/, '')}/`) : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const { stableDigest } = await load('js/core/identity/index.js');
const { createSemanticCfg } = await load('js/semantics/cfg/index.js');
const { validateSemanticIrFunction } = await load('js/semantics/ir/index.js');
const { createMemoryRegionRef, createMemorySsaContract } = await load('js/semantics/memoryssa/contract.js');
const { buildMemorySsa, MEMORY_SSA_BUILD_VERSION } = await load('js/semantics/memoryssa/build.js');

const origin = (id, address = 0x1000n) => ({ instructionIds: [`ins_${id}`], virtualRanges: [{ start: address, end: address + 4n }] });
const bit32 = { kind: 'bitvector', widthBits: 32 };
const addr64 = { kind: 'address', widthBits: 64, addressSpace: 'memory' };
const memory = (valueId, widthBits = 32) => ({ addressSpace: 'memory', addressExpr: { valueId }, widthBits, endian: 'little',
  alignment: widthBits / 8, volatility: false, atomic: false, ordering: 'unknown', faults: [] });
const disp = (value) => ({ machineEffects: { operationMetadata: { addressing: { addressDisplacement: String(value) } } } });
const proof = { analyzerId: 'phase7.alias.solver', analyzerVersion: '1.1.1', completeness: 'complete', stopReason: null };
const definitionNode = (id, nodeId, machineType) => ({ id, kind: 'definition', definitionNodeId: nodeId, sourceEntityId: nodeId, machineType, origin: origin(nodeId) });

function build(fnId, nodes, values, blockIds, cfgBlocks, regions, resolveRegion, queryAlias) {
  const blocks = blockIds.map((id, index) => ({ id, nodeIds: nodes.filter((n) => n.blockId === id).map((n) => n.id), origin: origin(id, 0x3000n + BigInt(index * 4)) }));
  const ir = validateSemanticIrFunction({ schemaVersion: 2, contractVersion: '2.0.0', functionId: fnId, entryBlockId: blockIds[0],
    blocks, values, nodes, completeness: 'complete', unknowns: [], origin: origin('fn', 0x2000n) });
  const cfg = createSemanticCfg({ functionId: fnId, entryBlockId: blockIds[0], blocks: cfgBlocks });
  const identity = { binaryId: 'bin_fixture', sliceId: 'slice_fixture', functionId: fnId, semanticIrId: `ir_${fnId}`, scalarSsaId: `ssa_${fnId}`,
    memorySsaId: `mssa_${fnId}`, snapshotId: `snap_${fnId}`, semanticIrContractVersion: '2.0.0', scalarSsaBuildVersion: '1.0.0',
    scalarSsaDigest: 'digest', memorySsaBuildVersion: MEMORY_SSA_BUILD_VERSION, analyzerVersion: 'fixture', semanticIrDigest: stableDigest(ir) };
  return buildMemorySsa(ir, cfg, { regions, resolveRegion, queryAlias, identity, snapshotId: identity.snapshotId,
    canonicalIrIdentity: { functionId: fnId, semanticIrId: identity.semanticIrId, semanticIrContractVersion: '2.0.0', semanticIrDigest: stableDigest(ir) } });
}

function rangeCase(loadDisplacement) {
  const fnId = `fn_j2_range_${loadDisplacement}`;
  let address = 0x2000n;
  const o = (id) => origin(id, (address += 4n));
  const nodes = [
    { id: 'n_at', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addrT'], attributes: { value: '0x4000' }, origin: o('n_at') },
    { id: 'n_as', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addrS'], attributes: { value: '0x4008' }, origin: o('n_as') },
    { id: 'n_c', kind: 'const', blockId: 'b0', inputs: [], outputs: ['v7'], attributes: { value: 7 }, origin: o('n_c') },
    { id: 'n_store', kind: 'store', blockId: 'b0', inputs: ['addrS', 'v7'], outputs: [], memory: memory('addrS'), attributes: disp(0), origin: o('n_store') },
    { id: 'n_load', kind: 'load', blockId: 'b0', inputs: ['addrT'], outputs: ['v_loaded'], memory: memory('addrT'), attributes: disp(loadDisplacement), origin: o('n_load') },
    { id: 'n_ret', kind: 'return', blockId: 'b0', inputs: ['v_loaded'], outputs: [], origin: o('n_ret') },
  ];
  const values = [definitionNode('addrT', 'n_at', addr64), definitionNode('addrS', 'n_as', addr64), definitionNode('v7', 'n_c', bit32), definitionNode('v_loaded', 'n_load', bit32)];
  const region = (id, at) => createMemoryRegionRef({ id, kind: 'global-absolute', binaryId: 'bin_fixture', address: at, widthBits: 32, origin: origin(id, 0x4000n) });
  const T = region('r_T', '0x4000');
  const S = region('r_S', '0x4008');
  const mssa = build(fnId, nodes, values, ['b0'], [{ id: 'b0', successors: [] }], [T, S],
    (access) => (access.addressExpr.valueId === 'addrT' ? T : S),
    (left, right) => (left.id === right.id
      ? { relation: 'must', reasonCodes: ['identical-region-identity'], evidenceIds: ['fixture'], proof }
      : { relation: 'may', reasonCodes: ['fixture-may'], evidenceIds: ['fixture'], proof }));
  const use = mssa.uses.find((u) => u.sourceEntityId === 'n_load');
  const reaching = mssa.definitions.find((d) => d.id === use?.reachingDefinitionId);
  return { kind: reaching?.kind ?? null, source: reaching?.sourceEntityId ?? null };
}

const checks = [];
const check = (group, name, run) => { if (!only || only === group) checks.push({ group, name, run }); };

check('range', 'load at T+8 sees may-aliasing store through S', () => {
  const r = rangeCase(8);
  assert.deepEqual(r, { kind: 'may-alias-clobber', source: 'n_store' }, 'byte-range refinement produced a false no-alias');
  return r;
});
for (const d of [0, 4]) {
  check('range', `negative control: load at T+${d} is disjoint`, () => {
    const r = rangeCase(d);
    assert.equal(r.kind, 'entry');
    return r;
  });
}

check('deadchain', 'buildMemorySsa accepts an unreachable store chain into a join', () => {
  const fnId = 'fn_j2_dead_chain';
  let address = 0x2000n;
  const o = (id) => origin(id, (address += 4n));
  const nodes = [
    { id: 'n_addr', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addr'], attributes: { value: '0x4000' }, origin: o('n_addr') },
    { id: 'n_c', kind: 'const', blockId: 'b0', inputs: [], outputs: ['v7'], attributes: { value: 7 }, origin: o('n_c') },
    { id: 'n_s0', kind: 'store', blockId: 'b0', inputs: ['addr', 'v7'], outputs: [], memory: memory('addr'), origin: o('n_s0') },
    { id: 'n_c2', kind: 'const', blockId: 'dead', inputs: [], outputs: ['v9'], attributes: { value: 9 }, origin: o('n_c2') },
    { id: 'n_s1', kind: 'store', blockId: 'dead', inputs: ['addr', 'v9'], outputs: [], memory: memory('addr'), origin: o('n_s1') },
    { id: 'n_c3', kind: 'const', blockId: 'dead2', inputs: [], outputs: ['v10'], attributes: { value: 10 }, origin: o('n_c3') },
    { id: 'n_load', kind: 'load', blockId: 'join', inputs: ['addr'], outputs: ['v_loaded'], memory: memory('addr'), origin: o('n_load') },
    { id: 'n_ret', kind: 'return', blockId: 'join', inputs: ['v_loaded'], outputs: [], origin: o('n_ret') },
  ];
  const values = [definitionNode('addr', 'n_addr', addr64), definitionNode('v7', 'n_c', bit32), definitionNode('v9', 'n_c2', bit32),
    definitionNode('v10', 'n_c3', bit32), definitionNode('v_loaded', 'n_load', bit32)];
  const R = createMemoryRegionRef({ id: 'r_g', kind: 'global-absolute', binaryId: 'bin_fixture', address: '0x4000', widthBits: 32, origin: origin('r', 0x4000n) });
  const mssa = build(fnId, nodes, values, ['b0', 'dead', 'dead2', 'join'], [
    { id: 'b0', successors: [{ to: 'join', kind: 'branch' }] },
    { id: 'dead', successors: [{ to: 'dead2', kind: 'branch' }] },
    { id: 'dead2', successors: [{ to: 'join', kind: 'branch' }] },
    { id: 'join', successors: [] },
  ], [R], () => R, () => ({ relation: 'must', reasonCodes: ['identical-region-identity'], evidenceIds: ['fixture'], proof }));
  const phi = mssa.definitions.find((d) => d.kind === 'memory-phi' && d.blockId === 'join');
  const incoming = phi.incoming.map((i) => [i.predecessorBlockId, mssa.definitions.find((d) => d.id === i.definitionId)?.blockId ?? null]).sort();
  assert.deepEqual(incoming, [['b0', 'b0'], ['dead2', 'dead']]);
  return { incoming };
});

{
  const origin0 = { instructionIds: ['instruction_fixture'] };
  const cfg = createSemanticCfg({ functionId: 'function_fixture', entryBlockId: 'entry', blocks: [
    { id: 'entry', successors: [{ to: 'left', kind: 'conditional-true' }, { to: 'right', kind: 'conditional-false' }] },
    { id: 'left', successors: [{ to: 'join', kind: 'branch' }] },
    { id: 'right', successors: [{ to: 'join', kind: 'branch' }] },
    { id: 'dead', successors: [{ to: 'join', kind: 'branch' }] },
    { id: 'join', successors: [] }] });
  const region = createMemoryRegionRef({ id: 'region_stack', kind: 'stack-fixed', functionId: 'function_fixture', binaryId: 'bin_fixture', offset: -16, widthBits: 8 });
  const def = (id, blockId, extra = {}) => ({ id, kind: 'memory-def', regionId: 'region_stack', blockId, sourceEntityId: `e_${id}`, origin: origin0, ...extra });
  const entry = { id: 'mem_entry', kind: 'entry', regionId: 'region_stack', blockId: null, sourceEntityId: 'e_entry', origin: origin0 };
  const phi = (incoming) => ({ id: 'mem_phi', kind: 'memory-phi', regionId: 'region_stack', blockId: 'join', sourceEntityId: 'e_phi', incoming, origin: origin0 });
  const use = (defId, blockId = 'join') => [{ id: 'mem_use', regionId: 'region_stack', reachingDefinitionId: defId, blockId, sourceEntityId: 'e_read', origin: origin0 }];
  const verdict = (definitions, uses) => {
    try { createMemorySsaContract({ functionId: 'function_fixture', regions: [region], definitions, uses }, { cfg }); return 'accept'; }
    catch (error) { return `reject:${error.message}`; }
  };
  const expect = (name, definitions, uses, pattern) => check('contract', name, () => {
    const got = verdict(definitions, uses);
    assert.match(got, pattern);
    return got;
  });
  expect('self-cyclic previousDefinitionIds rejected', [entry, def('d1', 'left', { previousDefinitionIds: ['d1'] })], use('d1', 'left'), /^reject:memory-ssa-(self-)?cyclic-definition$/);
  expect('use not dominated by its reaching definition rejected', [entry, def('d_left', 'left')], use('d_left', 'join'), /^reject:memory-ssa-definition-does-not-dominate-use$/);
  expect('dominating reaching definition accepted', [entry, def('d_entry', 'entry')], use('d_entry', 'join'), /^accept$/);
  expect('#5411 swapped reachable phi edges still rejected', [entry, def('d_l', 'left'), def('d_r', 'right'), phi([
    { predecessorBlockId: 'left', definitionId: 'd_r' }, { predecessorBlockId: 'right', definitionId: 'd_l' }, { predecessorBlockId: 'dead', definitionId: 'mem_entry' }])],
  use('mem_phi'), /^reject:memory-ssa-phi-incoming-edge-mismatch$/);
  // Contract choice (row 434): an incoming on an unreachable predecessor edge never
  // executes, so main/B4/B8 do not pin it with entry-rooted dominance. B7 rejected it
  // when the argument block was reachable; recorded here so a change is visible.
  expect('dead predecessor edge is not dominance-pinned', [entry, def('d_l', 'left'), def('d_r', 'right'), phi([
    { predecessorBlockId: 'left', definitionId: 'd_l' }, { predecessorBlockId: 'right', definitionId: 'd_r' }, { predecessorBlockId: 'dead', definitionId: 'd_l' }])],
  use('mem_phi'), /^accept$/);
}

let failures = 0;
const out = {};
for (const { group, name, run } of checks) {
  try { out[name] = { group, ok: true, detail: run() }; }
  catch (error) { failures += 1; out[name] = { group, ok: false, error: String(error?.message ?? error).split('\n')[0] }; }
}
console.log(JSON.stringify({ root: root.href, checks: checks.length, failures, out }, null, 1));
process.exitCode = failures ? 1 : 0;
