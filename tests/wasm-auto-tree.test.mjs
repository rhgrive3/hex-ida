import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVirtualFolderTree, splitCppSegments, splitSwiftSegments } from '../js/analysis/virtual-tree.js';
import { buildSemanticNames } from '../js/analysis/semantic-namer.js';
import { normalizeUnifiedMetadata } from '../js/analysis/apple/unified-metadata-normalizer.js';
import { autoTree } from '../js/analysis/auto-tree-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const wasm = { autoWasm: true, autoTree };
const base = 0xf100000000000000n;

function stats(o) {
  const { elapsedMs, ...data } = o.stats;
  return data;
}

function checkTree(input) {
  const expected = buildVirtualFolderTree(input), actual = buildVirtualFolderTree({ ...input, ...wasm });
  assert.deepEqual(stats(actual), stats(expected));
  assert.deepEqual(actual.nodes, expected.nodes);
  assert.deepEqual(actual.vaLocalityByAddr, expected.vaLocalityByAddr);
  assert.deepEqual(new Map(actual.functionToFolderId), new Map(expected.functionToFolderId));
  return actual;
}

function checkNames(input) {
  const expected = buildSemanticNames(input), actual = buildSemanticNames({ ...input, ...wasm });
  assert.deepEqual(stats(actual), stats(expected));
  for (const [va, card] of expected.byFunction) assert.deepEqual(actual.byFunction.get(va), card, 'card at ' + va);
  return actual;
}

test('WASM namespace split preserves C++ operators, nested templates, Swift names and truncation', () => {
  for (const text of ['::A:: X<int, Foo::Bar>::operator<<:: C', 'F::operator<=>::a', 'A::operator ->*::z',
    'Swift.A<net.Box<Leaf.X>>.Z', ':: a:::: B ::', '', '猫::🐈::A::X', 'A.B<C.D>.E..G']) {
    for (const depth of [1, 2, 3, 32]) {
      assert.deepEqual(autoTree.split(text, depth), splitCppSegments(text, depth));
      assert.deepEqual(autoTree.split(text, depth, true), splitSwiftSegments(text, depth));
    }
  }
});

test('WASM roles, module conflict, helper votes, duplicate calls and the 64-function locality boundary', () => {
  const functions = Array.from({ length: 9000 }, (_, i) => base + 64n * BigInt(i));
  const methods = [4070, 4135, 4201, 8170, 8200].map(i => [functions[i], { primaryOwner: i > 8192 ? 'A::Y' : 'A::X' }]);
  const graph = {
    nodes: functions, edgeSrc: Uint32Array.of(4070, 4070, 90, 91), edgeDst: Uint32Array.of(90, 90, 91, 92),
  };
  const input = {
    functions, cxxRtti: { byFunction: new Map(methods) }, callgraph: graph,
    stringsByFunc: new Map([
      [functions[31], ['https://host/a.swift', '/Users/person/app/Module/include/z.cpp']],
      [functions[32], ['src/Mod/A.cc', 'src/Other/C.cc', 'loadFile', 'https://host']],
      [functions[33], ['build/src/constructor/main.c', 'anti_debug', 'ptrace']],
      [functions[34], ['C:\\Windows\\source\\File\\M.cpp', 'Audio_Mixer']],
      [functions[35], ['src/🎵/x.m', 'keychain', 'UIView']],
    ]),
    cocitationClusters: { clusters: [{ hubVa: functions[100], members: [functions[101]],
      anchors: ['Function::App::LF::Core::Mission::lambda21'] }] },
  };
  const tree = checkTree(input);
  assert.equal(tree.stats.vaLocalityClassCount, 64);
  assert.equal(tree.stats.vaLocalityNamespaceCount, 29);
  assert.equal(tree.functionToFolderId.get(functions[91]), 'A/X/helpers');
  assert.equal(tree.functionToFolderId.get(functions[92]), 'Unclassified');
  checkTree({ ...input, maxNodes: 4 });
});

test('REG-AUTO-CSR-WAVE: count distinct callers across blocks and publish complete hops in node order', () => {
  const nodes = BigUint64Array.from({ length: 32775 }, (_, i) => base + 64n * BigInt(i));
  const byFunction = new Map([[nodes[0], { primaryOwner: 'Game::Player' }]]);
  const src = [], dst = [];
  function edge(u, v) { src.push(u); dst.push(v); }
  for (let i = 0; i < 16; ++i) {
    edge(i, 32767);
    edge(i, 32768);
  }
  while (src.length < 98304) edge(0, 32768);
  edge(0, 32767); // duplicate across blocks
  edge(16, 32768); // one too many, even without a folder
  edge(32767, 32769);
  edge(32769, 32770); // a third hop is not eligible
  edge(32769, 32769);
  edge(0xffffffff, 32767);
  edge(0, 0xffffffff);
  const callgraph = { nodes, edgeSrc: Uint32Array.from(src), edgeDst: Uint32Array.from(dst) };
  const input = { functions: nodes, callgraph, cxxRtti: { byFunction } };
  const before = getWasmCallCount('auto_tree.20');
  const tree = checkTree(input);
  assert.equal(getWasmCallCount('auto_tree.20') - before, 8);
  assert.equal(tree.functionToFolderId.get(nodes[32767]), 'Game/Player/helpers');
  assert.equal(tree.functionToFolderId.get(nodes[32768]), 'Unclassified');
  assert.equal(tree.functionToFolderId.get(nodes[32769]), 'Game/Player/helpers');
  assert.equal(tree.functionToFolderId.get(nodes[32770]), 'Unclassified');
  checkTree({ ...input, maxNodes: 3 });
  checkTree({ ...input, callgraph: { nodes, edgeSrc: Uint32Array.of(0), edgeDst: new Uint32Array() } });
  checkTree({ ...input, callgraph: { nodes, edgeSrc: Uint32Array.of(0), edgeDst: Uint32Array.of(20, 21) } });
});

test('REG-AUTO-CSR-WAVE: four of five resolved votes suffice and three of four do not', () => {
  const nodes = BigUint64Array.from({ length: 32 }, (_, i) => base + 64n * BigInt(i));
  const byFunction = new Map(Array.from(nodes.slice(0, 5), (va, i) =>
    [va, { primaryOwner: i === 4 ? 'Scene::World' : 'Game::Hero' }]));
  const callgraph = {
    nodes,
    edgeSrc: Uint32Array.of(0, 1, 2, 3, 4, 4, 0, 1, 2, 4, 12, 13, 14),
    edgeDst: Uint32Array.of(12, 12, 12, 12, 12, 12, 13, 13, 13, 13, 15, 15, 15),
  };
  const input = { functions: nodes, callgraph, cxxRtti: { byFunction } };
  const tree = checkTree(input);
  assert.equal(tree.functionToFolderId.get(nodes[12]), 'Game/Hero/helpers');
  assert.equal(tree.functionToFolderId.get(nodes[13]), 'Unclassified');
  assert.equal(tree.functionToFolderId.get(nodes[15]), 'Game/Hero/helpers');
  checkTree({ ...input, maxNodes: 5 });
});

test('REG-AUTO-CSR-WAVE: malformed continuations cannot read beyond a scratch lease', () => {
  const ex = getHexEngineExports(), bytes = 22 * 4;
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const row = new Uint32Array(ex.memory.buffer, ptr, 22);
    row.fill(0);
    row[1] = 1;
    assert.equal(ex.hex_auto_tree(ptr, bytes, 20, 1, 1, 3), 0);
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 20, 1, 1, 3), -1);
    row[3] = 18;
    assert.equal(ex.hex_auto_tree(ptr, bytes, 20, 1, 1, 2), -1);
    row[3] = 1;
    row[4] = 1;
    assert.equal(ex.hex_auto_tree(ptr, bytes, 20, 1, 1, 2), -1);
    row[1] = 0xffffffff;
    assert.equal(ex.hex_auto_tree(ptr, bytes, 20, 1, 1, 3), -1);
    assert.equal(ex.hex_auto_tree(ptr, 4194308, 20, 1, 1, 3), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('WASM semantic cards preserve source precedence, class pools, confidence and both action slots', () => {
  const owners = ['Game::Coin::Manager', 'App::UI::ShopDialog', 'A::Net::Wolf', 'A::Global', 'Core::System',
    'Crypto::Value<int>', 'X::PlayerDB', 'Game::Quest', 'お金', 'Session.Auth.Login', 'C::Item::Data'];
  const names = ['saveValue', 'SHA-256', 'iv1,', 'serialize', 'savefile', 'purchase', 'verify', 'KeyChain',
    'HMAC', 'decrypt', 'attack_id', 'CCCrypt', 'Crypto::Member', 'socket', 'recv', 'render', 'health',
    'cc_SHA256', 'ne', 'uiview', 'login', 'fwrite', 'Read', 'skill_value', 'commit', 'stage_start'];
  const functions = Array.from({ length: 500 }, (_, i) => ({ start: base + 64n * BigInt(i), size: 48n }));
  const at = i => functions[i].start;
  const byFunction = new Map(), stringsByFunc = new Map(), apisByFunc = new Map(), xrefs = new Map();
  const sources = [], destinations = [], hits = [];
  for (let i = 0; i < functions.length; ++i) {
    const va = at(i);
    if (i % 4) byFunction.set(va, { primaryOwner: owners[i % owners.length], slotIndex: i });
    if (i % 7 === 0) stringsByFunc.set(va, [names[i % names.length], names[(i * 3) % names.length]]);
    if (i % 5 === 0) apisByFunc.set(va, [names[i % names.length]]);
    if (i % 11 === 0) xrefs.set(va, { tags: ['singleton_write'], cxxClass: { primaryOwner: 'B', slotIndex: i + 1 } });
    if (i % 17 === 0) hits.push({ loadOff: 64 * i + 4, clamped: i % 2 });
    if (i % 3 === 0) { sources.push(i); destinations.push((i + 4) % functions.length); }
  }
  const data = { functions, textVa: base, cxxRtti: { byFunction }, stringsByFunc, apisByFunc,
    callgraph: { nodes: functions.map(x => x.start), edgeSrc: sources, edgeDst: destinations },
    xrefLinks: { byFunction: xrefs }, rmw: { hits } };
  const masks = getWasmCallCount('auto_tree.23'), folders = getWasmCallCount('auto_tree.24');
  const virtualTree = checkTree(data);
  for (const maxFunctions of [10, 200, 500, 1000]) checkNames({ ...data, virtualTree, maxFunctions });
  checkNames({ ...data, virtualTree: null, rmw: null });
  assert.ok(getWasmCallCount('auto_tree.23') > masks);
  assert.ok(getWasmCallCount('auto_tree.24') > folders);
});

test('WASM tree rejects malformed records and cannot run automatically in JS mode', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(64);
  try {
    for (let op = 1; op <= 24; ++op) {
      assert.equal(ex.hex_auto_tree(ptr, 4, op, 0xffffffff, 0xffffffff, 0), -1);
      assert.equal(ex.hex_auto_tree(ptr + 1, 16, op, 0, 0, 0), -1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    for (const fn of [buildVirtualFolderTree, buildSemanticNames, normalizeUnifiedMetadata]) {
      assert.throws(() => fn({ autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
      assert.throws(() => fn(wasm), { code: 'AUTO_WASM_REQUIRED' });
    }
  } finally {
    if (saved == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});

test('WASM unified methods preserve precedence, template paths, categories and duplicate binding across windows', () => {
  const methods = Array.from({ length: 4300 }, (_, i) => ({ fnVa: base + BigInt(4300 - i), slotIndex: i }));
  methods.push({ fnVa: base + 4300n, methodName: 'resolved', slotIndex: 9 });
  const options = {
    cxxRtti: { classes: [{ className: '内::Member<A::B(int, C::D)>::Class', methods,
      baseClassNames: ['B', 'A', 'A'] }] },
    objcModel: {
      classes: [{ name: 'App', methods: [{ imp: base + 1n, selector: 'objcFromName:' }, { imp: base, selector: 'read' }] }],
      methodsByIMP: new Map([[base, [{ className: 'App', selector: 'load' }, { className: 'Other', selector: 'other:' }]]]),
    },
    swiftModel: { types: [{ fullName: 'Swift.T<A.B>.Inner', methods: [{ fnVa: base + 1n, name: 'swift' }] }] },
    symbols: [
      { addr: base + 2n, name: 'Core::Handler::operator()(int)' }, { addr: base + 3n, name: 'sub_777' },
      { addr: base + 4n, name: '-[NSObject(Category) viewDidLoad:]' }, { addr: base + 5n, name: 'plain' },
    ],
  };
  const actual = normalizeUnifiedMetadata({ ...options, ...wasm });
  assert.deepEqual(actual, normalizeUnifiedMetadata(options));
  assert.equal(actual.methodsByFn.get(base + 2n).methodName, 'operator()');
  assert.equal(actual.methodsByFn.get(base + 4n).methodName, '-viewDidLoad:');
  assert.equal(actual.methodsByFn.get(base + 1n).language, 'cpp');
  assert.equal(actual.methodsByFn.get(base + 4300n).methodName, 'resolved');
});

test('WASM unified backing counts unresolved and shared references, preserving lazy class APIs', () => {
  const byFunction = new Map([
    [base, { primaryOwner: 'A', slotIndex: 2, sharedOwners: [] }],
    [base + 1n, { primaryOwner: 'B', slotIndex: -1, sharedOwners: ['B', 'C', 'B'] }],
    [base + 2n, { primaryOwner: '', slotIndex: 0, sharedOwners: [] }],
    [base + 3n, { primaryOwner: null, slotIndex: 0, sharedOwners: ['B', 'C'] }],
  ]);
  byFunction._forEachPrimaryDetailed = visit => {
    for (const [va, link] of byFunction)
      visit(va, link.primaryOwner, 0n, link.slotIndex, false, link.sharedOwners, false);
  };
  const data = { cxxRtti: { byFunction, classes: [{ className: 'A', methods: [{ fnVa: base }] }] } };
  const actual = normalizeUnifiedMetadata({ ...data, ...wasm }), expected = normalizeUnifiedMetadata(data);
  assert.deepEqual(actual.stats, expected.stats);
  assert.deepEqual(new Map(actual.methodsByFn), new Map(expected.methodsByFn));
  for (const [va] of byFunction)
    assert.equal(actual.methodsByFn._hasCompleteOwnerAndSlot(va), expected.methodsByFn._hasCompleteOwnerAndSlot(va));
  assert.deepEqual(actual.classes.map(x => x.methods), expected.classes.map(x => x.methods));
});

import { cxxSemanticScores, cxxObjectSemanticScores, compareCxxSemanticScores, withCxxSemanticPreference }
  from '../js/analysis/query/cxx-semantic-preference.js';
import { CxxMemberIndex } from '../js/analysis/cxx/member-index.js';
import { createCppReceiverEvidence, createCppMemberEvidence } from '../js/analysis/cxx/object-evidence.js';
import { pinpointField } from '../js/pinpoint.js';
import { parseGoal } from '../js/goals.js';

test('WASM object-context and legacy scores preserve fan-out, getter/setter damping and stable ties', () => {
  const views = [
    { key: 'a', source: 'cxx', className: 'Entity', functionContexts: [
      { address: '1', name: '_ZNK6Entity11getMovementEv', accessRoles: ['comparison-input'] },
    ] },
    { key: 'b', source: 'cxx', className: 'Subtitles', functionContexts: [
      { address: '2', name: '_ZNK9Subtitles10getEnabledEv', accessRoles: ['return-input'] },
    ] },
    { key: 'c', source: 'cxx', className: 'Game::SDLDevice', functionContexts: [
      { address: '3', name: 'SDLDevice::readPlayers()', accessRoles: ['computed-return-input'], returnedMemberCount: 1 },
      { address: '4', name: 'SDLDevice::setPlayer(bool)' },
    ] },
  ];
  for (let i = 0; i < 14; ++i) views.push({
    key: 'shared-' + i, source: 'cxx', className: 'Game::SDLDevice', conflict: i === 8,
    functionContexts: [{ address: '4', name: 'SDLDevice::setPlayer(bool)' },
      { address: '5', name: 'SDLDevice::readStars(int)', accessRoles: ['computed-return-input'],
        returnedMemberCount: 1, returnExpressionIncomplete: true }],
  });
  for (const query of ['Which movement capabilities does this entity have enabled?', 'SDL Device player stars', 'No hits']) {
    for (const object of [true, false]) for (const store of [true, false]) {
      const goal = { expects: { store } };
      const manual = (object ? cxxObjectSemanticScores : cxxSemanticScores)(query, views, { goal }).sort(compareCxxSemanticScores);
      const result = autoTree.preferenceScores(query, views, object, store, /^set/i);
      assert.deepEqual(result.scores, manual);
    }
  }
});

test('WASM member preference keeps canonical evidence and cannot promote a forged context', async () => {
  const fields = new CxxMemberIndex();
  for (const address of [0x1000n, 0x2000n]) {
    const receiver = createCppReceiverEvidence({
      functionId: 'method_' + address, functionAddress: address, canonicalValueId: 'arg0',
      receiverRole: 'this', classIdentity: { kind: 'named', className: 'Thing' },
      nonStaticProof: { rule: 'vtable-slot', isStatic: false },
      abiBinding: { architecture: 'arm64', register: 'x0', argumentIndex: 0 },
      snapshotId: 'object-test:0', completeness: 'complete',
    });
    const member = createCppMemberEvidence({
      functionId: receiver.functionId, receiverDigest: receiver.digest, snapshotId: receiver.snapshotId,
      offsetBytes: address === 0x1000n ? 8n : 12n, sizeBytes: 4,
      category: 'int32', typeLabel: 'int32_t', rule: 'width-32', readCount: 1, writeCount: 0,
    });
    fields.publish({ receiver, members: [member] });
  }
  const options = { goal: parseGoal('speed'), cxxFields: fields, limit: 400,
    symbols: { nameAt: va => va === 0x1000n ? '_ZN5Thing8getSpeedEv' : '_ZN5Thing8getColorEv' } };
  const baseline = await pinpointField(options);
  const policy = 'object-context-v4';
  const preferred = withCxxSemanticPreference('speed', baseline, options.symbols, { ...wasm, policy });
  assert.deepEqual(preferred, withCxxSemanticPreference('speed', baseline, options.symbols, { policy }));
  assert.equal(preferred.top.offset, 8);
  assert.equal(preferred.verdict, baseline.verdict);
  const forged = { ...baseline, candidates: baseline.candidates.map(c => ({ ...c, field: { ...c.field } })) };
  for (const original of [forged, { ...baseline, verdict: 'confirmed' }, { ...baseline, verdict: 'likely' }])
    assert.equal(withCxxSemanticPreference('speed', original, options.symbols, { ...wasm, policy }), original);
});

test('REG-AUTO-POOL: a class can exceed one million input labels without losing a late sibling', () => {
  const own = Array.from({ length: 16 }, (_, i) => 'Tag' + i);
  const owner = { primaryOwner: 'App::Cache' };
  const byFunction = new Map(), stringsByFunc = new Map();
  for (let i = 0; i <= 65536; ++i) {
    const va = BigInt(i);
    byFunction.set(va, owner);
    stringsByFunc.set(va, i === 65536 ? ['tail'] : own);
  }
  const card = checkNames({ maxFunctions: 1, cxxRtti: { byFunction }, stringsByFunc }).byFunction.get(0n);
  assert.deepEqual(card.evidence.siblingStrings, ['tail']);
});

test('WASM tree merges UTF-16 names across windows and compacts only shared owners', () => {
  const native = autoTree.unified();
  const keys = Array.from({ length: 25003 }, (_, i) =>
    'Type::' + ['\ud800', '🍁', '猫', 'K', '\0'][i % 5] + '<' + (i * 31 % 13007) + '>');
  keys[8191] = keys[8192] = '🍁';
  keys[16383] = keys[16384] = '';
  keys[20000] = 'Node<' + 'α'.repeat(244000) + '>';
  assert.deepEqual(native.sortedWords(keys), keys.slice().sort());
  const owners = [...keys, '  🍁  ', '\u3000', '\uFEFF K\n', 'K', 1, null];
  delete owners[7];
  const expected = new Set(owners.map(x => typeof x === 'string' ? x.trim() : '').filter(Boolean));
  assert.deepEqual(native.words(owners), [...expected].sort());
  assert.deepEqual(native.words([' ', null, '\n']), []);
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => native.words([' a ']), { code: 'AUTO_WASM_REQUIRED' });
  } finally {
    if (saved == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});

test('REG-AUTO-CSR-OWNERS: full index preserves first accepted edge, cap, aliases and order across packets', () => {
  const nodes = BigUint64Array.from({ length: 262144 }, (_, i) => base + BigInt(i));
  const edgeSrc = new Uint32Array(65540), edgeDst = new Uint32Array(65540);
  const byFunction = new Map(Array.from(nodes.slice(0, 10), (va, i) => [va, { primaryOwner: 'Owner' + i }]));
  const input = { cxxRtti: { byFunction }, callgraph: { nodes, edgeSrc, edgeDst }, maxFunctions: 3 };
  edgeSrc.fill(11, 0, 32);
  edgeDst.fill(13, 0, 32); // the next named edge is too late
  edgeSrc[32] = 0xffffffff;
  edgeDst[33] = 0xffffffff;
  edgeDst[34] = 13;
  edgeDst[35] = 262143;
  edgeDst[36] = 12;
  for (let i = 0; i < 10; ++i) {
    edgeSrc[65530 + i] = i;
    edgeDst[65530 + i] = 262143;
  }
  const before = getWasmCallCount('auto_tree.21');
  const actual = checkNames(input);
  assert.ok(getWasmCallCount('auto_tree.21') >= before + 16);
  assert.deepEqual([...actual.byFunction.keys()], [nodes[262143], nodes[12], nodes[0]]);
  assert.deepEqual(actual.byFunction.get(nodes[262143]).evidence.callerOwners,
    Array.from({ length: 8 }, (_, i) => 'Owner' + i));
  nodes[262143] = nodes[12];
  const aliased = buildSemanticNames({ ...input, ...wasm });
  assert.deepEqual([...aliased.byFunction.keys()], [nodes[12], nodes[0], nodes[1]]);
  assert.deepEqual(aliased.byFunction.get(nodes[12]).evidence.callerOwners,
    actual.byFunction.get(base + 262143n).evidence.callerOwners);
});

test('REG-AUTO-TREE-EVIDENCE: direct and namespace-only sibling markers preserve stable type order', () => {
  const byFunction = new Map([base, base + 1n].map(va => [va, { primaryOwner: 'Game::Box' }]));
  const stringsByFunc = new Map([[base, ['AES', 'Crypto::Own']], [base + 1n, ['AES', 'Crypto::Other SHA-512']]]);
  const apisByFunc = new Map([[base, ['fwrite', 'CC_SHA256']]]);
  const cryptoHints = [{ fnVa: base, type: 'hint' }, { fnVa: base, type: 'AES' }];
  const before = getWasmCallCount('auto_tree.41');
  const actual = checkNames({ cxxRtti: { byFunction }, stringsByFunc, apisByFunc, cryptoHints });
  assert.ok(getWasmCallCount('auto_tree.41') > before);
  const { evidence } = actual.byFunction.get(base);
  assert.deepEqual(evidence.siblingStrings, ['Crypto::Other SHA-512']);
  assert.deepEqual(evidence.cryptoTypes, ['hint', 'AES', 'Crypto::Own', 'SHA-256', 'Crypto::Other']);
  assert.equal(evidence.writesGlobalSingleton, true);
});

test('REG-AUTO-TREE-EVIDENCE: reject forged caller counts and marker spans', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(256);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 64);
    data.fill(0);
    data.set([1, 0, 1, 3, 4, 32, 9], 0);
    data.set([0, 1], 15);
    assert.equal(ex.hex_auto_tree(ptr, 72, 21, 2, 1, 1), -1);
    data[6] = 8;
    assert.equal(ex.hex_auto_tree(ptr, 68, 21, 2, 1, 1), -1);
    assert.equal(ex.hex_auto_tree(ptr, 72, 21, 2, 1, 1), 0);
    data.fill(0);
    data[1] = 1;
    data[33] = 2;
    assert.equal(ex.hex_auto_tree(ptr, 148, 22, 1, 5, 0), -1);
    data[33] = 1;
    assert.equal(ex.hex_auto_tree(ptr, 148, 22, 1, 5, 0), 0);
    data[0] = 0xffffffff;
    assert.equal(ex.hex_auto_tree(ptr, 148, 22, 1, 5, 0), -1);
    data.set([1, 0, 31, 0, 31]);
    assert.equal(ex.hex_auto_tree(ptr, 20, 23, 1, 2, 0), 0);
    assert.equal(data[0], 0x80000001);
    data[2] = 32;
    assert.equal(ex.hex_auto_tree(ptr, 20, 23, 1, 2, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, 20, 24, 3, 0, 0), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-STREAM: native key tables preserve precedence, duplicates, limits and lazy tail across leases', () => {
  const before = getWasmCallCount('auto_tree.25');
  const functions = BigUint64Array.from({ length: 131090 }, (_, i) => base + BigInt(i));
  functions[65535] = functions[0];
  functions[131073] = functions[65534];
  functions[131074] = 0n;
  functions[131075] = 0xffffffffffffffffn;
  functions[131076] = 0n;
  functions[131077] = 0xffffffffffffffffn;
  const lazy = [0n, base, 0n, base + 3n];
  const virtualTree = {
    nodes: new Map([['Unclassified', { id: 'Unclassified', source: 'unclassified', functionAddrs: lazy }]]),
    functionToFolderId: new Map(lazy.map(va => [va, 'Unclassified'])),
  };
  const result = buildSemanticNames({ ...wasm, functions, virtualTree, maxFunctions: 131078,
    stringsByFunc: new Map([[base, [' a ', 'a', { value: 'b' }]]]) });
  assert.ok(getWasmCallCount('auto_tree.25') > before);
  assert.equal(result.byFunction.size, 131078);
  assert.deepEqual(result.byFunction.get(base).evidence.ownStrings, ['a', 'b']);
  assert.deepEqual(result.byFunction._unclassifiedAddrs, [0n, base + 3n]);
  assert.equal(result.byFunction.has(0xffffffffffffffffn), true);
  assert.equal(result.byFunction.has(functions[131081]), true);
  assert.equal(result.byFunction.has(functions[131082]), false);
});

test('REG-TREE-STREAM: use native metadata, alias, locality, evidence and interval joins in automatic builds', () => {
  const ops = [25, 26, 27, 28, 29, 30, 31, 32];
  const before = ops.map(id => getWasmCallCount('auto_tree.' + id));
  const byFunction = new Map([[base, { primaryOwner: 'A::2_word', slotIndex: 0 }],
    [base + 8n, { primaryOwner: 'A::2_word', slotIndex: 1 }]]);
  byFunction._forEachPrimaryDetailed = visit => {
    for (const [va, link] of byFunction)
      visit(va, link.primaryOwner, 0n, link.slotIndex, false, [], false);
  };
  const cxxRtti = { byFunction };
  const unifiedMetadata = normalizeUnifiedMetadata({ ...wasm, cxxRtti });
  const functions = [{ start: base + 8n }, { start: base }, { start: base + 4n }, { start: base, size: 4n }];
  const data = { functions, cxxRtti, unifiedMetadata, textVa: base, rmw: [{ loadOff: 2 }],
    stringsByFunc: new Map([[base, [' A ', 'A']]]) };
  const virtualTree = checkTree(data);
  assert.equal(virtualTree.functionToFolderId.get(base + 4n), 'A/2_word');
  const names = checkNames({ ...data, virtualTree });
  assert.equal(names.byFunction.get(base).slotIndex, 0);
  ops.forEach((id, i) => assert.ok(getWasmCallCount('auto_tree.' + id) > before[i], 'missing op ' + id));
  const failed = Object.assign(new Error('stopped'), { code: 'AUTO_WASM_REQUIRED' });
  const provider = { functionList() { throw failed; } };
  for (const build of [buildSemanticNames, buildVirtualFolderTree])
    assert.throws(() => build({ ...wasm, functions: provider }), error => error === failed);
});

test('REG-TREE-STREAM: reject truncated packets, invalid occupancy and cyclic folder parents', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(256);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 64);
    for (let op = 25; op <= 32; ++op)
      assert.equal(ex.hex_auto_tree(ptr, 4, op, 1, 1, 0), -1);
    data.fill(0);
    data.set([2, 0, 3]);
    assert.equal(ex.hex_auto_tree(ptr, 256, 25, 1, 2, 0), -1);
    data.fill(0);
    data[3] = data[19] = data[20] = data[21] = 1;
    data[26] = 1;
    assert.equal(ex.hex_auto_tree(ptr, 112, 31, 3, 2, 0), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-TAIL: the default last interval includes UINT64_MAX only on overflow', () => {
  const top = 0xffffffffffffffffn;
  for (const [start, end, includesTop] of [
    [top - 4096n, null, false],
    [top - 4095n, null, true],
    [top - 8n, null, true],
    [top - 8n, top, false],
  ]) {
    const data = { functions: [{ start, end }], textVa: start, rmw: [{ loadOff: top - start }] };
    const card = checkNames(data).byFunction.get(start);
    assert.equal(card.evidence.writesGlobalSingleton, includesTop);
    assert.equal(autoTree.intervals([{ va: start, end }])[0].end, includesTop ? 0n : top);
  }
});

test('REG-TREE-PAGES: a tiny symbol lookup across two address tables uses one lease', () => {
  const addrs = BigUint64Array.from({ length: 131082 }, (_, i) => base + BigInt(i));
  const names = new Array(addrs.length).fill('other');
  names[3] = 'first';
  names[131077] = 'duplicate';
  addrs[131077] = addrs[3];
  names[131078] = 'tail';
  const funcs = BigUint64Array.of(addrs[131078], addrs[3], addrs[9]);
  const before = getWasmCallCount('auto_tree.25');
  const result = [];
  autoTree.unified().symbolNames(funcs, addrs, names, new Map(), funcs.length,
    (va, label) => result.push([va, label]));
  assert.deepEqual(result, [[funcs[0], 'tail'], [funcs[1], 'first'], [funcs[2], 'other']]);
  // Three insert batches and one lookup, independent of table page count.
  assert.equal(getWasmCallCount('auto_tree.25') - before, 4);
});

test('REG-TREE-RESIDENT: native table pages and their final short probes share one lease per join', () => {
  const keys = Array.from({ length: 131075 }, (_, i) => base + BigInt(i));
  keys[131073] = keys[0];
  const missing = [0n, 0xffffffffffffffffn];
  const before = getWasmCallCount('auto_tree.25');
  const unclassified = autoTree.place({
    addrSet: [...missing, ...keys, ...missing], stringsMap: new Map(), apisMap: new Map(), generic: new Set(),
    state: { allNodes: [
      { id: 'root', kind: 'root', functionAddrs: [] },
      { id: 'a', kind: 'class', functionAddrs: keys },
    ] },
  });
  assert.deepEqual(unclassified, missing);
  assert.equal(getWasmCallCount('auto_tree.25') - before, 2);
});

test('REG-TREE-RESIDENT: individually valid text records cannot overrun a combined packet', () => {
  const labels = ['a'.repeat(160000), 'b'.repeat(600000) + '\ud800'];
  const before = getWasmCallCount('auto_tree.1');
  const list = autoTree.evidenceLists(new Map([[base, labels], [base + 1n, new Array(8193).fill(labels[0])]]));
  assert.deepEqual(list.get(base), labels);
  assert.deepEqual(list.get(base + 1n), [labels[0]]);
  assert.equal(getWasmCallCount('auto_tree.1') - before, 2);
  assert.throws(() => autoTree.split('X'.repeat(700000), 32), { code: 'AUTO_WASM_REQUIRED' });
});

test('REG-TREE-PATHS: plan nested, promoted, reserved and colliding paths in one batch', () => {
  const labels = ['A/B', 'A::B', 'A', 'Unclassified', 'root', ...Array.from({ length: 1000 }, (_, i) => 'N::C' + i)];
  const byFunction = new Map(labels.map((name, i) => [base + BigInt(i), { primaryOwner: name }]));
  const before = getWasmCallCount('auto_tree.35'), splits = getWasmCallCount('auto_tree.1');
  const result = checkTree({ cxxRtti: { byFunction } });
  assert.equal(result.nodes.get('A').kind, 'class');
  assert.equal(result.nodes.get('A/B#1').parentId, 'A');
  assert.equal(getWasmCallCount('auto_tree.35') - before, 1);
  assert.ok(getWasmCallCount('auto_tree.1') - splits < 10);
  checkTree({ cxxRtti: { byFunction }, maxNodes: 6 });
});

test('REG-TREE-SUBJECT: join evidence with the API separator, retain subject and sibling precedence', () => {
  const stringsByFunc = new Map([[base, ['ne']], [base + 1n, ['player_HP', 'save']], [base + 2n, ['coin']]]);
  const apisByFunc = new Map([[base + 2n, ['ne']], [base + 3n, ['saveValue']]]);
  const byFunction = new Map([[base + 1n, { primaryOwner: 'Game::Hero' }], [base + 4n, { primaryOwner: 'Game::Hero' }]]);
  const ops = [41, 22, 33, 9], before = ops.map(id => getWasmCallCount('auto_tree.' + id));
  checkNames({ stringsByFunc, apisByFunc, cxxRtti: { byFunction } });
  assert.deepEqual(ops.map((id, i) => getWasmCallCount('auto_tree.' + id) - before[i]), [1, 0, 0, 0]);
});

test('REG-TREE-CARDS: unused pool entries do not exhaust the 240k matcher budget', () => {
  const owner = 'Crypto::Actor', siblings = Array.from({ length: 12 }, (_, i) => 'item' + i);
  const byFunction = new Map([base, base + 1n, base + 2n].map(va => [va, { primaryOwner: owner }]));
  const stringsByFunc = new Map([[base, [owner]], [base + 1n, siblings],
    [base + 2n, Array.from({ length: 4 }, (_, i) => 'x'.repeat(60000) + i)]]);
  const actual = checkNames({ maxFunctions: 1, cxxRtti: { byFunction }, stringsByFunc });
  assert.deepEqual(actual.byFunction.get(base).evidence.siblingStrings, siblings);
});

test('REG-TREE-CARDS: return only decisions and used handles, reject truncated or aliased expansion', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const rules = [0, 0, 0, 1, 97, 1, 0, 0, 1, 97]; // purpose and subject both match "a"
    words.set([1, 0, 0, 0xffffffff, 0, 0]);
    new Uint16Array(ex.memory.buffer, ptr + 24, 12).set([...rules, 1, 97]);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 33, 1, 10, 12), 0);
    assert.deepEqual([...words.slice(3, 6)], [1, 1, 0]);

    function packet(n, len) {
      words.fill(0, 0, 4 + 16 * n);
      for (let i = 0; i < n; ++i) {
        words.set([1, 0, 0, 1], 4 + 16 * i);
        words[4 + 16 * i + 13] = 0xffffffff;
      }
      // All rows share one label with marker handle 17.
      words.set([10, 2, 1, 0, 0, 17, 10], 4 + 16 * n);
      const text = new Uint16Array(ex.memory.buffer, ptr + 4 * (11 + 16 * n), 11 + len);
      text.set([...rules, len]);
      text.fill(97, 11);
    }
    packet(1, 1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 41, 1, 7, 11), -1);
    assert.equal(ex.hex_auto_tree(ptr, 512, 41, 1, 7, 12), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 41, 1, 7, 12), 0);
    assert.deepEqual([...words.slice(0, 15)], [0, 1, 0, 15, 0, 1, 3, 0, 3, 0, 1, 0, 0, 1, 17]);
    packet(4, 60000);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 41, 4, 7, 60011), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-GROUPS: normalize shared owner lists together without leaking labels between rows', () => {
  const rows = Array.from({ length: 2048 }, (_, i) =>
    ({ primaryOwner: ' A ', sharedOwners: [' A', 'B', 'A ', ' ', String(i)] }));
  const native = autoTree.unified(), before = getWasmCallCount('auto_tree.34');
  const refs = native.references(rows);
  assert.deepEqual(refs[0].sharedOwners, ['0', 'A', 'B']);
  assert.deepEqual(refs.at(-1).sharedOwners, ['2047', 'A', 'B']);
  assert.equal(getWasmCallCount('auto_tree.34') - before, 1);
});

test('REG-TREE-GROUPS: reject forged dictionary, rank and hierarchy spans', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(256);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 64);
    data.fill(0);
    data[0] = 1;
    assert.equal(ex.hex_auto_tree(ptr, 256, 33, 1, 3, 3), -1);
    assert.equal(ex.hex_auto_tree(ptr, 256, 34, 1, 0, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, 256, 34, 1, 1, 0), 0);
    data.set([1, 3, 0, 0, 5, 1, 3]);
    assert.equal(ex.hex_auto_tree(ptr, 256, 35, 1, 2, 0), -1);
    data[5] = 0;
    assert.equal(ex.hex_auto_tree(ptr, 44, 35, 1, 2, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, 48, 35, 1, 2, 0), 0);
    assert.equal(ex.hex_auto_tree(ptr, 44, 36, 1, 0, 0), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-SNAPSHOT: read a lazy RTTI projection once per build, honoring subsequent overrides', () => {
  const byFunction = new Map([[base, { primaryOwner: ' A ', slotIndex: 2 }],
    [base + 1n, { primaryOwner: 'B', slotIndex: 3 }]]);
  byFunction._forEachPrimaryDetailed = visit => {
    for (const [va, ref] of byFunction) visit(va, ref.primaryOwner, 0n, ref.slotIndex, false, [], false);
  };
  const cxxRtti = { byFunction };
  const unifiedMetadata = normalizeUnifiedMetadata({ ...wasm, cxxRtti });
  const virtualTree = buildVirtualFolderTree({ ...wasm, unifiedMetadata, cxxRtti });
  const data = { ...wasm, unifiedMetadata, cxxRtti, virtualTree };
  const before = getWasmCallCount('auto_tree.14');
  const initial = buildSemanticNames(data);
  assert.equal(initial.byFunction.get(base).folderPath, 'A');
  assert.equal(getWasmCallCount('auto_tree.14') - before, 1);
  unifiedMetadata.methodsByFn.set(base, { language: 'cpp', className: 'B', slotIndex: 8 });
  const changed = buildSemanticNames(data).byFunction.get(base);
  assert.equal(changed.folderPath, 'B');
  assert.equal(changed.slotIndex, 8);
});

test('REG-TREE-CLASS-LISTS: choose method sources, classify empty declarations and combine a deep prefix', () => {
  const before = getWasmCallCount('auto_tree.37');
  const classes = [{ className: 'X', shortClassName: 'Leaf', namespacePath: ['One', 'Two', 'Three'],
    methods: [{ fnVa: base }] }, { className: 'Spare', methods: [] }];
  const tree = checkTree({ cxxRtti: { classes }, maxDepth: 2, objcSwift: {
    objcClasses: [{ name: 'Ignored', methods: [{ imp: base }] }],
    swiftClasses: [{ name: 'Swift.Entry', methods: [{ fnVa: base + 1n }] }],
    classes: [{ className: 'App', classMethods: [{ imp: base + 2n }] }],
  } });
  assert.equal(tree.functionToFolderId.get(base), 'One/Two::Three::Leaf');
  assert.ok(!tree.nodes.has('ObjC/Ignored'));
  const methodsByFn = new Map(Array.from({ length: 64 }, (_, i) => [base + BigInt(i), { className: 'App' }]));
  const lazy = { className: 'Unused', _methodCount: 3, get methods() { throw new Error('materialized'); } };
  checkTree({ unifiedMetadata: { methodsByFn, classes: [lazy, classes[1]] } });
  assert.ok(getWasmCallCount('auto_tree.37') > before);
});

test('REG-TREE-CHAIN: co-citation membership, helper precedence and tier counts use native assignments', () => {
  const ids = [38, 39, 40], before = ids.map(id => getWasmCallCount('auto_tree.' + id));
  const functions = Array.from({ length: 10 }, (_, i) => base + BigInt(i));
  const byFunction = new Map([[base, { primaryOwner: 'Thing' }]]);
  const cocitationClusters = { clusters: [
    { hubVa: base, members: [base + 30n, base + 1n], subClusters: [{ memberVas: [base + 2n] }] },
    { hubVa: base + 2n, anchors: ['A::lambda0'], members: [{ va: base + 3n }] },
  ] };
  const input = { functions, cxxRtti: { byFunction }, cocitationClusters };
  const tree = checkTree({ ...input, callgraph: { nodes: BigUint64Array.from(functions),
    edgeSrc: Uint32Array.of(0), edgeDst: Uint32Array.of(1) } });
  assert.equal(tree.functionToFolderId.get(base + 1n), 'Thing/helpers');
  assert.equal(tree.functionToFolderId.get(base + 2n), 'Subsystems/hub_0x' + base.toString(16));
  assert.equal(tree.functionToFolderId.get(base + 3n), 'Subsystems/A');
  assert.equal(tree.functionToFolderId.has(base + 30n), false);
  checkTree({ ...input, callgraph: new Map([[base, [base, base + 1n, base + 1n]]]) });
  checkTree({ ...input, callgraph: { nodes: functions, edgeSrc: [0, 0, 0], edgeDst: [0, 1, 1] } });
  ids.forEach((id, i) => assert.ok(getWasmCallCount('auto_tree.' + id) > before[i]));
});

test('REG-TREE-CHAIN: an oversized path still honors a small cap and rejects forged continuations', () => {
  const path = Array.from({ length: 65537 }, () => 'A');
  const cls = { className: 'Long', namespacePath: path, shortClassName: 'B', methods: [{ fnVa: base }] };
  const tree = checkTree({ cxxRtti: { classes: [cls] }, maxNodes: 4, maxDepth: 65539 });
  assert.equal(tree.functionToFolderId.get(base), 'A/A/A');
  assert.equal(tree.nodes.get('A/A/A').kind, 'namespace');
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(128);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 32);
    data.fill(0);
    data.set([4, 10, 0, 0, 1, 0, 7, 3]);
    assert.equal(ex.hex_auto_tree(ptr, 48, 35, 1, 2, 0), 0);
    assert.equal(data[7], 3);
    data[7] = 5;
    assert.equal(ex.hex_auto_tree(ptr, 48, 35, 1, 2, 0), -1);
    for (let op = 37; op <= 40; ++op) assert.equal(ex.hex_auto_tree(ptr, 4, op, 2, 0, 0), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-EXCLUSIVE: explicit top bounds and sizes survive duplicate intervals and page carry', () => {
  const top=1n<<64n, start=top-8192n;
  for (const descriptor of [{end:top},{size:8192n}]) {
    const data={functions:[{start,...descriptor}],textVa:start,rmw:[{loadOff:6144n}]};
    assert.equal(checkNames(data).byFunction.get(start).evidence.writesGlobalSingleton,true);
    assert.deepEqual(autoTree.intervals([{va:start,...descriptor},{va:start,end:start+1n}]),[{start,end:0n}]);
  }
  const items=Array(32768).fill({va:start,end:top});
  items.push({va:start,end:start+1n});
  assert.deepEqual(autoTree.intervals(items),[{start,end:0n}]);
});

test('REG-TREE-EXCLUSIVE: reject invalid addresses and lengths before narrowing', () => {
  const top=1n<<64n;
  for (const row of [{va:top},{va:-1n},{va:1n,end:top+1n},{va:1n,end:-1n},
    {va:0n,size:top+1n},{va:0n,size:-1n},{va:top-2n,size:3n}]) {
    assert.throws(()=>autoTree.intervals([row]),{code:'AUTO_WASM_REQUIRED'});
  }
});

test('REG-TREE-META-PACKET: tag evidence and owner, list and slot precedence share one native pass', () => {
  const methodsByFn = new Map([[base, { className: 'App::Data', sharedOwners: [] }]]);
  const byFunction = new Map([[base, { primaryOwner: 'Other', slotIndex: 0 }]]);
  const xrefLinks = { byFunction: new Map([
    [base, { cxxClass: { primaryOwner: 'Wrong', slotIndex: 7 }, tags: ['unrelated'] }],
    [base + 1n, { tags: ['unknown', 'state_write'] }],
    [base + 2n, { cxxClass: { isShared: true, sharedOwners: ['A', 'B'] } }],
  ]) };
  const before = getWasmCallCount('auto_tree.42');
  const result = checkNames({ unifiedMetadata: { methodsByFn }, cxxRtti: { byFunction }, xrefLinks });
  assert.equal(result.byFunction.get(base).slotIndex, 0);
  assert.equal(result.byFunction.get(base + 1n).evidence.writesGlobalSingleton, true);
  assert.equal(getWasmCallCount('auto_tree.42') - before, 1);
});

test('REG-TREE-META-PACKET: reject forged tag lengths and incomplete source flags', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(64);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 16);
    data.set([1 | (2 << 4) | (4 << 8), 2, 0, 1]);
    assert.equal(ex.hex_auto_tree(ptr, 12, 42, 1, 2, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, 16, 42, 1, 2, 0), 0);
    assert.equal(data[0], 1 | (2 << 2) | (3 << 4) | 128 | 256);
    data.set([0, 0xffffffff]);
    assert.equal(ex.hex_auto_tree(ptr, 16, 42, 1, 2, 0), -1);
    data.set([0x4000, 2]);
    assert.equal(ex.hex_auto_tree(ptr, 16, 42, 1, 2, 0), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-ORDINAL: compact first insertions across duplicate and exhausted address rows', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(256);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 64);
    data.fill(0);
    data.set([0, 0, 2, 9, 0, 0, 0, 0, 2, 0, 3, 0]);
    assert.equal(ex.hex_auto_tree(ptr, 256, 25, 4, 8, 14), 0);
    assert.equal(data[3], 2);
    assert.deepEqual([...data.slice(12, 14)], [0, 2]);
    assert.deepEqual([...data.slice(16, 20)], [10, 10, 12, 0]);
    data[3] = 0xffffffff;
    assert.equal(ex.hex_auto_tree(ptr, 256, 25, 4, 8, 14), -1);
    assert.equal(ex.hex_auto_tree(ptr, 256, 25, 4, 8, 15), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-CARD-WIRE: pack decisions without losing accepted handles or admitting forged counts', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    words.set([0, 0, 0, 0, 1, 0, 1 << 8, 0, 0xffffffff, 10, 2, 1, 0, 0, 17, 10]);
    new Uint16Array(ex.memory.buffer, ptr + 64, 12).set([0, 0, 0, 1, 97, 1, 0, 0, 1, 97, 1, 97]);
    const run = () => ex.hex_auto_tree(ptr, bytes, 41, 1, 7, 0x8000000c);
    words[7] = 1 << 24;
    assert.equal(run(), -1);
    words[7] = 0;
    words[6] = 17 << 8;
    assert.equal(run(), -1);
    words[6] = 1 << 8;
    assert.equal(run(), 0);
    // Medium, crypto, data subject #1, one type. The wide packet above
    // yields these same decisions in ten separate words.
    assert.deepEqual([...words.slice(0, 6)], [0, 1, 0, 6, 0x0400b034, 17]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-SHARED-PATHS: batch shared prefixes in exact publication order, including capped paths', () => {
  const methodsByFn = new Map();
  for (let i = 0; i < 1024; ++i) {
    const name = 'N' + i;
    methodsByFn.set(base + BigInt(2 * i), { language: 'cpp', isShared: true,
      sharedOwners: [name + '::Pair<A::B>::Foo', name + '::Pair<A::B>::Foobar'] });
    methodsByFn.set(base + BigInt(2 * i + 1), { language: 'cpp', className: name + '::Concrete' });
  }
  methodsByFn.set(base + 2048n, { language: 'cpp', isShared: true, sharedOwners: ['A::Foo::X', 'A::Foobar::Y'] });
  const input = { unifiedMetadata: { methodsByFn } };
  const before = [5, 35, 43].map(op => getWasmCallCount('auto_tree.' + op));
  const tree = checkTree(input);
  assert.equal(tree.functionToFolderId.get(base), 'N0/Pair<A::B>/Shared');
  assert.equal(tree.functionToFolderId.get(base + 2048n), 'A/Shared');
  assert.deepEqual([5, 35, 43].map((op, i) => getWasmCallCount('auto_tree.' + op) - before[i]), [0, 1, 1]);
  for (const maxNodes of [1, 3, 4, 5, 13]) checkTree({ ...input, maxNodes, maxDepth: 3 });
});

test('REG-TREE-TEXT-SPANS: compact only changed UTF-16 and reject invalid shared name ranges', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(256);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, 64);
    words.fill(0);
    words.set([0, 0, 3, 0, 1, 0, 3, 0]);
    const text = new Uint16Array(ex.memory.buffer, ptr + 32, 112);
    text.set([97, 95, 98], 4);
    text[17] = 0xd800;
    text.set([0xfeff, 95, 0xdc00], 24);
    assert.equal(ex.hex_auto_tree(ptr, 256, 1, 4, 0x80000004, 0), 0);
    assert.deepEqual([...words.slice(0, 8)], [0, 6, 0, 3, 0xffffffff, 1, 3, 3]);
    assert.deepEqual([...text.slice(0, 6)], [97, 32, 98, 0xfeff, 32, 0xdc00]);
    words.set([2, 1, 3]);
    assert.equal(ex.hex_auto_tree(ptr, 24, 43, 1, 2, 32), -1);
    words.set([3, 1, 3]);
    assert.equal(ex.hex_auto_tree(ptr, 28, 43, 1, 2, 32), -1);
    words.set([1, 1, 0xffffffff]);
    assert.equal(ex.hex_auto_tree(ptr, 256, 43, 1, 2, 32), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-DENSE-JOIN: high occupancy keeps first aliases and rejects overfull continuations', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(512);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, 128);
    data.fill(0);
    data.set([0, 0, 100, 131072]);
    new BigUint64Array(ex.memory.buffer, ptr + 16, 16).set([...Array.from({ length: 15 }, (_, i) => base + BigInt(i)), base]);
    assert.equal(ex.hex_auto_tree(ptr, 512, 25, 16, 16, 30), 0);
    assert.equal(data[0], 14);
    assert.equal(data[3], 14);
    assert.deepEqual([...data.slice(65, 68)], [131086, 0, 131073]);
    data[0] = 15;
    assert.equal(ex.hex_auto_tree(ptr, 512, 25, 16, 16, 30), -1);
    data[0] = 14;
    assert.equal(ex.hex_auto_tree(ptr, 512, 25, 16, 16, 14), -1);
    assert.equal(ex.hex_auto_tree(ptr, 512, 25, 16, 16, 16), -1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-HELPER-DELTA: a duplicate VA and an existing helpers class retain the first assigned vote', () => {
  const nodes = BigUint64Array.of(base, base + 1n, base + 2n, base + 2n, base + 3n);
  const byFunction = new Map([[base, { primaryOwner: 'A' }], [base + 1n, { primaryOwner: 'A::helpers' }]]);
  const graph = { nodes, edgeSrc: Uint32Array.of(0, 3), edgeDst: Uint32Array.of(2, 4) };
  // f1a273853's automatic path resolves labels by VA. The manual CSR
  // adapter indexes callers by row instead and leaves the alias unresolved.
  const before = getWasmCallCount('auto_tree.40');
  const tree = buildVirtualFolderTree({ ...wasm, functions: nodes, cxxRtti: { byFunction }, callgraph: graph });
  assert.equal(tree.functionToFolderId.get(base + 2n), 'A/helpers');
  assert.equal(tree.functionToFolderId.get(base + 3n), 'A/helpers/helpers');
  assert.equal(getWasmCallCount('auto_tree.40') - before, 1);
  const direct = { ...graph, edgeSrc: Uint32Array.of(0, 2) };
  checkTree({ functions: nodes, cxxRtti: { byFunction: new Map([[base, { primaryOwner: 'A' }]]) }, callgraph: direct });
});

test('REG-TREE-QUEUE-SNAPSHOT: duplicate priorities, lazy addresses and function tails share bounded joins', () => {
  const functions = Array.from({ length: 36 }, (_, i) => base + BigInt(i));
  const byFunction = new Map([[base, { primaryOwner: 'A' }]]);
  const virtualTree = buildVirtualFolderTree({ ...wasm, functions: functions.slice(0, 30), cxxRtti: { byFunction } });
  const data = { functions, virtualTree, cxxRtti: { byFunction }, stringsByFunc: new Map([[base + 2n, ['coin']]]),
    apisByFunc: new Map([[base + 1n, ['verify']], [base + 2n, ['save']]]),
    xrefLinks: { byFunction: new Map([[base + 3n, { tags: ['state_write'] }]]) } };
  const before = getWasmCallCount('auto_tree.25');
  const result = buildSemanticNames({ ...data, ...wasm });
  assert.equal(result.byFunction.size, functions.length);
  assert.deepEqual(result.byFunction._unclassifiedAddrs, functions.slice(4, 30));
  assert.equal(getWasmCallCount('auto_tree.25') - before, 3);
  for (const maxFunctions of [1, 2, 3, 4, 5, 18, 31, 36]) checkNames({ ...data, maxFunctions });
});

test('REG-TREE-CLASS-SORT: method and base order stay local to each eager class', () => {
  const classes = Array.from({ length: 100 }, (_, i) => ({
    name: 'C' + i,
    methods: [5, 3, 4].map(j => ({ imp: base + BigInt(i * 10 + j), selector: 'f' + j })),
  }));
  const data = { objcModel: { classes } };
  const before = getWasmCallCount('auto_structure.43');
  const result = normalizeUnifiedMetadata({ ...data, ...wasm });
  assert.deepEqual(result, normalizeUnifiedMetadata(data));
  assert.equal(getWasmCallCount('auto_structure.43') - before, 1);
});

test('REG-TREE-SHARED-PATHS: snapshot a reused provider list before the next lookup', () => {
  const methodsByFn = new Map([[base, null], [base + 1n, null]]);
  const names = [];
  methodsByFn._forEachUnified = visit => {
    for (const va of methodsByFn.keys()) visit(va, 'cpp', null, null, true);
  };
  methodsByFn.get = va => {
    const prefix = va === base ? 'A' : 'B';
    names[0] = prefix + '::X';
    names[1] = prefix + '::Y';
    return { language: 'cpp', sharedOwners: names, isShared: true };
  };
  const before = getWasmCallCount('auto_tree.43');
  const tree = checkTree({ unifiedMetadata: { methodsByFn } });
  assert.equal(tree.functionToFolderId.get(base), 'A/Shared');
  assert.equal(tree.functionToFolderId.get(base + 1n), 'B/Shared');
  assert.equal(getWasmCallCount('auto_tree.43') - before, 1);
});

test('REG-TREE-DENSE-SYMBOLS multi-page name probes reuse the resident native table', () => {
  const keys=BigUint64Array.from({length:65539},(_,i)=>base+BigInt(i));
  const funcs=keys.slice();
  const names=new Array(keys.length);
  keys[65536]=keys[0];
  names[0]='first';
  names[65536]='later';
  names[65538]='tail';
  const renames=new Map([[String(funcs[65537]),'renamed']]);
  const before=getWasmCallCount('auto_tree.25'), result=[];
  autoTree.unified().symbolNames(funcs,keys,names,renames,funcs.length,
    (va,label)=>result.push([va,label]));
  assert.deepEqual(result,[[funcs[0],'first'],[funcs[65537],'renamed'],[funcs[65538],'tail']]);
  assert.equal(getWasmCallCount('auto_tree.25')-before,1);
});

test('REG-TREE-SNAPSHOT-JOIN: retain the first lazy slot across the eager tail and probe in place', () => {
  const ex = getHexEngineExports(), n = 9, m = 5, bytes = 4 * (4 + 3 * n + 2 * m + 16);
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 16, n + m);
    const last = 0xffffffffffffffffn;
    const run = () => ex.hex_auto_tree(ptr, bytes, 25, n, m, 34);
    keys.set([0n, last, 5n, 5n, last, 7n, 7n, 9n, 11n, 5n, 7n, 9n, 11n, last]);
    words.set([2, 1, 6, 5]);
    assert.equal(run(), -1);
    words.set([2, 3, 10, 5]);
    assert.equal(run(), -1);
    words.set([2, 3, 6, 5]);
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 25, n, m, 34), -1);
    assert.equal(run(), 0);
    const hits = 4 + 2 * n, output = hits + 2 * m;
    assert.deepEqual([...words.slice(0, 2)], [2, 1]);
    assert.deepEqual([...words.slice(hits, hits + m)], [3, 6, 8, 0, 2]);
    assert.deepEqual([...words.slice(output, output + 2)], [2, 7]);
    assert.equal(words[output + n - 3], 5);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-OWNER-POOL: validate one subject and pool, excluding own strings per method', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    // A single pool label at handle 7 is also the first method's own label.
    words.set([0, 0, 0, 0, 6, 3, 1 << 8, 0, 11, 3, 0, 0, 10, 0, 1, 0, 0, 0, 7, 0, 0, 0, 10]);
    new Uint16Array(ex.memory.buffer, ptr + 92, 12).set([0, 0, 0, 1, 97, 1, 0, 0, 1, 97, 1, 97]);
    const run = () => ex.hex_auto_tree(ptr, bytes, 41, 2, 11, 0xc000000c);
    words[5] = 2;
    assert.equal(run(), -1);
    words[5] = 3;
    words[14] = 6;
    assert.equal(run(), -1);
    words[14] = 1;
    assert.equal(run(), 0);
    // Both rows know their class and no action, which is never high.
    assert.deepEqual([...words.slice(0, 4)], [0, 2, 0, 7]);
    assert.equal((words[4] >>> 15) & 63, 34);
    assert.equal(words[4] >>> 22, 0);
    assert.equal(words[5] >>> 22, 1);
    assert.equal(words[6], 7);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-OWNER-POOL: share across a page of cards with a reentrant folder provider', () => {
  const functions = Array.from({ length: 1027 }, (_, i) => base + BigInt(i));
  const byFunction = new Map(functions.map(va => [va, { primaryOwner: 'Game::Lynx' }]));
  const stringsByFunc = new Map([[base, ['coin']], [base + 1n, ['verify']], [base + 1026n, ['save']]]);
  let calls = 0;
  const virtualTree = { getFunctionSource() {
    if (++calls % 512 === 0) assert.deepEqual(autoTree.split('Game::Lynx', 2), ['Game', 'Lynx']);
    return 'cxx-rtti';
  } };
  const expected = buildSemanticNames({ functions, stringsByFunc, cxxRtti: { byFunction } });
  const result = buildSemanticNames({ ...wasm, functions, stringsByFunc, cxxRtti: { byFunction }, virtualTree });
  assert.equal(calls, functions.length);
  assert.deepEqual(stats(result), stats(expected));
  for (const va of functions) assert.deepEqual(result.byFunction.get(va), expected.byFunction.get(va));
});

test('REG-TREE-LAZY-BINDINGS: one lookup per symbol retains shared slots, exclusions and live overrides', () => {
  const byFunction = new Map([
    [base, { primaryOwner: ' Game::A ', slotIndex: 2, sharedOwners: ['Game::B', 'Game::A'] }],
    [base + 1n, { primaryOwner: 'Game::B', slotIndex: -1, sharedOwners: [] }],
    [base + 2n, { primaryOwner: 'Game::C', slotIndex: 1, sharedOwners: [] }],
  ]);
  byFunction._forEachPrimaryDetailed = visit => {
    for (const [va, link] of byFunction) visit(va, link.primaryOwner, 0n, link.slotIndex, false, link.sharedOwners);
  };
  const reused = {}, sharedOwners = [];
  const reads = [];
  byFunction.get = va => {
    reads.push(va);
    const raw = Map.prototype.get.call(byFunction, va);
    if (!raw) return undefined;
    sharedOwners.length = 0;
    sharedOwners.push(...raw.sharedOwners);
    return Object.assign(reused, raw, { sharedOwners });
  };
  const data = { cxxRtti: { byFunction }, symbols: [
    { addr: base, name: 'Global::open' }, { addr: base + 1n, name: 'Library::save' },
    { addr: base + 3n, name: 'Library::read' },
  ] };
  const unifiedMetadata = normalizeUnifiedMetadata({ ...wasm, ...data });
  const map = unifiedMetadata.methodsByFn;
  assert.deepEqual(reads, [base, base + 1n, base + 3n]);
  assert.equal(map.size, 4);
  assert.deepEqual(new Map(map), new Map(normalizeUnifiedMetadata(data).methodsByFn));
  reads.length = 0;
  const tree = buildVirtualFolderTree({ ...wasm, unifiedMetadata,
    stringsByFunc: new Map([[base + 2n, ['recv']]]) });
  assert.deepEqual(reads, []);
  assert.equal(tree.functionToFolderId.get(base + 2n), 'Game/C');
  map.set(base + 2n, map.get(base + 1n));
  assert.equal(tree.functionToFolderId.get(base + 2n), 'Game/B');
  assert.equal(map.size, 4);
  assert.equal(map.delete(base), true);
  assert.equal(map.size, 3);
  assert.equal(tree.functionToFolderId.has(base), false);
});

test('REG-TREE-RTTI-PAIR: preserve explicit, inferred and anonymous owners in native bindings', () => {
  const byFunction = new Map([
    [base, { primaryOwner: 'B', isShared: true, slotIndex: 7, sharedOwners: ['B', 'A'] }],
    [base + 1n, { primaryOwner: null, sharedOwners: ['A', 'C'], slotIndex: -1 }],
    [base + 2n, { primaryOwner: null, isShared: true, sharedOwners: ['A'], slotIndex: 3.5 }],
    [base + 3n, { primaryOwner: ' ', sharedOwners: [] }],
    [base + 4n, { primaryOwner: ' D ', sharedOwners: ['D', ' D '], slotIndex: 0 }],
    [base + 5n, { primaryOwner: ' A ', slotIndex: 1 }],
  ]);
  const data = { cxxRtti: { byFunction, classes: [
    { className: 'A', methods: Array.from({ length: 7 }, (_, i) => ({ fnVa: base + BigInt(i), name: 'a' + i })) },
    { className: 'B', methods: [{ fnVa: base, isPrimaryOwner: false, name: 'winner' }] },
  ] } };
  const before = getWasmCallCount('auto_tree.14');
  const actual = normalizeUnifiedMetadata({ ...data, ...wasm });
  assert.deepEqual(actual, normalizeUnifiedMetadata(data));
  assert.equal(actual.methodsByFn.get(base).methodName, 'winner');
  assert.equal(actual.methodsByFn.get(base + 2n).classId, null);
  assert.equal(actual.methodsByFn.get(base + 2n).slotIndex, null);
  assert.equal(actual.methodsByFn.get(base + 5n).methodName, null);
  assert.ok(getWasmCallCount('auto_tree.14') > before);
});

test('REG-TREE-LAZY-METHODS: normalize current backing links once and merge repeated addresses in WASM', () => {
  const byFunction = new Map([
    [base, { primaryOwner: 'A', slotIndex: 3, sharedOwners: ['A'] }],
    [base + 1n, { primaryOwner: 'A', slotIndex: 4, sharedOwners: ['A'] }],
    [base + 2n, { primaryOwner: 'A', slotIndex: 5, sharedOwners: ['A'] }],
  ]);
  byFunction._forEachPrimaryDetailed = visit => {
    for (const [va, link] of byFunction) visit(va, link.primaryOwner, 0n, link.slotIndex, false, link.sharedOwners, va === base + 2n);
  };
  const data = { cxxRtti: { byFunction, classes: [{ className: 'A', methods: [
    { fnVa: base + 1n, slotIndex: 2.25 }, { fnVa: base, name: ' inner ' }, { fnVa: base + 1n, name: 'outer' },
  ] }] } };
  const actual = normalizeUnifiedMetadata({ ...data, ...wasm }).classes[0];
  const expected = normalizeUnifiedMetadata(data).classes[0];
  const owners = [], reused = {};
  byFunction.get = va => {
    const raw = Map.prototype.get.call(byFunction, va);
    owners.splice(0, owners.length, 'A', va === base ? ' B ' : 'A');
    return Object.assign(reused, raw, { sharedOwners: owners });
  };
  const before = getWasmCallCount('auto_tree.13');
  const methods = actual.methods;
  assert.deepEqual(methods, expected.methods);
  assert.deepEqual(methods.map(m => m.slotIndex), [3, 4, 5]);
  assert.deepEqual(methods[0].sharedOwners, ['A', 'B']);
  assert.equal(actual.methods, methods);
  assert.equal(getWasmCallCount('auto_tree.13') - before, 1);
});

test('REG-TREE-ARRAY-SYMBOLS: array-backed symbol rows retain first hits and strict raw address types', () => {
  const symbols = {
    funcs: BigUint64Array.of(base + 1n, 10n, 15n, base, base + 2n),
    addrs: [10, base, base, base + 1n, base + 2n],
    names: ['T::wrong', 'T::first', 'T::second', 'T::next'],
    renames: new Map([[String(base + 2n), 'T::renamed']]),
  };
  symbols.names[-1] = 'T::miss';
  const before = getWasmCallCount('auto_tree.25');
  const actual = normalizeUnifiedMetadata({ ...wasm, symbols });
  assert.deepEqual(actual, normalizeUnifiedMetadata({ symbols }));
  assert.equal(actual.methodsByFn.get(base).methodName, 'first');
  assert.equal(actual.methodsByFn.has(10n), false);
  assert.ok(getWasmCallCount('auto_tree.25') > before);
});

test('REG-TREE-SYMBOL-CURSOR: follow the array reader across unsorted rows, renames and page seams', () => {
  for (const symbols of [
    { funcs: [1n, 2n, 4n], addrs: [4n, 1n, 2n], names: ['T::first', 'T::hidden', 'T::last'] },
    { funcs: [6n, 3n], addrs: [5n, 1n, 3n], names: ['T::first', 'T::middle', 'T::hidden'], renames: new Map([['6', 'T::override']]) },
    { funcs: [200000n, 199999n, 0n, 200001n], addrs: BigUint64Array.from({ length: 200002 }, (_, i) => BigInt(i)),
      names: Object.assign(new Array(200002), { 0: 'T::first', 199999: 'T::left', 200000: 'T::right', 200001: 'T::last' }) },
  ]) {
    symbols.renames ??= new Map();
    assert.deepEqual(normalizeUnifiedMetadata({ ...wasm, symbols }), normalizeUnifiedMetadata({ symbols }));
  }
  const symbols = { funcs: [0n, 1n << 64n], addrs: [0n, 1n << 64n], names: ['A::first', 'A::wide'], renames: new Map() };
  assert.equal(normalizeUnifiedMetadata({ symbols }).methodsByFn.size, 2);
  assert.throws(() => normalizeUnifiedMetadata({ ...wasm, symbols }), { code: 'AUTO_WASM_REQUIRED', domain: 'auto_tree.25' });
});

// PR #10191, PRRT_kwDOTzQT387JEY1y. The cursor compares two strings
// lexically, but a mixed pair numerically. Equality always uses raw keys.
function checkSymbolCursor(funcs, addrs, names, expected) {
  const symbols = { funcs, addrs, names, renames: new Map() };
  const manual = normalizeUnifiedMetadata({ symbols });
  assert.deepEqual([...manual.methodsByFn].map(([va, m]) => [va, m.methodName]), expected);
  const before = getWasmCallCount('auto_tree.25');
  assert.deepEqual(normalizeUnifiedMetadata({ ...wasm, symbols }), manual);
  assert.ok(getWasmCallCount('auto_tree.25') > before);
}

test('REG-TREE-STRING-CURSOR: advance past "10" to reach "2" in lexical order', () => {
  checkSymbolCursor(['2'], ['10', '2'], ['T::first', 'T::second'], [[2n, 'second']]);
});

test('REG-TREE-STRING-CURSOR: rewind past "2" to reach "10" in lexical order', () => {
  checkSymbolCursor(['30', '10'], ['10', '2', '30'], ['T::first', 'T::second', 'T::third'],
    [[30n, 'third'], [10n, 'first']]);
});

test('REG-TREE-STRING-CURSOR: mixed numeric comparisons stop at the first numerically equal raw key', () => {
  const names = ['T::first', 'T::second'];
  checkSymbolCursor(['10'], [2n, '10'], names, [[10n, 'second']]);
  checkSymbolCursor([10], ['2', 10], names, [[10n, 'second']]);
  checkSymbolCursor([2n], ['10', 2n], names, []);
  checkSymbolCursor(['2'], [2, '2'], names, []);
  checkSymbolCursor([2], ['2', 2], names, []);
});

test('REG-TREE-STRING-CURSOR: equal-valued spellings on opposite sides of a page stay distinct', () => {
  const addrs = new Array(199999).fill('0');
  addrs.push('02', '2', '3');
  const names = Object.assign(new Array(addrs.length), { 199999: 'T::padded', 200000: 'T::plain', 200001: 'T::next' });
  checkSymbolCursor(['3', '2'], addrs, names, [[3n, 'next'], [2n, 'plain']]);
});

test('REG-TREE-OWNER-SUBJECT: classify once per owner, keeping literal, generic and rule precedence', () => {
  const owners = ['App::CoinShop::Manager', 'Game::Actor9<T>', 'X::2_cat', 'A::猫', 'World::Game', 'X::A\0B'];
  const byFunction = new Map(Array.from({length: 1028}, (_, i) =>
    [base + BigInt(i), {primaryOwner: owners[i % owners.length]}]));
  const before = getWasmCallCount('auto_tree.23'), transform = getWasmCallCount('auto_tree.1');
  const result = checkNames({ cxxRtti: { byFunction } });
  assert.equal(getWasmCallCount('auto_tree.23') - before, 1);
  assert.equal(getWasmCallCount('auto_tree.1'), transform);
  assert.equal(result.byFunction.get(base).naming.nameEn, 'methodOfCoinShop_Manager');
  assert.equal(result.byFunction.get(base + 2n).naming.nameEn, 'methodOfObj2Cat');
  assert.equal(result.byFunction.get(base + 5n).naming.labelJa, 'X::A\0B のメソッド（処理は未確定）');
});

test('REG-TREE-OWNER-SUBJECT: bound input, dictionary and expanded literals before decoding', () => {
  const ex = getHexEngineExports(), bytes = 4096, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const header = new Uint32Array(ex.memory.buffer, ptr, 6);
    const text = new Uint16Array(ex.memory.buffer, ptr + 24, 11);
    function packet() {
      header.set([1, 0, 0, 1, 0, 0]);
      text.set([0, 0, 0, 0, 1, 0, 0, 1, 120, 120, 50]);
    }
    packet();
    assert.equal(ex.hex_auto_tree(ptr, 48, 23, 2, 9, 11), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 23, 2, 9, 10), -1);
    packet();
    text[7] = 2;
    assert.equal(ex.hex_auto_tree(ptr, bytes, 23, 2, 9, 11), -1);
    packet();
    assert.equal(ex.hex_auto_tree(ptr, bytes, 23, 2, 9, 11), 0);
    assert.deepEqual([...header], [1, 0, 0, 0, 1, 4]);
    assert.equal(String.fromCharCode(...text.subarray(0, 5)), '2Obj2');
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-META-SPARSE: omit unrelated xrefs but retain slots, lists and write tags', () => {
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(64);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, 16);
    words.set([0, 1, 2 << 4, 0, 4, 0, 0, 1, 0, 1]);
    assert.equal(ex.hex_auto_tree(ptr, 36, 42, 4, 2, 1), -1);
    assert.equal(ex.hex_auto_tree(ptr, 40, 42, 4, 2, 1), 0);
    assert.deepEqual([...words.slice(0, 4)], [3, 1 | (2 << 26), 2 | (1 << 28), 3 | (1 << 20) | (1 << 17)]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-META-SPARSE: snapshot reused slots and owner previews before the next lookup', () => {
  const byFunction = new Map([[base, { slotIndex: 3, isShared: true, sharedOwners: ['A', 'B'] }],
    [base + 1n, { primaryOwner: 'Game::Wolf', slotIndex: 5, sharedOwners: [] }]]);
  const data = { cxxRtti: { byFunction } };
  const expected = buildSemanticNames({ ...wasm, ...data });
  const reused = {}, owners = [];
  let reads = 0;
  byFunction.get = va => {
    ++reads;
    const ref = Map.prototype.get.call(byFunction, va);
    owners.length = 0;
    owners.push(...ref.sharedOwners);
    return Object.assign(reused, ref, { sharedOwners: owners, isShared: ref.isShared });
  };
  const result = buildSemanticNames({ ...wasm, ...data });
  assert.equal(reads, 2);
  assert.equal(result.byFunction.get(base).slotIndex, 3);
  assert.equal(result.byFunction.get(base + 1n).slotIndex, 5);
  assert.deepEqual([...result.byFunction], [...expected.byFunction]);
});

test('REG-TREE-META-SPARSE: preserve accepted labels and row boundaries across evidence windows', () => {
  const rows = new Map([[base, ['shop']], [base + 1n, [...Array(65535).fill(' a '), 'a', 'b', ' c ']],
    [base + 2n, []]]);
  assert.deepEqual([...autoTree.evidenceLists(rows)], [[base, ['shop']], [base + 1n, ['a', 'b', 'c']], [base + 2n, []]]);
  assert.deepEqual([...autoTree.evidenceLists(rows, false, true)], [[base, ['shop']], [base + 1n, ['a', 'b', 'c']]]);
});

test('REG-TREE-BACKING-COLUMNS: retain independent slot, owner, sharing and vtable flags with an odd column length', () => {
  const ex = getHexEngineExports(), n = 7, bytes = 8 + 12 * n;
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    data.set([4, 0]);
    new Float64Array(ex.memory.buffer, ptr + 8, n).set([0, 1, 2.5, -1, NaN, Infinity, 2 ** 53]);
    data.set([9, 3, 32, 13, 0, 9, 25], 2 + 2 * n);
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 14, n, 0, 2), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 14, 0xffffffff, 0, 2), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 14, n, 0, 3), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 14, n, 0, 2), 0);
    assert.deepEqual([...data.slice(0, n + 1)], [10, 12, 31, 21, 7, 17, 5, 12]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-BACKING-COLUMNS: preserve counts and shared references across backing pages', () => {
  const links = new Map(Array.from({ length: 8193 }, (_, i) =>
    [base + BigInt(i), { primaryOwner: 'A', slotIndex: i, sharedOwners: [] }]));
  links.get(base + 8191n).slotIndex = 0.25;
  links.get(base + 8192n).sharedOwners = ['B', 'A'];
  links._forEachPrimaryDetailed = visit => {
    for (const [va, link] of links) visit(va, link.primaryOwner, 0n, link.slotIndex, false, link.sharedOwners, false);
  };
  const input = { cxxRtti: { byFunction: links } };
  const actual = normalizeUnifiedMetadata({ ...input, ...wasm });
  assert.equal(actual.methodsByFn.size, 8193);
  assert.equal(actual.methodsByFn._hasCompleteOwnerAndSlot(base + 8190n), true);
  assert.equal(actual.methodsByFn._hasCompleteOwnerAndSlot(base + 8191n), false);
  assert.equal(actual.methodsByFn._hasCompleteOwnerAndSlot(base + 8192n), false);
  const refs = actual.methodsByFn._readAuto([base, base + 8191n, base + 8192n], autoTree.unified().references);
  assert.deepEqual(refs.map(x => [x.slotIndex, x.isShared, x.sharedOwners]),
    [[0, false, []], [null, false, []], [8192, true, ['A', 'B']]]);
});

test('REG-TREE-BACKING-COLUMNS: callback flags retain u32 conversion before packing', () => {
  const rec = { _lazyCxxClsList: [] };
  const links = { _forEachPrimaryDetailed(visit) {
    visit(base, 'A', 0n, 8, 2, [], 2);
    visit(base + 1n, 'A', 0n, 9, 0.25, [], 0x100000000);
  } };
  const result = autoTree.unified().backing(links, () => rec);
  assert.deepEqual(result, { total: 2, incomplete: new Set([base]) });
  assert.deepEqual(rec._lazyExtraCxx, [{ fnVa: base, slotIndex: 8, isShared: 2, sharedOwners: [] }]);
});

test('REG-TREE-QUEUE-COLUMNS: aggregate every direct source before partitioning lazy rows', () => {
  const ex = getHexEngineExports(), n = 10, bytes = 4 * (10 + 3 * n + 16);
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 40, n);
    const last = 0xffffffffffffffffn;
    const run = () => ex.hex_auto_tree(ptr, bytes, 25, n, 0, 37);
    // RMW, strings, APIs, hints, xrefs, callers, lazy, function tail.
    keys.set([last, 0n, last, last, 0n, base, last, 9n, base, 7n]);
    words.set([0, 7, 9, 5, 2, 1, 1, 1, 1, 1]);
    words[4] = 0xffffffff;
    assert.equal(run(), -1);
    words[4] = 2;
    assert.equal(run(), -1);
    words[3] = 7;
    words[1] = 6;
    assert.equal(run(), -1);
    words[1] = 7;
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 25, n, 0, 37), -1);
    assert.equal(run(), 0);
    assert.deepEqual([...words.slice(0, 2)], [4, 1]);
    const out = 10 + 2 * n;
    assert.deepEqual([...words.slice(out, out + 4)], [43 << 20, (5 << 20) | 1, (16 << 20) | 5, 9]);
    assert.equal(words[out + n - 2], 7);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-COLUMNS: keep a duplicate function tail in bounded native snapshots', () => {
  const length = 131071, lazy = Array.from({ length }, (_, i) => base + BigInt(i));
  const functions = new BigUint64Array(length + 1);
  functions.set(lazy);
  const virtualTree = { nodes: new Map([['Unclassified', { id: 'Unclassified', source: 'unclassified', functionAddrs: lazy }]]) };
  const before = getWasmCallCount('auto_tree.25');
  const result = buildSemanticNames({ ...wasm, virtualTree, functions, maxFunctions: length + 1 });
  assert.deepEqual(result.byFunction._unclassifiedAddrs, lazy);
  assert.equal(result.byFunction.size, length + 1);
  assert.equal(result.byFunction.has(0n), true);
  assert.equal(getWasmCallCount('auto_tree.25') - before, 4);
});

test('REG-TREE-RMW: native VA groups keep first order, counts and clamp across sources and pages', () => {
  const last = 0xffffffffffffffffn;
  const rmw = Array(131072).fill({ fnVa: last });
  rmw[1] = { storeOff: 4 };
  rmw[2] = { fnVa: 0n, clamped: true };
  let calls = 0;
  const late = { addr: last, get clamped() {
    ++calls;
    assert.deepEqual(autoTree.split('A::B', 4), ['A', 'B']);
    return true;
  } };
  const before = getWasmCallCount('auto_tree.50');
  const result = checkNames({ rmw, functions: [{ start: base, size: 12n }], textVa: base,
    x86Rmw: { hits: [{ arithOff: 40 }, late, { funcVa: 0n }, { fnVa: last }, { addr: base }] } });
  assert.equal(calls, 2);
  assert.deepEqual([...result.byFunction.keys()], [last, base, 0n]);
  const reasons = va => result.byFunction.get(va).naming.reasons.join();
  assert.match(reasons(last), /RMW 131072 件・クランプあり/);
  assert.match(reasons(0n), /RMW 2 件・クランプあり/);
  assert.match(reasons(base), /RMW 2 件）/);
  assert.equal(getWasmCallCount('auto_tree.50') - before, 2);
});

test('REG-TREE-RMW: reject malformed columns and return only first rows with their totals', () => {
  const ex = getHexEngineExports(), n = 5, slots = 16, offset = 4 + n * 3 + slots;
  const bytes = 4 * (offset + n + 2), ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const clamp = new Uint8Array(ex.memory.buffer, ptr + 4 * (offset + n), n);
    const run = (size = bytes, rows = n, capacity = slots, prior = 1) =>
      ex.hex_auto_tree(ptr, size, 50, rows, capacity, prior);
    new BigUint64Array(ex.memory.buffer, ptr + 16, n).set([base, 0n, base, 1n, base]);
    data.set([8, 2, 8, 0, 8], offset);
    clamp.set([0, 2, 0, 0, 1]);
    assert.equal(run(bytes - 4), -1);
    assert.equal(run(bytes, 0xffffffff), -1);
    assert.equal(run(bytes, n, 0xffffffff), -1);
    assert.equal(run(bytes, n, slots, 2), -1);
    clamp[0] = 4;
    assert.equal(run(), -1);
    clamp[0] = 0;
    assert.equal(run(), 0);
    assert.equal(data[0], 3);
    assert.deepEqual([...data.slice(4, 10)], [0x80000000, 11, 0x80000001, 3, 3, 1]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-ROLE-MASKS: overlapping raw rules preserve order, high bits and misses across windows', async () => {
  const { encodeLexicon, scanLexicon, selectorMaskBatch } = await import('../js/analysis/auto-rank-text.js');
  const dictionary = encodeLexicon([[7, 31, /Coin|CoinShop/], [7, 0, /shop/i], [7, 31, /Shop$/], [7, 4, /^coin$/]]);
  const samples = ['CoinShop', 'shop', 'coin', 'COIN', 'Coin', '', 'x\0Shop'];
  const hits = scanLexicon(dictionary, samples, 18);
  assert.deepEqual(hits.filter(x => !x.index).map(x => [x.id, x.term]), [[31, 'Coin'], [0, 'Shop'], [31, 'Shop']]);
  const expected = new Uint32Array(samples.length);
  for (const hit of hits) expected[hit.index] |= 1 << hit.id;
  assert.deepEqual([...expected], [0x80000001, 1, 16, 0, 0x80000000, 0, 0x80000001]);
  const texts = Array.from({ length: 8193 }, (_, i) => samples[i % samples.length]);
  const before = getWasmCallCount('auto_rank_text');
  assert.deepEqual(selectorMaskBatch(dictionary, texts, true), Uint32Array.from(texts, (_, i) => expected[i % samples.length]));
  assert.equal(getWasmCallCount('auto_rank_text') - before, 2);
  const invalid = encodeLexicon([[7, 32, /other/]]);
  assert.equal(scanLexicon(invalid, ['other'], 18)[0].id, 32);
  for (const bad of [invalid, dictionary.subarray(0, 3), encodeLexicon([[8, 0, /coin/]])])
    assert.throws(() => selectorMaskBatch(bad, ['coin'], true), { code: 'AUTO_WASM_REQUIRED' });
  assert.throws(() => selectorMaskBatch(dictionary, ['x'.repeat(65536)], true), { code: 'AUTO_WASM_REQUIRED' });
});

test('REG-TREE-ROLE-MASKS: virtual folder roles consume native masks without a sparse-hit round trip', () => {
  const functions = [base, base + 4n, base + 8n];
  const stringsByFunc = new Map([[base, ['Audio Mixer', 'UIView']], [base + 4n, ['coin']], [base + 8n, ['unknown']]]);
  const before = getWasmCallCount('auto_tree.23');
  const tree = checkTree({ functions, stringsByFunc });
  assert.equal(tree.functionToFolderId.get(base + 4n), 'Roles/Game');
  assert.equal(getWasmCallCount('auto_tree.23'), before);
});

test('REG-TREE-FOLDER-COLUMNS: keep aliases, anchors and helper votes in one native packet', () => {
  const ex = getHexEngineExports(), n = 4, m = 5, folders = 4;
  const targets = 4 + 2 * n, results = targets + 2 * m, table = results + m + (m & 1);
  const labels = table + 3 * folders, words = labels + n + 16;
  const ptr = ex.hex_engine_scratch_alloc(4 * words);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, words);
    const addresses = new BigUint64Array(ex.memory.buffer, ptr + 16, n + m);
    const join = () => ex.hex_auto_tree(ptr, 4 * words, 25, n, m, 38);
    const project = mode => ex.hex_auto_tree(ptr + 4 * table, 4 * (3 * folders + n), 29, folders, n, mode);
    const locality = op => ex.hex_auto_tree(ptr + 4 * targets, 4 * (table - targets + 2 * folders), op, m, folders, 0xffffffff);
    const descriptors = [0, 6, 0, 0, 0x102, 0, 1, 0x101, 2, 1, 0x503, 2];
    data.set([folders, 0, 0, 0xffffffff]);
    addresses.set([0n, 6n, 0n, 4n, 0n, 2n, 4n, 6n, 8n]);
    data.set(descriptors, table);
    data[table + 11] = 3;
    assert.equal(project(1), -1);
    data.set(descriptors, table);
    assert.equal(project(2), 0);
    assert.deepEqual([...data.slice(labels, labels + n)], [2, 2, 1, 1]);
    data.set(descriptors, table);
    assert.equal(project(1), 0);
    assert.deepEqual([...data.slice(labels, labels + n)], [2, 2, 3, 3]);
    data[0] = 0xffffffff;
    assert.equal(join(), -1);
    data[0] = folders;
    assert.equal(join(), 0);
    assert.deepEqual([...addresses.slice(n)], [0n, 2n, 4n, 6n, 8n]);
    assert.deepEqual([...data.slice(results, results + m)], [2, 0, 3, 2, 0]);
    data[results] = folders;
    assert.equal(locality(30), -1);
    data[results] = 2;
    assert.equal(locality(30), 0);
    assert.equal(locality(31), 0);
    assert.deepEqual([...data.slice(results, results + m)], [2, (1 << 30) | 2, 3, 2, 0]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-FOLDER-COLUMNS: one native gap spans a former anchor page seam', () => {
  const functions = Array.from({ length: 65550 }, (_, i) => base + BigInt(i * 4));
  const owners = new Map([[functions[65385], { primaryOwner: 'Game::Store' }],
    [functions[65450], { primaryOwner: 'Game::Store' }], [functions[65516], { primaryOwner: 'Game::Other' }]]);
  const before = getWasmCallCount('auto_tree.31');
  const tree = checkTree({ functions, cxxRtti: { byFunction: owners } });
  assert.equal(tree.functionToFolderId.get(functions[65410]), 'Game/Store');
  assert.equal(tree.functionToFolderId.get(functions[65451]), 'Unclassified');
  assert.equal(getWasmCallCount('auto_tree.31') - before, 1);
});

test('REG-TREE-OWNER-COLUMNS: retain first aliases and sparse metadata before folding CSR edges', () => {
  const ex = getHexEngineExports(), n = 5, m = 3, words = 4 + 3 * (n + m) + 16;
  const ptr = ex.hex_engine_scratch_alloc(4 * words);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, words);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 16, n + m);
    const last = 0xffffffffffffffffn;
    data.set([0, 0, 0, 0xffffffff]);
    keys.set([last, 0n, 1n, 0n, last, 0n, last, 9n]);
    data.set([17, 42, 33], words - m);
    assert.equal(ex.hex_auto_tree(ptr, 4 * (words - 1), 25, n, m, 39), -1);
    assert.equal(ex.hex_auto_tree(ptr, 4 * words, 25, n, 0xffffffff, 39), -1);
    assert.equal(ex.hex_auto_tree(ptr, 4 * words, 25, n, m, 39), 0);
    assert.deepEqual([...data.slice(0, 2 * n)], [0, 1, 2, 1, 0, 42, 17, 0, 0, 0]);
    data.set([4, 3, 1, 2], 3 * n + 2);
    assert.equal(ex.hex_auto_tree(ptr, 12 * (n + 2), 48, n, 2, 0), 0);
    assert.deepEqual([...data.slice(2 * n, data[0])], [17, 42, 33, 17]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-PREFIX: resume eager and lazy membership from a compact prefix and retain mixed high words', () => {
  const ex = getHexEngineExports(), n = 6, words = 12 + 3 * n + 16, offset = words - 16;
  const ptr = ex.hex_engine_scratch_alloc(4 * words);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, words);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 48, n);
    const run = () => ex.hex_auto_tree(ptr, 4 * words, 25, n, 0, 40);
    data.set([0, 2, 4, 6, 1, 1, 0, 0, 0, 0, 0, 0]);
    keys.set([base, base, base + 3n, base, base + 2n, base + 3n]);
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(0, 4)], [2, 1, 1, 0xf1000000]);
    assert.deepEqual([...data.slice(offset, offset + 3)], [0, 2, 3]);
    assert.deepEqual([...data.slice(offset - n, offset - n + 2)], [3 << 20, 4]);
    data.set([3, 3, 3, 5, 0, 0, 0, 0, 0, 0, 1, 0xf1000000]);
    data.copyWithin(12, offset, offset + 3);
    keys.set([base + 3n, 3n, base + 2n], 3);
    data[0] = 0xffffffff;
    assert.equal(run(), -1);
    data[0] = 3;
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(0, 3)], [1, 0, 0]);
    assert.equal(data[offset - n], 4);
    data.set([3, 3, 3, 5, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 2]);
    assert.equal(run(), -1, 'an encoded prior column has distinct addresses');
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-PREFIX: multi-page function callbacks retain ordering and stop at the native budget', () => {
  const rows = Array(65535).fill(base);
  rows.push(base + 2n, 0n, 0xffffffffffffffffn);
  const lazy = [base + 2n, base + 3n], calls = [];
  const funcs = { functionList() { calls.push('list'); return rows; } };
  const nodes = new Map([['Unclassified', { id: 'Unclassified', source: 'unclassified', functionAddrs: lazy }]]);
  const names = buildSemanticNames({ ...wasm, functions: funcs, virtualTree: { nodes }, maxFunctions: 4,
    stringsByFunc: new Map([[base, ['coin']]]), apisByFunc: new Map([[base, ['verify']]]) });
  assert.deepEqual(calls, ['list']);
  assert.deepEqual(names.byFunction._unclassifiedAddrs, lazy);
  assert.equal(names.byFunction.has(0n), true);
  assert.equal(names.byFunction.has(0xffffffffffffffffn), false);
  assert.deepEqual(names.byFunction.get(base).evidence.apiCalls, ['verify']);
});

test('REG-TREE-CARD-SPANS: sparse rows retain owner bit 31, mixed hints and independent counts without text', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const run = () => ex.hex_auto_tree(ptr, bytes, 41, 2, 9, 0xe0000000);
    // One plain owner, then the same owner with a single crypto hint.
    words.set([0, 0, 0, 0, 3, 0, 8, 1 << 24, 0, 0x80000000, 0, 0, 0, 0, 3, 1, 17]);
    words[6] = 2;
    assert.equal(run(), -1, 'the list must have a prefix after the dictionary size');
    words[6] = 10;
    assert.equal(run(), -1, 'out-of-range list');
    words[6] = 8;
    words[15] = 2;
    assert.equal(run(), -1, 'truncated list');
    words[15] = 1 << 8;
    words[16] = 3;
    assert.equal(run(), -1, 'string evidence requires label text');
    words[16] = 17;
    words[15] = 1;
    words[7] = 2 << 24;
    assert.equal(run(), -1, 'reserved flags');
    words[7] = 1 << 24;
    assert.equal(run(), 0);
    assert.deepEqual([...words.slice(0, 7)], [0, 1, 1, 7, 0x101006, 0x4101038, 17]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-CARD-SPANS: mixed labels and text-free pages preserve order, card and naming identities', () => {
  const keys = Array.from({ length: 2051 }, (_, i) => base + BigInt(i));
  const byFunction = new Map(keys.map((va, i) => [va, { primaryOwner: i < 2 ? 'Game::Actor' : 'World::Cat', slotIndex: i }]));
  const result = checkNames({ cxxRtti: { byFunction }, stringsByFunc: new Map([[base, ['coin', 'save']]]),
    apisByFunc: new Map([[base + 1n, ['verify']]]) }).byFunction;
  assert.deepEqual([...result.keys()], keys);
  assert.equal([...result.values()][1024], result.get(keys[1024]));
  assert.notEqual(result.get(keys[1024]), result.get(keys[2048]));
  assert.equal(result.get(keys[1024]).naming, result.get(keys[2048]).naming);
  assert.equal(result.get(keys[1024]).evidence, result.get(keys[2048]).evidence);
  assert.notEqual(result.get(keys[0]).evidence, result.get(keys[1]).evidence);
});

test('REG-TREE-CARD-SPANS: repeated labels distinguish list boundaries, supplied subjects and hash collisions', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const infer = 0xffffffff;
    const rows = [[1, 0, infer], [1, 0, infer], [0, 1, infer], [0, 1, 8],
      [0, 1, 16], [0, 1, infer], [1, 0, infer], [1, 0, infer]];
    const words = new Uint32Array(ex.memory.buffer, ptr, 6 * rows.length);
    for (const [i, [strings, apis, subject]] of rows.entries())
      words.set([strings, apis, 0, subject, 0, 0], i * 6);
    // Purpose /^a $/ sees the trailing separator only for strings.
    // Subject /a/ sees both. The last label shares the low byte of 'a'.
    const rules = [0, 0, 0, 4, 94, 97, 32, 36, 1, 0, 0, 1, 97];
    const text = new Uint16Array(ex.memory.buffer, ptr + words.byteLength, rules.length + 2 * rows.length);
    text.set(rules);
    for (let i = 0; i < rows.length; ++i)
      text.set([1, i === rows.length - 1 ? 0x161 : 97], rules.length + 2 * i);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 33, rows.length, rules.length, text.length), 0);
    assert.deepEqual(rows.map((_, i) => [...words.slice(6 * i + 3, 6 * i + 6)]), [
      [1, 1, 0], [1, 1, 0], [1, 0, 0], [8, 0, 0], [16, 0, 0], [1, 0, 0], [1, 1, 0], [0, 0, 0],
    ]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-MASK-SPANS: direct and sibling labels vary independently within a page', () => {
  const ex = getHexEngineExports(), bytes = 4194304, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const infer = 0xffffffff;
    // The high byte differs in the two collision controls.
    const rows = [
      [1, infer, 'a', 'b', [1, 1, 2]],
      [1, infer, 'a', '\u0162', [1, 1, 0]],
      [1, infer, '\u0161', '\u0162', [0, 0, 0]],
      [0, 8, 'a', 'b', [8, 4, 2]],
      [0, infer, 'a', 'b', [1, 4, 2]],
      [0, infer, 'a', 'a', [1, 4, 0]],
    ];
    const words = new Uint32Array(ex.memory.buffer, ptr, 6 * rows.length);
    const rules = ['^a $', '^b$', '^ a$', 'a'].flatMap((s, i) =>
      [i === 3 ? 1 : 0, i === 3 ? 0 : i, 0, s.length, ...Array.from(s, c => c.charCodeAt(0))]);
    const text = new Uint16Array(ex.memory.buffer, ptr + words.byteLength, rules.length + 4 * rows.length);
    text.set(rules);
    const run = units => {
      for (const [i, [strings, subject, own, sibling]] of rows.entries()) {
        words.set([strings, 1 - strings, 1, subject, 0, 0], i * 6);
        text.set([1, own.charCodeAt(0), 1, sibling.charCodeAt(0)], rules.length + 4 * i);
      }
      return ex.hex_auto_tree(ptr, bytes, 33, rows.length, rules.length, units);
    };
    assert.equal(run(text.length - 1), -1, 'a direct hit must still validate the sibling span');
    assert.equal(run(text.length), 0);
    for (const [i, row] of rows.entries()) assert.deepEqual([...words.slice(i * 6 + 3, i * 6 + 6)], row[4]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-METADATA: project the first metadata row onto each eager card without reordering priorities', () => {
  const ex = getHexEngineExports(), n = 10, m = 4, head = 12;
  const out = head + 2 * (n + m), words = out + n + 16, bytes = 4 * words;
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, words);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 4 * head, n + m);
    const run = () => ex.hex_auto_tree(ptr, bytes, 25, n, m, 41);
    const a = base + 1n, b = base + 2n, lazy = base + 3n, last = base + 4n;
    // RMW, strings, APIs, two eager, three lazy and two tail entries.
    data.set([0, 5, 8, 5, 1, 1, 0, 1, 0, 0, 0, 0]);
    keys.set([a, a, b, a, base, lazy, base, a, last, 0n, last, a, lazy, a]);
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 25, n, m, 41), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 25, n, 0xffffffff, 41), -1);
    data[0] = 1;
    assert.equal(run(), -1, 'only the first snapshot can join metadata');
    data[0] = 0;
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(0, 4)], [4, 1, 1, 0xf1000000]);
    assert.deepEqual([...data.slice(head, head + 4)], [2, 0, 0, 1]);
    assert.deepEqual([...data.slice(out, out + 4)], [9 << 20, (2 << 20) | 2, 4, 8]);
    assert.equal(data[out + n - 3], 5);
    assert.deepEqual([...data.slice(out + n, out + n + 5)], [1, 2, 0, 4, 3]);
    assert.equal(data[4], 1);
    data.set([0, 5, 8, 5, 1, 1, 0, 1, 0, 0, 1, 0xf1000000]);
    data.set([1, 1, 2, 1, 0, 3, 0, 1, 4, 9, 4, 1, 3, 9], head);
    assert.equal(run(), -1, 'a compact prior prefix is invalid on the first join');
    data[10] = 2;
    assert.equal(run(), 0);
    assert.equal(data[4], 0, 'a metadata key beyond the budget was not admitted');
    assert.deepEqual([...data.slice(head, head + 4)], [2, 0, 0, 1]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-METADATA: a reused unified key keeps its priority but its final reference wins', () => {
  const ex = getHexEngineExports(), n = 9, words = 4 + 3 * n + 16;
  const ptr = ex.hex_engine_scratch_alloc(4 * words);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, words);
    const keys = new BigUint64Array(ex.memory.buffer, ptr + 16, n);
    const run = () => ex.hex_auto_tree(ptr, 4 * words, 25, n, 0, 42);
    const last = 0xffffffffffffffffn;
    keys.set([base, last, 0n, base, base, 0n, 7n, 7n, 1n]);
    data.set([0, 2, 7, 0xffffffff]);
    assert.equal(ex.hex_auto_tree(ptr, 4 * words - 4, 25, n, 0, 42), -1);
    data[3] = 4;
    assert.equal(run(), -1);
    data[3] = 0xffffffff;
    data[2] = 10;
    assert.equal(run(), -1);
    data[2] = 7;
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(0, 2)], [5, 3]);
    assert.deepEqual([...data.slice(4, 9)], [3, 0, 4, 5, 0]);
    assert.deepEqual([...data.slice(4 + n, 7 + n)], [0, 1, 4]);
    assert.deepEqual([...data.slice(4 + 2 * n, 9 + 2 * n)], [0, 1, 2, 6, 8]);
    data.set([0, 2, 7, 0, 4, 5, 0, 4, 4, 0, 7, 7, 1]);
    assert.equal(ex.hex_auto_tree(ptr, 4 * words, 25, 0xffffffff, 0, 42), -1);
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(4, 9)], [3, 0, 4, 5, 0]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-QUEUE-METADATA: duplicate lazy methods keep first order, current slots and live folder overrides', () => {
  const a = base, b = base + 1n, c = base + 2n;
  const methodsByFn = new Map([[a, { language: 'cpp', className: 'A' }], [b, { language: 'cpp', className: 'B' }]]);
  const unifiedMetadata = { methodsByFn };
  const virtualTree = buildVirtualFolderTree({ ...wasm, unifiedMetadata });
  const input = { ...wasm, unifiedMetadata, virtualTree, functions: [c],
    xrefLinks: { byFunction: new Map([[a, { tags: ['irrelevant'] }]]) } };
  let owner = 'A';
  methodsByFn._forEachAuto = visit => {
    visit(b, 'cpp', 'B', null, false, 1, []);
    visit(a, 'cpp', 'A', null, false, 2, []);
    visit(b, 'cpp', owner, null, false, 3, []);
  };
  const first = buildSemanticNames(input).byFunction;
  assert.deepEqual([...first.keys()], [b, a, c]);
  assert.equal(first.get(b).folderPath, 'A');
  assert.equal(first.get(b).slotIndex, 3);
  owner = 'B';
  virtualTree.functionToFolderId.set(a, 'B');
  const second = buildSemanticNames(input).byFunction;
  assert.equal(second.get(b).folderPath, 'B');
  assert.equal(second.get(a).folderPath, 'B');
  assert.equal(second.get(a).slotIndex, 2);
  assert.equal(second.get(c).slotIndex, null);

  const calls = [];
  virtualTree.functionToFolderId._readAuto = function (keys, normalize, unified, snapshot) {
    calls.push(arguments.length);
    assert.deepEqual([...snapshot.keys()], [b, a]);
    assert.equal(snapshot.get(b).slotIndex, 3);
    assert.deepEqual(autoTree.split('Game::B', 2), ['Game', 'B']);
    keys.reverse();
    return keys.map(() => 'A');
  };
  const third = buildSemanticNames(input).byFunction;
  assert.deepEqual(calls, [4]);
  assert.deepEqual([...third.keys()], [c, a, b]);
  assert.equal(third.get(c).slotIndex, null);
  assert.equal(third.get(b).slotIndex, 3);
});

test('REG-TREE-QUEUE-METADATA: a host address outside u64 cannot supply a wrapped alias with metadata', () => {
  const extra = 1n << 64n;
  const byFunction = new Map([[extra, { primaryOwner: 'Other', slotIndex: 9 }]]);
  const data = { ...wasm, cxxRtti: { byFunction }, apisByFunc: new Map([[0n, ['verify']]]) };
  const result = buildSemanticNames(data).byFunction;
  assert.deepEqual([...result.keys()], [0n]);
  assert.equal(result.get(0n).slotIndex, null);
});

test('REG-TREE-QUEUE-METADATA: repeated callbacks beyond a snapshot preserve the last slot and first order', () => {
  const methodsByFn = new Map([[base, {}], [base + 1n, {}]]);
  const a = { className: 'A', slotIndex: 1 }, b = { className: 'B', slotIndex: 2 };
  methodsByFn.set(base, a);
  methodsByFn.set(base + 1n, b);
  methodsByFn._forEachAuto = visit => {
    visit(base + 1n);
    for (let i = 0; i < 458752; ++i) visit(base);
    methodsByFn.set(base + 1n, { className: 'B', slotIndex: 9 });
    visit(base + 1n);
  };
  const names = buildSemanticNames({ ...wasm, unifiedMetadata: { methodsByFn } }).byFunction;
  assert.deepEqual([...names.keys()], [base + 1n, base]);
  assert.equal(names.get(base + 1n).slotIndex, 9);
});

test('REG-TREE-QUEUE-METADATA: sibling pools reuse the keyed index without allocating queue probes', () => {
  const n = 17, byFunction = new Map(Array.from({ length: n }, (_, i) =>
    [base + BigInt(i), { primaryOwner: 'Game::Wolf', slotIndex: i }]));
  const data = { ...wasm, cxxRtti: { byFunction }, apisByFunc: new Map([[base, ['verify']]]) };
  const stringsByFunc = new Map([[base, ['coin']], [base + 1n, ['save']]]);
  // Only the initial address column and the optional metadata probes
  // have n entries. The queue has further API and string keys.
  const Column = globalThis.BigUint64Array;
  let copies = 0;
  try {
    globalThis.BigUint64Array = class extends Column {
      constructor(...args) {
        super(...args);
        if (args[0] === n) ++copies;
      }
    };
    const pooled = buildSemanticNames({ ...data, stringsByFunc }).byFunction;
    assert.deepEqual(pooled.get(base).evidence.siblingStrings, ['save']);
    assert.equal(pooled.get(base + 1n).slotIndex, 1);
    assert.equal(copies, 1);
    copies = 0;
    const callgraph = new Map([[base, [base + 1n]]]);
    const viaGraph = buildSemanticNames({ ...data, callgraph }).byFunction;
    assert.deepEqual(viaGraph.get(base + 1n).evidence.callerOwners, ['Game::Wolf']);
    assert.equal(copies, 1, 'the host graph also provides a reusable index');
    copies = 0;
    assert.equal(buildSemanticNames(data).byFunction.get(base + 1n).slotIndex, 1);
    assert.equal(copies, 2, 'the unindexed queue receives a native probe column');
  } finally { globalThis.BigUint64Array = Column; }
});

test('REG-TREE-REF-COVERAGE: unrelated xrefs never force a full method snapshot on a folder miss', () => {
  const ref = { language: 'cpp', className: 'A', slotIndex: 2 };
  const methodsByFn = new Map([[base, ref]]);
  const unifiedMetadata = { methodsByFn };
  const virtualTree = buildVirtualFolderTree({ ...wasm, unifiedMetadata });
  methodsByFn._forEachAuto = visit => { visit(base); visit(base); };
  const miss = base + 1n;
  const input = { ...wasm, unifiedMetadata, virtualTree, functions: [miss],
    xrefLinks: { byFunction: new Map([[miss, { tags: ['unrelated'] }]]) } };
  const set = Map.prototype.set;
  let copies = 0;
  try {
    Map.prototype.set = function (key, value) {
      if (value === ref) ++copies;
      return set.call(this, key, value);
    };
    const names = buildSemanticNames(input).byFunction;
    assert.equal(names.get(base).slotIndex, 2);
    assert.equal(names.get(miss).folderPath, null);
    assert.equal(copies, 0);
  } finally { Map.prototype.set = set; }
});

test('REG-TREE-REF-COVERAGE: omitted methods and later host visits retain folder lookup order', () => {
  const next = base + 1n, other = base + 2n;
  const methodsByFn = new Map([[base, { language: 'cpp', className: 'A' }]]);
  const unifiedMetadata = { methodsByFn };
  const virtualTree = buildVirtualFolderTree({ ...wasm, unifiedMetadata });
  const calls = [];
  let append;
  methodsByFn._forEachAuto = visit => {
    append = visit;
    visit(base);
    if (methodsByFn.has(next)) visit(next);
  };
  const original = virtualTree.functionToFolderId._lazyResolver;
  virtualTree.functionToFolderId._lazyResolver = ref => {
    calls.push('folder');
    return ref.marker ?? original(ref);
  };
  // The unrelated slot makes two output rows for two methods even
  // when the second method was omitted. Counts alone are insufficient.
  const byFunction = new Map([[next, {}], [other, { slotIndex: 4 }]]);
  byFunction.get = key => {
    calls.push(key);
    if (key === next && !methodsByFn.has(next)) append(next, 'cpp', 'A', null, false, 3, []);
    return Map.prototype.get.call(byFunction, key);
  };
  const input = { ...wasm, unifiedMetadata, virtualTree, cxxRtti: { byFunction } };
  assert.equal(buildSemanticNames(input).byFunction.get(next).folderPath, 'A');
  assert.deepEqual(calls, [base, next, other, 'folder', 'folder']);
  calls.length = 0;
  methodsByFn.set(next, { marker: 'A' });
  assert.equal(buildSemanticNames(input).byFunction.get(next).folderPath, 'A');
  assert.deepEqual(calls, [base, next, other, 'folder', 'folder']);
});

test('REG-TREE-LIVE-METHODS: late replacements update unread slots and folders without adding queue keys', () => {
  const next = base + 1n, fresh = base + 2n;
  const methodsByFn = new Map([[base, { language: 'cpp', className: 'A' }],
    [next, { language: 'cpp', className: 'B' }]]);
  const unifiedMetadata = { methodsByFn };
  const virtualTree = buildVirtualFolderTree({ ...wasm, unifiedMetadata });
  let append;
  methodsByFn._forEachAuto = visit => {
    append = visit;
    visit(base, 'cpp', 'A', null, false, 1, []);
    visit(next, 'cpp', 'B', null, false, 2, []);
  };
  const byFunction = new Map([[base, {}]]);
  byFunction.get = key => {
    if (key === base) {
      append(base, 'cpp', 'B', null, false, 6, []);
      append(next, 'cpp', 'A', null, false, 7, []);
      append(fresh, 'cpp', 'A', null, false, 8, []);
    }
  };
  for (const xrefLinks of [undefined, { byFunction: new Map([[base + 3n, { tags: ['unrelated'] }]]) }]) {
    const map = buildSemanticNames({ ...wasm, unifiedMetadata, virtualTree, cxxRtti: { byFunction }, xrefLinks }).byFunction;
    assert.equal(map.get(next).slotIndex, 7);
    assert.equal(map.get(base).slotIndex, 1, 'the current slot was read before the RTTI callback');
    assert.equal(map.get(base).folderPath, 'B');
    assert.equal(map.get(next).folderPath, 'A');
    assert.deepEqual([...map.keys()], [base, next]);
  }
});

test('REG-TREE-CALLER-RUNS: batch Map entries and keep a caller distinct over page boundaries', () => {
  const a = base + 1n, b = base + 2n, c = base + 3n;
  const callgraph = new Map([[a, [a, b, b, c]]]);
  for (let i = 0n; i < 29n; ++i) callgraph.set(i, [b, c]);
  // A long list crosses two page boundaries. Repeated calls cannot
  // consume the last slot on b. An extra caller on c must exclude it.
  callgraph.set(30n, Array(65537).fill(b).concat([c]));
  callgraph.set(31n, new Set([c]));
  callgraph.set(32n, [c, b, a]);
  callgraph.set(33n, [a]);
  const byFunction = new Map([[32n, { primaryOwner: ' First ' }], [33n, { primaryOwner: 'Second' }]]);
  const start = getWasmCallCount('auto_tree.51'), joins = getWasmCallCount('auto_tree.25');
  const names = checkNames({ callgraph, cxxRtti: { byFunction }, maxFunctions: 2 });
  assert.deepEqual([...names.byFunction.keys()], [b, a]);
  assert.deepEqual(names.byFunction.get(b).evidence.callerOwners, ['First']);
  assert.deepEqual(names.byFunction.get(a).evidence.callerOwners, ['First', 'Second']);
  assert.equal(getWasmCallCount('auto_tree.51') - start, 3);
  assert.ok(getWasmCallCount('auto_tree.25') - joins < 4);
});

test('REG-TREE-CALLER-RUNS: repeated CSR edges still consume the budget and aliases remain self calls', () => {
  const nodes = [base, base + 1n, base, base + 2n];
  const edgeSrc = [...Array(32).fill(0), 3, 3], edgeDst = [...Array(32).fill(1), 1, 2];
  const callgraph = { nodes, edgeSrc, edgeDst };
  const cxxRtti = { byFunction: new Map([[nodes[3], { primaryOwner: 'B' }]]) };
  const start = getWasmCallCount('auto_tree.51');
  const names = checkNames({ callgraph, cxxRtti });
  assert.equal(names.byFunction.has(nodes[1]), false);
  assert.deepEqual(names.byFunction.get(base).evidence.callerOwners, ['B']);
  assert.equal(getWasmCallCount('auto_tree.51') - start, 1);
  // In the automatic path, two indices with the same VA form a
  // self-call even if the original indices differ.
  const alias = buildSemanticNames({ ...wasm, cxxRtti: { byFunction: new Map([[base, { primaryOwner: 'A' }]]) },
    callgraph: { nodes, edgeSrc: [0], edgeDst: [2] } });
  assert.deepEqual(alias.byFunction.get(base).evidence.callerOwners, []);
});

test('REG-TREE-CALLER-RUNS: validate state, aliases and edge spans before appending names', () => {
  const ex = getHexEngineExports(), bytes = 4 * (22 + 12), ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const run = () => ex.hex_auto_tree(ptr, bytes, 51, 2, 3, 0);
    words.fill(0);
    words.set([0, 1, 42, 2, 0, 1, 43, 8, 1, 1, 44, 7], 22);
    assert.equal(ex.hex_auto_tree(ptr, bytes - 4, 51, 2, 3, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 51, 0xffffffff, 3, 0), -1);
    assert.equal(ex.hex_auto_tree(ptr, bytes, 51, 2, 0xffffffff, 0), -1);
    words[23] = 2;
    assert.equal(run(), -1);
    words[23] = 1;
    words.set([31, 9], 11);
    assert.equal(run(), -1);
    words.set([31, 0], 11);
    words[21] = 42;
    assert.equal(run(), 0);
    assert.deepEqual([...words.slice(11, 14)], [32, 1, 8]);
    assert.deepEqual([...words.slice(21, 25)], [43, 1, 1, 8]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-LAZY-ADDRESS-COLUMN: sort the indexed rows of a long lazy list in one native column', () => {
  const last = 0xffffffffffffffffn, rows = Array(262145).fill(last);
  rows[262143] = base;
  rows[262144] = 0n;
  rows[Symbol.iterator] = function* () { yield 777n; };
  const nodes = new Map([['Unclassified', { id: 'Unclassified', source: 'unclassified', functionAddrs: rows }]]);
  const before = getWasmCallCount('auto_structure.28');
  const result = buildSemanticNames({ ...wasm, virtualTree: { nodes }, maxFunctions: 3 });
  assert.deepEqual(result.byFunction._unclassifiedAddrs, [0n, base, last]);
  assert.equal(getWasmCallCount('auto_structure.28') - before, 1);
});

test('REG-TREE-CALLER-RUNS: aliases of a caller start new runs and providers may reenter before the next page', () => {
  const target = base + 7n, callgraph = new Map([[0n, [target]], ['0', [target]]]);
  for (let i = 1n; i <= 30n; ++i) callgraph.set(i, [target]);
  const rows = Array(32768).fill(base);
  Object.defineProperty(rows, 32767, { get() {
    assert.deepEqual(autoTree.split('X::Y', 2), ['X', 'Y']);
    return target;
  } });
  callgraph.set(31n, rows);
  const cxxRtti = { byFunction: new Map([[31n, { primaryOwner: 'A' }]]) };
  const start = getWasmCallCount('auto_tree.51');
  const names = checkNames({ callgraph, cxxRtti });
  assert.equal(getWasmCallCount('auto_tree.51') - start, 2);
  assert.equal(names.byFunction.has(target), false);
  assert.deepEqual(names.byFunction.get(base).evidence.callerOwners, ['A']);
});

test('REG-TREE-CALLER-RUNS: engine loss after the final caller stops automatic analysis', () => {
  const saved = globalThis.HEX_ENGINE, rows = [0n];
  Object.defineProperty(rows, 0, { get() { globalThis.HEX_ENGINE = 'js'; return 0n; } });
  try {
    assert.throws(() => buildSemanticNames({ ...wasm, callgraph: new Map([[base, rows]]) }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'auto_tree.51' });
  } finally {
    if (saved == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});

test('REG-TREE-KEYS-ONLY: private folder keys need neither a group packet nor row ordinals', async t => {
  const { sortedAddressColumn } = await import('../js/analysis/auto-structure-wasm.js');
  const input = BigUint64Array.of(base, 0n, base, 1n);
  const slice = Int32Array.prototype.slice;
  let ordinals = 0;
  t.mock.method(Int32Array.prototype, 'slice', function(...args) {
    if (this.length === input.length) ++ordinals;
    return slice.apply(this, args);
  });
  const sorted = sortedAddressColumn(input);
  assert.deepEqual([...sorted], [0n, 1n, base, base]);
  assert.equal(ordinals, 0);
  const before = getWasmCallCount('auto_structure.28');
  checkTree({ functions: [base + 4n, base, base + 8n], callgraph: new Map([[base, [base + 4n]]]) });
  assert.ok(getWasmCallCount('auto_structure.28') > before);
  assert.deepEqual([...sorted], [0n, 1n, base, base]);
});

test('REG-RTTI-SLOT-NAME: distinguish virtual slots in JS and WASM without borrowing another owner’s slot', () => {
  const owner = 'Game::System::Coin::Abstruct';
  const ref = (slotIndex, extra = {}) => ({ primaryOwner: owner, slotIndex, isShared: false, ...extra });
  const byFunction = new Map([
    [base, ref(9)], [base + 1n, ref(0)], [base + 2n, ref(9, { primaryOwner: 'Game::System::Coin::Default' })],
    [base + 3n, ref(9, { isShared: true })], [base + 4n, ref(-1)], [base + 5n, ref(Number.MAX_SAFE_INTEGER + 1)],
    [base + 6n, ref(9, { isShared: undefined })],
  ]);
  const input = { cxxRtti: { byFunction } };
  const names = checkNames(input).byFunction;
  assert.equal(names.get(base).naming.nameEn, 'Coin_Abstruct_vfunc_9');
  assert.equal(names.get(base).naming.labelJa, 'コイン（Coin::Abstruct）の仮想関数 #9');
  assert.equal(names.get(base).naming.confidence, 'medium');
  assert.ok(names.get(base).naming.reasons.some(r => r.includes('vtable') && r.includes('9')));
  assert.equal(names.get(base + 1n).naming.nameEn, 'Coin_Abstruct_vfunc_0');
  assert.equal(names.get(base + 2n).naming.nameEn, 'Coin_Default_vfunc_9');
  for (let i = 3n; i <= 6n; i++) assert.equal(names.get(base + i).naming.nameEn, 'methodOfCoin_Abstruct');

  const methodsByFn = new Map([[base, { className: 'Other::Owner', language: 'cpp', isShared: false }]]);
  const mixed = checkNames({ ...input, unifiedMetadata: { methodsByFn } });
  assert.equal(mixed.byFunction.get(base).naming.nameEn, 'methodOfOwner');
  const direct = checkNames({ ...input, stringsByFunc: new Map([[base, ['verify', 'save']]]) });
  assert.equal(direct.byFunction.get(base).naming.nameEn, 'verifyAndSaveCoin');
});

test('REG-BODY-ACTION: name complete virtual method bodies without guessing the field identity', async () => {
  const { classifyTinyFunctions } = await import('../js/analysis/tiny-func-classifier.js');
  // clang++ 18 -target aarch64-linux-gnu -O2, virtual methods on two
  // unrelated classes with one unsigned / unsigned long member, respectively.
  const codeBytes = Uint8Array.from(Buffer.from(
    '080840b90801010b080800b9c0035fd6' + // Score::add(x)     { points += x; }
    '000840b9c0035fd6' +                 // Score::get()      { return points; }
    '010800b9c0035fd6' +                 // Score::set(x)     { points = x; }
    '080440f9080101cb080400f9c0035fd6' + // Inventory::remove { units -= x; }
    '080440f9280008cb080400f9c0035fd6',  // Inventory::replace{ units = x - units; }
    'hex'));
  const functions = [0, 16, 24, 32, 48].map((off, i) => ({ addr: base + BigInt(off), size: i === 1 || i === 2 ? 8 : 16 }));
  const byFunction = new Map(functions.map(({ addr }, i) => [addr, {
    primaryOwner: i < 3 ? 'Score' : 'Inventory', slotIndex: i % 3, isShared: false,
  }]));
  const tinyFunctions = classifyTinyFunctions({ ...wasm, functions, codeBytes, textVa: base, arch: 'arm64' });
  const input = { cxxRtti: { byFunction }, tinyFunctions };
  const names = checkNames(input).byFunction;
  const expected = ['addToScoreField_v0', 'getScoreField_v1', 'setScoreField_v2',
    'subtractFromInventoryField_v0', 'Inventory_vfunc_1'];
  assert.deepEqual(functions.map(f => names.get(f.addr).naming.nameEn), expected);
  assert.ok(names.get(base).naming.reasons.some(r => r.includes('引数を加算')));
  const stringsByFunc = new Map([[base, ['verify', 'save']]]);
  const siblings = checkNames({ ...input, stringsByFunc }).byFunction;
  assert.equal(siblings.get(base).naming.nameEn, 'verifyAndSaveScore');
  assert.equal(siblings.get(base + 16n).naming.nameEn, expected[1]);
  byFunction.get(base).isShared = true;
  assert.notEqual(checkNames(input).byFunction.get(base).naming.nameEn, expected[0]);
});

test('REG-RET-ONLY-NAME: a body that only returns gets no action name from its siblings', async () => {
  const { classifyTinyFunctions } = await import('../js/analysis/tiny-func-classifier.js');
  // -[AppController applicationWillTerminate:] is `ret`; a sibling method holds
  // "/_TitleMst.save", and the empty one was called saveAppController.
  const codeBytes = Uint8Array.from(Buffer.from('c0035fd6' + '1f2003d5' + 'c0035fd6'.repeat(2), 'hex'));
  const functions = [{ addr: base, size: 4 }, { addr: base + 8n, size: 8 }];
  const methodsByFn = new Map(functions.map(({ addr }) => [addr, { className: 'AppController', kind: 'objc' }]));
  const tinyFunctions = classifyTinyFunctions({ ...wasm, functions: functions.slice(0, 1), codeBytes, textVa: base, arch: 'arm64' });
  assert.equal(tinyFunctions.byAddress.get(base)?.kind, 'ret-only');
  const input = { unifiedMetadata: { methodsByFn }, stringsByFunc: new Map([[base + 8n, ['/_TitleMst.save']]]) };
  assert.equal(checkNames(input).byFunction.get(base).naming.nameEn, 'methodOfAppController', 'only its class without the body');
  const names = checkNames({ ...input, tinyFunctions }).byFunction;
  assert.equal(names.get(base).naming.nameEn, null);
  assert.equal(names.get(base).naming.confidence, 'low');
  assert.equal(names.get(base + 8n).naming.nameEn, 'saveAppController', 'its own text');
});

const NAME_OWNER = 'Game::System::Coin::Wallet';
/** One function per row, named by the manual path and by the engine alike. */
function namesOf(rows, { owner = NAME_OWNER, size = 64n, hit = true } = {}) {
  const at = i => base + BigInt(i) * 0x10000n;
  const functions = rows.map((row, i) => ({ start: at(i), end: at(i) + (row.size ?? size) }));
  const of = key => new Map(rows.flatMap((row, i) => row[key] ? [[at(i), row[key]]] : []));
  const byFunction = new Map(rows.flatMap((row, i) => row.owner === null ? []
    : [[at(i), { primaryOwner: row.owner ?? owner, isShared: false }]]));
  const hits = rows.flatMap((row, i) => (row.rmw ?? []).map(hit => ({ fnVa: at(i), ...hit })));
  if (hit) hits.push({ fnVa: base - 4n });
  const cards = checkNames({ functions, cxxRtti: { byFunction }, stringsByFunc: of('strings'),
    apisByFunc: of('apis'), rmw: { hits } }).byFunction;
  return rows.map((_, i) => cards.get(at(i)).naming);
}
const brief = ({ nameEn, confidence }) => [nameEn, confidence];

test('REG-NAME-SAVE: a changed field is an update, and only a lasting write is saving', () => {
  const names = namesOf([
    { rmw: [{}] },
    { apis: ['_objc_storeStrong'] },                                        // -[X .cxx_destruct]
    { apis: ['_objc_msgSend$setObject:forKey:'] },                          // a dictionary
    { apis: ['_objc_msgSend$standardUserDefaults', '_objc_msgSend$boolForKey:'] }, // reads
    { strings: ['ImageSaver', 'savedAt', 'AppStore'] },
    { apis: ['_objc_msgSend$standardUserDefaults', '_objc_msgSend$setObject:forKey:'] },
    { apis: ['_objc_msgSend$setBool:forKey:'] },
    { apis: ['_SecItemAdd'] },
    { apis: ['_sqlite3_step'] },
    { apis: ['_fwrite'] },
    { apis: ['_objc_msgSend$archivedDataWithRootObject:'] },
    { apis: ['_objc_msgSend$writeToFile:atomically:'], rmw: [{}] },
    { strings: ['SaveData.dat'] },
  ]);
  assert.deepEqual(names.slice(0, 5).map(brief), [
    ['updateCoin', 'medium'], ['methodOfWallet', 'medium'], ['methodOfWallet', 'medium'],
    ['loadCoin', 'medium'], ['methodOfWallet', 'medium']].map(([name, level]) =>
    [name.replace('Coin', 'Currency'), level]));
  assert.equal(names[0].labelJa, '通貨の値の更新');
  assert.deepEqual(names.slice(5).map(brief), [
    ['saveCurrency', 'medium'], // the receiver of setObject: is only likely
    ...Array(4).fill(['saveCurrency', 'high']),
    // Bytes in memory are not saved yet: the only call left names no action.
    ['methodOfWallet', 'medium'],
    ['saveCurrency', 'high'],
    ['saveCurrency', 'medium']], 'a word in a text suggests saving, a call shows it');
});

test('REG-NAME-NO-ACTION: a known class alone names the class, not a process', () => {
  const [plain, closure, generic, text, nothing] = namesOf([
    {}, { owner: 'EvolveWindow::open::$_0::lambda#2' }, { owner: 'Game::Coin::Manager' },
    { owner: null, strings: ['stage_start'] }, { owner: null, strings: ['zz_top'] },
  ]);
  assert.equal(plain.labelJa, NAME_OWNER + ' のメソッド（処理は未確定）');
  assert.deepEqual(brief(plain), ['methodOfWallet', 'medium']);
  assert.deepEqual(brief(closure), ['methodOfEvolveWindow_Open', 'medium']);
  assert.deepEqual(brief(generic), ['methodOfCoin_Manager', 'medium']);
  assert.deepEqual(brief(text), ['relatedToBattle', 'medium']);
  assert.equal(text.labelJa, 'クエスト・バトルに関わる処理（内容は未確定）');
  assert.deepEqual(brief(nothing), [null, 'low'], 'neither a class, a topic nor an action');
});

test('REG-NAME-SIZE: the size of a function counts without any RMW hit in the program', () => {
  const names = namesOf([{ apis: ['_fwrite'], size: 0x9000n }, { apis: ['_fwrite'] }], { hit: false });
  assert.deepEqual(names.map(brief), [['saveCurrency', 'medium'], ['saveCurrency', 'high']]);
});

test('REG-NAME-RUNTIME: runtime helpers and siblings show no action', () => {
  const names = namesOf([
    { apis: ['_objc_msgSend$errorCount', '_objc_msgSendSuper2'] },
    { apis: ['_objc_loadWeakRetained'] },
    { apis: ['_objc_msgSend$objectForKeyedSubscript:', '_objc_msgSend$addObject:'] },
    { strings: ['purchase_failed'], owner: 'Shop::Panel' },
    { owner: 'Shop::Panel' },
    { apis: ['_send'] },
    { apis: ['_objc_msgSend$dataTaskWithRequest:'] },
    { apis: ['_fmodf'] }, { apis: ['_objc_msgSend$transactionId'] }, { strings: ['e003_all_btn_save01.png'] },
  ]).map(brief);
  for (const i of [7, 8, 9]) assert.deepEqual(names[i], ['methodOfWallet', 'medium'], 'row ' + i);
  for (const i of [0, 1, 2]) assert.deepEqual(names[i], ['methodOfWallet', 'medium'], 'row ' + i);
  assert.match(names[3][0], /^purchase/);
  assert.deepEqual(names[4], ['methodOfPanel', 'medium'], 'the text of a sibling');
  assert.deepEqual(names.slice(5, 7), [['syncNetworkCurrency', 'high'], ['syncNetworkCurrency', 'high']]);
});

test('REG-NAME-CONFIDENCE: a large function is not named after one of its subjects', () => {
  // battlecats sub_1000AA4B4, the battle update of every frame, was
  // saveHealth / 体力の保存 with high confidence. Its own evidence:
  const battle = { owner: null, strings: ['battle_zoom_y', 'battle_metal_killer_hp_type', 'boost_speed'],
    apis: ['__ZdlPv', '___dynamic_cast', '_memmove'], rmw: Array(40).fill({ clamped: true }) };
  const names = namesOf([
    { ...battle, size: 0x9000n }, battle,
    { rmw: [{ clamped: true }] }, { rmw: [{ clamped: true }], size: 0x9000n },
    { apis: ['_fwrite'], size: 0x9000n }, { apis: ['_fwrite'], size: 0xfffn },
    { owner: null, strings: ['hp', 'battle', 'coin'] },
    { rmw: [{}], strings: ['wallet_add_coins'] }, { strings: ['wallet_add_coins'] }, { apis: ['CC_SHA256'] },
  ]).map(brief);
  assert.deepEqual(names[0], [null, 'low']);
  assert.equal(names[1][1], 'medium', 'without a class the subject is only suggested');
  assert.deepEqual(names.slice(2), [['updateCurrency', 'high'], ['methodOfWallet', 'medium'],
    ['saveCurrency', 'medium'], ['saveCurrency', 'high'], [null, 'low'],
    ['updateCurrency', 'high'], ['updateCurrency', 'medium'], ['transformCryptoCurrency', 'high']],
  'a text and a change that agree, the text alone, a call');
});

test('REG-NAME-LOOSE-TOPIC: a topic guessed from a class word is not high', () => {
  // SkillRhgr853 counts a timer down (bainary-test 0x100468ea8), ADJUserDefaults
  // holds SDK settings, UICKeyChainStore is no shop. One word for each topic row.
  const loose = ['SkillRhgr853', 'ShieldBox', 'LevelLabel', 'DropShadow', 'UICKeyChainStore', 'CardCell', 'EventBus',
    'ADJUserDefaults', 'FileLock', 'NetworkURLSession', 'LayoutGuard', 'RequestBuilder', 'ViewModel', 'AdBreak'];
  const exact = ['CoinBox', 'GemBox', 'WalletBox', 'StaminaBox', 'HpBox', 'ManaBox', 'SoundBox', 'BossDondoro'];
  const names = namesOf([...loose, ...exact].map(owner => ({ owner, rmw: [{ clamped: true }] }))).map(brief);
  for (const [i, [name, confidence]] of names.entries()) {
    assert.match(name, /^update/);
    assert.equal(confidence, i < loose.length ? 'medium' : 'high', [...loose, ...exact][i]);
  }
});

test('REG-NAME-UNIT-STEP: releasing a shared object is not an update', () => {
  const [release, mixed] = namesOf([{ rmw: [{ flags: 17, clamped: true }] },
    { rmw: [{ flags: 17, clamped: true }, { flags: 0 }] }]);
  assert.deepEqual(brief(release), ['methodOfWallet', 'medium']);
  assert.deepEqual(brief(mixed), ['updateCurrency', 'medium']);
  assert.ok(mixed.reasons.some(reason => reason.includes('RMW 1 件）')));
});
