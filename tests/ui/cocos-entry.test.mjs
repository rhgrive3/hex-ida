// REG-COCOS-ENTRY: a game with the text "cocos2d-x-2.2.6" had one row for the Cocos2d-x
// screen, near the end of the file information, worded the same for every other file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOmniboxCandidates, dispatchOmniboxItem } from '../../js/ui/omnibox-dispatch.js';
import { cocosEntry, cocosSearchEntry } from '../../js/ui/panels/cocos2d.js';
import { setLang } from '../../js/i18n.js';

setLang('ja');
const TYPES = { classes:[{ className:'cocos2d::CCNode' }, { className:'cocos2d::CCLayer' }] };
const strings = (...texts) => texts.map((text, i) => ({ text, addr:0x1000n + BigInt(i * 32) }));
const app = ({ rtti = null, stringIndex = null } = {}) => ({ stringIndex, symbols:{ names:[] },
  store:{ get:key => key === 'fileInfo' ? { name:'game' } : null }, v6Workbench:{ getCxxRtti:() => rtti },
  ensureStrings() { assert.fail('drawing a screen must not start a scan'); } });

test('the entry names the engine and its version from what has been read', () => {
  const game = app({ rtti:TYPES, stringIndex:strings('cocos2d-x-2.2.6', 'hello') });
  assert.equal(cocosEntry(game).title, 'Cocos2d-x 2.2.6');
  assert.equal(typeof cocosEntry(game).open, 'function');
  game.stringIndex = null;
  assert.equal(cocosEntry(game).title, 'Cocos2d-x', 'the version is not kept from other strings');
});

test('a file without the engine has no entry', () => {
  assert.equal(cocosEntry(app()), null);
  assert.equal(cocosEntry(app({ rtti:{ classes:[{ className:'Player' }] }, stringIndex:strings('hello') })), null);
  assert.equal(cocosEntry(null), null);
});

test('the search box offers the screen for the name of the engine only', async () => {
  const game = app({ rtti:TYPES, stringIndex:strings('cocos2d-x-2.2.6') });
  for (const word of ['cocos', 'Cocos', 'cocos2d', 'cocos2d-x', 'cocos 2d', 'coco']) assert.ok(cocosSearchEntry(game, word), word);
  for (const word of ['co', 'coin', 'x', '', 'cocos2d::CCNode', 'cocosFoo']) assert.equal(cocosSearchEntry(game, word), null, word);

  const deps = { engineEntry:cocosSearchEntry, ja:() => true, queryFunctions:async () => [], queryStrings:async () => [] };
  const { items } = await buildOmniboxCandidates(game, 'cocos', deps);
  const row = items.find(item => item.kind === 'panel');
  assert.equal(row?.title, 'Cocos2d-x 2.2.6');
  let opened = 0;
  assert.equal(dispatchOmniboxItem({ ...row, open:() => { opened++; } }, { app:game }), true);
  assert.equal(opened, 1);
  assert.equal((await buildOmniboxCandidates(game, 'coin', deps)).items.some(item => item.kind === 'panel'), false);
  assert.equal((await buildOmniboxCandidates(app(), 'cocos', deps)).items.some(item => item.kind === 'panel'), false);
});
