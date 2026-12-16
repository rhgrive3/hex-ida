// PR #9993 ledger 431 (B8). Synthetic, typed IR; real builders and alias queries.
// Usage: node docs/audit/repro-pr-9993-j2-intervals.mjs [repoRoot]
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const root = positional[0] ? pathToFileURL(`${positional[0].replace(/\/$/, '')}/`) : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const { stableDigest } = await load('js/core/identity/index.js');
const { createSemanticCfg } = await load('js/semantics/cfg/index.js');
const { validateSemanticIrFunction } = await load('js/semantics/ir/index.js');
const { createMemoryRegionRef } = await load('js/semantics/memoryssa/contract.js');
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

const { createSemanticIrFunction } = await load('js/semantics/ir/function.js');

const results = {};
function check(group, name, fn) {
  const stats = results[group] ??= { pass: 0, fail: 0 };
  try { fn(); stats.pass++; }
  catch (err) {
    if (stats.fail++ === 0) console.error(group, name, err.stack);
    process.exitCode = 1;
  }
}

const Tbase = 0x201000000004000n;
function rangeCase(offsets, storeOffset, forceMust = false) {
  // Use addresses above Number.MAX_SAFE_INTEGER. Never round the endpoints.
  const fnId = 'fn_j2_sparse';
  const at = (n) => '0x' + (Tbase + BigInt(n)).toString(16);
  const nodes = [
    { id: 'n_at', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addrT'], attributes: { value: at(0) }, origin: origin('n_at') },
    { id: 'n_as', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addrS'], attributes: { value: at(storeOffset) }, origin: origin('n_as') },
    { id: 'n_c', kind: 'const', blockId: 'b0', inputs: [], outputs: ['v7'], attributes: { value: 7 }, origin: origin('n_c') },
    { id: 'n_store', kind: 'store', blockId: 'b0', inputs: ['addrS', 'v7'], outputs: [], memory: memory('addrS'), attributes: disp(0), origin: origin('n_store') },
    ...offsets.map((d, i) => ({ id: 'n_load' + i, kind: 'load', blockId: 'b0', inputs: ['addrT'], outputs: ['v' + i + '_loaded'],
      memory: memory('addrT'), attributes: disp(d), origin: origin('n_load' + i) })),
    { id: 'n_ret', kind: 'return', blockId: 'b0', inputs: ['v0_loaded'], outputs: [], origin: origin('n_ret') },
  ];
  const values = [definitionNode('addrT', 'n_at', addr64), definitionNode('addrS', 'n_as', addr64), definitionNode('v7', 'n_c', bit32),
    ...offsets.map((_, i) => definitionNode('v' + i + '_loaded', 'n_load' + i, bit32))];
  const region = (id, offset) => createMemoryRegionRef({ id, kind: 'global-absolute', binaryId: 'bin_fixture', address: at(offset), widthBits: 32, origin: origin(id) });
  const T = region('r_T', 0);
  const S = region('r_S', storeOffset);
  const mssa = build(fnId, nodes, values, ['b0'], [{ id: 'b0', successors: [] }], [T, S],
    (access) => (access.addressExpr.valueId === 'addrT' ? T : S),
    (left, right) => (left.id === right.id || forceMust
      ? { relation: 'must', reasonCodes: ['fixture-must'], evidenceIds: ['fixture'], proof }
      : { relation: 'may', reasonCodes: ['fixture-may'], evidenceIds: ['fixture'], proof }));
  const uses = mssa.uses.filter((u) => u.sourceEntityId.startsWith('n_load'));
  assert.equal(uses.length, offsets.length);
  // Region-level answer, not per-load refinement. A single overlap keeps the
  // store in the reaching chain for *all* accesses through that identity.
  const expectStore = forceMust || offsets.some((d) => typeof d !== 'number' || (d < storeOffset + 4 && storeOffset < d + 4));
  for (const use of uses) {
    const reaching = mssa.definitions.find((d) => d.id === use.reachingDefinitionId);
    if (expectStore) assert.equal(reaching?.sourceEntityId, 'n_store');
    else assert.equal(reaching?.kind, 'entry');
  }
}
for (const offsets of [[0, 16], [16], [16, -8, 0, 0, 2, 6, 28]]) {
  for (let i = -12; i <= 32; i++) {
    check('interval', offsets + ':' + i, () => rangeCase(offsets, i));
  }
}
check('unknown', 'unbounded displacement', () => rangeCase([0, 'unknown', 16], 8));
check('must', 'identity wins over gaps', () => rangeCase([0, 16], 8, true));

function checkLoop(writeInBody) {
  const fnId = 'fn_j2_loop';
  const T = createMemoryRegionRef({ id: 'r_T', kind: 'global-absolute', binaryId: 'bin_fixture', address: '0x4000', widthBits: 32, origin: origin('r_T') });
  const nodes = [
    { id: 'n_at', kind: 'address', blockId: 'b0', inputs: [], outputs: ['addrT'], attributes: { value: '0x4000' }, origin: origin('n_at') },
    { id: 'n_c', kind: 'const', blockId: 'b0', inputs: [], outputs: ['v7'], attributes: { value: 7 }, origin: origin('n_c') },
    { id: 'n_store', kind: 'store', blockId: 'b0', inputs: ['addrT', 'v7'], outputs: [], memory: memory('addrT'), origin: origin('n_store') },
    { id: 'n_read', kind: 'load', blockId: 'loop', inputs: ['addrT'], outputs: ['temp'], memory: memory('addrT'), origin: origin('n_read') },
    { id: 'n_c2', kind: 'const', blockId: 'body', inputs: [], outputs: ['v9'], attributes: { value: 9 }, origin: origin('n_c2') },
    ...(writeInBody ? [{ id: 'n_update', kind: 'store', blockId: 'body', inputs: ['addrT', 'v9'], outputs: [], memory: memory('addrT'), origin: origin('n_update') }] : []),
    { id: 'n_load', kind: 'load', blockId: 'exit', inputs: ['addrT'], outputs: ['v_loaded'], memory: memory('addrT'), origin: origin('n_load') },
    { id: 'n_ret', kind: 'return', blockId: 'exit', inputs: ['v_loaded'], outputs: [], origin: origin('n_ret') },
  ];
  const values = [definitionNode('addrT', 'n_at', addr64), definitionNode('v7', 'n_c', bit32), definitionNode('v9', 'n_c2', bit32),
    definitionNode('temp', 'n_read', bit32), definitionNode('v_loaded', 'n_load', bit32)];
  const cfg = [
    { id: 'b0', successors: [{ to: 'loop', kind: 'branch' }] },
    { id: 'loop', successors: [{ to: 'body', kind: 'conditional-true' }, { to: 'exit', kind: 'conditional-false' }] },
    { id: 'body', successors: [{ to: 'body', kind: 'conditional-true' }, { to: 'loop', kind: 'conditional-false' }] },
    { id: 'exit', successors: [] },
  ];
  const mssa = build(fnId, nodes, values, cfg.map((b) => b.id), cfg, [T], () => T,
    () => ({ relation: 'must', reasonCodes: ['identical-region-identity'], evidenceIds: ['fixture'], proof }));
  const read = mssa.uses.find((u) => u.sourceEntityId === 'n_load');
  if (writeInBody) assert.ok(mssa.definitions.filter((d) => d.kind === 'memory-phi').some((p) => p.id === read.reachingDefinitionId));
  else {
    assert.equal(mssa.definitions.filter((d) => d.kind === 'memory-phi').length, 0);
    assert.equal(mssa.definitions.find((d) => d.id === read.reachingDefinitionId)?.sourceEntityId, 'n_store');
  }
}
for (const write of [false, true]) check('phi', String(write), () => checkLoop(write));

function checkExposure(full, replacement, phase, expected) {
  const origin = (id) => ({ instructionIds: [`instruction_${id}`] });
  const addressType = { kind: 'address', widthBits: 64, addressSpace: 'memory' };
  const bitvector64 = { kind: 'bitvector', widthBits: 64 };
  const memory = (addressValueId) => ({ addressSpace: 'memory', addressValueId, widthBits: 32, endian: 'little', volatility: false, atomic: false, ordering: 'unknown' });
  const stackRegion = { id: 'region_local_stack', kind: 'stack-fixed', functionId: 'fn_issue_4238', offset: -8, widthBits: 32 };
  const globalRegion = { id: 'region_global', kind: 'global', functionId: 'fn_issue_4238', offset: 0, widthBits: 32 };
  const provider = {
    resolveRegion: (mem) => (mem && String(mem.addressValueId) === 'addr_global' ? globalRegion : stackRegion),
    queryAlias: () => 'unknown',
  };
  const unknownCall = (id) => ({
    id, kind: 'call', blockId: 'entry', inputs: [], outputs: [],
    call: {
      targetValueIds: [], targetEntityIds: [], arguments: [], returns: [], stateReads: [], stateWrites: [],
      memoryRead: { scope: 'unknown' }, memoryWrite: { scope: 'unknown' }, controlEffects: [],
      determinism: 'unknown', noreturn: 'unknown', mayThrow: 'unknown', summarySource: 'fixture',
      completeness: 'unknown', unknownEffects: { reason: 'unresolved-call', categories: ['memory'] },
    },
    completeness: 'unknown', unknown: { reason: 'unresolved-call', categories: ['memory'] }, origin: origin(id),
  });
  const spRead = {
    id: 'read_sp', kind: 'state-read', blockId: 'entry', inputs: [], outputs: ['v_sp'],
    variable: { key: 'phys.fp', kind: 'physical-state', scope: 'function', physicalIdentity: { kind: 'register', registerId: 'fp' } },
    origin: origin('read_sp'),
  };
  const const8 = { id: 'const_8', kind: 'const', blockId: 'entry', operator: 'const', inputs: [], outputs: ['v_c8'], attributes: { bitvectorValue: { kind: 'bitvector', widthBits: 64, value: 8n } }, origin: origin('const_8') };
  const const16 = { id: 'const_16', kind: 'const', blockId: 'entry', operator: 'const', inputs: [], outputs: ['v_c16'], attributes: { bitvectorValue: { kind: 'bitvector', widthBits: 64, value: 16n } }, origin: origin('const_16') };
  const localAddress = { id: 'sub_local', kind: 'binary', blockId: 'entry', operator: 'sub', inputs: ['v_sp', 'v_c8'], outputs: ['v_local'], origin: origin('sub_local') };
  const frameSlot = { id: 'sub_frame', kind: 'binary', blockId: 'entry', operator: 'sub', inputs: ['v_sp', 'v_c16'], outputs: ['v_frame'], origin: origin('sub_frame') };
  const loadAfter = { id: 'load_after', kind: 'load', blockId: 'entry', inputs: [], outputs: ['v_ld'], memory: memory('v_local'), origin: origin('load_after') };

  const write = (id, registerId, blockId, value) => ({
    id, kind: 'state-write', blockId, inputs: [value], outputs: [], origin: origin(id),
    variable: { key: 'phys.' + registerId, kind: 'physical-state', scope: 'function', physicalIdentity: { kind: 'register', registerId } },
  });
  const nodes = [spRead, const8, const16, localAddress, frameSlot, write('publish', full, 'entry', 'v_local'),
    write('replace', replacement, phase, 'v_c8'), { ...unknownCall('call_unknown'), blockId: 'call' }, { ...loadAfter, blockId: 'call' }];
  const phases = ['entry', 'middle', 'call'];
  const ir = createSemanticIrFunction({
    functionId: 'fn_issue_4238',
    entryBlockId: 'entry',
    blocks: phases.map((id) => ({ id, nodeIds: nodes.filter((n) => n.blockId === id).map((n) => n.id), origin: origin(id) })),
    values: [
      { id: 'v_sp', kind: 'definition', definitionNodeId: 'read_sp', machineType: bitvector64, origin: origin('read_sp') },
      { id: 'v_c8', kind: 'definition', definitionNodeId: 'const_8', machineType: bitvector64, origin: origin('const_8') },
      { id: 'v_c16', kind: 'definition', definitionNodeId: 'const_16', machineType: bitvector64, origin: origin('const_16') },
      { id: 'v_local', kind: 'definition', definitionNodeId: 'sub_local', machineType: bitvector64, origin: origin('sub_local') },
      { id: 'v_frame', kind: 'definition', definitionNodeId: 'sub_frame', machineType: bitvector64, origin: origin('sub_frame') },
      { id: 'v_ld', kind: 'definition', definitionNodeId: 'load_after', machineType: { kind: 'bitvector', widthBits: 32 }, origin: origin('load_after') },
      { id: 'addr_global', kind: 'entry', machineType: addressType, origin: origin('addr_global') },
      { id: 'addr_unknown', kind: 'unknown', machineType: addressType, origin: origin('addr_unknown') },
    ],
    nodes,
    completeness: 'partial',
    unknowns: [{ reason: 'unresolved-call', categories: ['memory'] }],
    origin: origin('fn'),
  });
  const cfg = createSemanticCfg({ functionId: 'fn_issue_4238', entryBlockId: 'entry',
    blocks: phases.map((id, i) => ({ id, successors: i < 2 ? [{ to: phases[i + 1], kind: 'branch' }] : [] })) });
  const mssa = buildMemorySsa(ir, cfg, provider);
  const clobbers = mssa.definitions.filter((d) => d.sourceEntityId === 'call_unknown' && d.kind === 'call-clobber' && d.regionId === stackRegion.id);
  assert.equal(clobbers.length, expected);
}
for (const [full, full32, ...partial] of [
  ['rdi', 'edi', 'di', 'dil'], ['rsi', 'esi', 'si', 'sil'], ['rdx', 'edx', 'dx', 'dl', 'dh'],
  ['rcx', 'ecx', 'cx', 'cl', 'ch'], ['r8', 'r8d', 'r8w', 'r8b'], ['r9', 'r9d', 'r9w', 'r9b'],
]) {
  for (const phase of ['entry', 'middle', 'call']) {
    for (const p of partial) check('partial', p + ':' + phase, () => checkExposure(full, p, phase, 1));
    for (const p of [full, full32]) check('full', p + ':' + phase, () => checkExposure(full, p, phase, 0));
  }
}
console.log(JSON.stringify(results));
