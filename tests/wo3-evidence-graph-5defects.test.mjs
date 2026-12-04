import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgramIndex, EDGE_KINDS, mergeProgramScans } from '../js/program.js';
import { extractCallGraphFromProgram } from '../js/analysis/wasm-suite.js';

function makeSymbols(defs) {
  return {
    functionCount: defs.length,
    functions: defs,
    functionAt: (addr) => {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => a >= d.start && a < d.end) || null;
    },
    nameAt: (addr) => {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => d.start === a)?.name || null;
    },
  };
}

test('Defect 1: mergeProgramScans preserves tail call kind without flattening to direct', () => {
  const fnA = 0x1000n, fnB = 0x2000n;
  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fnA' },
    { start: fnB, end: 0x2100n, name: 'fnB' },
  ]);
  const scan = {
    vmAddr: 0x1000n,
    words: 100,
    kindsCovered: 100,
    kinds: new Uint8Array(100),
    callFrom: BigUint64Array.from([0x1020n]),
    callTo: BigUint64Array.from([fnB]),
    callKind: Uint8Array.from([1]), // 1 = tail
    callCount: 1,
    refFrom: new BigUint64Array(0),
    refTo: new BigUint64Array(0),
    refKind: new Uint8Array(0),
    refCount: 0,
  };
  const merged = mergeProgramScans([scan]);
  const prog = new ProgramIndex(merged, symbols);
  const callers = prog.callersOf(fnB, { include: EDGE_KINDS.PROVEN });
  const callees = prog.calleesOf(fnA, { include: EDGE_KINDS.PROVEN });
  assert.equal(callers.length, 1);
  assert.equal(callers[0].kind, EDGE_KINDS.TAIL, 'tail call must stay tail after mergeProgramScans');
  assert.equal(callees.length, 1);
  assert.equal(callees[0].kind, EDGE_KINDS.TAIL, 'calleesOf must also preserve tail kind');
});

test('Defect 2: indirect edges survive mergeProgramScans, direct-target vtableCallSites, and methodsByIMP Map', () => {
  const fnA = 0x1000n, fnB = 0x2000n, fnC = 0x3000n;
  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fnA' },
    { start: fnB, end: 0x2100n, name: 'fnB' },
    { start: fnC, end: 0x3100n, name: 'fnC' },
  ]);
  const merged = mergeProgramScans([{
    vmAddr: 0x1000n,
    words: 10,
    kindsCovered: 10,
    kinds: new Uint8Array(10),
    callFrom: new BigUint64Array(0),
    callTo: new BigUint64Array(0),
    callCount: 0,
    refFrom: new BigUint64Array(0),
    refTo: new BigUint64Array(0),
    refKind: new Uint8Array(0),
    refCount: 0,
    indirectResolvedCalls: [{ from: fnA, to: fnB, site: 0x1010n }],
    vtableCallSites: [{ caller: fnA, target: fnC, site: 0x1020n, overrideCount: 1, hierarchyComplete: true }],
  }]);
  const prog = new ProgramIndex(merged, symbols);
  const bCallers = prog.callersOf(fnB, { include: [EDGE_KINDS.INDIRECT_RESOLVED] });
  const cCallers = prog.callersOf(fnC, { include: [EDGE_KINDS.INDIRECT_RESOLVED] });
  assert.equal(bCallers.length, 1, 'indirectResolvedCalls must not be dropped by mergeProgramScans');
  assert.equal(cCallers.length, 1, 'vtableCallSites with direct target must resolve even when vtables is empty');
});

test('Defect 3: incomplete or invalid callKind array or invalid include filter fails closed (complete: false)', () => {
  const fnA = 0x1000n, fnB = 0x2000n;
  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fnA' },
    { start: fnB, end: 0x2100n, name: 'fnB' },
  ]);
  // Short callKind array (1 element for 2 calls)
  const progShort = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x1010n, 0x1020n]),
    callTo: BigUint64Array.from([fnB, fnB]),
    callKind: Uint8Array.from([0]),
  }, symbols);
  assert.equal(progShort.completeness.complete, false, 'short callKind must mark completeness.complete=false');
  const shortRes = progShort.callersOf(fnB);
  assert.equal(shortRes.complete, false, 'callersOf must report complete=false when callKind is incomplete');

  // Invalid callKind value (99)
  const progBad = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x1010n]),
    callTo: BigUint64Array.from([fnB]),
    callKind: Uint8Array.from([99]),
  }, symbols);
  assert.equal(progBad.completeness.complete, false);
  assert.equal(progBad.calleesOf(fnA).complete, false);

  // Unknown include edge kind must fail closed
  const progOk = new ProgramIndex({ vmAddr: 0x1000n }, symbols);
  const badInclude = progOk.callersOf(fnB, { include: ['nonexistent-kind'] });
  assert.equal(badInclude.complete, false, 'unknown include filter must not return complete=true');
});

test('Defect 4: bidirectional graph consistency between edgesOf(in) and edgesOf(out)', () => {
  const fnA = 0x1000n, fnB = 0x2000n, fnC = 0x3000n;
  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fnA' },
    { start: fnB, end: 0x2100n, name: 'fnB' },
    { start: fnC, end: 0x3100n, name: 'fnC' },
  ]);
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    indirectResolvedCalls: [{ from: fnA, to: fnB, site: 0x1010n }],
    objcResolvedCalls: [{ from: fnA, to: fnC, site: 0x1020n, receiverClass: 'Foo', selector: 'bar', subclassOverrides: true }],
    refsCapped: true,
  }, symbols);

  const inB = prog.edgesOf(fnB, { direction: 'in', include: [EDGE_KINDS.INDIRECT_RESOLVED] });
  const outA = prog.edgesOf(fnA, { direction: 'out', include: [EDGE_KINDS.INDIRECT_RESOLVED] });
  assert.equal(inB.length, 1);
  assert.equal(outA.length, 1);
  assert.equal(outA[0].to, fnB);
  assert.equal(inB.complete, outA.complete, 'in and out completeness must match when refsCapped=true');

  const inC = prog.edgesOf(fnC, { direction: 'in', include: EDGE_KINDS.ALL });
  const outAC = prog.edgesOf(fnA, { direction: 'out', include: EDGE_KINDS.ALL }).filter((e) => e.to === fnC);
  assert.equal(inC.length, 1);
  assert.equal(outAC.length, 1);
  assert.equal(outAC[0].kind, EDGE_KINDS.OBJC_SELECTOR_NAME);
});

test('Defect 5: WASM callgraph extraction & attachStructuralIndirectData preserve proven indirect edges', () => {
  const fnA = 0x1000n, fnB = 0x2000n;
  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fnA' },
    { start: fnB, end: 0x2100n, name: 'fnB' },
  ]);
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: new BigUint64Array(0),
    callTo: new BigUint64Array(0),
  }, symbols);
  prog.attachStructuralIndirectData({
    vtableCallSites: [{ caller: fnA, target: fnB, site: 0x1010n, overrideCount: 1, hierarchyComplete: true }],
  });
  const cg = extractCallGraphFromProgram(prog, symbols);
  assert.ok(cg, 'callgraph must be extracted');
  assert.equal(cg.edgeSrc.length, 1, 'WASM callgraph must include proven indirect edge');
  assert.equal(cg.nodes[cg.edgeSrc[0]], fnA);
  assert.equal(cg.nodes[cg.edgeDst[0]], fnB);
});

for (const mode of ['same-high-word', 'general']) {
  for (const rawCount of [5, 205]) {
    test(`typed WASM projection only keeps proven rows: ${mode}, ${rawCount} call sites`, () => {
      const caller = 0x1000n;
      // Distinct high words for the generic merger, small offsets for the U32 merger.
      const startTargets = mode === 'general' ? 0x100000000n : 0x2000n;
      const targets = Array.from({ length: rawCount }, (_, i) => startTargets + BigInt(i * 4));
      const functions = [caller, ...targets].map(start => ({ start, end: start + 4n }));
      functions[0].end = caller + 0x1000n;
      const symbols = {
        ...makeSymbols(functions),
        funcs: BigUint64Array.of(caller, ...targets),
      };
      const region = { id: 'text', vmAddr: caller, size: 0x1000n };
      const scan = {
        callFrom: BigUint64Array.from(targets, (_, i) => caller + BigInt(4 + i * 4)),
        callTo: BigUint64Array.from(targets),
        callKind: Array(rawCount - 1).fill(255),
      };
      // The last row is missing a kind; large fixtures put proven rows after
      // more than 200 untyped rows so those may not consume the edge allowance.
      const valid = [0, rawCount - 3, rawCount - 2];
      scan.callKind[valid[0]] = 1;
      scan.callKind[valid[1]] = 'direct';
      scan.callKind[valid[2]] = 'indirect-resolved';
      const graph = new ProgramIndex(scan, symbols, region);
      const expected = valid.map(i => targets[i]);
      const outgoing = graph.edgesOf(caller, { direction: 'out' });
      assert.deepEqual(outgoing.map(edge => edge.to), expected);
      assert.equal(outgoing.complete, false);
      const projected = extractCallGraphFromProgram(graph, symbols);
      assert.deepEqual(Array.from(projected.edgeSrc, i => projected.nodes[i]), [caller, caller, caller]);
      assert.deepEqual(Array.from(projected.edgeDst, i => projected.nodes[i]), expected);
    });
  }
}

test('typed projection preserves the legacy implicit-direct contract when the entire kind column is absent', () => {
  const caller = 0x1000n, target = 0x2000n;
  const symbols = {
    ...makeSymbols([{ start: caller, end: caller + 0x40n }, { start: target, end: target + 0x40n }]),
    funcs: BigUint64Array.of(caller, target),
  };
  const region = { id: 'text', vmAddr: caller, size: 0x40n };
  const graph = new ProgramIndex({
    callFrom: BigUint64Array.of(caller + 4n), callTo: BigUint64Array.of(target),
  }, symbols, region);
  const projected = extractCallGraphFromProgram(graph, symbols);
  assert.deepEqual(Array.from(projected.edgeSrc, i => projected.nodes[i]), [caller]);
  assert.deepEqual(Array.from(projected.edgeDst, i => projected.nodes[i]), [target]);
});
