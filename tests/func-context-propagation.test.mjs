import assert from 'node:assert/strict';
import {
  classifyDisplayOrLogLeaf,
  collectCxxRttiGoalSeeds,
  collectIndirectCallers,
  collectReaderToWriterSeeds,
  collectSharedDataWriterSeeds,
  propagateCallGraphContext,
} from '../js/analysis/func-context-propagation.js';
import { ProgramIndex } from '../js/program.js';
import { pinpointFunction } from '../js/pinpoint-legacy.js';
import { parseGoal } from '../js/goals.js';
import { vendorOf, vendorConflicts } from '../js/vendors.js';

function mockSymbols(starts, defaultSize = 0x100n) {
  return {
    functionCount: starts.length,
    functionAt(addr) {
      for (let i = starts.length - 1; i >= 0; i--) {
        const s = starts[i];
        const e = i + 1 < starts.length ? starts[i + 1] : s + defaultSize;
        if (addr >= s && addr < e) return { start: s, end: e };
      }
      return null;
    },
  };
}

// 1. classifyDisplayOrLogLeaf
{
  const uiLeaf = classifyDisplayOrLogLeaf(['assets/hud_icon.png', 'assets/hud_icon.plist'], 0);
  assert.equal(uiLeaf.isDisplayLeaf, true, 'pure asset leaf with 0 RMW should be flagged as display leaf');

  const logLeaf = classifyDisplayOrLogLeaf(['[WARN] mismatch %d', 'ERROR: invalid state'], 0);
  assert.equal(logLeaf.isDisplayLeaf, true, 'pure log leaf with 0 RMW should be flagged as display leaf');

  const logicWithRmw = classifyDisplayOrLogLeaf(['assets/hud_icon.png'], 2);
  assert.equal(logicWithRmw.isDisplayLeaf, false, 'function with RMW hits should not be flagged as display-only leaf');
}

// 2. ProgramIndex.indirectCallersOf merges direct calls + ADRP+ADD func-ptr refs on entry points only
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
  assert.equal(direct[0].addr, 0x1100n);

  const indirect = prog.indirectCallersOf(0x1200n);
  assert.equal(indirect.length, 2, 'should include direct call + func-ptr ref to entry (excluding self)');
  assert.deepEqual(
    indirect.map((x) => ({ addr: x.addr, via: x.via })),
    [
      { addr: 0x1100n, via: 'call' },
      { addr: 0x1300n, via: 'func-ptr' },
    ],
  );

  // Mid-function address must NOT attach func-ptr refs
  const mid = prog.indirectCallersOf(0x1208n);
  assert.equal(mid.length, 0, 'non-entry address must not treat data/mid-fn refs as func-ptr callers');
}

// 3. collectCxxRttiGoalSeeds: demotes 3rd-party vendor/UI classes, skips tiny stubs & inherited base methods
{
  const goal = parseGoal('timer');
  const prog = new ProgramIndex({
    vmAddr: 0x2000n,
    words: 2048,
    kinds: new Uint8Array(2048),
  }, {
    functionCount: 4,
    functionAt(addr) {
      if (addr === 0x2000n) return { start: 0x2000n, end: 0x2100n };
      if (addr === 0x3000n) return { start: 0x3000n, end: 0x3010n }; // 16B trivial stub
      if (addr === 0x3100n) return { start: 0x3100n, end: 0x3400n }; // 768B logic method
      if (addr === 0x3500n) return { start: 0x3500n, end: 0x3600n }; // inherited base
      return null;
    },
  });
  const cxxRtti = {
    classes: [
      {
        className: 'cocos2d::CCProgressTimer',
        baseClassNames: ['cocos2d::CCNode'],
        methods: [{ fnVa: 0x2000n, slotIndex: 0 }],
      },
      {
        className: 'App::SessionTimer',
        baseClassNames: ['cocos2d::CCObject'],
        methods: [
          { fnVa: 0x3500n, slotIndex: 0 }, // inherited CCObject method
          { fnVa: 0x3000n, slotIndex: 1 }, // trivial 16B destructor/stub
          { fnVa: 0x3100n, slotIndex: 2 }, // real 768B timer logic with RMW
        ],
      },
    ],
    byFunction: new Map([
      [0x2000n, { primaryOwner: 'cocos2d::CCProgressTimer' }],
      [0x3500n, { primaryOwner: 'cocos2d::CCObject' }],
      [0x3000n, { primaryOwner: 'App::SessionTimer' }],
      [0x3100n, { primaryOwner: 'App::SessionTimer' }],
    ]),
  };
  const seeds = collectCxxRttiGoalSeeds(goal, {
    cxxRtti,
    program: prog,
    vendorOf,
    vendorConflicts,
    matchText: (g, text) => (/timer/i.test(text) ? { score: 0.9 } : null),
    rmwByFunc: new Map([[0x3100n, 2]]),
  });
  assert.equal(seeds.length, 2, 'should filter out inherited CCObject method and 16B trivial stub');
  assert.equal(seeds[0].addr, 0x3100n, 'app class logic method should outrank 3rd-party cocos2d::CCProgressTimer');
}

// 4. collectReaderToWriterSeeds correlates classFields RMW writers
{
  const classFields = {
    byClass: new Map([
      ['App::Balance', {
        fields: [
          { offset: 0x28, hasRmw: false, functions: [0x4000n] },
          { offset: 0x28, hasRmw: true, rmwCount: 2, writerFunctions: [0x4100n] },
        ],
      }],
    ]),
  };
  const rw = collectReaderToWriterSeeds(new Set(['App::Balance']), { classFields });
  assert.equal(rw.length, 1);
  assert.equal(rw[0].addr, 0x4100n);
  assert.equal(rw[0].offset, 0x28);
}

// 5. collectSharedDataWriterSeeds bridges Reader UI function -> Writer logic function via shared global
{
  // 0x5100 (UI reader) and 0x5200 (stringless RMW writer) both reference global singleton 0x90000
  const prog = new ProgramIndex({
    vmAddr: 0x5000n,
    refFrom: new BigUint64Array([0x5104n, 0x5208n]),
    refTo: new BigUint64Array([0x90000n, 0x90000n]),
    refKind: new Uint8Array([1, 1]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x5100n, 0x5200n]));

  const shared = collectSharedDataWriterSeeds([{ addr: 0x5100n, name: 'UIReader' }], {
    program: prog,
    rmwByFunc: new Map([[0x5200n, 3]]),
  });
  assert.equal(shared.length, 1, 'should find RMW writer co-referencing the same low-fanout global data');
  assert.equal(shared[0].addr, 0x5200n);
  assert.equal(shared[0].dataAddr, 0x90000n);
}

// 6. propagateCallGraphContext bridges across ADRP+ADD func-ptr references
{
  const prog = new ProgramIndex({
    vmAddr: 0x5000n,
    callFrom: new BigUint64Array([0x5204n]),
    callTo: new BigUint64Array([0x5300n]),
    refFrom: new BigUint64Array([0x5104n]),
    refTo: new BigUint64Array([0x5200n]),
    refKind: new Uint8Array([1]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x5100n, 0x5200n, 0x5300n]));

  const up = collectIndirectCallers(0x5200n, { program: prog });
  assert.equal(up.length, 1);
  assert.equal(up[0].addr, 0x5100n);
  assert.equal(up[0].via, 'func-ptr');

  const prop = propagateCallGraphContext([{ addr: 0x5300n, name: 'Leaf', score: 0.8 }], {
    program: prog,
    maxHops: 2,
  });
  const addrs = prop.map((x) => x.addr);
  assert.ok(addrs.includes(0x5200n), '1-hop direct caller should be reached');
  assert.ok(addrs.includes(0x5100n), '2-hop func-ptr caller should be reached across indirect bridge');
}

// 7. pinpointFunction works end-to-end with zero ranked strings when cxxRtti has matching class
{
  const goal = parseGoal('coin');
  const cxxRtti = {
    classes: [
      {
        className: 'App::CoinWallet',
        baseClassNames: [],
        methods: [{ fnVa: 0x6100n, slotIndex: 2 }],
      },
    ],
    byFunction: new Map([[0x6100n, { primaryOwner: 'App::CoinWallet', slotIndex: 2 }]]),
  };
  const res = await pinpointFunction({
    goal,
    ranked: [],
    cxxRtti,
    wasmAnalysis: { cxxRtti, rmw: { hits: [{ fnVa: 0x6100n, offset: 0x10 }] } },
    functionCount: 1000,
  });
  assert.ok(res.candidates.length >= 1, 'pinpointFunction should produce candidates from cxxRtti even when ranked is empty');
  assert.equal(res.candidates[0].addr, 0x6100n);
  // Ensure no bogus fn-too-large evidence is ever emitted for display leaves
  assert.ok(!res.candidates[0].evidence.some((e) => e.code === 'fn-too-large'));
}

console.log('func-context-propagation.test.mjs: ALL PASS');

// 8. fuse() preserves differentiation between display leaf and non-display RMW logic in same RTTI class
import { buildRmwCountByFunction } from '../js/analysis/func-context-propagation.js';
import { roleProofText } from '../js/narrate.js';
import { evidence } from '../js/evidence.js';
{
  const goal = parseGoal('coin');
  const cxxRtti = {
    classes: [
      {
        className: 'App::CoinService',
        baseClassNames: [],
        methods: [
          { fnVa: 0x7100n, slotIndex: 0 }, // display leaf (.png)
          { fnVa: 0x7200n, slotIndex: 1 }, // non-display RMW logic
        ],
      },
    ],
    byFunction: new Map([
      [0x7100n, { primaryOwner: 'App::CoinService', slotIndex: 0 }],
      [0x7200n, { primaryOwner: 'App::CoinService', slotIndex: 1 }],
    ]),
  };
  const stringsByFunc = new Map([
    [0x7100n, ['ui/coin_icon.png', 'ui/coin_icon.plist']],
    [0x7200n, []],
  ]);
  const res = await pinpointFunction({
    goal,
    ranked: [],
    cxxRtti,
    stringsByFunc,
    wasmAnalysis: { cxxRtti, rmw: { hits: [{ fnVa: 0x7200n, offset: 0x10 }] } },
    functionCount: 1000,
  });
  const cLeaf = res.candidates.find((c) => c.addr === 0x7100n);
  const cLogic = res.candidates.find((c) => c.addr === 0x7200n);
  assert.ok(cLeaf && cLogic, 'both candidates should be present');
  assert.ok(cLogic.fusion.logOdds > cLeaf.fusion.logOdds, 'RMW logic method must strictly outrank display leaf after fuse()');

  // Verify x86Rmw ingestion
  const x86Map = buildRmwCountByFunction({ x86Rmw: { hits: [{ fnVa: 0x8100n }] } });
  assert.equal(x86Map.get(0x8100n), 1, 'buildRmwCountByFunction must include x86Rmw hits');

  // Verify honest narration for all 3 new evidence codes
  for (const code of ['fn-funcptr-ref', 'fn-cg-neighbor', 'fn-shared-data-writer']) {
    const ev = evidence(code, 0.7, {});
    const txt = roleProofText ? roleProofText(ev) : null;
    if (typeof roleProofText === 'function') {
      assert.ok(txt && txt.length > 0, `roleProofText should render ${code}`);
    }
  }
}
console.log('func-context-propagation.test.mjs (extended): ALL PASS');

// 9. Raw scanner RMW { loadOff } resolution via textVa + program.functionStartOf & numeric target in indirectCallersOf
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    architecture: 'x86_64',
    refFrom: new BigUint64Array([0x1308n]),
    refTo: new BigUint64Array([0x1200n]),
    refKind: new Uint8Array([1]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  // Numeric target should still match BigInt functionStartOf
  const numCallers = prog.indirectCallersOf(0x1200);
  assert.equal(numCallers.length, 1, 'indirectCallersOf should accept numeric target and find func-ptr caller');
  assert.equal(numCallers[0].via, 'func-ptr');

  // Raw { loadOff } hits (as emitted by scanArm64RmwFields / wasm-suite.js) resolve to containing function
  const rawRmwMap = buildRmwCountByFunction(
    { textVa: 0x1000n, rmw: { hits: [{ loadOff: 0x210 }, { storeOff: 0x220 }] } },
    { program: prog },
  );
  assert.equal(rawRmwMap.get(0x1200n), 2, 'buildRmwCountByFunction must resolve raw loadOff/storeOff via textVa + program.functionStartOf');
}
console.log('func-context-propagation.test.mjs (round 3): ALL PASS');
