import assert from 'node:assert/strict';
import { discoverCocitationHubClusters } from '../js/analysis/cocitation-clusters.js';
import { ProgramIndex } from '../js/program.js';

// Build a minimal synthetic stripped binary with:
// - 0x10000: RTTI lambda closure (`App::Controller::onStart::$_0`) taking func-ptr to hub 0x11000
// - 0x11000: Hub dispatcher (1024B) calling 5 stripped logic children (0x12000..0x12400)
// - 0x12000, 0x12100, 0x12200: 3 stripped logic functions all calling shared low-fanout helper 0x13000
const starts = [0x10000n, 0x11000n, 0x12000n, 0x12100n, 0x12200n, 0x12300n, 0x12400n, 0x13000n];
const symbols = {
  functionCount: starts.length,
  functionAt(addr) {
    const a = typeof addr === 'bigint' ? addr : BigInt(addr);
    for (let i = starts.length - 1; i >= 0; i--) {
      const s = starts[i];
      const e = i + 1 < starts.length ? starts[i + 1] : s + 0x100n;
      if (a >= s && a < e) return { start: s, end: e };
    }
    return null;
  },
};

const prog = new ProgramIndex({
  vmAddr: 0x10000n,
  architecture: 'arm64',
  callFrom: new BigUint64Array([
    0x11004n, 0x11008n, 0x1100cn, 0x11010n, 0x11014n, // hub -> 5 children
    0x12010n, 0x12110n, 0x12210n,                     // 3 children -> shared helper 0x13000
  ]),
  callTo: new BigUint64Array([
    0x12000n, 0x12100n, 0x12200n, 0x12300n, 0x12400n,
    0x13000n, 0x13000n, 0x13000n,
  ]),
  refFrom: new BigUint64Array([0x10008n]),
  refTo: new BigUint64Array([0x11000n]),
  refKind: new Uint8Array([1]),
  words: 0x1000,
  kinds: new Uint8Array(0),
}, symbols);

const cxxRtti = {
  byFunction: new Map([
    [0x10000n, { primaryOwner: 'App::Controller::onStart::$_0' }],
  ]),
};

const res = discoverCocitationHubClusters({ program: prog, cxxRtti });
assert.equal(res.clusters.length, 1, 'should discover 1 callback-anchored co-citation cluster');
const c = res.clusters[0];
assert.equal(c.hubVa, 0x11000n);
assert.deepEqual(c.anchors, ['App::Controller::onStart::$_0']);
assert.equal(c.subClusters.length, 1);
assert.equal(c.subClusters[0].helperVa, 0x13000n);
assert.equal(c.subClusters[0].sharedCount, 3);
assert.deepEqual(c.subClusters[0].memberVas, [0x12000n, 0x12100n, 0x12200n]);

// Empty inputs fail closed cleanly
assert.deepEqual(discoverCocitationHubClusters({}), { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } });

console.log('cocitation-clusters.test.mjs: ALL PASS');

// End-to-end integration with buildVirtualFolderTree: rescues hub + members out of Unclassified
import { buildVirtualFolderTree } from '../js/analysis/virtual-tree.js';
{
  const tree = buildVirtualFolderTree({
    functions: starts.map((s, idx) => ({ start: s, end: idx + 1 < starts.length ? starts[idx + 1] : s + 0x100n })),
    cxxRtti,
    cocitationClusters: res,
  });
  const hubFolder = tree.functionToFolderId.get(0x11000n);
  const childFolder = tree.functionToFolderId.get(0x12000n);
  assert.ok(hubFolder && hubFolder.includes('Subsystems'), `hub should be in Subsystems folder, got: ${hubFolder}`);
  assert.equal(childFolder, hubFolder, 'co-citation children should share the subsystem folder with their hub');
  assert.ok(!hubFolder.includes('Unclassified'), 'hub must be rescued out of Unclassified');
}
console.log('cocitation-clusters.test.mjs (virtual-tree integration): ALL PASS');

// REG-AUTO-INDEX-LOOKUP: a miss past the final start walked the entire
// function table for each data reference while opening the automatic report.
{
  const { SymbolIndex } = await import('../js/symbols.js');
  const { discoverCocitationHubClustersAsync } = await import('../js/analysis/cocitation-clusters.js');
  const table = new SymbolIndex({ funcs:starts, funcEnds:starts.map((s, i) => starts[i + 1] ?? s + 256n) });
  const refs = [0x11000n, 0x11001n, 0x11004n, 0x13000n, 0x14000n, 0x15001n];
  const scan = Object.create(prog);
  scan.symbols = table;
  scan.refTo = new BigUint64Array(refs);
  scan.refFrom = new BigUint64Array(refs.map(() => 0x10008n));
  const legacy = Object.create(scan);
  legacy.symbols = Object.create(table);
  legacy.symbols.isFunctionStart = undefined;
  const expected = discoverCocitationHubClusters({ program:legacy, cxxRtti });
  const expectedAsync = await discoverCocitationHubClustersAsync({ program:legacy, cxxRtti, chunkUnits:2 });
  assert.equal(expected.clusters.length, 1);
  const containment = table.functionStartAt.bind(table);
  const inspected = [];
  table.functionStartAt = (addr) => { inspected.push(addr); return containment(addr); };
  assert.deepEqual(discoverCocitationHubClusters({ program:scan, cxxRtti }), expected);
  assert.deepEqual(await discoverCocitationHubClustersAsync({ program:scan, cxxRtti, chunkUnits:2 }), expectedAsync);
  assert.equal(inspected.includes(0x10008n), true, 'source sites still use containment');
  assert.equal(inspected.some(addr => addr >= 0x14000n), false, 'exact misses must not walk prior extents');
}
