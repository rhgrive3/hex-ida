// REG-COCOS-VERSION: the panel said "version unresolved" and nothing else. Two
// builds in one file, no version text and an unfinished scan need different
// next steps, and the 3.x and 4.x form of the version string was not read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inferCocos2d } from '../js/metadata/cocos2d.js';
import { cocosVersionNote } from '../js/ui/panels/cocos2d.js';
import { setLang } from '../js/i18n.js';

const SDK = ['_ZTIN7cocos2d4NodeE', '_ZTIN7cocos2d5SceneE'];
const PATH = '/src/cocos2d-x-2.2.6/cocos2dx/CCDirector.cpp';
const infer = (strings, extra = {}) => inferCocos2d([], Object.assign([...strings], extra), SDK);
const note = (...args) => { setLang('ja'); return cocosVersionNote(infer(...args)); };

test('both official forms of the version string are read', () => {
  // cocos2dVersion(): "cocos2d-x 2.2.6" and "cocos2d-x 3.0", then "cocos2d-x-3.17.2" and "cocos2d-x-4.0".
  for (const [text, version] of [['cocos2d-x 2.2.6', '2.2.6'], ['cocos2d-x 3.0', '3.0'], ['cocos2d-x-3.17.2', '3.17.2'], ['cocos2d-x-4.0', '4.0']]) {
    assert.equal(infer([text]).version, version, text);
    assert.equal(infer([text]).versionReason, 'string', text);
  }
  assert.equal(infer(['cocos2d-x-3.17.2/readme', 'xcocos2d-x-3.17.2']).version, null, 'only the whole string counts');
});

test('a version known only from a build path says so', () => {
  const report = infer([PATH]);
  assert.equal(report.version, '2.2.6');
  assert.match(note([PATH]), /ビルドパスによる.*版の文字列はありません/);
});

test('conflicting versions stay unresolved and are listed', () => {
  assert.equal(infer(['cocos2d-x 3.17', PATH]).version, null);
  assert.match(note(['cocos2d-x 3.17', PATH]), /異なる版が見つかりました（文字列 3\.17 \/ ビルドパス 2\.2\.6）/);
});

test('no version text and an unknown spelling are different reasons', () => {
  assert.match(note(['hello']), /版の文字列もビルドパスも見つかりませんでした/);
  assert.match(note(['cocos2d-x5.0.2', 'cocos2d-2.1rc0-x-2.1.3']), /公式の版の書き方と違います（cocos2d-x5\.0\.2, cocos2d-2\.1rc0-x-2\.1\.3）/);
  assert.equal(infer(['cocos2d-x5.0.2']).version, null, 'a lookalike is never taken as the version');
});

test('an incomplete string scan is said with the reason, and marks the report', () => {
  for (const state of [{ complete:false }, { truncated:true }]) {
    assert.equal(infer(['hello'], state).limited, true);
    assert.match(note(['hello'], state), /見つかりませんでした.*走査が途中/);
  }
  assert.doesNotMatch(note(['hello'], { complete:true }), /途中/);
  assert.doesNotMatch(note(['cocos2d-x 2.2.6'], { complete:false }), /途中/, 'the version is known already');
});
