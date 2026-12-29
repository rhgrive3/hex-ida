// REG-TYPE-TEXT: a goal quoted the stored name of a C++ type as if the game showed that text.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installSheetDom } from '../helpers/sheet-dom.mjs';

installSheetDom();
const { setLang } = await import('../../js/i18n.js');
setLang('ja');
const { formatCandidateReason } = await import('../../js/ui/panels/investigation.js');
const reason = (text, term) => formatCandidateReason({ code:'string-ref', detail:{ text, term } });

test('a stored type name is called a type name and is readable', () => {
  const text = 'ZN9EventGame7Capsule16attachLifeEffectERNS_6EffectINSt3__112basic_stringIcNS2_11char_traitsIcEENS2_9allocatorIcEEEEiEEP7TmBlockE3$_0';
  const words = reason(text, 'Life');
  assert.equal(words, '型の名前「EventGame::Capsule::attachLifeEffec…」を参照');
  assert.doesNotMatch(words, /16attach/);
  assert.match(reason('N8FunctionIFvPN7cocos2d8CCObjectEEE2LFIZN9SceneMain10openResultEvE3$_2EE', 'Result'), /SceneMain::openResult/);
});

test('a text that is no type name is quoted as it is', () => {
  for (const text of ['スコア', 'NEW RECORD', 'N95 MASK', 'Next Stage', 'ZONE', 'game_txt_score.png', 'N2 E4']) {
    assert.equal(reason(text), `"${text}" を参照`);
  }
});
