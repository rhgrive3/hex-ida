/** REG-GOAL-STRINGS: a word that names a preset goal can still be looked up as text. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOmniboxCandidates } from '../../js/ui/omnibox-dispatch.js';

const app = { store:{ get:key => key === 'fileInfo' ? { name:'app' } : null } };
const run = (query, { functions = [], strings = [], incomplete = false } = {}) => buildOmniboxCandidates(app, query, {
  ja:() => true, matchingFunctionItems:async () => functions, queryStrings:async () => ({ items:strings, incomplete }),
});
const kinds = result => result.items.map(item => item.kind);

test('"coin" offers the goal first and the matching texts after it', async () => {
  const result = await run('coin', { strings:[{ text:'win_panel_coin', addr:0x1000n }] });
  assert.deepEqual(kinds(result), ['investigate', 'search-strings', 'search-strings']);
  assert.match(result.items[1].title, /1 件/);
  assert.equal(result.items[2].query, 'win_panel_coin');
});

test('an unfinished scan is said to continue, and no text adds no row', async () => {
  assert.match((await run('coin', { incomplete:true })).items[1].title, /未読み込み/);
  assert.match((await run('コイン', { incomplete:true })).items[1].title, /未読み込み/);
  assert.deepEqual(kinds(await run('coin')), ['investigate']);
});

test('function names keep their place without a search of the texts', async () => {
  const result = await run('coin', { functions:[{ name:'addCoin', addr:0x2000n }], strings:[{ text:'coin', addr:0x1000n }] });
  assert.deepEqual(kinds(result), ['investigate', 'function']);
});
