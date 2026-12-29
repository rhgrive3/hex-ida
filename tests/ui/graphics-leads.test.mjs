// REG-3D-LEADS: the five 3D classifiers ran in every automatic analysis, but no
// screen showed their result, so a user could not tell "nothing found" from
// "not checked" or "checked in part".
import assert from 'node:assert/strict';
import test from 'node:test';
import { graphicsEvidence, graphicsCount } from '../../js/ui/panels/graphics-leads.js';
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
