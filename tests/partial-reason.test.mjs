import test from 'node:test';
import assert from 'node:assert/strict';
import { partialReasons, storedValueNote, supportingGapNotes } from '../js/ui/auto-report-view.js';
import { createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';
import { loadCanonicalClaims } from '../js/ui/product-hardened.js';
import { ScanGaps } from '../js/analysis/scan-gaps.js';
import { lang, setLang } from '../js/i18n.js';

const NOTES = ['state-keys-partial'];
function inEach(check) {
  const previous = lang();
  try { for (const language of ['ja', 'en']) { setLang(language); check(language === 'ja'); } } finally { setLang(previous); }
}

test('REG-PARTIAL-REASON: the stored-value note states each amount that was left out', () => {
  inEach(ja => {
    const plain = storedValueNote(NOTES);
    assert.equal(storedValueNote(NOTES, { largeFunctions:0, partialFunctions:0, codeBytes:0, rows:0, questions:0 }), plain);
    const full = storedValueNote(NOTES, { largeFunctions:4, partialFunctions:1068, codeBytes:6405060, rows:971, questions:2 });
    assert.ok(full.startsWith(plain));
    for (const amount of ['4', '1,068', '6.1 MB', '971', '2']) assert.ok(full.includes(amount), `${amount}: ${full}`);
    assert.equal(/[ぁ-ん]/.test(full), ja);
    assert.match(storedValueNote(NOTES, { codeBytes:4 }), ja ? /0\.1 MB未満/ : /less than 0\.1 MB/);
    // Gaps alone cannot turn a finished scan into a partial one, or hide a failed one.
    assert.equal(storedValueNote([], { rows:9 }), '');
    assert.equal(storedValueNote(['state-keys-failed'], { rows:9 }), storedValueNote(['state-keys-failed']));
    // A failed step does not hide the amounts another one skipped.
    for (const failure of ['pinpoint-failed', 'threshold-shape-failed']) {
      const both = storedValueNote([failure, ...NOTES], { rows:971 });
      assert.ok(both.startsWith(storedValueNote([failure])) && both.endsWith(storedValueNote(NOTES, { rows:971 })), both);
    }
  });
});

test('REG-PARTIAL-REASON: limits of the supporting scans are named even when the main analysis is complete', () => {
  inEach(ja => {
    const lines = supportingGapNotes({ numericCodeBytes:6405060, swiftWitnessTables:1335 });
    assert.equal(lines.length, 2);
    assert.match(lines[0], /6\.1 MB/); assert.match(lines[1], /1,335/);
    for (const line of lines) assert.equal(/[ぁ-ん]/.test(line), ja);
    assert.deepEqual(supportingGapNotes(undefined), []);
    assert.deepEqual(supportingGapNotes({ numericCodeBytes:0 }), []);
  });
});

test('REG-PARTIAL-REASON: each unfinished part of the main analysis is worded', () => {
  inEach(ja => {
    const lines = partialReasons({ lanes:[{ lane:'program', reasons:['function-discovery-incomplete'] }, { lane:'metadata', reasons:['swift-metadata-incomplete'] },
      { lane:'unknown', reasons:['x-new-reason'] }], truncated:true, statsCapped:true });
    assert.equal(lines.length, 4, 'the call totals belong to the lane that is already named');
    assert.match(lines[0], ja ? /呼び出し・参照の解析/ : /Call and reference/);
    assert.match(lines[1], ja ? /型・クラス情報/ : /Type and class/);
    for (const line of lines) {
      assert.equal(/[ぁ-ん]/.test(line), ja, line);
      assert.doesNotMatch(line, /[a-z]+-[a-z]+-/, 'no internal code');
    }
    assert.equal(partialReasons({ lanes:[], statsCapped:true }).length, 1);
    assert.deepEqual(partialReasons(undefined), []);
    assert.deepEqual(partialReasons({ lanes:[] }), []);
  });
});

test('REG-PARTIAL-REASON: the Results page receives the reasons and the amounts', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId:'a' });
  const load = report => loadCanonicalClaims(createProductSurfaceQueries({
    autoReport:{ report }, analysisQueries:{ snapshot:async () => snapshot },
  }), snapshot);
  const lanes = [{ lane:'metadata', reasons:['swift-metadata-incomplete'] }];
  const partial = await load({ goals:[], completeness:{ complete:false, reasons:['swift-metadata-incomplete'], lanes } });
  assert.equal(partial.completeness, 'partial');
  assert.deepEqual(partial.coverage, { lanes, truncated:false, statsCapped:false });
  const coverageGaps = { swiftWitnessTables:514 };
  const complete = await load({ goals:[], completeness:{ complete:true, reasons:[], lanes:[] }, coverageGaps });
  assert.equal(complete.completeness, 'complete');
  assert.deepEqual(complete.coverageGaps, coverageGaps);
  assert.equal(complete.coverage, undefined);
});

test('REG-PARTIAL-REASON: gaps of two scans are joined without counting a function twice', () => {
  const one = new ScanGaps(), two = new ScanGaps();
  one.large.add(1n).add(2n); two.large.add(2n).add(3n);
  one.partial = 40; two.partial = 12; one.rows = 5; two.rows = 6; one.bytes = two.bytes = 100;
  const both = new ScanGaps().add(one).add(two).add(null);
  assert.deepEqual([both.large.size, both.partial, both.rows, both.bytes], [3, 40, 11, 100]);
});
