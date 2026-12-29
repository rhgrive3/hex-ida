// REG-VSLOT-NAME: the page of a class showed "LayerSpriteInformation::vslot[1]" for every
// function without a symbol, although the engine had a semantic name for all of its slots.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installSheetDom } from '../helpers/sheet-dom.mjs';

const overlays = installSheetDom();
const { setLang } = await import('../../js/i18n.js');
setLang('ja');
const { showClass } = await import('../../js/panels-base.js');

const card = (nameEn, evidence = {}) => ({ evidence, naming:{ nameEn, labelJa:'x', confidence:'high', reasons:['x'] } });
// What the engine says of the slots of LayerSpriteInformation in a cocos2d-x game.
const SLOTS = [
  // A destructor. "save" came from a changed counter; it only frees memory.
  [0x100001000n, 1, card('saveLayerSpriteInformation', { apiCalls:['__ZdlPv'] })],
  // The name says what the page and the row say already.
  [0x100002000n, 25, card('cocos2d_CCNode_vfunc_25')],
  // The body reads one field and returns it.
  [0x100003000n, 9, card('getCCNodeField_cocos2d_v9')],
  // An image name shows no saving, but it is worth reading.
  [0x100004000n, 147, card('saveLayerSpriteInformation', { ownStrings:['set/win_window03_oshirase_set'], apiCalls:['__Unwind_Resume'] })],
  [0x100005000n, 148, card('saveBattleData', { ownStrings:['SaveData.dat'] })],
  [0x100006000n, 149, card('purchaseCoin', { ownStrings:['buyCoin.nhn'] })],
  [0x100007000n, 150, card('processCoin', { ownStrings:['coin_title'] })],
  [0x100008000n, 151, card('getHP_v151')],
  [0x100009000n, 152, null],
  // The engine knows the class only (REG-NAME-NO-ACTION).
  [0x10000a000n, 153, card('methodOfCoin_Abstruct', { ownStrings:['coin_title'] })],
];

function rows({ names = new Map(), slots = SLOTS } = {}) {
  overlays.replaceChildren();
  const cards = new Map(slots.map(([addr, , value]) => [addr, value]));
  const cls = { className:'LayerSpriteInformation', methods:slots.map(([fnVa, slotIndex]) => ({ fnVa, slotIndex })), vtableVas:[] };
  const byFunction = new Map(slots.map(([addr]) => [addr, { primaryOwner:addr < 0x100004000n ? 'cocos2d::CCNode' : 'LayerSpriteInformation', isShared:addr === 0x100001000n }]));
  showClass({ store:{ get:() => null }, symbols:{ nameAt:addr => names.get(addr) ?? null },
    v6Workbench:{ getCxxRtti:() => ({ classes:[cls], byFunction }), getSemanticName:addr => cards.get(addr) ?? null } }, 'LayerSpriteInformation', 'cxx');
  const found = overlays.querySelectorAll('li').map(li => li.textContent).filter(text => /仮想関数 \d+番/.test(text));
  return slot => found.find(text => text.includes(`仮想関数 ${slot}番`));
}

test('a row names the slot, and an inferred name only where the function shows the action', () => {
  const row = rows();
  assert.match(row(9), /推定 getCCNodeField_cocos2d_v9/);
  assert.match(row(9), /cocos2d::CCNode の実装/);
  assert.match(row(148), /推定 saveBattleData/);
  assert.match(row(149), /推定 purchaseCoin/);
  assert.match(row(151), /推定 getHP_v151/);
  for (const slot of [1, 25, 147, 150, 152, 153]) assert.doesNotMatch(row(slot), /推定/, 'slot ' + slot);
  assert.match(row(147), /「set\/win_window03_oshirase_set」を参照/);
  assert.match(row(25), /cocos2d::CCNode の実装.*0x100002000/i);
  assert.doesNotMatch(row(1), /の実装/, 'code shared by several classes is not given to one of them');
  assert.doesNotMatch(row(147), /の実装/, 'the class of the page is not repeated');
  assert.doesNotMatch(overlays.textContent, /vslot/);
});

test('a real name replaces the inferred one, a generated name does not count as real', () => {
  const row = rows({ names:new Map([[0x100003000n, '__ZN7cocos2d6CCNode6getTagEv'], [0x100005000n, 'sub_100005000']]) });
  assert.match(row(9), /cocos2d::CCNode::getTag/);
  assert.doesNotMatch(row(9), /推定/);
  assert.match(row(148), /推定 saveBattleData/);
});
