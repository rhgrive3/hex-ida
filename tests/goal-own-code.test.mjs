/*
 * The answers of the goals must come from the application's own code, and must
 * be about the quantity that was asked for. The names and texts below are those
 * of three released games.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { goalFromPreset, matchName, matchText } from '../js/goals.js';
import { autoPresetTextMatches, prepareRankContext, rankCandidates, rankDictionary } from '../js/rank.js';
import { matchPresets } from '../js/analysis/auto-rank-presets.js';
import { goalFlags } from '../js/analysis/auto-rank-score.js';
import { rankVendorBatch, vendorConflicts, vendorInText, vendorOfSymbol, vendorYields } from '../js/vendors.js';
import { pinpointField, pinpointLocation } from '../js/pinpoint.js';
import { detectFieldRmwPatterns } from '../js/pinpoint/location-function.js';
import { verifyAutoRows, wasmVerifyCandidate } from '../js/analysis/auto-verify-wasm.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { VERDICT } from '../js/evidence.js';

const NAME = 5, TEXT = 6, SYMBOL = 7;

/** One function per entry: { name?, text?, label? }. Returns indices, best first. */
function rank(id, functions, autoWasm) {
  const goal = goalFromPreset(id);
  const addrs = functions.map((_, i) => 0x1000n + BigInt(i) * 16n);
  const strings = functions.flatMap((f, i) => f.text ? [{ addr:0x9000n + BigInt(i) * 0x100n, text:f.text, byteLength:f.text.length }] : []);
  const symbols = { addrs, names:functions.map((f, i) => f.name ?? `sub_${i}`), symbolCount:addrs.length, functionCount:addrs.length,
    functionStartAt:a => a, nameAt:a => functions[addrs.indexOf(a)]?.name ?? null, renames:new Map() };
  const program = { functionRange:start => ({ start, end:start + 16n }), calleesOf:() => [], callersOf:() => [], callCountOf:() => 1,
    functionsReferencing:at => { const i = Number((at - 0x9000n) / 0x100n); return functions[i]?.text ? [{ addr:addrs[i], site:addrs[i] }] : []; },
    statsOf:() => ({ total:8, numeric:1, load:1, store:1, cmp:1, covered:true }) };
  const labels = functions.flatMap((f, i) => f.label ? [{ addr:addrs[i], site:addrs[i], reader:addrs[i], label:f.label, points:40, keyed:false, delegated:false }] : []);
  const input = { strings, symbols, program, limit:12 };
  const result = autoWasm
    ? rankCandidates({ goal, ...input, autoWasm, sharedContext:prepareRankContext({ ...input, fieldLabels:new Map([[id, labels]]), autoWasm }) })
    : rankCandidates({ goal, ...input, fieldLabels:labels });
  return result.candidates.map(c => ({ i:addrs.indexOf(c.addr), vendor:c.vendor?.vendor ?? null, score:c.score }));
}

test('REG-NAMESPACE-OWNER: a class directly inside the namespace of a library belongs to it', () => {
  const cases = [
    ['CryptoPP::BlockPaddingSchemeDef', 'Crypto++'], ['cocos2d::CCParticleSystem', 'Cocos2d-x'],
    ['boost::shared_mutex', 'Boost'], ['CryptoPP::Rijndael::Enc', 'Crypto++'],
    ['Game::CryptoPPView', null], ['boosted::Speed', null], ['Hero::boost', null], ['boost', null],
  ];
  const hits = rankVendorBatch(cases.map(row => row[0]), null, SYMBOL);
  for (const [i, [name, vendor]] of cases.entries()) {
    assert.equal(vendorOfSymbol(name, null, { ranking:true })?.vendor ?? null, vendor, name);
    assert.equal(hits[i]?.vendor ?? null, vendor, 'engine ' + name);
  }
});

test('REG-SHARED-POINTER-OWNER: a smart pointer of Boost does not make the application Boost code', () => {
  const owners = [['boost::detail::sp_counted_impl_p<NetRouterAdministratorLogin>', null],
    ['boost::asio::io_context', 'Boost'], ['boost::filesystem::path', 'Boost'],
    ['boost::shared_ptr<Game>', null], ['boost::weak_ptr<Game::Unit>', null], ['boost::intrusive_ptr<Game>', null],
    ['boost::scoped_ptr<Game>', null], ['boost::shared_mutex', 'Boost'], ['boost::any', 'Boost']];
  const hits = rankVendorBatch(owners.map(row => row[0]), null, SYMBOL);
  for (const [i, [name, vendor]] of owners.entries()) {
    assert.equal(vendorOfSymbol(name, null, { ranking:true })?.vendor ?? null, vendor, name);
    assert.equal(hits[i]?.vendor ?? null, vendor, 'engine ' + name);
  }
  const texts = [['typename boost::detail::sp_member_access<T>::type boost::shared_ptr<T>::operator->() const [with T = YOGLoginRefusedEvent]', null],
    ['void boost::shared_ptr<T>::reset(Y*) [with Y = NetLoginSuccessful; T = NetMessage]', null], ['boost::thread_resource_error', 'Boost']];
  const engine = rankVendorBatch(texts.map(row => row[0]), null, TEXT);
  for (const [i, [text, vendor]] of texts.entries()) {
    assert.equal(vendorInText(text, { ranking:true })?.vendor ?? null, vendor, text);
    assert.equal(engine[i]?.vendor ?? null, vendor, 'engine ' + text);
  }
});

test('REG-LIBRARY-TEXT and SDK names: libraries that were unknown are recognized', () => {
  const texts = [
    ['Polygon is concave or has a reversed winding. Consider using cpConvexHull() or CP_CONVEX_HULL().', 'Chipmunk'],
    [':/rust/deps/addr2line-0.24.2/src/line.rs', 'Rust'], ['library/core/src/fmt/mod.rs', 'Rust'],
    ['asset library/core/hero.png', null], ['rust/armor.png', null],
  ];
  const engine = rankVendorBatch(texts.map(row => row[0]), null, TEXT);
  for (const [i, [text, vendor]] of texts.entries()) {
    assert.equal(vendorInText(text, { ranking:true })?.vendor ?? null, vendor, text);
    assert.equal(engine[i]?.vendor ?? null, vendor, 'engine ' + text);
  }
  const names = [['PAG_AFURLSessionManager', 'Pangle'], ['OIDAuthorizationService', 'AppAuth'],
    ['GACAppCheckStoredToken', 'Google App Check'], ['GIDSignIn', 'Google Sign-In'], ['GIDCard', null],
    ['cpSpaceStep', 'Chipmunk'], ['OIDCard', null], ['cpuSpaceStep', null]];
  const byName = rankVendorBatch(names.map(row => row[0]), null, NAME);
  for (const [i, [name, vendor]] of names.entries()) {
    assert.equal(vendorOfSymbol(name, null)?.vendor ?? null, vendor, name);
    assert.equal(byName[i]?.vendor ?? null, vendor, 'engine ' + name);
  }
});

test('REG-OWN-CODE-FIRST: login and network list a linked library after the application', () => {
  const library = { kind:'library', confidence:'high' };
  for (const id of ['login', 'network', 'save', 'purchase']) {
    assert.equal(vendorConflicts(id, library), false, 'a library is still an answer');
    assert.equal(vendorYields(id, library), true);
    assert.equal(vendorYields(id, { ...library, confidence:'low' }), false, 'a guess from a prefix');
    assert.ok(goalFlags(goalFromPreset(id), null, false) & 32768);
  }
  for (const id of ['crypto', 'anticheat', 'ads']) assert.equal(vendorYields(id, library), false, id);
  assert.equal(vendorYields('hp', library), true, 'conflicts keep their effect');
  for (const autoWasm of [false, true]) {
    const found = rank('network', [{ name:'-[GTMSessionFetcher beginRequest]' }, { name:'-[OIDTokenRequest sendRequest]' },
      { name:'-[GameServer sendRequest]' }], autoWasm);
    assert.equal(found[0].i, 2, JSON.stringify(found));
    // Alone, the library is not hidden.
    assert.deepEqual(rank('network', [{ name:'-[GTMSessionFetcher beginRequest]' }], autoWasm).map(r => r.i), [0]);
  }
});

test('REG-OWN-CODE-FIRST: a field of a bundled library is not the network state of the application', async () => {
  const ivar = (name, offset) => ({ name, type:'@"NSURLSession"', offset, size:8 });
  const classes = [['PAG_AFURLSessionManager', '_session'], ['GTMSessionFetcher', '_session'], ['GameServer', '_session']]
    .map(([name, field], i) => ({ name, superName:'NSObject', ivars:[ivar(field, 8 + i * 8)], methods:[], properties:[] }));
  const fields = { classes:new Map(classes.map(c => [c.name, c])), classCount:classes.length, ownerOf:() => null, ownersOf:() => [],
    classInfo:name => classes.find(c => c.name === name) ?? null };
  const pin = await pinpointField({ goal:goalFromPreset('network'), fields });
  const at = name => pin.candidates.find(c => c.className === name);
  for (const name of ['PAG_AFURLSessionManager', 'GTMSessionFetcher']) {
    assert.ok(at(name).evidence.some(e => e.code === 'third-party-class'), name);
    assert.ok(at(name).fusion.probability < at('GameServer').fusion.probability, name);
  }
  assert.ok(!at('GameServer').evidence.some(e => e.code === 'third-party-class'));
});

test('REG-LIBRARY-LABEL: the message of a physics library is not the HP of the game', () => {
  const functions = [{ label:'Polygon is concave. Consider using cpConvexHull() or CP_CONVEX_HULL().' }, { label:'hp' }];
  for (const autoWasm of [false, true]) {
    const found = rank('hp', functions, autoWasm);
    assert.equal(found[0].i, 1, JSON.stringify(found));
    assert.equal(found.find(r => r.i === 0)?.vendor ?? 'Chipmunk', 'Chipmunk');
    assert.ok(!(found.find(r => r.i === 0)?.score >= 10), JSON.stringify(found));
  }
});

test('REG-DEFINITION, REG-SHORT-NOISE, REG-STATISTICS-TEXT: the word is there but the quantity is not', () => {
  const names = [['ConstDefMast', false], ['BlockPaddingSchemeDef', false], ['UnitDef', false],
    ['playerDef', true], ['base_def', true], ['HeroDefUp', true], ['unitDefense', true]];
  const nameHits = matchPresets(rankDictionary(), names.map(row => row[0]), 1).get('defense');
  for (const [i, [name, expected]] of names.entries()) {
    assert.equal(!!matchName(goalFromPreset('defense'), name), expected, name);
    assert.equal(nameHits.has(i), expected, 'engine ' + name);
  }
  const texts = [
    ['cooldown', '/Cd!', false], ['cooldown', 'CD:%d', true], ['cooldown', '(CD)', true], ['hp', '-HP', true], ['hp', '*HP*', true],
    ['hp', 'ＨＰをあげる', true], ['hp', '合計HP', true], ['hp', '1プレイあたりのともだち妖怪の\\n合計HP', false],
    ['attack', '1プレイでのともだち妖怪の\\n合計こうげきりょくの最高', false], ['damage', 'Average damage per game', false],
    ['defense', 'Weapon Def +%d', true], ['defense', 'invalid itemdef id', false], ['damage', 'Total damage: %d', true], ['score', '1プレイでの最高スコア', true],
  ];
  const hits = autoPresetTextMatches(texts.map(row => row[1]));
  for (const [i, [id, text, expected]] of texts.entries()) {
    assert.equal(!!matchText(goalFromPreset(id), text), expected, id + ' / ' + text);
    assert.equal(hits.get(id).has(i), expected, 'engine ' + id + ' / ' + text);
  }
});

for (const autoWasm of [false, true]) {
  test(`REG-CONTAINER-HEAD: x0+8 of unknown objects is listed but is no answer (${autoWasm ? 'automatic' : 'manual'})`, async () => {
    const { handlePinpointWorkerMessage } = await import('../js/analysis/pinpoint-worker.js');
    const row = (mn, ops, word) => ({ mn, ops, word });
    const locate = (disp, head, owner) => pinpointLocation({ goal:goalFromPreset('damage'), autoWasm, autoEvidence,
      ranked:[0, 1].map(i => ({ addr:0x100001000n + BigInt(i) * 0x1000n, name:null, reasons:[], strings:[{ text:'damage', addr:0x9000n, users:1, score:1 }] })),
      fields:{ ownerOf:() => owner ? { className:owner, sel:'hit' } : null, ownersOf:() => owner ? [{ className:owner, sel:'hit' }] : [], classInfo:() => null },
      ...shapes(disp, head, autoWasm),
      analyze:async addr => (await handlePinpointWorkerMessage({ id:1, addr, options:{ autoVerify:autoWasm }, rows:[
        row('ldr', `w8, [x0, #${disp}]`, 0xb9400008 + disp / 4 * 1024), row('add', 'w8, w8, #1', 0x11000508),
        row('str', `w8, [x0, #${disp}]`, 0xb9000008 + disp / 4 * 1024), row('cmp', 'w8, #50', 0x7100c91f), row('ret', '', 0xd65f03c0)] })).result.model });
    const pin = await locate(8, true, null);
    assert.equal(pin.verdict, VERDICT.NONE);
    assert.equal(pin.top, null);
    assert.equal(pin.candidates[0].offset, 8n);
    assert.ok(pin.missing.includes('need-object-identity'));
    assert.equal((await locate(40, false, null)).top.offset, 40n);
    assert.equal((await locate(8, true, 'Fighter')).top.className, 'Fighter');
  });
}

for (const autoWasm of [false, true]) {
  test(`REG-ANSWER-FIRST: the answer leads the list and the place left out follows (${autoWasm ? 'automatic' : 'manual'})`, async () => {
    const { handlePinpointWorkerMessage } = await import('../js/analysis/pinpoint-worker.js');
    const row = (mn, ops, word) => ({ mn, ops, word }), first = 0x100001000n;
    const both = shapes(8, true, autoWasm);
    const locate = limit => pinpointLocation({ goal:goalFromPreset('damage'), autoWasm, autoEvidence, limit,
      ranked:[0, 1, 2].map(i => ({ addr:first + BigInt(i) * 0x1000n, name:null, reasons:[], strings:[{ text:'damage', addr:0x9000n, users:1, score:1 }] })),
      fields:{ ownerOf:() => null, ownersOf:() => [], classInfo:() => null }, ...both,
      ...(autoWasm ? { shapeIndex:{ byGoal:() => [], evidence:offset => Number(offset) === 8 ? both.shapeIndex.evidence() : null } } : null),
      analyze:async addr => {
        const disp = addr === first + 0x2000n ? 40 : 8;
        return (await handlePinpointWorkerMessage({ id:1, addr, options:{ autoVerify:autoWasm }, rows:[
          row('ldr', `w8, [x0, #${disp}]`, 0xb9400008 + disp / 4 * 1024), row('add', 'w8, w8, #1', 0x11000508),
          row('str', `w8, [x0, #${disp}]`, 0xb9000008 + disp / 4 * 1024), row('cmp', 'w8, #50', 0x7100c91f), row('ret', '', 0xd65f03c0)] })).result.model;
      } });
    const pin = await locate(10);
    assert.equal(pin.top.offset, 40n);
    assert.deepEqual(pin.candidates.map(row => row.offset), [40n, 8n]);
    assert.equal((await locate(1)).candidates[0].offset, 40n);
  });
}

test('REG-CONTAINER-HEAD: the engine decides which places may answer', () => {
  const place = (probability, offset, head = false, objectUnknown = true) => ({ offset:BigInt(offset), objectUnknown, fusion:{ probability },
    evidence:head ? [{ code:'loc-container-head' }] : [] });
  const rows = [place(0.3, 40), place(0.3, 8, true), place(0.3, 7), place(0.3, -7), place(0.149, 40), place(0.15, 40),
    place(0.01, 8, true, false), place(0.01, 7, false, false)];
  const kept = ranked => autoEvidence.answering(rows, ranked).map(row => rows.indexOf(row));
  assert.deepEqual(kept(2), [0, 5, 6, 7]);
  assert.deepEqual(kept(0), [0, 4, 5, 6, 7], 'no ranked functions, no floor');
  assert.deepEqual(autoEvidence.answering([], 1), []);
});

test('REG-REFERENCE-COUNT: the release of a shared pointer is not a change of a game value', () => {
  const release = [['ldaxr', 'x9, [x8]', 0xc85ffd09], ['sub', 'x10, x9, #1', 0xd100052a],
    ['stlxr', 'w11, x10, [x8]', 0xc80bfd0a], ['cbnz', 'w11, #-12', 0x35ffffab], ['ret', '', 0xd65f03c0]];
  const byTen = release.map(r => r[0] === 'sub' ? ['sub', 'x10, x9, #10', 0xd100292a] : r);
  const counter = [['ldr', 'x9, [x8]', 0xf9400109], ['sub', 'x10, x9, #1', 0xd100052a],
    ['str', 'x10, [x8]', 0xf900010a], ['cbz', 'x10, #4', 0xb400002a], ['ret', '', 0xd65f03c0]];
  const automatic = rows => {
    const { model } = verifyAutoRows(0x100001000n, rows.map(([mn, ops, word]) => ({ mn, ops, word })), 1024);
    return wasmVerifyCandidate(model, { evidence:[], strings:[] }, goalFromPreset('hp'), {}).items.some(([code]) => code.startsWith('fn-field-rmw'));
  };
  const manual = rows => detectFieldRmwPatterns(rows.map(([mnemonic, operands], i) => ({ address:0x1000n + BigInt(i * 4), mnemonic, operands,
    memory:/\[x8\]/.test(operands) ? { base:'x8', disp:0n, kind:mnemonic.startsWith('l') ? 'load' : 'store' } : null }))).rmwCount > 0;
  for (const [name, has] of [['engine', automatic], ['manual', manual]]) {
    assert.equal(has(release), false, name);
    assert.equal(has(byTen), true, name + ': an atomic change by another amount');
    assert.equal(has(counter), true, name + ': an ordinary counter');
  }
});

/** The whole-program index says that this offset is the head of many objects. */
function shapes(offset, head, autoWasm) {
  const key = { offset, size:4, identity:null, identityKnown:false };
  const map = new Map(head ? [[String(offset), { ...key, key:String(offset), loads:20000, stores:5573, events:25573, objectSpan:2856 }]] : []);
  if (!autoWasm) return { shapes:map };
  const codes = [{ code:'loc-container-head', strength:1, detail:{ offset, events:25573, objectSpan:2856 } }];
  return { shapes:map, shapeIndex:{ byGoal:() => [], evidence:() => head ? { codes, shape:map.get(String(offset)), complete:true } : null } };
}
