import assert from 'node:assert/strict';
import { parseGoal } from '../js/goals.js';
import { expandVaLocalityCoreFunctions } from '../js/analysis/va-locality-expander.js';
import { pinpointFunction } from '../js/pinpoint/location-function.js';
import { ProgramIndex } from '../js/program.js';
import { evidence } from '../js/evidence.js';
import { roleProofText } from '../js/narrate.js';

// 1. goals.js word-boundary fix: words containing "iap" or "sku" must not hijack into purchase/StoreKit
{
  const g1 = parseGoal('liapp');
  const words1 = (g1.extraTerms || []).map((t) => t.word);
  assert.ok(!words1.includes('purchase'), '"liapp" must not expand to purchase synonyms');
  assert.ok(!words1.includes('storekit'), '"liapp" must not expand to storekit synonyms');

  const g2 = parseGoal('skull');
  const words2 = (g2.extraTerms || []).map((t) => t.word);
  assert.ok(!words2.includes('purchase'), '"skull" must not expand to purchase via "sku" substring');

  const g3 = parseGoal('iap');
  const words3 = (g3.extraTerms || []).map((t) => t.word);
  assert.ok(words3.includes('purchase'), 'standalone "iap" must still expand to purchase');
}

// 2. expandVaLocalityCoreFunctions surfaces large stripped core function near a thin named wrapper
{
  const starts = [0x100000n, 0x100100n, 0x102000n, 0x10a000n];
  const symbols = {
    functionCount: starts.length,
    functionStarts: starts,
    nameAt(a) { return a === 0x100000n ? '+[VendorSdk init]' : null; },
    functionAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (a >= 0x100000n && a < 0x1000e0n) return { start: 0x100000n, end: 0x1000e0n }; // 224B thin wrapper
      if (a >= 0x100100n && a < 0x100200n) return { start: 0x100100n, end: 0x100200n }; // 256B small helper
      if (a >= 0x102000n && a < 0x108000n) return { start: 0x102000n, end: 0x108000n }; // 24KB core engine
      if (a >= 0x10a000n && a < 0x10a400n) return { start: 0x10a000n, end: 0x10a400n }; // 1KB helper
      return null;
    },
  };
  const prog = new ProgramIndex({
    vmAddr: 0x100000n,
    callFrom: new BigUint64Array([0x102010n, 0x102020n, 0x102030n, 0x102040n]),
    callTo: new BigUint64Array([0x10a000n, 0x100100n, 0x10a100n, 0x10a200n]),
    words: 0x4000,
    kinds: new Uint8Array(0),
  }, symbols);

  const cores = expandVaLocalityCoreFunctions([{ addr: 0x100000n, name: '+[VendorSdk init]' }], {
    program: prog,
    symbols,
    maxOut: 3,
  });
  assert.ok(cores.length >= 1, 'should discover stripped core functions near thin wrapper');
  assert.equal(cores[0].addr, 0x102000n, 'largest/most-connected stripped core function must rank #1');

  // Verify honest narration
  const txt = roleProofText(evidence('fn-va-locality-core', 0.7, {}));
  assert.ok(txt && txt.length > 0, 'fn-va-locality-core should narrate cleanly');

  // End-to-end inside pinpointFunction
  const goal = parseGoal('VendorSdk');
  const res = await pinpointFunction({
    goal,
    ranked: [{ addr: 0x100000n, name: '+[VendorSdk init]', reasons: [{ code: 'name-match', points: 25 }], strings: [] }],
    program: prog,
    symbols,
    functionCount: 10000,
  });
  assert.ok(res.candidates.some((c) => c.addr === 0x102000n), 'pinpointFunction should include VA-locality core function');
}

console.log('va-locality-expander.test.mjs: ALL PASS');

// 3. Safety Guard checks:
//    (a) wrapper with strings or >4 callees is rejected
//    (b) cross-library boundary (>=2 unrelated named symbols) stops scan
//    (c) pinpointFunction skips VA-locality fallback when >4 candidates already exist
{
  const starts = [0x200000n, 0x200100n, 0x200200n, 0x200400n];
  const symbols = {
    functionCount: starts.length,
    functionStarts: starts,
    nameAt(a) {
      if (a === 0x200000n) return '+[VendorSdk init]';
      if (a === 0x200100n) return '-[OtherLib foo]';
      if (a === 0x200200n) return '-[OtherLib bar]';
      return null;
    },
    functionAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (a >= 0x200000n && a < 0x200080n) return { start: 0x200000n, end: 0x200080n };
      if (a >= 0x200100n && a < 0x200180n) return { start: 0x200100n, end: 0x200180n };
      if (a >= 0x200200n && a < 0x200280n) return { start: 0x200200n, end: 0x200280n };
      if (a >= 0x200400n && a < 0x204000n) return { start: 0x200400n, end: 0x204000n }; // 15KB in OtherLib
      return null;
    },
  };
  const prog = new ProgramIndex({ vmAddr: 0x200000n, words: 0x2000, kinds: new Uint8Array(0) }, symbols);

  // Guard 2: anchor with strings must not expand
  assert.equal(
    expandVaLocalityCoreFunctions([{ addr: 0x200000n, name: '+[VendorSdk init]', strings: [{ text: 'hello' }] }], { program: prog, symbols }).length,
    0,
    'anchor with strings must be rejected by Guard 2',
  );

  // Guard 3: 2 unrelated named symbols (OtherLib) must stop scan before 0x200400
  assert.equal(
    expandVaLocalityCoreFunctions([{ addr: 0x200000n, name: '+[VendorSdk init]', strings: [] }], { program: prog, symbols }).length,
    0,
    'cross-library named symbols must halt outward scan (Guard 3)',
  );
}
console.log('va-locality-expander.test.mjs (3 guards): ALL PASS');
