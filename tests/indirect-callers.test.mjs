import assert from 'node:assert/strict';
import { ProgramIndex, EDGE_KINDS, PROVEN_EDGE_KINDS, CANDIDATE_EDGE_KINDS } from '../js/program.js';

function mockSymbols(starts) {
  return {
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
}

// 1. callersOf defaults to proven only; explicit include returns candidate address-taken in deterministic order
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: new BigUint64Array([0x1104n]),
    callTo: new BigUint64Array([0x1200n]),
    refFrom: new BigUint64Array([0x1308n, 0x1204n, 0x1108n]),
    refTo: new BigUint64Array([0x1200n, 0x1200n, 0x1200n]),
    refKind: new Uint8Array([0, 0, 0]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  const direct = prog.callersOf(0x1200n);
  assert.equal(direct.length, 1);
  assert.equal(direct[0].addr, 0x1100n);
  assert.equal(direct[0].kind, 'direct');
  assert.equal(direct[0].edgeKind, 'direct');
  assert.equal(direct[0].confidence, 'proven');
  assert.equal(direct[0].evidence.site, 0x1104n);
  assert.equal(direct[0].evidence.insnAddr, 0x1104n);

  // Deprecated indirectCallersOf returns proven indirect-resolved only by default
  const indirectProven = prog.indirectCallersOf(0x1200n);
  assert.equal(indirectProven.length, 0);
  assert.equal(indirectProven.complete, true);
  assert.equal(prog.deprecatedApiUsage.indirectCallersOf, 1);

  // Explicit include returns candidate address-taken edges in deterministic ascending address order
  const indirect = prog.callersOf(0x1200n, { include: CANDIDATE_EDGE_KINDS });
  assert.deepEqual(
    indirect.map((x) => ({ addr: x.addr, kind: x.kind, confidence: x.confidence })),
    [
      { addr: 0x1100n, kind: 'address-taken', confidence: 'candidate' },
      { addr: 0x1300n, kind: 'address-taken', confidence: 'candidate' },
    ],
  );
  assert.equal(indirect.complete, true);

  // Deprecated allCallersOf returns proven edges only by default
  const allProven = prog.allCallersOf(0x1200n);
  assert.deepEqual(
    allProven.map((x) => ({ addr: x.addr, kind: x.kind, confidence: x.confidence, count: x.count })),
    [
      { addr: 0x1100n, kind: 'direct', confidence: 'proven', count: 1 },
    ],
  );
  assert.equal(allProven.complete, true);
  assert.equal(prog.deprecatedApiUsage.allCallersOf, 1);

  // Explicit include of ALL returns proven + candidate edges deterministically
  const allWithCand = prog.callersOf(0x1200n, { include: EDGE_KINDS.ALL });
  assert.equal(allWithCand.length, 3);
  assert.equal(prog.callersOf(0x1200, { include: EDGE_KINDS.ALL }).length, 3);

  // Respects limit and sets queryLimited
  const limited = prog.callersOf(0x1200n, { limit: 1, include: EDGE_KINDS.ALL });
  assert.equal(limited.length, 1);
  assert.equal(limited.queryLimited, true);
  assert.equal(limited.complete, false);
}

// 2. Completeness reflects refsCapped and callsCapped
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    refFrom: new BigUint64Array([0x1308n]),
    refTo: new BigUint64Array([0x1200n]),
    refKind: new Uint8Array([0]),
    refsCapped: true,
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  const res = prog.callersOf(0x1200n, { include: ['address-taken'] });
  assert.equal(res.length, 1);
  assert.equal(res.complete, false, 'callersOf with candidate include must report incomplete when refsCapped is true');

  const all = prog.allCallersOf(0x1200n, 200, { include: ['direct', 'address-taken'] });
  assert.equal(all.length, 1);
  assert.equal(all.complete, false, 'allCallersOf must report incomplete when refsCapped is true');
  assert.deepEqual(PROVEN_EDGE_KINDS, ['direct', 'indirect-resolved', 'tail']);
}

// 3. callCountOf O(log N) edge cases: 0, 1, high-fanout duplicates, boundary targets, numeric input
{
  const n = 2000;
  const callFrom = new BigUint64Array(n + 3);
  const callTo = new BigUint64Array(n + 3);
  callFrom[0] = 0x1010n; callTo[0] = 0x1000n; // min target (count=1)
  for (let i = 0; i < n; i++) {
    callFrom[i + 1] = BigInt(0x2000 + i * 4);
    callTo[i + 1] = 0x5000n; // high-fanout target (count=2000)
  }
  callFrom[n + 1] = 0x9010n; callTo[n + 1] = 0x9990n; // max target (count=2)
  callFrom[n + 2] = 0x9020n; callTo[n + 2] = 0x9990n;

  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom,
    callTo,
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1000n, 0x5000n, 0x9990n]));

  assert.equal(prog.callCountOf(0x0ff0n), 0);
  assert.equal(prog.callCountOf(0x1000n), 1);
  assert.equal(prog.callCountOf(0x5000n), n);
  assert.equal(prog.callCountOf(0x5000), n); // numeric target
  assert.equal(prog.callCountOf(0x9990n), 2);
  assert.equal(prog.callCountOf(0x9998n), 0);
  assert.equal(prog.callCountOf(null), 0);
}

console.log('indirect-callers.test.mjs: ALL PASS');
