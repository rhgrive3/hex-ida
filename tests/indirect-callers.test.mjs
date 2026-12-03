import assert from 'node:assert/strict';
import { ProgramIndex } from '../js/program.js';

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

// 1. allCallersOf merges direct BL/B calls + ADRP+ADD address-taken refs (excluding self)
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
  assert.equal(direct[0].edgeKind, 'direct');

  const indirect = prog.indirectCallersOf(0x1200n);
  assert.deepEqual(
    indirect.map((x) => ({ addr: x.addr, edgeKind: x.edgeKind })),
    [
      { addr: 0x1300n, edgeKind: 'address-taken' },
      { addr: 0x1100n, edgeKind: 'address-taken' },
    ],
  );
  assert.equal(indirect.complete, true);

  // allCallersOf deduplicates 0x1100n (direct + address-taken) and includes 0x1300n (address-taken only)
  const all = prog.allCallersOf(0x1200n);
  assert.deepEqual(
    all.map((x) => ({ addr: x.addr, edgeKind: x.edgeKind, edgeKinds: x.edgeKinds, count: x.count })),
    [
      { addr: 0x1100n, edgeKind: 'direct', edgeKinds: ['direct', 'address-taken'], count: 2 },
      { addr: 0x1300n, edgeKind: 'address-taken', edgeKinds: ['address-taken'], count: 1 },
    ],
  );
  assert.equal(all.complete, true);

  // Accepts numeric target too
  assert.equal(prog.allCallersOf(0x1200).length, 2);

  // Respects limit and sets queryLimited
  const limited = prog.allCallersOf(0x1200n, 1);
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

  const res = prog.indirectCallersOf(0x1200n);
  assert.equal(res.length, 1);
  assert.equal(res.complete, false, 'indirectCallersOf must report incomplete when refsCapped is true');

  const all = prog.allCallersOf(0x1200n);
  assert.equal(all.length, 1);
  assert.equal(all.complete, false, 'allCallersOf must report incomplete when refsCapped is true');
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
