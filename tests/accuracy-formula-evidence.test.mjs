import assert from 'node:assert/strict';
import test from 'node:test';
import { matchFormulas, formulaEvidenceObserverFailed } from '../js/comprehend.js';
import { bin, constNode, foldMagic, regNode } from '../js/expr.js';
import { createFormulaEvidence, formulaEvidenceEnabled, instrumentFormulaEvidence } from './accuracy-formula-evidence.mjs';

test('hosted formula evidence is opt-out and local evidence is opt-in', () => {
  const args = ['--only=expr,formula', '--json'];
  assert.equal(formulaEvidenceEnabled({}, args), false);
  assert.equal(formulaEvidenceEnabled({ GITHUB_ACTIONS: 'true' }, args), true);
  assert.equal(formulaEvidenceEnabled({ GITHUB_ACTIONS: 'true' }, ['--only=expr']), false);
  assert.equal(formulaEvidenceEnabled({ GITHUB_ACTIONS: 'true', HEX_ACCURACY_FORMULA_COUNTS: '0' }, args), false);
  assert.equal(formulaEvidenceEnabled({ HEX_ACCURACY_FORMULA_COUNTS: '1' }, args), true);
});

test('the optional driver hook changes neither the ratio expression nor JSON output', () => {
  const source = [
    '    const c = comprehend({ model, symbolFor: (x) => w.symbols.nameAt(x) });',
    '    const ratio = c && c.formula ? c.formula.matched / c.formula.claimed : 0;',
    "  const base = opt('base', null);",
    '  console.log(JSON.stringify(rows, null, 2));',
  ].join('\n');
  const changed = instrumentFormulaEvidence(source);
  assert.notEqual(changed, source);
  assert.match(changed, /onFormulaEvidence: formulaShapeEvidence\.observe/);
  assert.match(changed, /process\.stderr\.write\(formulaShapeEvidence\.report\(formulaEvidenceObserverFailed\(formulaShapeEvidence\.observe\)\)\)/);
  assert.ok(changed.includes(source.split('\n')[1]));
  assert.ok(changed.includes(source.split('\n')[3]));
  assert.equal(instrumentFormulaEvidence(source + source), source + source);
});

test('aggregate evidence does not change matches and excludes strings, widths other than fixed buckets and raw values', () => {
  const probe = (secret, literal, address) => {
    const n = regNode(secret, 920339);
    const magic = { k: 'bin', op: 'smulh', a: n, b: constNode(literal), bits: 64 };
    const shift = bin('sar', magic, constNode(27n), 64);
    const mul = bin('mul', n, constNode(7n), 32);
    const vg = { defs: new Map([[0, { n, shift, mul }]]), rowAddress: new Map([[0, address]]) };
    const steps = [{ expr: mul, row: 0, address }];
    const labels = [{ text: secret + ' %d × 7 ÷ 12345' }];
    const base = matchFormulas(steps, labels, vg);
    const evidence = createFormulaEvidence();
    assert.equal(base.ratio, 0.5);
    assert.deepEqual(matchFormulas(steps, labels, vg, (snapshot, graph) => {
      assert.equal(graph, undefined);
      assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.missing) && Object.isFrozen(snapshot.retainedShapes));
      assert.deepEqual(Object.keys(snapshot), ['missing', 'capped', 'retainedShapes', 'rejectionReasons', 'carrierKinds', 'uncorrelatedDivisions']);
      assert.throws(() => { snapshot.missing.div = 999; }, TypeError);
      evidence.observe(snapshot);
    }), base);
    const broken = () => { throw new Error(secret); };
    assert.deepEqual(matchFormulas(steps, labels, vg, broken), base);
    assert.equal(formulaEvidenceObserverFailed(evidence.observe), false);
    assert.equal(formulaEvidenceObserverFailed(broken), true);
    const failed = createFormulaEvidence().report(formulaEvidenceObserverFailed(broken));
    assert.equal(failed.split('\n').filter(Boolean).length, 1);
    assert.equal(JSON.parse(failed.slice(failed.indexOf('{'))).observationFailed, true);
    assert.doesNotMatch(failed, /TOPSECRET|12345|920339|87923|4294967296/);
    const report = evidence.report();
    assert.doesNotMatch(report, /TOPSECRET|12345|920339|87923|4294967296/);
    assert.deepEqual(JSON.parse(report.slice(report.indexOf('{'))), {
      failingSamples: 1, cappedSamples: 0, missing: { mul: 0, div: 1 },
      retainedShapes: { 'arithmetic-shift:64': 1, 'shift-of-product:64': 1, 'signed-high:64': 1, 'multiply:32': 1 },
      rejectionReasons: {}, carrierKinds: {}, uncorrelatedDivisions: 1,
    });
    return report;
  };
  assert.equal(probe('TOPSECRET-A', 87923n, 4294967296n), probe('TOPSECRET-B', 64009n, 65536n));
});

test('null matches stay null and all-pass evidence is silent', () => {
  const absent = createFormulaEvidence();
  assert.equal(matchFormulas([], [{ text: 'label ÷ 9' }], { defs: new Map() }, absent.observe), null);
  assert.equal(JSON.parse(absent.report().split('] ')[1]).missing.div, 1);
  const passed = createFormulaEvidence();
  assert.equal(matchFormulas([{ expr: bin('mul', regNode('x0'), constNode(7n), 64), row: 0 }],
    [{ text: 'label × 7' }], null, passed.observe).ratio, 1);
  assert.equal(passed.report(), '');
});

test('cycles and traversal caps do not change score data or expose graph fields', () => {
  let root = regNode('TOPSECRET');
  for (let i = 0; i < 5000; i++) root = { k: 'bin', op: 'mul', a: root, b: null };
  let cycle = { k: 'un', op: 'uxt32' };
  cycle.a = cycle;
  const observer = createFormulaEvidence();
  assert.equal(matchFormulas([], [{ text: 'label × 7' }], { defs: new Map([[0, { cycle, root }]]) },
    observer.observe), null);
  const summary = JSON.parse(observer.report().split('] ')[1]);
  assert.equal(summary.cappedSamples, 1);
  assert.equal(summary.retainedShapes['multiply:64'], 4095);
  assert.equal(summary.missing.mul, 1);
});

test('instrumented and uninstrumented driver emit byte-identical result rows at a fixed elapsed time', () => {
  const source = [
    'function run() {',
    '    const c = comprehend({ model, symbolFor: (x) => w.symbols.nameAt(x) });',
    '    const ratio = c && c.formula ? c.formula.matched / c.formula.claimed : 0;',
    "    const rows = [{ id: 'formula', score: ratio, detail: 'synthetic only', ms: 0 }];",
    "  const base = opt('base', null);",
    '  process.stdout.write(JSON.stringify(rows, null, 2));',
    '}',
    'run();',
  ].join('\n');
  const run = code => {
    const output = { stdout: '', stderr: '' };
    const proc = {
      stdout: { write: s => { output.stdout += s; } },
      stderr: { write: s => { output.stderr += s; } },
    };
    const comprehend = ({ onFormulaEvidence }) => ({ formula: matchFormulas(
      [{ expr: bin('mul', regNode('private-a'), constNode(7n), 64), row: 0 }],
      [{ text: 'private-b × 7 ÷ 12345' }], null, onFormulaEvidence) });
    const noImport = code.replace(/^import[^\n]*\n/gm, '');
    Function('comprehend', 'createFormulaEvidence', 'formulaEvidenceObserverFailed', 'model', 'w', 'opt', 'process', noImport)(
      comprehend, createFormulaEvidence, formulaEvidenceObserverFailed, {}, { symbols: { nameAt: () => null } }, () => null, proc);
    return output;
  };
  const plain = run(source), instrumented = run(instrumentFormulaEvidence(source));
  assert.equal(plain.stdout, instrumented.stdout);
  assert.equal(plain.stderr, '');
  assert.equal(instrumented.stderr.split('\n').filter(Boolean).length, 1);
  assert.match(instrumented.stderr, /^\[formula-shape-summary\] /);
  assert.doesNotMatch(instrumented.stderr, /private|12345/);
});

test('rejection counters correlate only still-missing divisors and never print synthetic operands', () => {
  const exercise = (privateDivisor, privateName, privateAddress, correlated = true) => {
    const x = regNode(privateName, 852851);
    const p = 1n << 65n;
    const m = (p + privateDivisor - 1n) / privateDivisor;
    const derived = bin('add', x, constNode(3n), 64);
    const hi = bin('smulh', derived, constNode(m), 64);
    const shifted = bin('sar', hi, constNode(1n), 64);
    const sign = bin('shr', { k: 'un', op: 'uxt32', a: hi }, constNode(31n), 32);
    const sum = bin('add', shifted, sign, 64);
    const duplicate = { ...shifted };
    const claim = correlated ? privateDivisor : privateDivisor + 2n;
    const vg = { defs: new Map([[0, { shifted, sum, duplicate }]]), rowAddress: new Map([[0, privateAddress]]) };
    const evidence = createFormulaEvidence();
    assert.equal(matchFormulas([], [{ text: privateName + ' ÷ ' + claim }], vg, evidence.observe), null);
    const row = evidence.report();
    assert.ok(!row.includes(privateName) && !row.includes(privateAddress.toString()) && !row.includes(m.toString()) && !row.includes(privateDivisor.toString()), row);
    const aggregate = JSON.parse(row.split('] ')[1]);
    assert.deepEqual(aggregate.rejectionReasons, correlated
      ? { 'uncorrected-signed-floor': 1, 'correction-width-identity': 1 } : {});
    assert.equal(aggregate.uncorrelatedDivisions, correlated ? 0 : 1);
    assert.deepEqual(aggregate.carrierKinds, correlated ? { 'opaque/effectful': 1 } : {});
    return row;
  };
  assert.equal(exercise(19n, 'PRIVATE-A', 748320951n), exercise(27n, 'PRIVATE-B', 928540228n));
  exercise(19n, 'PRIVATE-C', 952885155n, false);
});

test('diagnostic distinguishes a stricter rounding bound from withheld eager input evaluation', () => {
  const probe = (d, dividend) => {
    const p = 1n << 65n, magic = (p + d - 1n) / d;
    const high = bin('smulh', dividend, constNode(magic), 64);
    const shift = bin('sar', high, constNode(1n), 64);
    const graph = { defs: new Map([[0, { shift }]]) };
    const evidence = createFormulaEvidence();
    assert.equal(matchFormulas([], [{ text: 'generic quotient ÷ ' + d }], graph, evidence.observe), null);
    return JSON.parse(evidence.report().split('] ')[1]).rejectionReasons;
  };
  assert.deepEqual(probe(13n, regNode('arg')), { 'rounding-bound': 1 });
  const mem = { k: 'mem', base: regNode('pointer'), size: 4 };
  assert.deepEqual(probe(19n, { k: 'un', op: 'uxt32', a: mem }), { 'nonnegative-derived': 1 });
});

test('the unchanged formula matcher sees the real inner division in signed floor and corrected graphs', () => {
  const n = { k: 'arg', n: 0 };
  const high = bin('smulh', n, constNode(0x1af286bca1af286cn), 64);
  const floor = foldMagic(bin('sar', high, constNode(1n), 64), 0);
  const corrected = foldMagic(bin('add', floor, bin('shr', high, constNode(63n), 64), 64), 0);
  assert.equal(floor.op, 'sub');
  assert.equal(floor.a.op, 'sdiv');
  assert.equal(corrected.op, 'sdiv');
  for (const graph of [floor, corrected]) {
    const match = matchFormulas([{ expr: graph, row: 0 }], [{ text: 'synthetic explanation ÷ 19' }], null);
    assert.equal(match?.ratio, 1);
    assert.equal(match?.hits.length, 1);
    assert.equal(match?.hits[0]?.used, 'div');
  }
});

test('quotient-sign correction cannot reinterpret signed divisor bits as a large positive literal', () => {
  const n = { k: 'arg', n: 0 };
  const negativeDivisorBits = constNode(0xffffffffffffffffn);
  const quotient = bin('sdiv', n, negativeDivisorBits, 64);
  const subtraction = bin('sub', quotient, bin('shr', n, constNode(63n), 64), 64);
  const corrected = foldMagic(bin('add', subtraction, bin('shr', subtraction, constNode(63n), 64), 64), 0);
  assert.notStrictEqual(corrected, quotient);
  assert.equal(corrected.op, 'add');
  assert.equal(7n / BigInt.asIntN(64, negativeDivisorBits.v), -7n);
  assert.equal(-7n + (BigInt.asUintN(64, -7n) >> 63n), -6n);
});

test('correlated carrier hints use only fixed categories', () => {
  const arg = { k: 'arg', n: 0 };
  const syntheticLoad = { k: 'mem', size: 8, base: regNode('PRIVATE-POINTER') };
  const pinned = { ...regNode('PRIVATE-CARRIER'), prevDef: syntheticLoad,
    highProductSnapshot: true, highProductPinnedCarrier: true };
  const cases = [
    [pinned, 'pinned-direct'],
    [bin('and', arg, constNode(255n), 64), 'known-nonnegative-pure'],
    [bin('add', arg, constNode(3n), 64), 'other-pure'],
    [syntheticLoad, 'opaque/effectful'],
  ];
  const p = 1n << 65n, d = 13n;
  for (const [carrier, kind] of cases) {
    const high = bin('smulh', carrier, constNode((p + d - 1n) / d), 64);
    const raw = bin('sar', high, constNode(1n), 64);
    const evidence = createFormulaEvidence();
    assert.equal(matchFormulas([], [{ text: 'PRIVATE-DESCRIPTION ÷ 13' }],
      { defs: new Map([[0, { raw }]]) }, evidence.observe), null);
    const report = evidence.report();
    assert.doesNotMatch(report, /PRIVATE|13\b|255\b/);
    const summary = JSON.parse(report.split('] ')[1]);
    assert.deepEqual(summary.rejectionReasons, { 'rounding-bound': 1 });
    assert.deepEqual(summary.carrierKinds, { [kind]: 1 });
  }
});

test('correlation declines malformed recursive extension chains before normalizer calls', () => {
  const c = { k: 'un', op: 'uxt32' };
  c.a = c;
  const magic = constNode(0x1af286bca1af286cn);
  const malformedHigh = bin('smulh', c, magic, 64);
  const raw = bin('sar', malformedHigh, constNode(1n), 64);
  const normalHigh = bin('smulh', { k: 'arg', n: 0 }, magic, 64);
  const normalAsr = bin('sar', normalHigh, constNode(1n), 64);
  const malformedSign = bin('shr', c, constNode(63n), 64);
  const addition = { k: 'bin', op: 'add', a: normalAsr, b: malformedSign, bits: 64 };
  const evidence = createFormulaEvidence();
  assert.equal(matchFormulas([], [{ text: 'synthetic ÷ 19' }], { defs: new Map([[0, { raw, addition }]]) }, evidence.observe), null);
  const summary = JSON.parse(evidence.report().split('] ')[1]);
  assert.deepEqual(summary.rejectionReasons, {});
  assert.equal(summary.uncorrelatedDivisions, 1);
});
