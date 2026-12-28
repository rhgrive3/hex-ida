import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';
import { SymbolIndex } from '../js/symbols.js';
import { BookmarkStore } from '../js/cache/delta-session.js';
import { NoteStore } from '../js/names.js';
import { collectReport, reportHtml, reportMarkdown, reportFile } from '../js/ui/investigation-report.js';
// Keep the two caption-formatting audit rows exercised by the registered suite.
import '../docs/audit/repro-pr-9993-caption-format.mjs';

function fakeApp() {
  const names = new Map([['4096', '<img src=x onerror=alert(1)>coin']]);
  return {
    store: { get: (k) => ({ fileInfo: { name: 'game|bin', size: 100, format: 'Mach-O', slices: [] }, sliceIndex: 0, architecture: 'arm64' })[k] },
    symbols: { nameAt: (a) => (a === 0x1000n ? names.get('4096') : a === 0x2000n ? 'addCoins' : null), renames: new Map() },
    notes: {
      nameEntries: () => [{ addr: 0x1000n, name: names.get('4096') }],
      comments: new Map([['8192', '所持金を足す\n2行目 | pipe']]),
    },
    bookmarks: { list: () => [{ addr: 0x2000n, note: 'ここ', tags: ['coin'] }] },
    patches: { list: () => [{ offset: 0x200n, addr: 0x2000n, before: [0xc0, 0x03, 0x5f, 0xd6], after: [0x1f, 0x20, 0x03, 0xd5], label: 'nop' }] },
    lastGoalContext: {
      goal: { id: 'money', ja: '所持金', en: 'Money' },
      pinpoint: { verdict: 'likely', top: { kind: 'function', addr: 0x2000n, name: 'addCoins', reasons: ['"coin =" を参照'] } },
    },
    autoReport: { report: { goals: [{ goal: { id: 'hp', ja: 'HP', en: 'HP' }, pinned: { verdict: 'none', top: { addr: 0x3000n } } }] } },
  };
}

test('report collects names, comments, bookmarks, patches and findings', () => {
  const model = collectReport(fakeApp(), { now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(model.functions.length, 2);
  assert.equal(model.patches[0].before, 'C0 03 5F D6');
  assert.equal(model.findings.length, 1, 'verdict none is not reported');
  assert.equal(model.findings[0].target.label, 'addCoins');
});

test('HTML report escapes hostile names and has no script', () => {
  const html = reportHtml(collectReport(fakeApp()), { ja: true });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;coin'));
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('可能性が高い'));
});

test('Markdown report keeps tables intact', () => {
  const md = reportMarkdown(collectReport(fakeApp()), { ja: true });
  const rows = md.split('\n').filter((l) => l.startsWith('| `0x2000`'));
  assert.equal(rows.length, 2);
  for (const row of rows) assert.ok(!/[^\\]\|[^|]*\n/.test(row));
  assert.ok(md.includes('game\\|bin'));
  assert.ok(md.includes('2行目 \\| pipe'));
});

test('empty project writes a single short line', () => {
  const app = { store: { get: () => null } };
  assert.match(reportMarkdown(collectReport(app), { ja: true }), /記録はまだありません。/);
});

// REG-UI-EMPTY-REPORT: an empty report says what fills it instead of reading
// like a failed export.
test('REG-UI-EMPTY-REPORT: an empty report explains what it records', () => {
  const app = { store: { get: () => null } };
  const en = reportMarkdown(collectReport(app), { ja: false });
  assert.match(en, /^Nothing recorded yet\. Investigation findings, the names, comments and bookmarks you add, and patches are written here\.$/m);
  assert.match(reportHtml(collectReport(app), { ja: false }), /<p>Nothing recorded yet\. Investigation findings/);
  assert.match(reportMarkdown(collectReport(app), { ja: true }), /^記録はまだありません。調査の結論/m);
  assert.match(reportHtml(collectReport(app), { ja: true }), /<p>記録はまだありません。調査の結論/);
});

test('exportReportFromProduct guards against fileLoading', () => {
  const productBase = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(productBase, /function exportReportFromProduct\(app,\s*format\)\s*\{\s*\n\s*if\s*\(guardFileLoading\(app\)\)\s*return;/);
});

test('#9993: user reports retain BookmarkStore labels and tags behind live names', () => {
  const bookmarks = new BookmarkStore();
  const notes = new NoteStore('fruit', [], { storage: null, enableSync: false });
  bookmarks.toggle(64n, { name: 'green | apple & pear', note: 'in pantry', tag: '夏 | 秋' });
  for (const addr of [48n, 32n, 16n]) bookmarks.setNote(addr, { name: 'old label', tag: 'fruit' });
  notes.setName(16n, 'my pear', { save: false });
  const app = {
    notes, bookmarks,
    symbols: { nameAt: addr => addr <= 32n ? 'current label' : null },
    v6Workbench: { getSemanticName: addr => addr === 48n ? { labelJa: '青りんご' } : null },
  };
  const model = collectReport(app);
  assert.deepEqual(model.functions.map(row => row.name),
    ['my pear', 'current label', '青りんご', 'green | apple & pear']);
  assert.deepEqual(model.functions[3].bookmark, { note: 'in pantry', tags: ['夏 | 秋'] });
  const html = reportHtml(model);
  const md = reportMarkdown(model);
  assert.ok(html.includes('green | apple &amp; pear ★'));
  assert.ok(html.includes('#夏 | 秋'));
  assert.ok(md.includes('green \\| apple & pear ★'));
  assert.ok(md.includes('in pantry / \\#夏 \\| 秋'));
  assert.ok(!html.includes('old label') && !md.includes('old label'));
});

test('#9993: array and scalar bookmark tags keep their first occurrence and order', () => {
  const tags = Object.freeze(['summer', 'fruit', 'summer', ' ', 'fresh']);
  const model = collectReport({ bookmarks: { list: () => [
    { addr: 16n, tags, tag: ' fruit ' },
    { addr: 32n, tags, tag: 'market' },
    { addr: 48n, tags: [], tag: 'winter' },
    { addr: 64n, name: '  ', tag: ' ' },
  ] } });
  assert.deepEqual(model.functions.map(row => row.bookmark.tags), [
    ['summer', 'fruit', 'fresh'], ['summer', 'fruit', 'fresh', 'market'], ['winter'], [],
  ]);
  assert.equal(model.functions[3].name, 'sub_40');
  assert.ok(reportHtml(model).includes('#summer #fruit #fresh #market'));
  assert.ok(reportMarkdown(model).includes('\\#summer \\#fruit \\#fresh \\#market'));
});

// REG-DEVICE-REPORT-12: arm64.elf had 21 functions, but exporting before
// adding a note wrote just the header and "Nothing recorded yet."
test('HTML downloads include escaped function and string indexes with honest coverage', async () => {
  const app = {
    symbols: { funcs: [0n], nameAt: () => '<entry>', functionStartsComplete: false },
    stringIndex: Array.from({ length: 257 }, (_, i) => ({ addr: i, text: '<script>label' + i + '</script>' })),
    autoReport: { report: { findings: [{ title: 'Evidence record' }] } },
  };
  const html = await reportFile(app, 'html', { ja: false }).blob.text();
  assert.match(html, /<h2>Functions \(1\)<\/h2>[\s\S]*Partial index\.[\s\S]*0x0[\s\S]*&lt;entry&gt;/);
  assert.match(html, /<h2>Strings \(256\)<\/h2>[\s\S]*Limited to the first 256 of 257/);
  assert.match(html, /&lt;script&gt;label255&lt;\/script&gt;/);
  assert.match(html, /Evidence record/);
  assert.doesNotMatch(html, /<script>|label256|Nothing recorded yet/);
  const ja = await reportFile({ symbols: app.symbols }, 'html', { ja: true }).blob.text();
  assert.match(ja, /関数 \(1\)/);
  assert.match(ja, /「文字列」を開いて/);
  assert.doesNotMatch(ja, /Nothing recorded yet|Partial index/);
});

test('Markdown downloads include the loaded indexes and recorded results alongside edits', async () => {
  const app = fakeApp();
  app.symbols = new SymbolIndex({
    funcs: new BigUint64Array([0n, 0x1000n, 0x2000n]),
    addrs: new BigUint64Array([0n, 0x1000n, 0x2000n]),
    names: ['main', 'old', 'addCoins'], kinds: new Uint8Array([1, 1, 1]),
    functionStartsComplete: true,
  });
  app.symbols.rename(0x1000n, 'current');
  app.stringIndex = [
    { addr: 1n, text: '.text', region: { section: '.shstrtab', mapped: false } },
    { addr: 0x705n, text: 'HEX-TEST-SECRET-42', region: { section: '.rodata', read: true } },
  ];
  app.autoReport.report.findings = [
    { id: 'label', text: 'caption', addr: 0x705n, status: 'referenced', users: [], confidence: 1 },
    { title: 'Saved finding', address: 0x3000n, verdict: 'contradicted', summary: 'Evidence differs' },
  ];
  const file = reportFile(app, 'md', { ja: false });
  assert.equal(file.name, 'game_bin-report.md');
  const md = await file.blob.text();
  assert.match(md, /## Functions\b/);
  assert.ok(md.includes('| `0x0` | main |'));
  assert.ok(md.includes('| `0x1000` | current |'));
  assert.match(md, /## Strings\b/);
  assert.ok(md.includes('| `0x705` | HEX-TEST-SECRET-42 |'));
  assert.doesNotMatch(md, /\.text|Nothing recorded yet/);
  assert.match(md, /## Findings[\s\S]*addCoins.*Likely/);
  assert.match(md, /label.*caption.*Unverified.*referenced/);
  assert.doesNotMatch(md.split('## Strings')[1], /caption/);
  assert.match(md, /Saved finding.*0x3000.*Contradicted.*Evidence differs/);
  assert.match(md, /## Names and notes[\s\S]*2行目 \\\| pipe/);
  assert.match(md, /## Patches[\s\S]*C0 03 5F D6.*1F 20 03 D5.*nop/);
  const ja = reportMarkdown(collectReport(app));
  assert.match(ja, /## 関数/);
  assert.match(ja, /## 文字列/);
  assert.match(ja, /## 調べた結果/);
});

test('Markdown reads a bounded Explorer snapshot without rescanning or crossing slices', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId: 'report-test', analysisEpoch: 1 });
  let calls = 0;
  const state = { sliceIndex: 0, regions: [{ id: 'r', section: '.rodata', size: 32n, vmAddr: 0n, cstrings: true }] };
  const app = {
    analysisQueries: { snapshot: async () => snapshot },
    backend: { gen: 1, binaryId: 'report-test', strings: async request => {
      calls++;
      return { complete: true, scannedBytes: request.maxBytes, results: [{ addr: 0n, text: 'from Explorer' }] };
    } },
    store: { get: k => state[k] }, symbols: { funcs: [16n] },
  };
  await createProductSurfaceQueries(app).strings(snapshot);
  const md = () => reportMarkdown(collectReport(app), { ja: false });
  assert.match(md(), /from Explorer/);
  assert.match(md(), /No findings recorded/);
  state.sliceIndex = 1;
  assert.doesNotMatch(md(), /from Explorer/);
  state.sliceIndex = 0;
  app.backend.gen++;
  assert.doesNotMatch(md(), /from Explorer/);
  app.backend.gen--;
  app.backend.binaryId = 'another-file';
  assert.doesNotMatch(md(), /from Explorer/);
  assert.equal(calls, 1);
});

test('Markdown bounds input reads and cell sizes and reports partial, unavailable and malformed data', () => {
  const hostile = '<b> | \r\n## header\u2028![link](x) `tick`\u0000' + 'x'.repeat(100_000);
  const sparse = entry => {
    const rows = new Array(1_000_000);
    rows[0] = entry;
    Object.defineProperty(rows, 5000, { get() { throw new Error('unbounded scan'); } });
    return rows;
  };
  const app = {
    symbols: { funcs: sparse(0n), nameAt: () => hostile, functionStartsComplete: false },
    stringIndex: Object.assign(sparse({ addr: 0n, text: hostile }), { complete: false }),
    autoReport: { report: {
      goals: sparse({ goal: { free: true, text: 'query' }, pinned: {
        verdict: 'likely', top: { addr: 0n, name: 'target', reasons: sparse(hostile) },
      } }),
      findings: sparse({ title: 'observation', summary: hostile }),
    } },
  };
  const md = reportMarkdown(collectReport(app), { ja: false });
  assert.ok(md.length < 12000);
  assert.ok(md.includes('\\<b\\> \\|  \\#\\# header \\!\\[link\\]\\(x\\) \\`tick\\`'));
  assert.doesNotMatch(md, /[\r\u0000\u2028]|\n## header|\[object Object\]/);
  assert.match(md, /Partial/i);
  assert.match(md, /1000000/);
  assert.match(md, /…/);
  const empty = reportMarkdown(collectReport({
    symbols: { funcs: [null, true, -1n, ' ', {}, Number.MAX_SAFE_INTEGER + 1] },
    stringIndex: Object.assign([], { complete: false }),
    autoReport: { report: { goals: {}, findings: [null] } },
  }), { ja: false });
  assert.doesNotMatch(empty, /`0x|Nothing recorded yet/);
  assert.match(empty, /## Strings[\s\S]*partial/i);
  assert.match(reportMarkdown(collectReport({ symbols: { funcs: [32n] } }), { ja: false }), /Explorer/);
});

test('Markdown distinguishes capped output from incomplete producer data and preserves repeated pin addresses', () => {
  const pin = addr => ({ goal: { free: true, text: 'query' }, verdict: 'likely', top: { addr, name: 'same' } });
  const app = {
    symbols: { funcs: BigUint64Array.from({ length: 1025 }, (_, i) => BigInt(i)), functionStartsComplete: true },
    stringIndex: Array.from({ length: 257 }, (_, i) => ({ addr: i, text: 'row ' + i })),
    autoReport: { report: { pinned: [pin(0n), pin(0n), pin(1n)], completeness: { complete: false } } },
  };
  const model = collectReport(app);
  assert.deepEqual(model.findings.map(f => f.target.addr), [0n, 1n]);
  const md = reportMarkdown(model, { ja: false });
  assert.match(md, /Partial findings only/);
  assert.match(md, /first 1024 of 1025/);
  assert.match(md, /first 256 of 257/);
  assert.match(md, /row 255/);
  assert.doesNotMatch(md, /row 256|Partial index/);
  app.symbols.funcs = app.symbols.funcs.slice(0, 1024);
  app.stringIndex.pop();
  assert.doesNotMatch(reportMarkdown(collectReport(app), { ja: false }), /Limited to/);
});

// REG-DEVICE-REPORT-12B: a filtered hit after 256 rows used to disappear
// on export, even though the Explorer query had already returned the text.
test('recent Explorer matches and referenced strings precede the bounded index sample', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId: 'large', analysisEpoch: 3 });
  const regions = [{ id: 'r', section: '.rodata', size: 45n * 1024n * 1024n, vmAddr: 0n, cstrings: true }];
  let calls = 0;
  const results = Array.from({ length: 256 }, (_, i) => ({ addr: BigInt(i * 16), text: 'ordinary ' + i }));
  results.push({ addr: 4096n, text: 'last match' });
  const app = {
    analysisQueries: { snapshot: async () => snapshot },
    backend: { gen: 3, binaryId: 'large', strings: async request => {
      calls++;
      return { complete: false, scannedBytes: request.maxBytes, results };
    } },
    store: { get: k => k === 'regions' ? regions : null },
    stringIndex: [...results.slice(0, 256), { addr: 12288n, text: 'recorded string' }],
    lastGoalContext: { candidate: { strings: [{ addr: 8192n, text: 'goal reference' }] } },
    autoReport: { report: { findings: [
      { id: 'tag', addr: 12288n, text: 'recorded string', status: 'referenced', users: [{ addr: 32n }] },
    ] } },
  };
  const found = await createProductSurfaceQueries(app).strings(snapshot, { text: 'last match' });
  assert.equal(found.value[0].text, 'last match');
  const before = calls;
  const strings = collectReport(app).index.strings;
  assert.equal(calls, before);
  assert.equal(strings.rows.length, 256);
  for (const text of ['last match', 'goal reference', 'recorded string']) {
    assert.ok(strings.rows.slice(0, 3).some(r => r.text === text), text);
  }
  assert.ok(strings.partial);
  app.stringIndex.pop();
  const withoutLiteral = collectReport(app);
  assert.ok(!withoutLiteral.index.strings.rows.some(r => r.text === 'recorded string'));
  assert.ok(withoutLiteral.findings.some(f => f.target.label === 'recorded string'));
  app.backend.gen++;
  assert.ok(!collectReport(app).index.strings.rows.some(r => r.text === 'last match'));
});

test('loaded strings after unmapped metadata and direct references survive a full prefix', () => {
  const rows = Array.from({ length: 256 }, (_, i) => ({ addr: i, text: 'noise', region: { mapped: false } }));
  rows.push({ addr: 0x705n, text: 'mapped' });
  assert.deepEqual(collectReport({ stringIndex: rows }).index.strings.rows, [{ addr: 0x705n, text: 'mapped' }]);
  const dense = Array.from({ length: 256 }, (_, i) => ({ addr: i, text: 'ordinary ' + i }));
  dense.push({ addr: 0x706n, text: 'referenced', status: 'referenced' });
  const sample = collectReport({ stringIndex: dense }).index.strings;
  assert.equal(sample.rows.length, 256);
  assert.equal(sample.rows[0].text, 'referenced');
  const app = {
    lastGoalContext: { candidate: { strings: [{ addr: 0x705n, text: 'mapped' }] } },
    autoReport: { report: { deep: [{ addr: 2048n, strings: ['already seen'] }] } },
  };
  const md = reportMarkdown(collectReport(app), { ja: false });
  assert.match(md, /## Strings[\s\S]*0x705.*mapped/);
  assert.match(md, /\| — \| already seen \|/);
  assert.doesNotMatch(md, /0x800|Open Strings in Explorer/);
});

test('reports and canonical Results agree about invalid claims and incomplete coverage', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId: 'results', analysisEpoch: 1 });
  const app = { analysisQueries: { snapshot: async () => snapshot }, autoReport: {} };
  for (const incomplete of [
    { stats: { capped: true } }, { stats: { statsComplete: false } }, { unexamined: ['coins'] },
    { truncated: true }, { completeness: { complete: false } },
    ...[{ confidence: 1.01 }, { confidence: '1' }, { claimId: '' }, { evidenceIds: [null] }].map(bad =>
      ({ findings: [{ title: 'malformed', verdict: 'confirmed', ...bad }] })),
  ]) {
    app.autoReport.report = incomplete;
    const result = await createProductSurfaceQueries(app).claims(snapshot);
    assert.equal(result.completeness, 'partial');
    assert.equal(result.value.length, 0);
    const model = collectReport(app);
    for (const render of [reportHtml, reportMarkdown]) {
      const rendered = render(model, { ja: false });
      assert.doesNotMatch(rendered, /malformed|Confirmed|Nothing recorded yet/);
      assert.match(rendered, /Partial findings/);
    }
  }
  app.autoReport.report = { pinned: [{ goal: 'invalid', top: { addr: 0n }, verdict: 'confirmed', confidence: -1 }] };
  assert.deepEqual(collectReport(app).findings, []);
});

test('GFM cells protect literal strikethrough markers and named and numeric entities', () => {
  const literal = '~~state~~ &copy; &#169; &#xA9; | <tag>';
  const md = reportMarkdown(collectReport({ stringIndex: [{ addr: 1n, text: literal }] }), { ja: false });
  assert.ok(md.includes('\\~\\~state\\~\\~ &amp;copy; &amp;\\#169; &amp;\\#xA9; \\| \\<tag\\>'));
});

test('fresh downloads wait only for an existing scan and stop if its file changes', async () => {
  const report = await import('../js/ui/investigation-report.js');
  const state = { fileInfo: {}, sliceIndex: 0 };
  const app = {
    store: { get: key => state[key] }, backend: { gen: 1 },
    ensureStrings: () => assert.fail('export must not launch analysis'),
  };
  app.stringsBusy = Promise.resolve().then(() => { app.stringIndex = [{ addr: 16n, text: 'ready' }]; });
  assert.equal(await report.waitForReportStrings(app), true);
  assert.match(await report.reportFile(app, 'md').blob.text(), /ready/);
  app.stringIndex = null;
  for (const change of [() => state.sliceIndex++, () => app.backend.gen++, () => { state.fileInfo = {}; }]) {
    app.stringsBusy = Promise.resolve().then(change);
    assert.equal(await report.waitForReportStrings(app), false);
  }
  app.stringsBusy = new Promise(() => {});
  assert.equal(await report.waitForReportStrings(app, 1), true);
  assert.equal(app.stringIndex, null);
});

// REG-DEVICE-REPORT-12C: a broken imported address must not become a
// seemingly valid addressless confirmation. A missing address is legitimate.
test('explicit malformed finding addresses are omitted and both downloads disclose the gap', async () => {
  const bad = { title: 'bad claim', verdict: 'confirmed' };
  for (const fields of [
    { address: 'garbage' }, { addr: -1n }, { functionAddr: '  ' }, { function: true },
    { address: Number.MAX_SAFE_INTEGER + 1 }, { address: '0x10000000000000000' },
    { addr: 0n, address: 'garbage' }, { address: {} }, { top: { addr: 'garbage' } },
  ]) {
    const app = { autoReport: { report: { findings: [{ ...bad, ...fields }] } } };
    for (const format of ['md', 'html']) {
      const text = await reportFile(app, format, { ja: false }).blob.text();
      assert.doesNotMatch(text, /bad claim|Confirmed/);
      assert.match(text, /Partial findings/);
    }
  }
  const model = collectReport({ autoReport: { report: { findings: [
    { title: 'no location', verdict: 'confirmed' },
    { title: 'null location', address: null, verdict: 'confirmed' },
    { title: 'zero', address: 0, verdict: 'confirmed' },
    { title: 'maximum', address: '0xFFFFFFFFFFFFFFFF', verdict: 'confirmed' },
  ] } } });
  assert.equal(model.partialFindings, false);
  assert.deepEqual(model.findings.map(f => f.target.addr), [null, null, 0n, 0xFFFFFFFFFFFFFFFFn]);
  assert.equal(model.findings.filter(f => f.verdict === 'confirmed').length, 4);
  const references = collectReport({ lastGoalContext: { candidate: { strings: [
    { addr: 'garbage', text: 'bad reference' }, { address: 0, text: 'valid reference' },
  ] } } });
  assert.deepEqual(references.index.strings.rows, [{ addr: 0n, text: 'valid reference' }]);
  assert.equal(references.index.strings.partial, true);
});

test('a full Explorer page cannot displace recorded goal references from the string budget', async () => {
  const snapshot = createAnalysisSnapshot({ binaryId: 'full-page', analysisEpoch: 1 });
  const regions = [{ id: 'r', cstrings: true, vmAddr: 0n, size: 8192n }];
  const results = Array.from({ length: 256 }, (_, i) => ({ addr: BigInt(i * 16), text: 'match ' + i }));
  const app = {
    analysisQueries: { snapshot: async () => snapshot },
    backend: { gen: 1, binaryId: snapshot.binaryId, strings: async request =>
      ({ complete: true, scannedBytes: request.maxBytes, results }) },
    store: { get: k => k === 'regions' ? regions : null },
    lastGoalContext: { candidate: { strings: [{ addr: 4096n, text: 'goal reference' }, results[0]] } },
  };
  const page = await createProductSurfaceQueries(app).strings(snapshot, { text: 'match' }, { limit: 256 });
  assert.equal(page.value.length, 256);
  const strings = collectReport(app).index.strings;
  assert.equal(strings.rows.length, 256);
  assert.ok(strings.rows.some(row => row.text === 'goal reference' && row.addr === 4096n));
  assert.equal(strings.rows.filter(row => row.text === 'match 0').length, 1);
  assert.equal(strings.rows.filter(row => row.text.startsWith('match ')).length, 255);
  assert.equal(strings.omitted, true);
  app.stringIndex = [{ addr: 5010n, text: 'indexed reference' }];
  app.autoReport = { report: { findings: [{ addr: 5010n, text: 'indexed reference', status: 'referenced' }] } };
  const withFinding = collectReport(app).index.strings.rows;
  assert.ok(withFinding.some(row => row.text === 'indexed reference'));
  assert.ok(withFinding.some(row => row.text === 'goal reference'));
  assert.equal(withFinding.filter(row => row.text.startsWith('match ')).length, 254);
  // Duplicate pins must not spend another turn in the merge with Explorer.
  const pin = { goal: 'HP', verdict: 'likely', top: { addr: 4n,
    strings: Array.from({ length: 16 }, (_, i) => ({ addr: i, text: 'pinned ' + i })) } };
  app.autoReport = { report: { pinned: Array(17).fill(pin), deep: [{ strings: ['deep reference'] }] } };
  const merged = collectReport(app).index.strings;
  assert.equal(merged.rows.length, 256);
  assert.ok(merged.rows.some(row => row.text === 'deep reference'));
});

// REG-DEVICE-REPORT-12D: generated constant labels have the same reference
// fields as string findings. Only actual string sources can supply literals.
test('REG-DEVICE-REPORT-12D generated descriptions stay under Findings', () => {
  const findings = [
    { id: 'crypto', level: 'high', text: 'AES S-box (aes) [.rodata]', addr: 16n,
      actionable: true, status: 'referenced', users: [{ addr: 80n }] },
    { id: 'other', text: 'generated description', addr: 32n, users: [{ addr: 80n }] },
    { id: 'string', text: 'no location', status: 'referenced' },
    { id: 'string', text: 'metadata', addr: 48n, status: 'referenced' },
  ];
  const app = { autoReport: { report: { findings } }, stringIndex: [
    { addr: 32n, text: 'actual literal' },
    { addr: 48n, text: 'metadata', region: { stringMetadata: true } },
  ] };
  const report = collectReport(app);
  assert.deepEqual(report.findings.map(f => f.target.label), findings.map(f => f.text));
  const [before, strings] = reportMarkdown(report, { ja: false }).split('## Strings');
  assert.match(before, /## Findings[\s\S]*AES S-box/);
  assert.match(strings, /actual literal/);
  assert.doesNotMatch(strings, /AES S-box|generated description|no location|metadata/);
  assert.deepEqual(report.index.strings.rows, [{ addr: 32n, text: 'actual literal' }]);
  assert.equal(collectReport({ autoReport: app.autoReport }).index, null);
});

test('REG-DEVICE-REPORT-12D malformed string locations cannot supply literal rows', () => {
  const bad = [
    { text: 'missing address' }, { addr: 'bad', text: 'invalid' },
    { addr: 0n, address: 1n, text: 'conflicting' },
    { addr: 0n, address: 'bad', text: 'invalid alias' },
    { addr: 2n, text: { label: 'not a string' } },
    { addr: 4n, text: 'unmapped', region: { mapped: false } },
  ];
  const literal = { addr: 0n, address: '0x0', text: 'mapped' };
  const app = {
    stringIndex: [...bad, literal],
    lastGoalContext: { candidate: { strings: [...bad, literal] } },
    autoReport: { report: { deep: [{ strings: ['text only'] }] } },
  };
  const strings = collectReport(app).index.strings;
  assert.deepEqual(strings.rows, [{ addr: 0n, text: 'mapped' }, { addr: null, text: 'text only' }]);
  assert.equal(strings.partial, true);
});

test('REG-DEVICE-REPORT-12D only exact indexed references receive priority', () => {
  const prefix = 'a'.repeat(256);
  const app = {
    stringIndex: [
      ...Array.from({ length: 256 }, (_, addr) => ({ addr, text: 'ordinary' })),
      { addr: 256, text: prefix + 'x' }, { addr: 257, text: 'other address' },
      { addr: 258, text: 'literal' }, { addr: 259, text: 'fake users' },
    ],
    autoReport: { report: { results: [
      { addr: 256, text: prefix + 'y', status: 'referenced' },
      { addr: 500, text: 'other address', status: 'referenced' },
      { address: '0x102', text: 'literal', users: [{ addr: 80n }] },
      { addr: 259, text: 'fake users', users: { length: 1 } },
    ] } },
  };
  const rows = collectReport(app).index.strings.rows;
  assert.deepEqual(rows[0], { addr: 258n, text: 'literal' });
  assert.equal(rows.length, 256);
  assert.ok(rows.slice(1).every(row => row.text === 'ordinary'));
});

test('REG-DEVICE-REPORT-15 exported function names exclude low-confidence role placeholders', async () => {
  const app = {
    symbols: { funcs: [4n, 8n, 12n, 16n], nameAt: addr => addr === 16n ? '日本語の名前' : null },
    v6Workbench: { getSemanticName: addr => {
      const low = { confidence: 'low', labelJa: '役割未確定の処理', nameEn: null };
      if (addr === 4n) return low;
      if (addr === 8n) return { naming: low };
      return { confidence: 'high', nameEn: 'loadDocument', labelJa: '文書を開く' };
    } },
  };
  for (const ja of [true, false]) for (const format of ['html', 'md']) {
    const output = await reportFile(app, format, { ja }).blob.text();
    assert.doesNotMatch(output, /役割未確定の処理/);
    assert.match(output, /sub\\?_4/);
    assert.match(output, /sub\\?_8/);
    assert.match(output, /loadDocument/);
    assert.match(output, /日本語の名前/);
  }
});

// REG-DEVICE-REPORT-12E: pins, the active investigation and recorded
// findings all appear in one exported list, with one shared row limit.
test('both exports cap mixed findings after deduplication and disclose omissions', () => {
  const pin = addr => ({ goal: 'HP', verdict: 'likely', top: { addr, name: 'hit' + addr } });
  const list = start => Array.from({ length: 60 }, (_, i) => pin(start + i));
  const report = { pinned: list(0), confirmed: list(60),
    findings: list(120).map(p => ({ title: p.goal, addr: p.top.addr, text: p.top.name })) };
  const app = { lastGoalContext: { goal: 'HP', pinpoint: pin(0) }, autoReport: { report } };
  const capped = collectReport(app);
  assert.equal(capped.findings.length, 100);
  assert.equal(capped.findings.at(-1).target.addr, 99n);
  assert.equal(capped.partialFindings, true);
  for (const render of [reportMarkdown, reportHtml]) {
    const output = render(capped, { ja: false });
    assert.match(output, /Partial findings only/);
    assert.match(output, /hit99/);
    assert.doesNotMatch(output, /hit100|hit120/);
  }
  report.confirmed = list(20);
  report.findings = report.findings.slice(0, 20);
  report.confirmed.push(pin(79));
  const exact = collectReport(app);
  assert.equal(exact.findings.length, 100);
  assert.equal(exact.partialFindings, false);
  assert.equal(exact.findings.at(-1).target.addr, 139n);
});

test('a shared caption does not merge separate claims or goal identities at the limit', () => {
  const pins = Array.from({ length: 99 }, (_, i) => ({
    goal: { id: 'goal-' + i, free: true, text: 'HP' }, verdict: 'likely', top: { addr: 0n, name: 'same' },
  }));
  const claim = { title: 'observed', text: 'same', addr: 0n };
  const report = { pinned: pins, findings: [{ ...claim, claimId: 'a' }, { ...claim, claimId: 'b' }] };
  const mixed = collectReport({ autoReport: { report } });
  assert.equal(mixed.findings.length, 100);
  assert.equal(mixed.partialFindings, true);
  assert.equal(mixed.findings.at(-1).goal, 'observed');
  for (const render of [reportMarkdown, reportHtml]) assert.match(render(mixed, { ja: false }), /Partial findings only/);
  report.pinned = pins.slice(0, 98);
  const exact = collectReport({ autoReport: { report } });
  assert.equal(exact.findings.length, 100);
  assert.equal(exact.partialFindings, false);
  assert.equal(exact.findings.at(-2).goal, 'observed');
});

test('distinct long finding summaries and later references survive repeated pins', () => {
  const long = 'x'.repeat(256);
  const pin = { goal: 'HP', verdict: 'likely', top: { addr: 1n,
    strings: Array.from({ length: 16 }, (_, i) => ({ addr: BigInt(i), text: 'label' + i })) } };
  const model = collectReport({ autoReport: { report: {
    pinned: Array(17).fill(pin),
    findings: ['a', 'b'].map(s => ({ title: 'same', summary: long + s })),
    deep: [{ strings: [{ addr: 1000n, text: 'last reference' }] }],
  } } });
  assert.equal(model.findings.length, 3);
  assert.ok(model.index.strings.rows.some(row => row.text === 'last reference'));
});

test('duplicate pins with clipped reasons leave room for a later confirmation', () => {
  const pins = Array.from({ length: 100 }, () => ({
    goal: 'query', verdict: 'likely', top: { name: 'hp', addr: 4n, reasons: ['x'.repeat(257)] },
  }));
  const model = collectReport({ autoReport: { report: {
    pinned: pins, findings: [{ title: 'confirmed hit', verdict: 'confirmed', addr: 0n }],
  } } });
  assert.deepEqual(model.findings.map(row => row.verdict), ['likely', 'confirmed']);
  assert.equal(model.partialFindings, false);
});

test('long evidence identifiers do not make duplicate pins consume the finding allowance', () => {
  const pinned = Array.from({ length: 100 }, () => ({
    goal: 'query', evidenceIds: ['e'.repeat(257)], verdict: 'likely', top: { addr: 4n },
  }));
  const model = collectReport({ autoReport: { report: {
    pinned, findings: [{ title: 'another hit', verdict: 'confirmed', addr: 3n }],
  } } });
  assert.deepEqual(model.findings.map(row => row.verdict), ['likely', 'confirmed']);
  assert.equal(model.partialFindings, false);
});

test('separate legacy occurrences can share a category, text and address', () => {
  const findings = [5n, 6n].map(addr => ({ id: 'signal', text: 'same', addr: 3n, users: [addr] }));
  const model = collectReport({ autoReport: { report: { findings } } });
  assert.equal(model.findings.length, 2);
  assert.equal(model.partialFindings, false);
});

test('canonical IDs with outer whitespace identify one pin across input lists', () => {
  const pin = claimId => ({ goal: 'query', claimId, verdict: 'likely', top: { addr: 4n } });
  const pinned = [pin(' claim-a '), ...Array.from({ length: 98 }, (_, i) => pin('other-' + i))];
  const model = collectReport({ lastGoalContext: { goal: 'query', pinpoint: pin('claim-a') },
    autoReport: { report: { pinned, findings: [{ title: 'last', verdict: 'confirmed' }] } } });
  assert.equal(model.findings.length, 100);
  assert.equal(model.findings.at(-1).verdict, 'confirmed');
  assert.equal(model.partialFindings, false);
});

test('invalid recorded strings signal partial results without displacing later references', () => {
  const strings = Array.from({ length: 256 }, (_, i) => ({ addr: i, text: 'reference-' + i }));
  strings.splice(254, 0, { text: 'no address' }, { addr: 4, text: '' });
  const deep = [];
  for (let i = 0; i < strings.length; i += 16) deep.push({ strings: strings.slice(i, i + 16) });
  const model = collectReport({ stringIndex: [{ addr: 257, text: 'ordinary' }], autoReport: { report: { deep } } });
  assert.equal(model.index.strings.partial, true);
  assert.equal(model.index.strings.rows.at(-1).text, 'reference-255');
});

test('both downloads flag invalid or truncated reference batches even on a complete index', () => {
  for (const strings of [[null], [''], Array.from({ length: 17 }, (_, i) => 'string-' + i)]) {
    const app = { stringIndex: [], lastGoalContext: { candidate: { strings } } };
    const report = collectReport(app);
    assert.equal(report.index.strings.partial, true);
    assert.equal(report.index.strings.rows.length, strings.length === 17 ? 16 : 0);
    for (const render of [reportHtml, reportMarkdown]) {
      assert.match(render(report, { ja: false }), /Partial index/);
      assert.match(render(report, { ja: true }), /索引は一部のみです/);
    }
  }
});

test('two parsed free-text goals sharing one function retain their own report rows', async () => {
  const { parseGoal } = await import('../js/goals.js');
  const pin = text => ({ goal: parseGoal(text), top: { addr: 4n }, verdict: 'likely' });
  const a = pin('alphaWidget'), b = pin('betaWidget');
  const model = collectReport({ lastGoalContext: { goal: a.goal, pinpoint: a },
    autoReport: { report: { pinned: [a, b] } } });
  assert.deepEqual(model.findings.map(row => row.goal), ['alphaWidget', 'betaWidget']);
  assert.equal(model.partialFindings, false);
});

test('all bounded input lists disclose possible omissions of string references', () => {
  const pin = { goal: 'HP', verdict: 'likely', top: { addr: 12n } };
  for (const list of ['pinned', 'confirmed', 'goals', 'deep']) {
    const row = list === 'goals' ? { goal: 'HP', pinned: pin } : pin;
    const omitted = { strings: ['omitted'] };
    const report = { [list]: [...Array(100).fill(row), { ...omitted, best: omitted, top: omitted }] };
    const model = collectReport({ autoReport: { report }, stringIndex: [] });
    assert.equal(model.index.strings.partial, true, list);
    assert.deepEqual(model.index.strings.rows, []);
  }
});

test('missing string index still discloses a malformed recorded reference', () => {
  const model = collectReport({ lastGoalContext: { candidate: { strings: [null] } } });
  for (const render of [reportHtml, reportMarkdown]) {
    const output = render(model, { ja: false });
    assert.match(output, /Partial index/);
    assert.match(output, /Open Strings in Explorer/);
  }
});

test('free-text pins use the full query as identity in both saved and active representations', async () => {
  const { parseGoal } = await import('../js/goals.js');
  const pin = (goal, goalId) => ({ goal, goalId, verdict: 'likely', top: { addr: 4n } });
  const queries = ['Alpha finding', 'Beta finding', 'x'.repeat(256) + 'a', 'x'.repeat(256) + 'b'];
  const report = { pinned: queries.map(text => pin(text, 'free')) };
  assert.deepEqual(collectReport({ autoReport: { report } }).findings.slice(0, 2).map(r => r.goal), queries.slice(0, 2));
  assert.equal(collectReport({ autoReport: { report } }).findings.length, 4);
  const others = Array.from({ length: 98 }, (_, i) => pin('item ' + i));
  report.pinned = [pin('alphaWidget'), pin('alphaWidget', 'free'), ...others];
  report.findings = [{ title: 'final hit' }];
  for (const goal of [{ free: true, text: 'alphaWidget' }, parseGoal('alphaWidget'), 'alphaWidget']) {
    const model = collectReport({ lastGoalContext: { goal, pinpoint: pin(goal) }, autoReport: { report } });
    assert.equal(model.findings.length, 100);
    assert.equal(model.partialFindings, false);
    assert.equal(model.findings.at(-1).goal, 'final hit');
  }
});

test('changes in verdict do not make a second copy of a claim in either export', () => {
  const pin = (addr, verdict = 'likely') => ({ goal: 'HP', claimId: 'pin-' + addr, verdict, top: { addr } });
  const report = {
    pinned: [pin(0, 'confirmed'), ...Array.from({ length: 98 }, (_, i) => pin(i + 1))],
    findings: [{ title: 'Final recorded observation', verdict: 'confirmed', addr: 100 }],
  };
  const model = collectReport({ lastGoalContext: { goal: 'HP', pinpoint: pin(0) }, autoReport: { report } });
  assert.equal(model.findings.length, 100);
  assert.equal(model.partialFindings, false);
  assert.equal(model.findings[0].verdict, 'likely');
  for (const render of [reportHtml, reportMarkdown]) {
    assert.match(render(model, { ja: false }), /Final recorded observation/);
  }
});

test('a renamed function still identifies the same explicit pinned claim at its address', () => {
  const pin = (claimId, addr, name) => ({ goal: 'HP', claimId, verdict: 'likely', top: { addr, name } });
  for (const prefix of ['', 'x'.repeat(256)]) {
    const active = pin('origin', 0n, prefix + 'current');
    const saved = pin('origin', 0n, prefix + 'saved');
    const report = { pinned: [saved, pin('another', 0n, 'current'), pin('origin', 1n, 'current')] };
    const model = collectReport({ lastGoalContext: { goal: active.goal, pinpoint: active }, autoReport: { report } });
    assert.deepEqual(model.findings.map(row => row.target.addr), [0n, 0n, 1n]);
    assert.equal(model.partialFindings, false);
  }
});

test('REG-REPORT-GUESSES: repeated inferred roles keep distinct listing identifiers', () => {
  const app = {
    symbols: { funcs: [10n, 11n, 12n], nameAt: a => a === 12n ? 'savedName' : null },
    v6Workbench: { getSemanticName: () => ({ nameEn: 'processData', confidence: 'high' }) },
  };
  const model = collectReport(app);
  assert.deepEqual(model.index.functions.rows.map(r => r.text), ['sub_A', 'sub_B', 'savedName']);
  for (const render of [reportMarkdown, reportHtml]) for (const ja of [true, false]) {
    const out = render(model, { ja }).replaceAll('\\', '');
    for (const id of ['sub_A','sub_B']) assert.ok(out.includes(id + (ja ? '（推定名：processData）' : ' (inferred name: processData)')));
    assert.equal(out.split('processData').length, 3);
  }
});
