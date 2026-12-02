import assert from 'node:assert/strict';
import {
  classifyDisplayOrLogLeaf,
  collectCxxRttiGoalSeeds,
  collectIndirectCallers,
  collectReaderToWriterSeeds,
  propagateCallGraphContext,
} from '../js/analysis/func-context-propagation.js';
import { ProgramIndex } from '../js/program.js';
import { pinpointFunction } from '../js/pinpoint-legacy.js';
import { parseGoal } from '../js/goals.js';


function mockSymbols(starts) {
  return {
    functionCount: starts.length,
    functionAt(addr) {
      for (let i = starts.length - 1; i >= 0; i--) {
        if (addr >= starts[i]) {
          return { start: starts[i], end: i + 1 < starts.length ? starts[i + 1] : starts[i] + 0x100n };
        }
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

// 2. ProgramIndex.indirectCallersOf merges direct calls + ADRP+ADD function-pointer refs
{
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: new BigUint64Array([0x1104n]),
    callTo: new BigUint64Array([0x1200n]),
    refFrom: new BigUint64Array([0x1308n, 0x1204n]),
    refTo: new BigUint64Array([0x1200n, 0x1200n]),
    refKind: new Uint8Array([1, 1]),
    words: 256,
    kinds: new Uint8Array(256),
  }, mockSymbols([0x1100n, 0x1200n, 0x1300n]));

  const direct = prog.callersOf(0x1200n);
  assert.equal(direct.length, 1);
  assert.equal(direct[0].addr, 0x1100n);

  const indirect = prog.indirectCallersOf(0x1200n);
  assert.equal(indirect.length, 2, 'should include both direct call and ADRP+ADD func-ptr ref (excluding self)');
  assert.deepEqual(
    indirect.map((x) => ({ addr: x.addr, via: x.via })),
    [
      { addr: 0x1100n, via: 'call' },
      { addr: 0x1300n, via: 'func-ptr' },
    ],
  );
}

// 3. collectCxxRttiGoalSeeds ranks core logic class/method above UI class & asset leaf
{
  const goal = parseGoal('coin');
  const cxxRtti = {
    classes: [
      {
        className: 'LayerDialogBuyCoin',
        baseClassNames: ['Layer'],
        methods: [{ fnVa: 0x2000n, slotIndex: 0 }],
      },
      {
        className: 'App::System::Coin::Default',
        baseClassNames: ['App::System::Coin::Interface'],
        methods: [
          { fnVa: 0x3000n, slotIndex: 3 }, // asset loader
          { fnVa: 0x3100n, slotIndex: 9 }, // core logic with RMW
        ],
      },
    ],
  };
  const rmwByFunc = new Map([[0x3100n, 3]]);
  const stringsByFunc = new Map([
    [0x2000n, ['ui/buy_coin.png']],
    [0x3000n, ['ui/coin_icon.png', 'ui/coin_icon.plist']],
    [0x3100n, []],
  ]);
  const seeds = collectCxxRttiGoalSeeds(goal, {
    cxxRtti,
    matchText: (g, text) => (/coin/i.test(text) ? { score: 0.9 } : null),
    rmwByFunc,
    stringsByFunc,
  });
  assert.equal(seeds.length, 3);
  assert.equal(seeds[0].addr, 0x3100n, 'core class RMW method must rank 1st ahead of UI class and asset leaf');
}

// 4. collectReaderToWriterSeeds correlates classFields RMW writers
{
  const classFields = {
    byClass: new Map([
      ['App::System::Balance', {
        fields: [
          { offset: 0x28, hasRmw: false, functions: [0x4000n] },
          { offset: 0x28, hasRmw: true, rmwCount: 2, writerFunctions: [0x4100n] },
        ],
      }],
    ]),
  };
  const rw = collectReaderToWriterSeeds(new Set(['App::System::Balance']), { classFields });
  assert.equal(rw.length, 1);
  assert.equal(rw[0].addr, 0x4100n);
  assert.equal(rw[0].offset, 0x28);
}

// 5. propagateCallGraphContext bridges across ADRP+ADD func-ptr references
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

// 6. pinpointFunction works end-to-end with zero ranked strings when cxxRtti has matching class
{
  const goal = parseGoal('coin');
  const cxxRtti = {
    classes: [
      {
        className: 'App::System::Coin::Default',
        baseClassNames: [],
        methods: [{ fnVa: 0x6100n, slotIndex: 2 }],
      },
    ],
    byFunction: new Map([[0x6100n, { primaryOwner: 'App::System::Coin::Default', slotIndex: 2 }]]),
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
}

console.log('func-context-propagation.test.mjs: ALL PASS');
