import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalClaimVerdict, createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

assert.equal(canonicalClaimVerdict({ confidence:0.99 }), 'unverified');
assert.equal(canonicalClaimVerdict({ confirmed:true, confidence:1 }), 'unverified');
assert.equal(canonicalClaimVerdict({ verdict:'confirmed', confidence:0.01 }), 'confirmed');
assert.equal(canonicalClaimVerdict({ evidenceVerdict:'contradicted', confidence:1 }), 'contradicted');

const snapshot = createAnalysisSnapshot({ binaryId:'binary-2528', analysisEpoch:7 });
const app = {
  autoReport:{ report:{ findings:[
    { id:'legacy-high-confidence', title:'High confidence only', confidence:0.99 },
    { claimId:'canonical-confirmed', title:'Canonical', verdict:'confirmed', confidence:0.1, evidenceIds:['ev-1'] },
    { claimId:'canonical-contradicted', title:'Contradicted', verdict:'contradicted', contradictions:['ev-2'] },
  ] } },
  analysisQueries:{ snapshot:async () => snapshot },
};
const queries = createProductSurfaceQueries(app);
const page1 = await queries.claims(snapshot, {}, { offset:0, limit:2 });
assert.equal(page1.value.length, 2);
assert.equal(page1.value[0].verdict, 'unverified', 'confidence-only legacy finding must stay unverified');
assert.equal(page1.value[1].verdict, 'confirmed');
assert.equal(page1.page.next, 2, 'claim pagination must be producer/query-owned');
const page2 = await queries.claims(snapshot, {}, { offset:2, limit:2 });
assert.equal(page2.value.length, 1);
assert.equal(page2.value[0].verdict, 'contradicted');
assert.deepEqual(page2.value[0].contradictions, ['ev-2']);

const hardened = fs.readFileSync(path.join(root, 'js/ui/product-hardened.js'), 'utf8');
const ux = fs.readFileSync(path.join(root, 'js/ux.js'), 'utf8');
const surface = fs.readFileSync(path.join(root, 'js/analysis/query/product-surface.js'), 'utf8');
assert.match(ux, /from '\.\/ui\/product-hardened\.js'/);
assert.match(hardened, /const targetClaims =/);
assert.match(hardened, /renderCanonicalClaims\(app, router, route, meta, queries\)/);
assert.match(hardened, /queries\.claims\(snapshot,/);
const claimsRenderer = hardened.slice(hardened.indexOf('function renderCanonicalClaims'), hardened.indexOf('function linkedController'));
assert.doesNotMatch(claimsRenderer, /autoReport|report\.findings|report\.results|report\.goals/);
assert.doesNotMatch(claimsRenderer, /confidence\s*>|confirmed\s*\?/);
assert.match(surface, /function claimRows\(report, snapshot\)[\s\S]*?report\?\.goals[\s\S]*?report\?\.findings \|\| report\?\.results \|\| \[\]/);
assert.match(surface, /verdict:canonicalClaimVerdict\(item\)/);
assert.match(surface, /async claims\(snapshot, query = \{\}, page = \{\}, options = \{\}\)/);
assert.match(surface, /await assertCurrentSnapshot\(app, snapshot, options\)/);

// REG-AUTO-OUTCOME: identical display titles can refer to different targets.
// Compare evidence and goal identity and leave all raw pages addressable.
const { groupReportRows, reportPreset } = await import('../js/ui/auto-report-view.js');
// REG-RESULT-INVESTIGATION: never replay stored matchers or free text.
const stored = { id:'login', isPreset:true, text:'Unrelated', strong:[/unrelated/] };
assert.equal(reportPreset({ goal:stored }).id, 'login');
assert.notEqual(reportPreset({ goal:stored }).strong, stored.strong);
assert.equal(reportPreset({ goal:{ ...stored, free:true } }), null);
assert.equal(reportPreset({ goal:{ ...stored, isPreset:false } }), null);
assert.equal(reportPreset({ goal:{ ...stored, id:'missing' } }), null);
assert.equal(reportPreset({}), null);
const { loadCanonicalClaims } = await import('../js/ui/product-hardened.js');
app.autoReport = null;
assert.equal((await loadCanonicalClaims(queries, snapshot)).hasReport, false);
app.autoReport = { report:{ goals:[], findings:[] } };
assert.deepEqual(await loadCanonicalClaims(queries, snapshot), { hasReport:true, unexamined:0, completeness:'complete', value:[] });
for (const missing of [{ truncated:true }, { stats:{ capped:true } }, { unexamined:['other'] }, { completeness:{ complete:false } }]) {
  app.autoReport = { report:{ goals:[], ...missing } };
  const incomplete = await loadCanonicalClaims(queries, snapshot);
  assert.equal(incomplete.completeness, 'partial');
  assert.equal(incomplete.unexamined, missing.unexamined?.length ?? 0);
}
// REG-STATE-KEY-NOTE: Results words what a finished overview could not read.
app.autoReport = { report:{ goals:[], notes:['state-keys-partial', 7] } };
assert.deepEqual((await loadCanonicalClaims(queries, snapshot)).notes, ['state-keys-partial']);
app.autoReport = { report:{ snapshotId:'earlier', goals:[] } };
const stale = await loadCanonicalClaims(queries, snapshot);
assert.equal(stale.completeness, 'partial');
assert.notEqual(stale.hasReport, true);
const goal = { id:'example', en:'Same title' };
const pin = { goal, top:{ key:'first', addr:10n, why:[{ code:'one' }] }, verdict:'confirmed' };
const other = { ...pin, top:{ ...pin.top, key:'second', addr:20n } };
const distinct = { ...pin, top:{ ...pin.top, why:[{ code:'two' }] } };
const conflict = { ...pin, verdict:'contradicted', contradictions:['other'] };
const wrapper = { goal, best:{ addr:21n }, pinned:structuredClone(pin) };
const nameOnly = { goal, best:{ reasons:[{ code:'name-match' }] }, matchedStrings:0 };
const corroborated = { ...nameOnly, matchedStrings:1 };
const unused = { id:'signal', text:'first', actionable:false, status:'unreferenced', users:[], xrefsComplete:false };
const used = { ...unused, text:'second', status:'referenced', users:[{}], actionable:true };
const ambiguous = { goal, top:{ key:'third' }, function:{ top:{ addr:12n } }, verdict:'ambiguous' };
const reviewed = { ...unused, id:'different', verdict:'supported' };
app.autoReport = { report:{
  confirmed:[pin], pinned:[structuredClone(pin), other, distinct, conflict, ambiguous],
  goals:[wrapper, nameOnly, corroborated], findings:[unused, used, reviewed],
} };
const report = await loadCanonicalClaims(queries, snapshot);
assert.equal(report.value.length, 12);
const grouped = groupReportRows(report.value, row => row.source);
assert.deepEqual(grouped.main.map(row => row.source), [pin, other, distinct, conflict, reviewed]);
assert.deepEqual(grouped.candidates.map(row => row.source), [ambiguous, nameOnly, corroborated]);
assert.equal(grouped.candidates[0].address, null, 'nested analysis is not an address');
assert.deepEqual(grouped.references.map(row => row.source), [used]);
assert.deepEqual(grouped.secondary.map(row => row.source), [unused]);
assert.equal(grouped.main[3].verdict, 'contradicted');
assert.equal(grouped.main[4].verdict, 'supported');
assert.ok(grouped.candidates.every(row => row.verdict === 'unverified'));
for (const row of report.value) {
  const detail = await loadCanonicalClaims(queries, snapshot, row.claimId);
  assert.equal(detail.value[0].source, row.source, 'every link must open the selected row');
}

// REG-AUTO-STRUCTURE: closing the overview used to lose every anonymous
// observation. Keep existing result IDs and never promote imported verdicts.
app.autoReport = { report:{
  results:[{title:'Existing',addr:1n,claimId:'structure-0'}],
  structuralLeads:[{addr:2n,structuralOnly:true,verdict:'confirmed',confidence:1,
    reasons:[{code:'threshold-coefficient'}]}],
} };
const reopened = await loadCanonicalClaims(queries, snapshot);
assert.equal(reopened.value.length,2);
assert.equal(reopened.value[0].claimId,'structure-0');
const observation = reopened.value[1];
assert.notEqual(observation.claimId,'structure-0');
assert.equal(observation.verdict,'unverified');
assert.equal(observation.confidence,0);
assert.equal(observation.source.reasons[0].code,'threshold-coefficient');
assert.equal((await loadCanonicalClaims(queries,snapshot,observation.claimId)).value[0].address,2n);
app.autoReport = { report:{structuralLeads:[{addr:{},structuralOnly:true,reasons:[]}, {addr:2n}]} };
const invalidLeads = await loadCanonicalClaims(queries,snapshot);
assert.equal(invalidLeads.completeness,'partial');
assert.deepEqual(invalidLeads.value,[]);
console.log('issue #2528 canonical claims authority regression passed');
