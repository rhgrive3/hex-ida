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

console.log('indirect-callers.test.mjs: ALL PASS');
