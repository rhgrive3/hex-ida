// REG-INFERRED-NAMES: the engine inferred getCoinField_Abstruct_v11 for a
// function without a symbol, but the function list and every search kept only
// the symbol, so typing the name found nothing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { queryFunctionsFast } from '../../js/ui/explorer-index.js';
import { inferredForRow, inferredNameAt, readInferredName, workspaceInferredName } from '../../js/ui/inferred-name.js';
import { buildOmniboxCandidates } from '../../js/ui/omnibox-dispatch.js';
import { V6Workbench } from '../../js/ui/v6-workbench-bridge.js';
import { SymbolIndex } from '../../js/symbols.js';

const card = (nameEn, confidence = 'medium') => ({ naming:{ nameEn, labelJa:'x', confidence, reasons:['所属クラス: Coin'] } });
function appWith(cards, discoveryComplete = false) {
  const symbols = new SymbolIndex({ discoveryComplete, funcs:[0x1000n, 0x2000n, 0x3000n, 0x4000n], names:['getCoinCount', 'plain_helper'], addrs:[0x3000n, 0x4000n], regions:[] });
  const app = { symbols, store:{ get:key => key === 'fileInfo' ? { name:'app' } : null, subscribe:() => () => {} } };
  const workbench = new V6Workbench(app, { document:null });
  workbench.ingestWasmAnalysis({ semanticNames:{ byFunction:new Map(cards) } });
  app.v6Workbench = workbench;
  return app;
}
const CARDS = [[0x1000n, card('getCoinField_Abstruct_v11')], [0x2000n, card(null, 'low')], [0x4000n, card('addCoin')]];

test('the search finds a function by its inferred name, after the real names', async () => {
  const app = appWith(CARDS);
  const result = await queryFunctionsFast(app, 'coin');
  assert.deepEqual(result.items.map(item => [item.addr, item.name, item.inferred]), [
    [0x3000n, 'getCoinCount', undefined],
    [0x1000n, 'sub_1000', 'getCoinField_Abstruct_v11'],
    [0x4000n, 'plain_helper', 'addCoin'],
  ]);
  assert.equal(result.total, 3);
  assert.equal((await queryFunctionsFast(app, 'getcoinfield_abstruct_v11')).items[0].addr, 0x1000n);
});

test('an address, a real name and an empty query do not change', async () => {
  const app = appWith(CARDS), plain = { ...app, v6Workbench:null };
  for (const query of ['', '0x1000', 'sub_1000', 'plain_helper']) {
    assert.deepEqual(await queryFunctionsFast(app, query), await queryFunctionsFast(plain, query), query);
  }
});

test('a new analysis replaces the names that the search kept', async () => {
  // A zero total requires exhaustive discovery and a finished analysis.
  const app = appWith(CARDS, true);
  app.getAutoAnalysisState = () => ({ staged:{ status:'done' } });
  assert.equal((await queryFunctionsFast(app, 'addCoin')).total, 1);
  app.v6Workbench.ingestWasmAnalysis({ semanticNames:{ byFunction:new Map([[0x2000n, card('saveMedal')]]) } });
  assert.equal((await queryFunctionsFast(app, 'addCoin')).total, 0);
  assert.equal((await queryFunctionsFast(app, 'saveMedal')).items[0].addr, 0x2000n);
  app.v6Workbench.ingestWasmAnalysis(null);
  assert.equal((await queryFunctionsFast(app, 'saveMedal')).total, 0);
});

test('replaced inferred names disappear even when the total is unknown', async () => {
  const app = appWith(CARDS);
  assert.equal((await queryFunctionsFast(app, 'addCoin')).items[0].addr, 0x4000n);
  app.v6Workbench.ingestWasmAnalysis({ semanticNames:{ byFunction:new Map([[0x2000n, card('saveMedal')]]) } });
  const miss = await queryFunctionsFast(app, 'addCoin');
  assert.deepEqual(miss.items, []);
  assert.equal(miss.complete, false);
  assert.equal(miss.total, null);
  assert.equal(miss.reason, 'function-discovery-incomplete');
  assert.equal((await queryFunctionsFast(app, 'saveMedal')).items[0].addr, 0x2000n);
});

test('a row shows the inferred name beside a missing symbol only', () => {
  const app = appWith(CARDS);
  assert.equal(inferredForRow(app, { addr:0x1000n, name:'sub_1000' }), 'getCoinField_Abstruct_v11');
  assert.equal(inferredForRow(app, { addr:0x2000n, name:'sub_2000' }), '', 'low confidence is not a name');
  assert.equal(inferredForRow(app, { addr:0x4000n, name:'plain_helper' }), '', 'a real name needs no second one');
  assert.equal(inferredForRow(app, { addr:0x4000n, name:'plain_helper', inferred:'addCoin' }), 'addCoin', 'unless the search matched it');
  assert.deepEqual(inferredNameAt(app, 0x1000n).reasons, ['所属クラス: Coin']);
  assert.equal(inferredNameAt({}, 0x1000n), null);
  assert.equal(readInferredName(null), null);
});

test('workspace suggestions defer to an exact file symbol or explicit rename, not a nearby label', () => {
  const addr = 0x1170n;
  let original = null, userName = null, reads = 0;
  const app = {
    symbols: {
      originalExact: () => original ? { name:original } : null,
      exact: () => userName ? { name:userName, mine:true } : null,
      label: () => 'neighbor+0x10',
    },
    v6Workbench: { getSemanticName:() => { reads++; return card('sumValues'); } },
  };
  assert.equal(workspaceInferredName(app, addr)?.name, 'sumValues');
  original = 'sub_1170';
  assert.equal(workspaceInferredName(app, addr)?.name, 'sumValues');
  original = 'main';
  assert.equal(workspaceInferredName(app, addr), null);
  original = null; userName = 'sum_inputs';
  assert.equal(workspaceInferredName(app, addr), null);
  userName = null;
  assert.equal(workspaceInferredName(app, addr)?.name, 'sumValues');
  assert.equal(reads, 3);
});

const omnibox = (functions, strings = []) => buildOmniboxCandidates(appWith([]), 'coin', {
  ja:() => true, matchingFunctionItems:async () => functions, queryStrings:async () => ({ items:strings }) });

test('the search box marks an inferred name and does not let it hide the texts', async () => {
  const inferred = { name:'sub_1000', addr:0x1000n, inferred:'getCoinField_Abstruct_v11' };
  const { items } = await omnibox([inferred], [{ text:'win_panel_coin', addr:0x9000n }]);
  assert.deepEqual(items.map(item => item.kind), ['investigate', 'search-strings', 'function', 'search-strings']);
  assert.equal(items[2].title, 'sub_1000');
  assert.equal(items[2].note, '推定 getCoinField_Abstruct_v11');
  const both = (await omnibox([{ name:'addCoin', addr:0x2000n }, inferred])).items.filter(item => item.kind === 'function');
  assert.deepEqual(both.map(item => item.title), ['addCoin', 'sub_1000'], 'one real match does not drop the inferred ones');
});

test('the only match on an inferred name is the Enter default', async () => {
  const { items } = await buildOmniboxCandidates(appWith([]), 'getCoinField', { ja:() => true,
    matchingFunctionItems:async () => [{ name:'sub_1000', addr:0x1000n, inferred:'getCoinField_Abstruct_v11' }], queryStrings:async () => ({ items:[] }) });
  assert.equal(items[0].addr, 0x1000n);
});

test('REG-REPEAT-FUNCTION-QUERY: replacing inferred names during a warm search cancels the old page', async () => {
  const app = appWith(CARDS, true);
  app.getAutoAnalysisState = () => ({ staged:{ status:'done' } });
  assert.equal((await queryFunctionsFast(app,'addCoin')).total, 1);
  const pending = queryFunctionsFast(app,'addCoin');
  queueMicrotask(() => app.v6Workbench.ingestWasmAnalysis({
    semanticNames:{ byFunction:new Map([[0x4000n, card('saveMedal')]]) },
  }));
  await assert.rejects(pending, { name:'AbortError' });
  assert.equal((await queryFunctionsFast(app,'addCoin')).total, 0);
});
