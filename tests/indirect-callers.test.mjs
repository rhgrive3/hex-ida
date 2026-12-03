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

// 1. Merges direct BL/B calls + ADRP+ADD func-ptr refs to function entry (excluding self & mid-fn refs)
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: new BigUint64Array([0x1104n]),
    callTo: new BigUint64Array([0x1200n]),
    refFrom: new BigUint64Array([0x1308n, 0x1204n, 0x1310n]),
    refTo: new BigUint64Array([0x1200n, 0x1200n, 0x1208n]),
    refKind: new Uint8Array([1, 1, 1]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  const direct = prog.callersOf(0x1200n);
  assert.equal(direct.length, 1);

  const indirect = prog.indirectCallersOf(0x1200n);
  assert.deepEqual(
    indirect.map((x) => ({ addr: x.addr, via: x.via })),
    [
      { addr: 0x1100n, via: 'call' },
      { addr: 0x1300n, via: 'func-ptr' },
    ],
  );
  assert.equal(indirect.complete, true);

  // Accepts numeric target too
  assert.equal(prog.indirectCallersOf(0x1200).length, 2);

  // Mid-function address must NOT attach func-ptr refs
  assert.equal(prog.indirectCallersOf(0x1208n).length, 0);
}

// 2. Completeness reflects refsCapped when refs are consulted
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    refFrom: new BigUint64Array([0x1308n]),
    refTo: new BigUint64Array([0x1200n]),
    refKind: new Uint8Array([1]),
    refsCapped: true,
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  const res = prog.indirectCallersOf(0x1200n);
  assert.equal(res.length, 1);
  assert.equal(res.complete, false, 'must report incomplete when refsCapped is true');
}

console.log('indirect-callers.test.mjs: ALL PASS');
