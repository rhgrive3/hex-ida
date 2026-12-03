import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WorkBudget, AbortError } from '../js/platform/work-budget.js';
import {
  discoverCocitationHubClusters,
  discoverCocitationHubClustersAsync,
} from '../js/analysis/cocitation-clusters.js';
import { accessorKind, parseGoal } from '../js/goals.js';
import { pinpoint } from '../js/pinpoint.js';
import { learnVendors, vendorOf } from '../js/vendors.js';
import { recoverCxxQueryMembers } from '../js/analysis/cxx/query-recovery.js';

// 1. T6: WorkBudget determinism & AbortError
{
  const b = new WorkBudget({ maxUnits: 10 });
  assert.equal(b.remaining, 10);
  assert.equal(b.exhausted, false);
  assert.equal(b.trySpend(4), true);
  assert.equal(b.remaining, 6);
  assert.equal(b.trySpend(7), false);
  assert.equal(b.exhausted, true);
  assert.equal(b.remaining, 0);

  const ac = new AbortController();
  const bAbort = new WorkBudget({ maxUnits: 100, signal: ac.signal });
  ac.abort();
  assert.throws(() => bAbort.spend(1), (err) => err instanceof AbortError || err.name === 'AbortError');
}

// 2. T6: Zero wall-clock decision cutoffs in WO-3 Stage C modules
{
  for (const rel of [
    'js/platform/work-budget.js',
    'js/pinpoint/location-function.js',
    'js/analysis/cocitation-clusters.js',
    'js/analysis/cxx/query-recovery.js',
  ]) {
    const src = fs.readFileSync(rel, 'utf8');
    assert.ok(!/\bDate\.now\s*\(/.test(src), `${rel} must not use Date.now() decision cutoffs`);
    assert.ok(!/\bperformance\.now\s*\(/.test(src), `${rel} must not use performance.now() decision cutoffs`);
  }
}

// 3. T7: cocitation-clusters high fan-in exclusion, WorkBudget, and async chunking
{
  const starts = [0x10000n, 0x11000n, 0x12000n, 0x12100n, 0x12200n, 0x12300n, 0x13000n, 0x14000n];
  const fnRange = new Map([
    [0x10000n, { start: 0x10000n, end: 0x10200n }],
    [0x11000n, { start: 0x11000n, end: 0x11400n }], // hub (1024 bytes)
    [0x12000n, { start: 0x12000n, end: 0x12100n }],
    [0x12100n, { start: 0x12100n, end: 0x12200n }],
    [0x12200n, { start: 0x12200n, end: 0x12300n }],
    [0x12300n, { start: 0x12300n, end: 0x12400n }],
    [0x13000n, { start: 0x13000n, end: 0x13080n }], // low-fanout helper (3 callers)
    [0x14000n, { start: 0x14000n, end: 0x14080n }], // high-fanin utility (600 callers)
  ]);
  const callees = new Map([
    [0x11000n, [0x12000n, 0x12100n, 0x12200n, 0x12300n, 0x13000n, 0x14000n]],
    [0x12000n, [0x13000n, 0x14000n]],
    [0x12100n, [0x13000n, 0x14000n]],
    [0x12200n, [0x13000n, 0x14000n]],
  ]);
  const callCounts = new Map([
    [0x11000n, 1],
    [0x12000n, 1],
    [0x12100n, 1],
    [0x12200n, 1],
    [0x12300n, 1],
    [0x13000n, 3],
    [0x14000n, 600], // >= 500 absolute cap
  ]);
  const program = {
    symbols: { functionCount: 10000 },
    refFrom: new BigUint64Array([0x10020n, 0x10024n]),
    refTo: new BigUint64Array([0x11000n, 0x14000n]),
    functionStartOf: (va) => {
      for (const s of starts) {
        const r = fnRange.get(s);
        if (va >= r.start && va < r.end) return s;
      }
      return null;
    },
    functionRange: (va) => fnRange.get(va) || null,
    calleesOf: (va) => (callees.get(va) || []).map((a) => ({ addr: a, count: 1 })),
    callCountOf: (va) => callCounts.get(va) || 0,
  };
  const cxxRtti = {
    byFunction: new Map([
      [0x10000n, { primaryOwner: 'App::Controller::onStart::$_0' }],
    ]),
  };

  const syncRes = discoverCocitationHubClusters({ program, cxxRtti });
  assert.equal(syncRes.clusters.length, 1);
  assert.equal(syncRes.partial, false);
  assert.ok(syncRes.stats.excludedHighFanInCount >= 1, 'high fan-in utility must be excluded');
  assert.ok(syncRes.excludedHighFanIn.some((e) => e.addr === 0x14000n && e.callCount === 600));
  // Ensure 0x14000n is never included as a subcluster helper
  assert.ok(syncRes.clusters[0].subClusters.every((sc) => sc.helperVa !== 0x14000n));

  // Tight WorkBudget triggers deterministic partial=true, reason='budget'
  const tight = discoverCocitationHubClusters({
    program,
    cxxRtti,
    budget: new WorkBudget({ maxUnits: 1 }),
  });
  assert.equal(tight.partial, true);
  assert.equal(tight.reason, 'budget');

  // Async chunked variant yields and matches sync result
  let yieldCount = 0;
  const asyncRes = await discoverCocitationHubClustersAsync({
    program,
    cxxRtti,
    chunkUnits: 1,
    yieldFn: async () => { yieldCount++; },
  });
  assert.ok(yieldCount >= 1, 'async discovery must yield between chunks');
  assert.equal(asyncRes.clusters.length, syncRes.clusters.length);
  assert.equal(asyncRes.clusters[0].hubVa, syncRes.clusters[0].hubVa);
  assert.equal(asyncRes.stats.excludedHighFanInCount, syncRes.stats.excludedHighFanInCount);

  // #9933: Async WorkBudget must not double-charge refs (matches sync budget.used)
  const syncBudget = new WorkBudget({ maxUnits: 100 });
  const asyncBudget = new WorkBudget({ maxUnits: 100 });
  discoverCocitationHubClusters({ program, cxxRtti, budget: syncBudget });
  await discoverCocitationHubClustersAsync({ program, cxxRtti, chunkUnits: 1, budget: asyncBudget, yieldFn: async () => {} });
  assert.equal(asyncBudget.used, syncBudget.used, 'async cocitation must not double-charge WorkBudget');

  // #9933: Budget exhaustion during async ref scan preserves discovered hubs/excludedHighFanIn
  const partialAsync = await discoverCocitationHubClustersAsync({
    program,
    cxxRtti,
    chunkUnits: 1,
    budget: new WorkBudget({ maxUnits: 1 }),
    yieldFn: async () => {},
  });
  assert.equal(partialAsync.partial, true);
  assert.equal(partialAsync.reason, 'budget');
  assert.equal(partialAsync.stats.hubsFound, 1, 'partial hub discovered before budget exhaustion must not be discarded');

  // #9933: maxClusters defense and stats.truncatedClusters restored
  const badCap = discoverCocitationHubClusters({ program, cxxRtti, maxClusters: 0 });
  assert.equal(badCap.clusters.length, 1, 'invalid maxClusters<=0 falls back to default cap');
  assert.equal(badCap.stats.truncatedClusters, 0);
}

// 6. #9933: recoverCxxQueryMembers WorkBudget exact-fit (no off-by-one budget-exhausted)
{
  const plan = [
    { address: 0x1000n, className: 'Player' },
    { address: 0x1100n, className: 'Player' },
  ];
  const exactBudget = new WorkBudget({ units: 2 });
  const exactRes = await recoverCxxQueryMembers({
    enabled: true,
    plan,
    snapshot: { id: 'snap-1' },
    budget: exactBudget,
    decompile: async () => ({ status: 'ok', value: { pseudocode: 'int f(){return 1;}' } }),
  });
  assert.equal(exactRes.attempted.length, 2);
  assert.equal(exactRes.status, 'complete', 'consuming exact budget for full plan must complete cleanly');

  const shortBudget = new WorkBudget({ units: 1 });
  const shortRes = await recoverCxxQueryMembers({
    enabled: true,
    plan,
    snapshot: { id: 'snap-1' },
    budget: shortBudget,
    decompile: async () => ({ status: 'ok', value: { pseudocode: 'int f(){return 1;}' } }),
  });
  assert.equal(shortRes.attempted.length, 1);
  assert.equal(shortRes.status, 'budget-exhausted', 'exhausting budget before finishing plan must report budget-exhausted');
}

// 4. L9: Hungarian mFoo accessor matching & TsumTsum mMinor ranking
{
  assert.equal(accessorKind('minor', 'mMinor'), 'getter');
  assert.equal(accessorKind('setMinor:', 'mMinor'), 'setter');
  assert.equal(accessorKind('isMinor', 'mMinor'), 'getter');
  assert.equal(accessorKind('minor', 'm_minor'), 'getter');
  assert.equal(accessorKind('setMinor:', 'm_minor'), 'setter');
  assert.equal(accessorKind('axHp', 'maxHp'), null);
  assert.equal(accessorKind('oney', 'money'), null);

  const classes = new Map([
    ['LCNotificationVersion', {
      name: 'LCNotificationVersion',
      superName: 'NSObject',
      methods: [
        { sel: 'minor', addr: 0x100010n },
        { sel: 'setMinor:', addr: 0x100020n },
      ],
      classMethods: [],
      ivars: [
        { name: 'mMajor', type: 'q', offset: 8 },
        { name: 'mMinor', type: 'q', offset: 16 },
      ],
      instanceSize: 32,
    }],
    ['APMIdentity', {
      name: 'APMIdentity',
      superName: 'NSObject',
      methods: [
        { sel: 'appVersionMinor', addr: 0x200010n },
      ],
      classMethods: [],
      ivars: [
        { name: '_appVersionMinor', type: '@"NSNumber"', offset: 152 },
      ],
      instanceSize: 176,
    }],
  ]);
  const res = await pinpoint({ goal: parseGoal('mMinor'), fields: { classCount: 2, classes }, strings: [] });
  assert.ok(res.field?.candidates?.length >= 1);
  assert.equal(res.field.candidates[0].cls.name, 'LCNotificationVersion');
  assert.equal(res.field.candidates[0].field.name, 'mMinor');
  assert.ok(
    res.field.candidates[0].fusion.items.some((x) => x.code === 'accessor-name'),
    'LCNotificationVersion.mMinor must receive accessor-name evidence',
  );
}

// 5. L9: 2-char vendor prefix corroboration for AppLovin MAX & Helpshift
{
  const maxLearned = learnVendors(['MABanner', 'MARewarded', 'MAInterstitial']);
  const maxHit = vendorOf('MABanner', maxLearned);
  assert.equal(maxHit?.vendor, 'AppLovin MAX');
  assert.equal(maxHit?.kind, 'ads');

  const hsLearned = learnVendors(['HSChat', 'HSSDK', 'HSSession']);
  const hsHit = vendorOf('HSChat', hsLearned);
  assert.equal(hsHit?.vendor, 'Helpshift');
  assert.equal(hsHit?.kind, 'support');
}

console.log('wo3-stage-c.test.mjs: ALL PASS');
