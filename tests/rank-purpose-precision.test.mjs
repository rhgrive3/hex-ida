import { compileGoal } from '../js/goalc.js';
import { restoreEvidenceWeight } from '../js/analysis/persistence-intent.js';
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

test('fixed body questions downweight diagnostics without dropping their function', async () => {
  const {compileGoal} = await import('../js/goalc.js');
  const region = { vmAddr:0x100n, size:0x1000n };
  const strings = [{addr:0x8000n,text:'HealthMonitor::getHealth() player is nullptr!'}];
  const program = {
    callsCapped:false, refsCapped:false, functionRange:(addr)=>({start:addr,end:null}),
    callCountOf:()=>0, callersOf:()=>[], calleesOf:()=>[],
    functionsReferencing:()=>Object.assign([{addr:0x100n,site:0x104n}],{complete:true}),
  };
  const run = (goal) => rankCandidates({goal,strings,program,region});
  const fixed = compileGoal('where HP is written',{presetId:'hp'}).goal;
  const free = compileGoal('where HP is written').goal;
  const a = run(fixed).matchedStrings[0];
  const b = run(free).matchedStrings[0];
  assert.equal(a.diagFactor, .18);
  assert.ok(a.effectiveScore < b.effectiveScore);
  assert.equal(run({...fixed,text:'Check HP LOGS'}).matchedStrings[0].diagFactor,b.diagFactor);
});

test('a bounded arithmetic observation helps only independently named calculation bodies', async () => {
  const {compileGoal} = await import('../js/goalc.js');
  const {KIND,ProgramIndex} = await import('../js/program.js');
  const {SymbolIndex} = await import('../js/symbols.js');
  const region = {id:'code',vmAddr:0x100n,size:0x100n,exec:true};
  const body=0x100n, neighbor=0x140n, unrelated=0x180n, end=0x1c0n;
  const symbols=new SymbolIndex({
    funcs:BigUint64Array.of(body,neighbor,unrelated,end),regions:[region],
  });
  const kinds=new Uint8Array(64);
  kinds.set([KIND.FMUL,KIND.FARITH,KIND.RET],0);
  kinds.set([KIND.FMUL,KIND.LOAD,KIND.RET],16);
  kinds.set([KIND.FMUL,KIND.FARITH,KIND.RET],32);
  const makeProgram=(kindsCovered)=>new ProgramIndex({regions:[region],vmAddr:body,kinds,words:kinds.length,kindsCovered},symbols,region);
  const classOwners=new Map([[body,{primaryOwner:'RangedDamage'}],[neighbor,{primaryOwner:'RangedDamage'}]]);
  const goal=compileGoal('where damage is calculated and applied',{presetId:'damage'}).goal;
  const run=(goal,covered=64)=>rankCandidates({goal,symbols,region,program:makeProgram(covered),classOwners,strings:[]}).candidates;
  const partial=(c)=>c?.reasons.find(r=>r.code==='partial-numeric');
  const ranked=run(goal);
  assert.equal(ranked[0].addr,body);
  assert.equal(partial(ranked[0]).kind,'inference');
  assert.equal(partial(ranked[0]).detail.complete,false);
  assert.equal(ranked[0].range,undefined);
  assert.equal(ranked[0].confidence,run(compileGoal('damage').goal).find(c=>c.addr===body).confidence);
  assert.equal(partial(ranked.find(c=>c.addr===neighbor)),undefined);
  assert.ok(!ranked.some(c=>c.addr===unrelated),'arithmetic alone must not create a domain candidate');
  assert.ok(!run(goal,4).some(partial),'incomplete coverage does not create a body hint');
  assert.ok(!run(compileGoal('damage').goal).some(partial),'free text is not opted into fixed operations');
  kinds.set([KIND.FMUL,KIND.LOAD,KIND.RET],0);
  kinds.set([KIND.FMUL,KIND.FARITH,KIND.RET],16);
  const cutoff = rankCandidates({goal,symbols,region,program:makeProgram(64),classOwners,strings:[],limit:1});
  assert.equal(cutoff.candidates[0].addr,neighbor);
  assert.equal(cutoff.semanticCandidates[0].addr,body);
  assert.ok(!cutoff.semanticCandidates[0].reasons.some(r=>r.code==='partial-numeric'));
});

test('bounded virtual update observes an argument flow and repeated receiver, not names or fixed slots', async () => {
  const {boundedVirtualUpdate} = await import('../js/analysis/bounded-virtual-update.js');
  // Assembled independently with clang AArch64; x24 receiver, slots 104/128.
  const src=Buffer.from('098f44f82a3540f9e00318aa40013fd60b0340f96c4140f90100194be00318aa80013fd60d0340f9ae3540f9e00318aac0013fd6c0035fd6','hex');
  const run=(bytes,windowEnd=0x100n+BigInt(src.length))=>boundedVirtualUpdate({bytes,textVa:0x100n,start:0x100n,windowEnd});
  assert.equal(run(src),true);
  const replace=(index,word)=>{const b=Buffer.from(src);b.writeUInt32LE(word,index*4);return b;};
  for (const [index,word] of [
    [6,0x4b190021], // update uses w1, not the getter's result in w0
    [6,0x4b000001], // the subtraction always produces zero
    [6,0x4b0c0001], // the second operand is the just-loaded method pointer
    [6,0x4bd90001], // reserved shift type
    [6,0x4b198001], // invalid W-register shift amount
    [6,0x4b180001], // the second operand aliases the receiver
    [7,0xaa1903e0], // setter receives a different object
    [8,0xd63f0181], // unrecognized call
    [10,0xf94041ae], // rereads another slot
    [12,0x14000000], // control-flow break in lieu of call
  ]) assert.equal(run(replace(index,word)),false);
  assert.equal(run(src,0x110n),false);
  assert.equal(run(src,0x200n),false);
});

test('conditioned indexed state leads require a keyed producer, relevant accessor result and local branch', async () => {
  const {findConditionedStateChecks} = await import('../js/analysis/conditioned-state-check.js');
  // Independent ELF/AArch64 assembly: different widths, extensions, slot
  // offset, receiver registers and object displacement than the motivating
  // binary. Fixture addresses are external labels, not analysis rules.
  const hex='fd7bbfa9f70300aa9900009039330291e10319aa1c000094021c0011fb820b91e0031baa12000094fd7bc1a8c0035fd6fd7bbca9f80302aa09800b91e91300f9f61340f9e00316aae10318aa0b000094a0000034f91340f9e00319aae10318aa03000094fd7bc4a8c0035fd6084c218b020d00f9c0035fd6094c218b200d40f9c0035fd6400180d2c0035fd6';
  const textVa=0x200000n,key=0x21008cn,init=textVa,check=textVa+0x30n,writer=textVa+0x6cn,reader=textVa+0x78n,lookup=textVa+0x84n;
  const bounds=new Map([[init,check],[check,writer],[writer,reader],[reader,lookup],[lookup,textVa+0x8cn]]);
  const run=({patches=[],anchor=key,edgeKind='direct',site=check+0x30n}={})=>{
    const bytes=Buffer.from(hex,'hex');
    for(const [at,w] of patches)bytes.writeUInt32LE(w,at);
    return findConditionedStateChecks({ bytes,textVa, windowFor:a=>bounds.get(a),
      program:{callersOf:a=>a===writer?[{addr:check,kind:edgeKind,site}]:[]},
      candidates:[{addr:init,reasons:[{code:'string-ref',points:9,detail:{site:init+0xcn,addr:anchor,text:'actor_cooldown'}}]}],
    });
  };
  assert.deepEqual(run(),[{addr:check,site:check+0x20n,anchor:init,purposeVerified:false,complete:false}]);
  for(const options of [
    {anchor:key+1n}, {edgeKind:'tail'}, {site:check+0x2cn},
    {patches:[[0x18,0x52800002]]}, // independent constant, not keyed lookup
    {patches:[[0x18,0x4a000002]]}, // x xor x produces an independent zero
    {patches:[[0x18,0x4b000002]]}, // x - x produces an independent zero
    {patches:[[0x70,0xf9000d1f]]}, // writer ignores numeric argument
    {patches:[[0x7c,0xf9401120]]}, // read along different receiver field
    {patches:[[0x80,0xd503201f]]}, // inspected read does not reach a RET
    {patches:[[0x50,0x340000a1]]}, // condition uses a different register
    {patches:[[0x3c,0x14000005]]}, // branch enters consumer and skips getter
    {patches:[[0x54,0xf94017f9]]}, // writer uses a different local receiver spill
    {patches:[[0x54,0xaa1703f8]]}, // index overwritten before writer
  ]) assert.deepEqual(run(options),[],JSON.stringify(options,(_,v)=>typeof v==='bigint'?String(v):v));
});


test('indexed accessor footprints do not reuse spills across stack writes or SP changes', async () => {
  const {indexedStateFootprint} = await import('../js/analysis/indexed-state-footprint.js');
  const read=0xb9400120, addr=0x8b214809, spill=0xb90003e0, reload=0xb94003e0, ret=0xd65f03c0;
  const normal=indexedStateFootprint([addr,read,spill,reload,ret]);
  assert.equal(normal.length,1);
  for(const clobber of [0xd10043ff,0xa9007fff]) {
    assert.deepEqual(indexedStateFootprint([addr,read,spill,clobber,reload,ret]),[]);
  }
});

// Persistence direction is candidate ranking, not implementation proof.
test('persisted input is not treated as saving, reading to display, or a fixed preset', () => {
  for (const text of ['restore the saved design', 'load an archived schedule', 'バックアップから状態を復元']) {
    const q = compileGoal(text);
    assert.equal(q.action, 'restore', text);
    assert.equal(q.sink, 'restored-state');
    assert.deepEqual(q.dataflow.steps, ['read', 'decode', 'apply']);
    assert.equal(q.goal.persistenceDirection, 'input');
    assert.equal(q.goal.extraTerms.some(term => term.word === 'persist'), false);
  }
  assert.equal(compileGoal('write the snapshot to disk').action, 'save');
  assert.equal(compileGoal('read the current counter').action, 'read');
  assert.equal(compileGoal('load an archived schedule', { presetId:'hp' }).action, 'set');
  assert.equal(compileGoal('"load an archived schedule"').goal.persistenceDirection, undefined);
  assert.equal(compileGoal('restore the window').goal.persistenceDirection, undefined);
});

test('read direction and bare literals rank candidate functions but do not prove implementation', () => {
  const { goal } = compileGoal('restore the saved design');
  const strings = [
    { addr:0x1000n, text:'Restoring design layers' },
    { addr:0x1020n, text:'Saving design layers' },
    { addr:0x1040n, text:'Load design preview' },
  ];
  const program = {
    functionsReferencing: addr => [{ addr:addr + 0x1000n, site:addr + 0x1008n, kind:'adrp' }],
    functionRange: addr => ({ start:addr, end:addr + 0x10n }),
    calleesOf: () => [],
    callersOf: () => [],
    statsOf: () => ({ total:4 }),
    callCountOf: () => 0,
  };
  const symbols = { addrs:[0x2040n], names:['Design::restorePreview'], nameAt:() => null };
  const {candidates} = rankCandidates({ goal, strings, program, symbols });
  assert.equal(candidates[0].addr, 0x2000n);
  assert.ok(candidates[0].reasons.some(reason => reason.code === 'string-ref'));
  assert.ok(candidates.every(row => row.confidence <= 0.49));
  assert.ok(candidates.every(row => !row.reasons.some(reason => reason.code === 'restore-verified')));
});

test('ignores negated subjects, rejects unrelated word prefixes and does not reinterpret a display request', () => {
  const q = compileGoal('restore a saved simulation from disk; not menu, preview, status text');
  assert.equal(q.action, 'restore');
  assert.deepEqual(q.goal.persistenceSubject, ['simulation']);
  assert.ok(restoreEvidenceWeight(q.goal, 'loading texture') < 1);
  assert.ok(restoreEvidenceWeight(q.goal, 'loading from disk') < 1);
  assert.equal(restoreEvidenceWeight(q.goal, 'loading simulation') , 1);
  assert.equal(compileGoal('resume from checkpoint').action, 'restore');
  assert.equal(compileGoal('restore savegame state').action, 'restore');
  assert.notEqual(compileGoal('show load error for a saved game').action, 'restore');
  assert.notEqual(compileGoal('do not load saved simulation').action, 'restore');
});


test('restore exclusions cannot select the excluded goal or cancel affirmative restoration', () => {
  const baseline = compileGoal('restore the saved design');
  for (const suffix of ['; not score or leaderboard', '; do not load the preview', '; never restore the preview']) {
    const q = compileGoal('restore the saved design' + suffix);
    assert.equal(q.action, 'restore');
    assert.equal(q.goal.id, baseline.goal.id);
    assert.deepEqual(q.entity.terms, baseline.entity.terms);
    assert.deepEqual(q.goal.extraTerms, baseline.goal.extraTerms);
    assert.deepEqual(q.goal.strong, baseline.goal.strong);
  }
  assert.notEqual(compileGoal('do not load saved simulation').action, 'restore');
});


test('restore exclusions require an affirmative main clause and preserve resource names', async () => {
  const { affirmativeRestorePhrase, asksToRestore } = await import('../js/analysis/persistence-intent.js');
  for (const [phrase, expected, prefix] of [
  [
    "Restore the Never Ending Story backup",
    true,
    "Restore the Never Ending Story backup"
  ],
  [
    "Restore the \"Do Not Load\" backup",
    true,
    "Restore the \"Do Not Load\" backup"
  ],
  [
    "Restore the Without a Trace backup",
    true,
    "Restore the Without a Trace backup"
  ],
  [
    "If a save file fails to load, do not restore the backup",
    false,
    null
  ],
  [
    "Unless a backup is loaded, never restore the snapshot",
    false,
    null
  ],
  [
    "If the save file fails to load",
    false,
    null
  ],
  [
    "If a save file fails to load, restore the backup",
    true,
    null
  ],
  [
    "If a save file fails to load, restore the backup; never load the preview",
    true,
    "If a save file fails to load, restore the backup"
  ],
  [
    "Restore a saved design; do not load the preview",
    true,
    "Restore a saved design"
  ],
  [
    "restore the saved design; not score or leaderboard",
    true,
    "restore the saved design"
  ],
  [
    "restore a saved simulation from disk; not menu, preview, status text",
    true,
    "restore a saved simulation from disk"
  ],
  [
    "restore the saved design; never restore the preview",
    true,
    "restore the saved design"
  ],
  [
    "do not load saved simulation",
    false,
    null
  ],
  [
    "show load error for a saved game",
    false,
    null
  ],
  [
    "resume from checkpoint",
    true,
    null
  ],
  [
    "バックアップから状態を復元",
    true,
    null
  ],
  [
    "restore the window",
    false,
    null
  ],
  ['Restore the saved design "Blue Harbor" rather than the template', true, 'Restore the saved design "Blue Harbor"'],
  ['Restore the saved design “Blue Harbor” rather than the template', true, 'Restore the saved design “Blue Harbor”'],
  ['Restore the saved design 「Blue Harbor」 rather than the template', true, 'Restore the saved design 「Blue Harbor」'],
  ['Restore the saved design — never load the preview', true, 'Restore the saved design '],
  ['Restore the saved design – never load the preview', true, 'Restore the saved design '],
  ['If the app crashes then restore the backup', true, null],
  ['If the app crashes, then restore the backup', true, null],
  ['If the app crashes then never restore the backup', false, null],
  ["If you can then restore the backup, show the settings", false, null],
  ["If you can then preview the backup, restore it", true, null],
  ["Never “automatically” restore the backup", false, null],
  ["Do not \"automatically\" load the saved design", false, null],
  ["Where the service does not restore the backup", false, null],
  ["The service should not restore the backup", false, null],
  ["The service doesn't restore the backup", false, null],
  ["The service doesn\u2019t restore the backup", false, null],
  ["The backup was not fully restored", false, null],
  ["The service cannot restore the backup", false, null],
  ["Restore the backup if the application cannot load it", true, null],
  ["If the application cannot load it, restore the backup", true, null],
  ["Do not restore the backup if it cannot load", false, null],
  ["restore a saved snapshot but don't load a backup", true, "restore a saved snapshot"],
  ["restore a saved snapshot but don\u2019t load a backup", true, "restore a saved snapshot"],
  ["the saved state did not, in practice, restore", false, null],
  ["Restore the backup, but don\u2019t reload it", true, "Restore the backup,"],
  ["Don\u2019t restore the backup", false, null],
  ["Do not save but restore the backup", true, null],
  ["Do not restore the backup, but save the log", false, null],
  ["Copy the file, restore the backup, then validate", true, null],
  ["Don\u2019t, in production, restore the backup", false, null],
  ["Read the save file, restore the player state, and continue the game", true, null],
  ["Do not restore the backup, or load the save file", false, null],
  ["Show where the game validates the save file, then loads the saved settings", false, null],
  ["Show which task opens the backup, restores the settings, and validates it", false, null],
  ["Show where the game, on startup, restores the backup", false, null],
  ["Show which tasks open the backup, restore the settings, and validate it", false, null],
  ["Copy the file, restore the backup, and validate it", true, null],
  ["Check whether the backup exists, please restore the saved score", true, null],
  ["Check whether the backup exists, and please restore the saved score", true, null],
  ["Show the file; restore the backup", true, null]
]) {
    assert.equal(asksToRestore(phrase), expected, phrase);
    assert.equal(compileGoal(phrase).action === 'restore', expected, phrase);
    if (prefix !== null) assert.equal(affirmativeRestorePhrase(phrase), prefix, phrase);
  }
});

test('REG-OWNER-TIE: bounded observations distinguish tied class members without affecting pins', async () => {
  const {KIND,ProgramIndex} = await import('../js/program.js');
  const {SymbolIndex} = await import('../js/symbols.js');
  for (const [id,owner,base] of [['item','InventoryLedger',0x4000n],['speed','MovementSpeed',0x100000000n]]) {
    const region = {id:'code',vmAddr:base,size:0x80n,exec:true};
    const second = base + 32n, last = second + 32n;
    const symbols = new SymbolIndex({funcs:BigUint64Array.of(base,second,last),regions:[region]});
    const kinds = new Uint8Array(32);
    kinds.set([KIND.LOAD,KIND.STORE,KIND.RET]);
    kinds.set([KIND.LOAD,KIND.MUL,KIND.STORE,KIND.RET],8);
    const run = (covered=32) => {
      const program = new ProgramIndex({regions:[region],vmAddr:base,kinds,words:kinds.length,kindsCovered:covered},symbols,region);
      const args = {goal:goalFromPreset(id),classOwners:new Map([[base,owner],[second,owner]]),region,symbols,program,strings:[],limit:1};
      const result = rankCandidates(args);
      assert.deepEqual(rankCandidates({...args,sharedContext:prepareRankContext(args)}),result);
      return result;
    };
    const {candidates:[first],semanticCandidates:[pin]} = run();
    assert.equal(first.addr,second,id);
    assert.equal(first.score,pin.score);
    assert.equal(first.confidence,pin.confidence);
    assert.equal(first.range,undefined);
    assert.equal(first.stats,null);
    assert.equal(first.bodyHint,'numeric-store');
    assert.equal(pin.addr,base);
    assert.equal(pin.bodyHint,undefined);
    assert.equal(run(11).candidates[0].addr,base, 'partial instruction index');
    kinds[11]=KIND.LOAD;
    assert.equal(run().candidates[0].addr,base, 'no observed return');
    kinds[11]=KIND.RET;
    kinds[10]=KIND.CMP;
    assert.equal(run().candidates[0].addr,base, 'arithmetic alone');
  }
});
