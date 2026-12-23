import assert from 'node:assert/strict';
import {
  collectCxxRttiGoalSeeds,
  extractGoalTerms,
  isDisplayOrLogLeaf,
  scoreQualifiedClassSpecificity,
  splitIdentifierTokens,
} from '../js/analysis/cxx/rtti-goal-seeder.js';
import { ProgramIndex } from '../js/program.js';
import { pinpointFunction } from '../js/pinpoint/location-function.js';
import { parseGoal } from '../js/goals.js';
import { vendorOf, vendorConflicts } from '../js/vendors.js';

// 1. Token splitting & segment specificity (pure IR math)
{
  assert.deepEqual(splitIdentifierTokens('LayerDialogDidExchMedal'), ['layer', 'dialog', 'did', 'exch', 'medal']);
  assert.deepEqual(splitIdentifierTokens('Coin'), ['coin']);

  const exact = scoreQualifiedClassSpecificity(['coin'], 'App::Core::Coin::Default');
  const compound = scoreQualifiedClassSpecificity(['coin'], 'RequestBuyCoin');
  const deepCompound = scoreQualifiedClassSpecificity(['medal'], 'LayerDialogDidExchMedal');
  assert.equal(exact, 1.0, 'exact standalone :: segment should score 1.0');
  assert.ok(exact > compound, 'exact segment must outrank 3-word compound identifier');
  assert.ok(compound > deepCompound, '3-word compound must outrank 5-word compound');
}

// 2. extractGoalTerms properly extracts goal.text and object-form extraTerms without stringifying [object Object]
{
  const goal = parseGoal('medal');
  const terms = extractGoalTerms(goal);
  assert.ok(terms.primary.includes('medal'), 'user-typed goal.text must be in primary terms');
  assert.ok(!terms.all.includes('object'), 'must never stringify { word, weight } objects into "object"');
}

// 3. collectCxxRttiGoalSeeds ranks exact-segment core class + substantial non-leaf method #1
{
  const goal = parseGoal('medal');
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: new BigUint64Array([0x2104n, 0x2108n, 0x210cn]),
    callTo: new BigUint64Array([0x3000n, 0x3100n, 0x3200n]),
    words: 2048,
    kinds: new Uint8Array(2048),
  }, {
    functionCount: 4,
    functionAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (a >= 0x1000n && a < 0x1200n) return { start: 0x1000n, end: 0x1200n }; // compound class method
      if (a >= 0x2000n && a < 0x2040n) return { start: 0x2000n, end: 0x2040n }; // 64B asset leaf
      if (a >= 0x2100n && a < 0x2a00n) return { start: 0x2100n, end: 0x2a00n }; // 2304B core logic
      if (a >= 0x2b00n && a < 0x2b10n) return { start: 0x2b00n, end: 0x2b10n }; // 16B trivial stub
      return null;
    },
  });

  const cxxRtti = {
    classes: [
      {
        className: 'LayerDialogDidExchMedal',
        methods: [{ fnVa: 0x1000n, slotIndex: 0 }],
      },
      {
        className: 'App::System::Medal::Default',
        methods: [
          { fnVa: 0x2b00n, slotIndex: 0 }, // 16B stub -> skipped
          { fnVa: 0x2000n, slotIndex: 1 }, // asset leaf -> demoted
          { fnVa: 0x2100n, slotIndex: 2 }, // 2304B logic with 3 callees -> #1
        ],
      },
    ],
    byFunction: new Map([
      [0x1000n, { primaryOwner: 'LayerDialogDidExchMedal' }],
      [0x2b00n, { primaryOwner: 'App::System::Medal::Default' }],
      [0x2000n, { primaryOwner: 'App::System::Medal::Default' }],
      [0x2100n, { primaryOwner: 'App::System::Medal::Default' }],
    ]),
  };
  const stringsByFunc = new Map([
    [0x2000n, ['ui/medal.png', 'ui/medal.plist']],
    [0x2100n, []],
  ]);

  const seeds = collectCxxRttiGoalSeeds(goal, {
    cxxRtti,
    program: prog,
    vendorOf,
    vendorConflicts,
    stringsByFunc,
  });
  assert.equal(seeds.length, 3, '16B stub should be skipped');
  assert.equal(seeds[0].addr, 0x2100n, 'core logic method in exact-segment class must rank #1');
  assert.ok(isDisplayOrLogLeaf(stringsByFunc.get(0x2000n)));

  // REG-RTTI-REUSE: a second query or symbol correction must never inherit
  // the first goal's match even though the class object itself is unchanged.
  const cls = { className:'Inventory::Medal<Trophy>', methods:[{ fnVa:0x2100n, slotIndex:2 }] };
  const lookup = text => collectCxxRttiGoalSeeds(parseGoal(text), { cxxRtti:{ classes:[cls] }, program:prog });
  assert.equal(lookup('medal').length, 1);
  assert.equal(lookup('velocity').length, 0);
  cls.className = 'Motion::Velocity';
  assert.equal(lookup('medal').length, 0);
  assert.equal(lookup('velocity').length, 1);

  // Verify ranking survives fuse() inside pinpointFunction
  const res = await pinpointFunction({
    goal,
    ranked: [],
    program: prog,
    cxxRtti,
    stringsByFunc,
    functionCount: 10000,
  });
  assert.equal(res.candidates[0].addr, 0x2100n, 'core logic method must remain #1 after fuse()');
  const cLeaf = res.candidates.find((c) => c.addr === 0x2000n);
  const cCompound = res.candidates.find((c) => c.addr === 0x1000n);
  assert.ok(res.candidates[0].fusion.logOdds > cLeaf.fusion.logOdds, 'logic method must outrank display leaf after fuse()');
  assert.ok(res.candidates[0].fusion.logOdds > cCompound.fusion.logOdds, 'exact segment class must outrank compound class after fuse()');
}

console.log('rtti-goal-seeder.test.mjs: ALL PASS');

// 4. STL smart-pointer control blocks are rejected & template arguments are discounted below real classes
import { isStlControlBlockClass } from '../js/analysis/cxx/rtti-goal-seeder.js';
{
  assert.equal(isStlControlBlockClass('std::__1::__shared_ptr_emplace<App::EXPChange, std::__1::allocator<App::EXPChange>>'), true);
  assert.equal(isStlControlBlockClass('std::__1::__shared_ptr_pointer<App::EventTimer *, std::__1::default_delete<App::EventTimer>>'), true);
  assert.equal(isStlControlBlockClass('App::EXPChange'), false);

  assert.equal(
    scoreQualifiedClassSpecificity(['exp'], 'std::__1::__shared_ptr_emplace<App::EXPChange, std::__1::allocator<App::EXPChange>>'),
    0,
    'STL shared_ptr control block must score 0',
  );
  const realClassScore = scoreQualifiedClassSpecificity(['crystal'], 'App::CrystalManager');
  const templateArgScore = scoreQualifiedClassSpecificity(['crystal'], 'ProtocolBase(<ProtocolInitCrystal, NullType>)');
  assert.ok(realClassScore > templateArgScore, 'real owning class must outrank template-argument-only match');
}
console.log('rtti-goal-seeder.test.mjs (STL & template args): ALL PASS');


// Lambda closure vs real non-lambda class & matchText fallback hygiene
{
  const realScore = scoreQualifiedClassSpecificity({ primary: ['damage'], secondary: [] }, 'Combat::DealDamage::Element');
  const lambdaScore = scoreQualifiedClassSpecificity({ primary: ['damage'], secondary: [] }, 'DelayFuncCaller::Tutorial::damage::$_0::lambda::allocator::_EE');
  assert.ok(realScore > lambdaScore, `real non-lambda class (${realScore}) must strictly outrank lambda closure (${lambdaScore})`);
  assert.ok(lambdaScore > 0, 'lambda closure should remain nonzero fallback when no real class exists');

  const seeds = collectCxxRttiGoalSeeds(
    { text: 'custom', id: 'free' },
    {
      cxxRtti: {
        classes: [
          { className: 'ProtocolBase<CustomPayload>', methods: [0x1000n] },
          { className: 'CustomHandler::$_0::allocator::_EE', methods: [0x2000n] },
          { className: 'CustomLogic', methods: [0x3000n] },
        ],
        byFunction: new Map(),
      },
      matchText: (_goal, text) => ({ score: text.toLowerCase().includes('custom') ? 1.0 : 0 }),
    },
  );
  assert.equal(seeds[0]?.addr, 0x3000n, 'non-lambda outer class must rank #1 even via matchText fallback');
}

console.log('rtti-goal-seeder.test.mjs (lambda & fallback): ALL PASS');

// Cross-compiler (GCC/MSVC) lambdas, MSVC STL control blocks, operator<< safety
{
  assert.equal(isStlControlBlockClass('std::_Ref_count_obj2<PlayerHealth>'), true);
  assert.equal(isStlControlBlockClass('std::_Func_impl_no_alloc<MyLambda, void>'), true);
  assert.equal(isStlControlBlockClass('std::_Function_handler<void(), MyLambda>'), true);
  const gccLambda = scoreQualifiedClassSpecificity({ primary: ['damage'], secondary: [] }, 'Combat::{lambda(int)#1}::damage');
  const msvcLambda = scoreQualifiedClassSpecificity({ primary: ['damage'], secondary: [] }, 'Combat::<lambda_1>::damage');
  const normal = scoreQualifiedClassSpecificity({ primary: ['damage'], secondary: [] }, 'Combat::DealDamage');
  assert.ok(normal > gccLambda && normal > msvcLambda, 'non-lambda class must outrank GCC/MSVC lambdas');
  const opScore = scoreQualifiedClassSpecificity({ primary: ['stream'], secondary: [] }, 'Stream::operator<<');
  assert.ok(opScore > 0, 'operator<< must not corrupt stripTemplateArgs');
}
console.log('rtti-goal-seeder.test.mjs (cross-compiler): ALL PASS');
