// REG-3D-LEADS: the five 3D classifiers ran in every automatic analysis, but no
// screen showed their result, so a user could not tell "nothing found" from
// "not checked" or "checked in part".
import assert from 'node:assert/strict';
import test from 'node:test';
import { graphicsEvidence, graphicsCount, graphicsExcerpt, graphicsSection, sdkOf } from '../../js/ui/panels/graphics-leads.js';
import { GRAPHICS_GROUPS, classifyGraphics, graphicsFromReport, knownGraphics, runGraphics } from '../../js/analysis/auto-graphics-report.js';
import { setLang } from '../../js/i18n.js';

const FIELDS = ['depthState', 'boneCoords', 'visibility', 'viewProj', 'aimAssist'];
const STRINGS = ['glDepthFunc', 'GetBoneMatrix', 'IsOccluded', 'WorldToScreenPoint', 'AimAssist', 'hello']
  .map((text, i) => ({ text, addr:0x6000n + BigInt(i) * 0x100n, byteLength:text.length }));
const program = () => ({ functionsReferencing:addr => addr === 0x6000n ? [{ addr:0x4000n, site:0x4010n }] : [],
  callersOf:() => [], calleesOf:() => [], functionRange:() => null });

function fakeApp({ strings = STRINGS, report = null } = {}) {
  const symbols = { gen:1, addrs:new BigUint64Array(0), names:[], nameAt:() => '', functions:() => [] };
  const file = {}, backend = { gen:1 }, stats = { scans:0 };
  return { stats, backend, symbols, sliceIndex:0, autoReport:report && { report },
    store:{ get:key => key === 'file' ? file : null },
    ensureStrings:async () => { stats.scans++; return strings; }, ensureProgram:async () => program(), program:program() };
}

test('the automatic report and the screen share the same five groups', async () => {
  assert.deepEqual(GRAPHICS_GROUPS.map(group => group.field), FIELDS);
  const { autoAnalyze } = await import('../../js/auto.js');
  const symbols = { addrs:new BigUint64Array(0), names:[], nameAt:() => 'renderer', functions:() => [] };
  const report = await autoAnalyze({ strings:STRINGS, symbols, program:program(), deepLimit:0, goals:[] });
  const direct = await classifyGraphics({ strings:STRINGS, symbols, program:program() });
  for (const field of FIELDS) {
    assert.ok(direct[field].total > 0, `${field} finds its sample`);
    assert.deepEqual(direct[field], report[field], field);
  }
});

test('a report without all five groups is "not checked", never "nothing found"', async () => {
  const groups = await classifyGraphics({ strings:[] });
  assert.equal(graphicsFromReport(null), null);
  assert.equal(graphicsFromReport({ confirmed:[], deep:[] }), null, 'assistant placeholder');
  assert.equal(graphicsFromReport({ ...groups, viewProj:null }), null, 'cancelled report');
  assert.deepEqual(graphicsFromReport({ ...groups, completeness:{ complete:true } }).gaps, []);
});

test('only gaps in names, strings or calls make the 3D result partial', async () => {
  const groups = await classifyGraphics({ strings:[] });
  const gaps = lanes => graphicsFromReport({ ...groups, completeness:{ complete:false, lanes:lanes.map(lane => ({ lane })) } }).gaps;
  assert.deepEqual(gaps(['metadata']), [], 'Swift metadata is not an input of the classifiers');
  assert.deepEqual(gaps(['metadata', 'strings', 'program']), ['strings', 'program']);
  assert.deepEqual(gaps([]), ['unknown'], 'an unexplained partial report stays partial');
});

test('a group cut at its limit says that there are more', async () => {
  const many = Array.from({ length:70 }, (_, i) => ({ text:`Rig${i}::GetBoneTransform`, addr:0x9000n + BigInt(i) * 0x40n, byteLength:23 }));
  const cut = (await classifyGraphics({ strings:many })).boneCoords;
  assert.equal(cut.total, 64);
  assert.equal(cut.limited, true);
  const whole = (await classifyGraphics({ strings:many.slice(0, 64) })).boneCoords;
  assert.equal(whole.total, 64);
  assert.ok(!whole.limited, 'exactly 64 is not cut');
  setLang('ja');
  assert.equal(graphicsCount(cut), '64 件以上');
  assert.equal(graphicsCount(whole), '64 件');
});

test('an existing report is reused; otherwise one run is kept for the same file', async () => {
  const groups = await classifyGraphics({ strings:STRINGS });
  const automatic = fakeApp({ report:{ ...groups, completeness:{ complete:true } } });
  assert.equal(knownGraphics(automatic).groups.depthState, groups.depthState);
  assert.equal(automatic.stats.scans, 0);

  const app = fakeApp();
  assert.equal(knownGraphics(app), null);
  const run = await runGraphics(app);
  assert.equal(run.groups.depthState.matches[0].callers[0].addr, 0x4000n);
  assert.equal(knownGraphics(app), run);
  assert.equal(app.stats.scans, 1);
  app.backend.gen = 2;
  assert.equal(knownGraphics(app), null, 'a result never moves to another file');
});

test('an incomplete string list marks an on-demand run as partial', async () => {
  const strings = Object.assign([...STRINGS], { complete:false });
  assert.ok((await runGraphics(fakeApp({ strings }))).gaps.includes('strings'));
});

test('without the engine the run fails instead of falling back to JavaScript', async () => {
  const old = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try {
    await assert.rejects(classifyGraphics({ strings:STRINGS }), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old;
  }
});

test('evidence tells symbol from string and a complete caller list from a cut one', () => {
  setLang('ja');
  const caller = { addr:0x4000n, name:'draw', site:0x4010n };
  const hit = { kind:'depthFunc', api:'gl', name:'glDepthFunc', source:'symbol', addr:0x1000n, callers:[caller], xrefsComplete:true };
  const text = (change, place) => { const e = graphicsEvidence({ ...hit, ...change }, place); return [e.name, e.kind, e.source, e.references].join(' | '); };
  assert.match(text({}), /^glDepthFunc \| 深度の比べ方 · OpenGL \| シンボル名 0x00001000 \| 呼び出し元 1 件（すべて）$/);
  assert.match(text({}, 'import'), /外部 API のシンボル名/);
  assert.match(text({ xrefsComplete:false }), /1 件（ほかにもある可能性）/);
  assert.match(text({ source:'string' }), /文字列 0x00001000 \| 参照元 1 件/);
  assert.match(text({ callers:[] }), /直接の呼び出し元なし/);
  // An empty list from an incomplete index is not evidence of "no callers".
  assert.match(text({ callers:[], xrefsComplete:false }), /参照元は未確認/);
});

test('REG-3D-SHADER-TEXT: each kind of lead has its own section', () => {
  const used = [{ addr:0x4000n }];
  const section = (hit, sdk) => graphicsSection({ callers:[], xrefsComplete:true, ...hit }, sdk);
  assert.equal(section({ role:'function', source:'symbol' }), 'code');
  assert.equal(section({ role:'import', source:'symbol', callers:used }), 'code');
  assert.equal(section({ role:'function', source:'symbol' }, 'Unity Ads'), 'sdk');
  assert.equal(section({ role:'shader', source:'string', callers:used }), 'shader');
  assert.equal(section({ role:'text', source:'string', callers:used }), 'text');
  assert.equal(section({ role:'text', source:'string' }), 'unused');
  // "Not checked" is not "no reference": such a text stays in sight.
  assert.equal(section({ role:'text', source:'string', xrefsComplete:false }), 'text');
});

test('REG-3D-SHADER-TEXT: a shader is shown by the line that uses the matrix', () => {
  setLang('ja');
  const name = '\\t\\t\\nattribute vec4 a_position;\\t\\nvarying vec4 v_fragmentColor;\\nvoid main()\\n{\\n    gl_Position = CC_MVPMatrix\\t* a_position;\\n    v_fragmentColor = a_color;\\n}';
  assert.equal(graphicsExcerpt(name), 'gl_Position = CC_MVPMatrix * a_position;');
  assert.match(graphicsExcerpt('uniform mat4 CC_MVPMatrix;\\n'.repeat(9)), /^uniform mat4 CC_MVPMatrix; uniform .*…$/);
  assert.equal(graphicsExcerpt('CC_MVPMatrix'), 'CC_MVPMatrix');
  const evidence = graphicsEvidence({ kind:'viewProjMatrix', engine:'generic', role:'shader', name, source:'string', addr:0x1000n, callers:[], xrefsComplete:true });
  assert.match(evidence.source, /^シェーダーのソース（\d+ 文字） 0x00001000$/);
});

test('REG-3D-ONE-API: a pointer or name read is a reference, not a call', () => {
  setLang('ja');
  const hit = { kind:'depthFunc', api:'gl', name:'_glDepthFunc', role:'import', source:'symbol', addr:0x1000n, xrefsComplete:true };
  const references = (...via) => graphicsEvidence({ ...hit, callers:via.map((v, i) => ({ addr:BigInt(i + 1), ...(v && { via:v }) })) }).references;
  assert.equal(references(null), '呼び出し元 1 件（すべて）');
  assert.equal(references(null, 'pointer'), '参照元 2 件（すべて）');
  assert.equal(references('text'), '参照元 1 件（すべて）');
});

test('REG-3D-SHADER-TEXT: a lead that several SDKs share names all of them', () => {
  setLang('ja');
  const names = { 1:'-[GADMobileAds a]', 2:'-[UnityAds b]', 3:'-[Player c]' };
  const app = { symbols:{ nameAt:addr => names[Number(addr)] ?? null }, fields:{ ownerOf:addr => ({ className:/\[(\w+)/.exec(names[Number(addr)])[1] }) } };
  const of = (...addrs) => sdkOf(app, { role:'import', source:'symbol', xrefsComplete:true, callers:addrs.map(a => ({ addr:BigInt(a) })) });
  const [ads, unity] = [of(1), of(2)];
  assert.ok(ads && unity && ads !== unity, `${ads} ${unity}`);
  assert.equal(of(1, 2), `${ads}、${unity}`);
  assert.equal(of(2, 2), unity);
  assert.equal(of(1, 3), null, 'one caller in the game keeps the lead with the game');
});

test('REG-3D-ONE-API: a lead lists the other entries of its API', () => {
  setLang('ja');
  const also = [1n, 2n, 3n, 4n, 5n].map(addr => ({ addr, source:'symbol' }));
  const hit = { kind:'depthWrite', api:'gl', name:'_glClearDepthf', role:'import', source:'symbol', addr:0x1000n, callers:[], xrefsComplete:true };
  assert.equal(graphicsEvidence({ ...hit, also:also.slice(0, 1) }).also, '同じ名前の場所 0x00000001');
  assert.equal(graphicsEvidence({ ...hit, also }).also, '同じ名前の場所 0x00000001、0x00000002、0x00000003 ほか 2 件');
  assert.equal(graphicsEvidence(hit).also, '');
  assert.match(graphicsEvidence({ ...hit, role:'function', name:'-[Camera viewMatrix]' }).references, /セレクター経由/);
});

test('REG-GRAPHICS-PARTIAL: keep partial fetches without a nested completeness object', async () => {
  const groups = await classifyGraphics({ strings:[] });
  for (const status of [{ complete:false }, { partial:true }, { status:'partial' }, { truncated:true }, { completeness:'partial' }]) {
    assert.deepEqual(graphicsFromReport({ ...groups, ...status }).gaps, ['unknown']);
  }
  const app = fakeApp({ strings:Object.assign([], { status:'partial' }) });
  app.ensureProgram = async () => ({ ...program(), complete:false });
  assert.deepEqual((await runGraphics(app)).gaps, ['strings', 'program']);
});

test('REG-T3-GRAPHICS-GAP: an unrelated lane cannot explain a partial fetch', async () => {
  const groups = await classifyGraphics({ strings:[] });
  const report = { ...groups, completeness:{ complete:false, lanes:[{ lane:'metadata' }] } };
  assert.deepEqual(graphicsFromReport(report).gaps, []);
  assert.deepEqual(graphicsFromReport({ ...report, partial:true, reasons:['short-source'] }).gaps, ['unknown']);
});

test('#10273: purchase and draw results disclose uncertainty about server decisions', async () => {
  const { serverDecisionNote } = await import('../../js/ui/auto-report-view.js');
  for (const lang of ['ja','en']) {
    setLang(lang);
    try {
      for (const id of ['gacha','purchase','premium']) assert.match(serverDecisionNote({id}), /サーバー側|server/);
      for (const text of ['課金','ガチャ','payment']) assert.match(serverDecisionNote({text}), /サーバー側|server/);
      assert.equal(serverDecisionNote({id:'other'}), '');
    } finally { setLang('ja'); }
  }
});

test('REG-3D-LABEL: unknown classifications are localized while API names stay intact', () => {
  setLang('ja');
  const hit = {kind:'futureKind', api:'constructor', name:'glDepthFunc', source:'symbol'};
  const row = graphicsEvidence(hit);
  assert.match(row.kind, /分類未確認/);
  assert.doesNotMatch(row.kind, /futureKind|function Object/);
  assert.match(graphicsEvidence({...hit, kind:'depthFunc', api:'gl'}).kind, /深度の比べ方 · OpenGL/);
});
