// REG-RTTI-CLOSURE-NAME: the score question on a cocos2d-x game listed class names such as
// "Function::cocos2d::CCObject::LF::SceneMain::openResult::$_2" and
// "EventGame::Capsule::attachLifeEffect::_6::basic_string::…::$_0::_ISF_EEF::vector". The reader of
// a type inside a function took the numbers of S6_, T0_ and E1_ for lengths and joined the
// types of the parameters to the name. The spelling below names only the scope of the type.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as engine from '../js/analysis/cxx/auto-rtti-wasm.js';
import { resolveStrippedCxxRtti } from '../js/analysis/cxx/stripped-rtti-resolver.js';

// Each name is a type name of a released game, as stored in the file.
const NAMES = [
  ['N8FunctionIFvvEE2LFIZN11LayerJanken18updateScoreDisplayE7eResultEUlvE1_EE', 'Function::LF::LayerJanken::updateScoreDisplay::lambda#3'],
  ['N8FunctionIFvPN7cocos2d8CCObjectEEE2LFIZN9SceneMain10openResultEvE3$_2EE', 'Function::LF::SceneMain::openResult::$_2'],
  ['ZN9EventGame7Capsule16attachLifeEffectERNS_6EffectINSt3__112basic_stringIcNS2_11char_traitsIcEENS2_9allocatorIcEEEEiEEP7TmBlockE3$_0',
    'EventGame::Capsule::attachLifeEffect::$_0'],
  ['N8FunctionIFvvEE2LFIZN12_GLOBAL__N_19LayerHint4openEvEUlvE_EE', 'Function::LF::(anonymous namespace)::LayerHint::open::lambda'],
  ['N8FunctionIFvvEE2LFIZZN12_GLOBAL__N_19LayerHint4openEvENKUlPN7cocos2d8CCObjectEE_clES7_EUlvE_EE',
    'Function::LF::(anonymous namespace)::LayerHint::open::lambda::lambda'],
  ['NSt3__110__function6__funcIZ40-[IapDelegate request:didFailWithError:]E3$_1NS_9allocatorIS2_EEFvvEEE', '-[IapDelegate request:didFailWithError:]::$_1'],
];

/** The class names that the stripped reader gives for a file with these types. */
function namesFrom(mangled) {
  const cstrVa = 0x101000000n, constVa = 0x102000000n, textLo = 0x100000000n;
  const bytes = new Uint8Array(0x3000), view = new DataView(bytes.buffer), vtables = [];
  let text = 0x10;
  mangled.forEach((name, i) => {
    const table = 0x1000 + i * 0x40, info = 0x800 + i * 0x20;
    bytes.set(new TextEncoder().encode(name), text);
    view.setBigUint64(0x1000 + info + 8, cstrVa + BigInt(text), true);
    view.setBigUint64(0x1000 + table, textLo + 0x100n, true);
    vtables.push({ vtableOff:0x1000 + table, va:constVa + BigInt(table), entryCount:1, offsetToTop:0, hasRtti:true, rttiVa:constVa + BigInt(info), encoding:'absolute' });
    text += name.length + 1;
  });
  return resolveStrippedCxxRtti({ vtables, textLo, textHi:textLo + 0x1000n, image:{ bytes, sections:[
    { name:'__cstring', va:cstrVa, fileOffset:0, size:0x1000 },
    { name:'__const', va:constVa, fileOffset:0x1000, size:0x2000 },
  ] } }).classes.map((cls) => cls.className);
}

test('the engine spells a type inside a function by its scope', () => {
  for (const [mangled, wanted] of NAMES) assert.equal(engine.closureName(mangled)?.className, wanted, mangled);
});

test('names without a local scope keep the full spelling', () => {
  assert.equal(engine.closureName('N7cocos2d8CCObjectE').className, 'cocos2d::CCObject');
  assert.match(engine.closureName('N8FunctionIFvvEE2MFIN7cocos2d8CCObjectES4_EE').className, /^Function<void \(\)>::MF<cocos2d::CCObject, cocos2d::CCObject>$/);
});

test('a manual tool shows the same names, and without the engine no number is read as a name', () => {
  const before = globalThis.HEX_ENGINE;
  const mangled = NAMES.map(([name]) => name);
  try {
    globalThis.HEX_ENGINE = 'wasm';
    assert.deepEqual(namesFrom(mangled), NAMES.map(([, wanted]) => wanted));
    globalThis.HEX_ENGINE = 'js';
    const names = namesFrom(mangled);
    assert.equal(names.length, NAMES.length);
    for (const name of names) assert.doesNotMatch(name, /(?:^|::)_[A-Z0-9]*(?:::|$)|::_E\d*/, name);
  } finally {
    if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before;
  }
});
