import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SUMMARY_SCHEMA,
  LOSS_REASON_CATEGORIES,
  normalizeReason,
  normalizeWinner,
  wilsonCI,
  binomialTestVsNull,
  computeCohensKappa,
  computeFleissKappa,
  parseKeyFile,
  parseJudgmentsText,
  aggregateBlind200,
  renderMarkdownReport,
} from '../tools/validation/ida-supremacy/blind200-aggregate.mjs';

function makeSyntheticKeys() {
  const specs = [
    { pairId: 'P001', caseId: '1/1_clang_O0_g', compiler: 'clang', optimization: 'O0', debug: true, category: '1', idaBodyLines: 8, A1: 'hex', B1: 'ida' },
    { pairId: 'P002', caseId: '2/2_gcc_O2_no_g', compiler: 'gcc', optimization: 'O2', debug: false, category: '2', idaBodyLines: 22, A1: 'ida', B1: 'hex' },
    { pairId: 'P003', caseId: '3/3_clang_O1_g', compiler: 'clang', optimization: 'O1', debug: true, category: '3', idaBodyLines: 45, A1: 'hex', B1: 'ida' },
    { pairId: 'P004', caseId: '4/4_gcc_Os_no_g', compiler: 'gcc', optimization: 'Os', debug: false, category: '4', idaBodyLines: 90, A1: 'ida', B1: 'hex' },
    { pairId: 'P005', caseId: '6/6_gcc_O3_g', compiler: 'gcc', optimization: 'O3', debug: true, category: '6', idaBodyLines: 15, A1: 'hex', B1: 'ida' },
    { pairId: 'P006', caseId: '7/7_clang_O2_no_g', compiler: 'clang', optimization: 'O2', debug: false, category: '7', idaBodyLines: 12, A1: 'ida', B1: 'hex' },
  ];

  const key1Raw = {
    schema: 'hex.ida-supremacy.blind200-answer-key.v1',
    passId: 'pass-1-ab',
    keys: {},
  };
  const key2Raw = {
    schema: 'hex.ida-supremacy.blind200-answer-key.v1',
    passId: 'pass-2-ba',
    keys: {},
  };

  for (const s of specs) {
    key1Raw.keys[s.pairId] = {
      caseId: s.caseId,
      address: '0x1000',
      canonicalName: `fn_${s.pairId}`,
      category: s.category,
      compiler: s.compiler,
      optimization: s.optimization,
      debug: s.debug,
      idaBodyLines: s.idaBodyLines,
      A: s.A1,
      B: s.B1,
    };
    key2Raw.keys[s.pairId] = {
      ...key1Raw.keys[s.pairId],
      A: s.B1,
      B: s.A1,
    };
  }

  return {
    key1Raw,
    key2Raw,
    key1: parseKeyFile(key1Raw),
    key2: parseKeyFile(key2Raw),
  };
}

test('normalizeReason maps canonical categories and aliases accurately', () => {
  assert.equal(normalizeReason('casts').category, 'casts');
  assert.equal(normalizeReason('excessive-casts').category, 'casts');
  assert.equal(normalizeReason('Register Leak').category, 'var_names');
  assert.equal(normalizeReason('stack_buf').category, 'types');
  assert.equal(normalizeReason('control_flow').category, 'structure');
  assert.equal(normalizeReason('gotos').category, 'goto');
  assert.equal(normalizeReason('verbosity').category, 'length');
  assert.equal(normalizeReason('boilerplate').category, 'preamble');
  assert.equal(normalizeReason('incomplete').category, 'semantics');
  assert.equal(normalizeReason('parens').category, 'other');

  const unk = normalizeReason('totally_unknown_reason_xyz');
  assert.equal(unk.category, 'other');
  assert.equal(unk.known, false);
  assert.equal(LOSS_REASON_CATEGORIES.length, 9);
});

test('normalizeWinner handles A, B, tie case-insensitively and rejects invalid values', () => {
  assert.equal(normalizeWinner('a'), 'A');
  assert.equal(normalizeWinner(' B '), 'B');
  assert.equal(normalizeWinner('TIE'), 'tie');
  assert.equal(normalizeWinner('draw'), 'tie');
  assert.equal(normalizeWinner('hex'), null);
  assert.equal(normalizeWinner(''), null);
});

test('statistical helpers compute Wilson CI, binomial p-value, and kappas', () => {
  const ci = wilsonCI(120, 200);
  assert.ok(ci.low > 0.53 && ci.low < 0.535, `unexpected low=${ci.low}`);
  assert.ok(ci.high > 0.663 && ci.high < 0.668, `unexpected high=${ci.high}`);

  const pExact = binomialTestVsNull(140, 200, 0.60);
  assert.ok(pExact.oneSidedGreater < 0.01);

  const kPerfect = computeCohensKappa([['hex', 'hex'], ['tie', 'tie'], ['ida', 'ida']]);
  assert.equal(kPerfect, 1);

  const fk = computeFleissKappa([
    ['hex', 'hex', 'hex'],
    ['ida', 'ida', 'ida'],
    ['tie', 'tie', 'tie'],
  ]);
  assert.equal(fk, 1);
});

test('aggregateBlind200 handles 2-pass A/B flip, conservative tie, loss reasons, and stratification', () => {
  const { key1, key2 } = makeSyntheticKeys();
  // P001: hex+hex -> hex
  // P002: ida+ida -> ida (reasons: casts, stack_buf -> types)
  // P003: tie+tie -> tie
  // P004: hex+ida -> flip -> tie (conservative)
  // P005: hex+tie -> tie (conservative)
  // P006: ida+ida -> ida (reasons: casts, preamble, length)
  const judgments = [
    // Pass 1 (P001:A=hex, P002:A=ida, P003:A=hex, P004:A=ida, P005:A=hex, P006:A=ida)
    { pairId: 'P001', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A', reasons: [] },
    { pairId: 'P002', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A', reasons: ['cast', 'stack_buf'] },
    { pairId: 'P003', passId: 'pass-1-ab', judgeId: 'j1', winner: 'tie', reasons: [] },
    { pairId: 'P004', passId: 'pass-1-ab', judgeId: 'j1', winner: 'B', reasons: [] }, // hex
    { pairId: 'P005', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A', reasons: [] }, // hex
    { pairId: 'P006', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A', reasons: ['casts', 'boilerplate'] },
    // Pass 2 (inverted)
    { pairId: 'P001', passId: 'pass-2-ba', judgeId: 'j1', winner: 'B', reasons: [] }, // hex
    { pairId: 'P002', passId: 'pass-2-ba', judgeId: 'j1', winner: 'B', reasons: ['casts'] }, // ida
    { pairId: 'P003', passId: 'pass-2-ba', judgeId: 'j1', winner: 'tie', reasons: [] },
    { pairId: 'P004', passId: 'pass-2-ba', judgeId: 'j1', winner: 'B', reasons: ['goto'] }, // ida -> FLIP!
    { pairId: 'P005', passId: 'pass-2-ba', judgeId: 'j1', winner: 'tie', reasons: [] },
    { pairId: 'P006', passId: 'pass-2-ba', judgeId: 'j1', winner: 'B', reasons: ['verbosity'] }, // ida
  ];

  const summary = aggregateBlind200({
    keys: [key1, key2],
    judgments,
    strict: true,
  });

  assert.equal(summary.schema, SUMMARY_SCHEMA);
  assert.equal(summary.totals.totalPairs, 6);
  assert.equal(summary.totals.judgedPairs, 6);
  assert.equal(summary.totals.hexWin, 1);
  assert.equal(summary.totals.tie, 3);
  assert.equal(summary.totals.idaWin, 2);
  assert.equal(summary.totals.hexWinPlusTieCount, 4);
  assert.equal(summary.totals.gatePass, true);

  assert.equal(summary.consistency.pairedCount, 6);
  assert.equal(summary.consistency.exactAgreementCount, 4);
  assert.equal(summary.consistency.flipCount, 1);
  assert.equal(summary.consistency.resolvedToTieByConflict, 1);

  // Loss reasons for P002 (casts, types) and P006 (casts, preamble, length)
  const byCat = Object.fromEntries(summary.lossReasons.categories.map((c) => [c.category, c]));
  assert.equal(byCat.casts.count, 2);
  assert.equal(byCat.types.count, 1);
  assert.equal(byCat.preamble.count, 1);
  assert.equal(byCat.length.count, 1);
  const normSum = summary.lossReasons.categories.reduce((a, c) => a + c.normalizedContribution, 0);
  assert.ok(Math.abs(normSum - 2.0) < 0.05, `expected normalized sum ~ 2.0, got ${normSum}`);

  // Stratified check
  assert.equal(summary.stratified.byDebug.g.total, 3);
  assert.equal(summary.stratified.byDebug.no_g.total, 3);
  assert.equal(summary.stratified.byLengthBucket['<10'].hexWin, 1);
  assert.equal(summary.stratified.byLengthBucket['80+'].tie, 1);

  // Soft-majority check: P005 (hex + tie) becomes hex
  const softSummary = aggregateBlind200({
    keys: [key1, key2],
    judgments,
    strict: true,
    softMajority: true,
  });
  assert.equal(softSummary.totals.hexWin, 2);
  assert.equal(softSummary.totals.tie, 2);
});

test('aggregateBlind200 supports 3-pass majority voting and position bias detection', () => {
  const { key1Raw, key2Raw } = makeSyntheticKeys();
  const key3Raw = structuredClone(key1Raw);
  key3Raw.passId = 'pass-3-tiebreak';
  const keys = [parseKeyFile(key1Raw), parseKeyFile(key2Raw), parseKeyFile(key3Raw)];

  // 12 pairs of A bias via 6 pairs x 2-3 passes: always pick A on P001..P006
  const judgments = [];
  for (const k of keys) {
    for (const pid of Object.keys(k.keyMap ? {} : k.keys || {})) {
      void pid;
    }
    for (let i = 1; i <= 6; i++) {
      const pid = `P00${i}`;
      judgments.push({ pairId: pid, passId: k.passId, judgeId: 'bias-judge', winner: 'A', reasons: [] });
    }
  }

  const summary = aggregateBlind200({ keys, judgments, strict: true });
  // P001 has A=hex in pass1, B=hex in pass2, A=hex in pass3 => hex wins 2-1
  const p1 = summary.perPair.find((p) => p.pairId === 'P001');
  assert.equal(p1.verdict, 'hex');
  assert.equal(p1.resolutionMethod, 'majority');
  assert.equal(summary.consistency.positionBias.pickA, 18);
  assert.equal(summary.consistency.positionBias.pickB, 0);
  assert.equal(summary.consistency.positionBias.detected, true);
});

test('strict mode rejects missing pairs, duplicates, and invalid winners', () => {
  const { key1 } = makeSyntheticKeys();
  assert.throws(() => {
    aggregateBlind200({
      keys: [key1],
      judgments: [{ pairId: 'P001', passId: 'pass-1-ab', winner: 'A' }],
      strict: true,
    });
  }, /Missing judgments/);

  assert.throws(() => {
    aggregateBlind200({
      keys: [key1],
      judgments: [
        { pairId: 'P001', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A' },
        { pairId: 'P001', passId: 'pass-1-ab', judgeId: 'j1', winner: 'A' },
      ],
      strict: true,
    });
  }, /Duplicate judgment/);

  assert.throws(() => {
    aggregateBlind200({
      keys: [key1],
      judgments: [{ pairId: 'P001', passId: 'pass-1-ab', winner: 'INVALID' }],
      strict: true,
    });
  }, /Invalid winner/);
});

test('CLI end-to-end produces valid JSON summary and Markdown report', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blind200-agg-test-'));
  try {
    const { key1Raw, key2Raw } = makeSyntheticKeys();
    const key1Path = path.join(tmpDir, 'key1.json');
    const key2Path = path.join(tmpDir, 'key2.json');
    const j1Path = path.join(tmpDir, 'pass1.jsonl');
    const j2Path = path.join(tmpDir, 'pass2.jsonl');
    const jsonOut = path.join(tmpDir, 'summary.json');
    const mdOut = path.join(tmpDir, 'report.md');

    fs.writeFileSync(key1Path, JSON.stringify(key1Raw));
    fs.writeFileSync(key2Path, JSON.stringify(key2Raw));

    // Decide each judgment from that pass's answer key: blindly using A/B
    // across both passes gives 3/6 correct and must trip the strict 60% gate.
    const writePass = (file, key, engine) => {
      const lines = Object.entries(key.keys).map(([pairId, row]) => JSON.stringify({
        pairId, passId:key.passId, judgeId:'cli-test',
        winner:row.A === engine ? 'A' : 'B', reasons:['casts'],
      }));
      fs.writeFileSync(file, lines.join('\n') + '\n');
    };
    const runStrict = () => spawnSync(process.execPath, [
      path.resolve('tools/validation/ida-supremacy/blind200-aggregate.mjs'),
      '--key', key1Path, '--key', key2Path, '--judgments', j1Path, '--judgments', j2Path,
      '--json-out', jsonOut, '--md-out', mdOut, '--strict',
    ], { encoding:'utf8' });

    writePass(j1Path, key1Raw, 'hex');
    writePass(j2Path, key2Raw, 'hex');
    const res = runStrict();
    assert.equal(res.status, 0, 'CLI failed: ' + res.stderr);
    const outSummary = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    const outMd = fs.readFileSync(mdOut, 'utf8');
    assert.equal(outSummary.schema, SUMMARY_SCHEMA);
    assert.equal(outSummary.totals.judgedPairs, 6);
    assert.equal(outSummary.totals.hexWin, 6);
    assert.equal(outSummary.totals.gatePass, true);
    assert.match(outMd, /# Blind 200 Readability Report/);
    assert.match(outMd, /Wilson 95% CI/);
    assert.match(outMd, /Loss Reasons/);

    writePass(j1Path, key1Raw, 'ida');
    writePass(j2Path, key2Raw, 'ida');
    const failedGate = runStrict();
    assert.equal(failedGate.status, 1, 'strict scoring must reject a losing fixture');
    const rejectedSummary = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(rejectedSummary.totals.idaWin, 6);
    assert.equal(rejectedSummary.totals.gatePass, false);
    assert.match(fs.readFileSync(mdOut, 'utf8'), /Gate.*FAIL/);

    // Verify parseJudgmentsText also handles JSON array
    const arrParsed = parseJudgmentsText(JSON.stringify([{ pairId: 'P001', winner: 'A' }]));
    assert.equal(arrParsed.length, 1);

    // Verify renderMarkdownReport directly
    const mdDirect = renderMarkdownReport(outSummary, { title: 'Custom Title' });
    assert.match(mdDirect, /# Custom Title/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
