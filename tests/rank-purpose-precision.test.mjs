import assert from 'node:assert/strict';
import test from 'node:test';
import { goalFromPreset } from '../js/goals.js';
import { createContextOnlyOwnerCheck } from '../js/purpose-scope.js';
import { prepareRankContext, rankCandidates, REASON } from '../js/rank.js';

const LEDGER = 0x100n;
const BRIDGE = 0x200n;
const DISPLAY = 0x300n;
const LOG = 0x400n;
const HELPER = 0x500n;

function fixture(goal, entries, options = {}) {
  const names = new Map(entries);
  const addrs = [...names.keys()];
  const empty = Object.assign([], { complete: true });
  const program = options.program === false ? null : {
    callsCapped: false,
    functionsReferencing: () => empty,
    functionRange: (addr) => ({ start: addr, end: addr + 0x20n }),
    calleesOf: () => [],
    callersOf: () => [],
    statsOf: () => ({ total: 12, store: 2, numeric: 3, cmp: 2, covered: true }),
    callCountOf: () => 0,
    ...options.program,
  };
  const input = {
    goal,
    strings: [],
    symbols: {
      symbolCount: addrs.length,
      functionCount: addrs.length,
      addrs,
      names: [...names.values()],
      nameAt: (addr) => names.get(addr),
      isFunctionStart: () => true,
    },
    program,
    classOwners: options.classOwners ?? null,
  };
  const result = rankCandidates(input);
  const prepared = rankCandidates({ ...input, sharedContext: prepareRankContext(input) });
  assert.deepEqual(prepared, result, 'batched and single-goal ranking agree');
  return result.candidates;
}

test('domain owner and stores outrank SDK bridge, display, and logging lookalikes', () => {
  const candidates = fixture(goalFromPreset('money'), [
    [BRIDGE, '-[BillingPluginProxy setCurrency:]'],
    [DISPLAY, 'CurrencyView::setCurrency(int)'],
    [LOG, 'Demo::printCurrency()'],
  ], {
    classOwners: new Map([[LEDGER, { primaryOwner: 'Demo::WalletLedger' }]]),
    program: {
      calleesOf: (addr) => addr === BRIDGE ? [{ addr: HELPER, site: BRIDGE + 4n }] : [],
    },
  });
  assert.equal(candidates[0].addr, LEDGER);
  assert.ok(candidates[0].reasons.some((r) => r.code === REASON.CLASS_OWNER));
  assert.ok(candidates[0].reasons.some((r) => r.code === REASON.STORE && r.detail.complete));

  for (const addr of [BRIDGE, DISPLAY, LOG]) {
    const c = candidates.find((item) => item.addr === addr);
    assert.ok(c, 'peripheral routines can still be candidates');
    assert.equal(c.reasons.find((r) => r.code === REASON.NAME).detail.role, 'non-value');
    assert.ok(c.stats.store > 0);
    assert.ok(c.reasons.find((r) => r.code === REASON.STORE).points < candidates[0].reasons.find((r) => r.code === REASON.STORE).points);
    assert.equal(c.vendor, undefined, 'a structural owner role is not an attributed vendor');
  }
  const related = candidates.find((c) => c.addr === HELPER);
  assert.ok(related?.reasons.some((r) => r.code === REASON.CALLED_BY_MATCH && r.points < 4));
});

test('wrapper scope is boundary-aware and does not suppress explicit integration goals', () => {
  const goal = goalFromPreset('money');
  const entries = [
    [BRIDGE, '-[MarketingAdServiceProxy setCurrency:]'],
    [LEDGER, '-[LoadCurrencyManager setCurrency:]'],
    [DISPLAY, '-[BillingPluginProxyLedger setCurrency:]'],
  ];
  const ordinary = fixture(goal, entries, { program: false });
  assert.equal(ordinary.find((c) => c.addr === BRIDGE).reasons[0].detail.role, 'non-value');
  for (const addr of [LEDGER, DISPLAY]) {
    assert.notEqual(ordinary.find((c) => c.addr === addr).reasons[0].detail.role, 'non-value');
  }
  const explicit = fixture({ ...goal, text: 'advertising currency' }, entries, { program: false });
  assert.notEqual(explicit.find((c) => c.addr === BRIDGE).reasons[0].detail.role, 'non-value');
});

test('localized owner-only inventory matching retains the partial store marker', () => {
  const candidates = fixture(goalFromPreset('item'), [], {
    classOwners: new Map([
      [LEDGER, { primaryOwner: 'Demo::InventoryLedger' }],
      [DISPLAY, { primaryOwner: 'Demo::InventoryPanel' }],
    ]),
    program: {
      statsOf: () => ({ total: 3, store: 1, numeric: 0, cmp: 0, covered: false }),
    },
  });
  assert.equal(candidates[0].addr, LEDGER);
  assert.equal(candidates[1].addr, DISPLAY);
  for (const c of candidates) {
    assert.equal(c.reasons.find((r) => r.code === REASON.STORE).detail.complete, false);
  }
});

test('owner roles distinguish presentation and integration errors from domain values', () => {
  const goal = goalFromPreset('item');
  const candidates = fixture(goal, [], { classOwners:new Map([
    [LEDGER, {primaryOwner:'Market::InventoryStock'}],
    [DISPLAY, {primaryOwner:'Market::LayerDialogRestockInventory'}],
    [BRIDGE, {primaryOwner:'BillingExceptionInventory'}],
    [LOG, {primaryOwner:'Market::LayerInventoryLedger'}],
  ]) });
  const scoreOf = (list, addr) => list.find((c) => c.addr === addr).reasons
    .find((row) => row.code === REASON.CLASS_OWNER).points;
  assert.equal(scoreOf(candidates, LEDGER), scoreOf(candidates, LOG));
  assert.ok(scoreOf(candidates, DISPLAY) < scoreOf(candidates, LEDGER));
  assert.ok(scoreOf(candidates, BRIDGE) < scoreOf(candidates, LEDGER));
  const explicit = fixture({...goal, text:'Dialog inventory'}, [], {
    classOwners:new Map([[DISPLAY, {primaryOwner:'Market::LayerDialogRestockInventory'}]]),
  });
  assert.equal(scoreOf(explicit, DISPLAY), scoreOf(candidates, LEDGER));
});

test('lexical callback owner terms are weak, not equivalent to the storage owner', () => {
  const goal = goalFromPreset('item');
  const classOwners = new Map([
    [LEDGER, {primaryOwner:'Warehouse::Inventory'}],
    [DISPLAY, {primaryOwner:'InventoryBrowser::refresh::$_4'}],
    [BRIDGE, {primaryOwner:'Workflow::Inventory::collect::lambda::Adapter'}],
    [LOG, {primaryOwner:'Warehouse::Inventory::LambdaController'}],
  ]);
  const scores = (g) => {
    const rows = fixture(g, [], { classOwners, program:false });
    return new Map(rows.map(c => [c.addr, c.reasons.find(r=>r.code === REASON.CLASS_OWNER).points]));
  };
  const broad = scores(goal);
  assert.ok(broad.get(DISPLAY) < broad.get(LEDGER));
  assert.ok(broad.get(BRIDGE) < broad.get(LEDGER));
  assert.equal(broad.get(LOG), broad.get(LEDGER));
  for (const text of ['inventory callbacks','InventoryCallback']) {
    const explicit = scores({...goal, text});
    assert.equal(explicit.get(DISPLAY), explicit.get(LEDGER));
    assert.equal(explicit.get(BRIDGE), explicit.get(LEDGER));
  }
});

test('transport frames and presentation layers supply context, not a storage owner identity', () => {
  const goal = goalFromPreset('money');
  const entries = [[HELPER, 'WalletLedger::setCurrency(int)']];
  const classOwners = new Map([
    [LEDGER, {primaryOwner:'Budget::CurrencyLedger'}],
    [BRIDGE, {primaryOwner:'Api::RequestCreditCurrency'}],
    [DISPLAY, {primaryOwner:'Market::LayerCurrencyMenu'}],
    [LOG, {primaryOwner:'Budget::LayerCurrencyLedger'}],
    [HELPER, {primaryOwner:'Api::CreditCurrencyResponse'}],
  ]);
  const result = (g) => fixture(g, entries, {classOwners});
  const get = (rows, address, code=REASON.CLASS_OWNER) => rows.find(c => c.addr === address).reasons.find(r => r.code === code);
  const general = result(goal);
  assert.ok(get(general, BRIDGE).points < get(general, LEDGER).points);
  assert.ok(get(general, DISPLAY).points < get(general, LEDGER).points);
  assert.equal(get(general, LOG).points, get(general, LEDGER).points, 'a layer may simply be a storage layer');
  assert.equal(get(general, BRIDGE, REASON.STORE).points, get(general, LEDGER, REASON.STORE).points, 'independent body evidence is preserved');
  assert.ok(get(general, HELPER, REASON.NAME).points > 0, 'a named body operation remains evidence inside a response class');
  for (const text of ['API request for currency', 'currency serialization', '通貨パケット']) {
    const request = result({...goal, text});
    assert.equal(get(request, BRIDGE).points, get(request, LEDGER).points);
  }
  for (const text of ['display currency', 'render currency', '通貨メニュー']) {
    const presentation = result({...goal, text});
    assert.equal(get(presentation, DISPLAY).points, get(presentation, LEDGER).points);
  }
});

test('advertising inventory is integration scope but ordinary inventory is not', () => {
  const goal = goalFromPreset('money');
  const entries = [[BRIDGE,'-[AdInventory onRevenue:currency:]'],[LEDGER,'-[RewardInventory setCurrency:]']];
  const result = fixture(goal,entries,{program:false});
  assert.equal(result.find(x=>x.addr===BRIDGE).reasons[0].detail.role,'non-value');
  assert.notEqual(result.find(x=>x.addr===LEDGER).reasons[0].detail.role,'non-value');
  const explicit = fixture({...goal,text:'advertising inventory currency'},entries,{program:false});
  assert.notEqual(explicit.find(x=>x.addr===BRIDGE).reasons[0].detail.role,'non-value');
});

test('a domain response is not a wire frame, while a wire DTO may describe state', () => {
  const goal = goalFromPreset('money');
  const candidates = fixture(goal, [], {program:false, classOwners:new Map([
    [LEDGER, {primaryOwner:'Physics::CurrencyCollisionResponse'}],
    [BRIDGE, {primaryOwner:'Service::ResponseCurrencyState'}],
    [DISPLAY, {primaryOwner:'Wallet::RequestCurrencyBalance'}],
    [HELPER, {primaryOwner:'Transport::CurrentCurrencyResponse'}],
  ])});
  const score = addr => candidates.find(c => c.addr === addr).reasons.find(r => r.code === REASON.CLASS_OWNER).points;
  assert.ok(score(LEDGER) > score(BRIDGE));
  assert.ok(score(LEDGER) > score(DISPLAY));
  assert.ok(score(LEDGER) > score(HELPER));
});

test('currency-specific expansion leaves unrelated investigation presets unchanged', () => {
  const score = createContextOnlyOwnerCheck(goalFromPreset('score'));
  assert.equal(score('Transport::GetScoreResponse'), false);
  assert.equal(score('Display::LayerScorePopup'), false);
  assert.equal(score('Game::Score::collect::lambda::Adapter'), true);
  const medal = createContextOnlyOwnerCheck(goalFromPreset('medal'));
  assert.equal(medal('Wallet::RequestCreditToken'), true);
  assert.equal(medal('Market::LayerTokenMenu'), true);
});
