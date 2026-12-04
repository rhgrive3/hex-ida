#!/usr/bin/env node
/**
 * WO-2 §8 Fail-Closed Negative Proof Harness.
 *
 * Exercises EVERY WO-2 mechanical gate CLI against a deliberately bad/tampered
 * input and proves each gate exits non-zero (fail-closed) with a clear diagnostic.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function runCli(scriptRel, args = [], env = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, scriptRel), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

export function proveAllGatesFailClosed() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo2-neg-proof-'));
  const results = [];
  try {
    // 1. G-ORDER: declare Phase: WO1-C whose prerequisites (WO1-R/Q/F/S) are pending
    const rOrder = runCli('tools/validation/phase-order.mjs', ['--title', 'bad PR', '--body', 'Phase: WO1-C']);
    results.push({ gate: 'G-ORDER', failedAsExpected: rOrder.status !== 0, status: rOrder.status, detail: (rOrder.stderr || rOrder.stdout).trim().split('\n')[0] });

    // 1b. G-ORDER (path-based) is proved below with a synthetic ledger in which
    // WO1-Q is not done: the real ledger may already have WO1-Q done, and then a
    // production decompiler change is correctly allowed.

    // 2. G-RED-FREEZE: exactly one authoritative check is red. A positive
    // control prevents malformed/missing evidence from passing this proof.
    const mainSha = 'a'.repeat(40);
    const required = [
      'invariant-gates', 'browser-matrix', 'userscript', 'embed-browser', 'sync',
      'Run C++20 native unit tests', 'Run C++20 native unit tests (ASan + UBSan)',
    ];
    const redJson = path.join(tmp, 'red-checks.json');
    const greenJson = path.join(tmp, 'green-checks.json');
    const checks = required.map((name, i) => ({
      id: i + 1, head_sha: mainSha, name, status: 'completed',
      conclusion: 'success', app: { id: 15368, slug: 'github-actions' },
    }));
    fs.writeFileSync(greenJson, JSON.stringify({ main_sha: mainSha, check_runs: checks }));
    fs.writeFileSync(redJson, JSON.stringify({
      main_sha: mainSha,
      check_runs: checks.map((check) => check.name === 'invariant-gates'
        ? { ...check, conclusion: 'failure' }
        : check),
    }));
    const freeze = (file) => runCli('tools/validation/red-main-freeze.mjs', ['--check-runs-json', file, '--labels', 'enhancement']);
    const rGreen = freeze(greenJson);
    const rFreeze = freeze(redJson);
    const output = [rFreeze.stderr, rFreeze.stdout].filter(Boolean).join('\n').trim().split('\n');
    const detail = output.find((line) => line.startsWith('[G-RED-FREEZE] FAIL:')) ?? output[0];
    results.push({
      gate: 'G-RED-FREEZE',
      failedAsExpected: rGreen.status === 0 && rFreeze.status === 1 &&
        detail.includes('(invariant-gates=failure)'),
      status: rFreeze.status,
      detail: rGreen.status === 0 ? detail : `all-green control exited ${rGreen.status}: ${(rGreen.stderr || rGreen.stdout || '').trim().split('\n')[0]}`,
    });

    // 3. runtime-size-gate: pass runtime bytes exceeding 95% ceiling (63 MiB of 64 MiB)
    const rSize = runCli('tools/validation/runtime-size-gate.mjs', ['--runtime-bytes', String(63 * 1024 * 1024)]);
    results.push({ gate: 'runtime-size-gate', failedAsExpected: rSize.status !== 0, status: rSize.status, detail: (rSize.stderr || rSize.stdout).trim().split('\n')[0] });

    // 4. G-REGISTERED, G-STRENGTH, G-EVIDENCE, G-GENERATED, G-SILENT via targeted negative CLI subprocesses
    const regFixture = path.join(tmp, 'reg-fixture');
    fs.mkdirSync(path.join(regFixture, 'tests/registry'), { recursive: true });
    fs.mkdirSync(path.join(regFixture, 'tools/validation'), { recursive: true });
    fs.writeFileSync(path.join(regFixture, 'tests/registered.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1, 1);\n');
    fs.writeFileSync(path.join(regFixture, 'tests/unregistered.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1, 1);\n');
    fs.writeFileSync(path.join(regFixture, 'tests/registry/sample.json'), JSON.stringify({
      owner: 'WO-2',
      tests: [{
        path: 'tests/registered.test.mjs',
        runner: 'node-test',
        lane: 'pr-fast',
        knownFailing: { reason: 'synthetic expired entry', owner: 'WO-2', expires: '2026-01-01' },
      }],
    }));
    fs.writeFileSync(path.join(regFixture, 'tools/validation/unregistered-tests-baseline.json'), JSON.stringify({ maxUnregistered: 0, files: [] }));

    const inlineChecks = [
      ['G-REGISTERED', `
        import { checkTestRegistry } from './tools/validation/test-registry-check.mjs';
        const r = checkTestRegistry({ repoRoot: ${JSON.stringify(regFixture)}, now: new Date('2027-02-01T00:00:00Z') });
        if (r.ok || r.expiredKnownFailing.length === 0 || r.unregisteredCount === 0) process.exit(0);
        console.error('expired/unregistered rejected:', r.expiredKnownFailing.length, r.unregisteredCount);
        process.exit(1);
      `],
      ['G-STRENGTH', `
        import { checkAssertStrength } from './tools/validation/assert-strength.mjs';
        const r = checkAssertStrength({
          baseline: { 'tests/x.test.mjs': { assertions: 10, weakenings: 0 } },
          current: { 'tests/x.test.mjs': { assertions: 2, weakenings: 1 } },
        });
        if (r.ok) process.exit(0);
        console.error('strength drop rejected:', r.regressions[0]);
        process.exit(1);
      `],
      ['G-EVIDENCE', `
        import { checkLedgerEvidence } from './tools/validation/ledger-evidence.mjs';
        const r = checkLedgerEvidence({ offline: true, ledgerText: '| P6a | PASS (13 pass, 2 skipped) |' });
        if (r.ok) process.exit(0);
        console.error('fabricated ledger rejected:', r.errors[0]);
        process.exit(1);
      `],
      ['G-EVIDENCE(order)', `
        import { checkLedgerEvidence } from './tools/validation/ledger-evidence.mjs';
        const ev = [{ sha: 'a'.repeat(40), workflow: 'pr-fast-gate.yml', run_id: 1, conclusion: 'success' }];
        const r = checkLedgerEvidence({ offline: true, ledgerText: '# ok', phasesData: { phases: [
          { id: 'P-A', requires: [], status: 'in_progress', evidence: [] },
          { id: 'P-B', requires: ['P-A'], status: 'done', evidence: ev },
        ] } });
        if (r.ok) process.exit(0);
        console.error('done-before-prerequisite rejected:', r.errors[0]);
        process.exit(1);
      `],
      ['G-ORDER(path)', `
        import { checkPhaseOrder } from './tools/validation/phase-order.mjs';
        const ev = [{ sha: 'a'.repeat(40), workflow: 'cpp-native-tests.yml', run_id: 1, conclusion: 'success' }];
        const r = checkPhaseOrder({ title: 'bad PR', body: 'no phase line', changedFiles: ['cpp/src/decompiler/c_emitter.cpp'],
          phasesData: { phases: [
            { id: 'WO1-Q', requires: [], status: 'in_progress', evidence: [] },
            { id: 'WO1-F', requires: ['WO1-Q'], status: 'pending', evidence: [] },
          ] } });
        if (r.ok) process.exit(0);
        console.error('undeclared production decompiler change rejected:', r.errors[0]);
        process.exit(1);
      `],
      ['G-GENERATED', `
        import { validateGeneratedOutputPr } from './tools/validation/generated-output-policy.mjs';
        const r = validateGeneratedOutputPr({ changedFiles: ['wasm/hex_engine.wasm', 'js/app.js'], labels: [] });
        if (r.ok) process.exit(0);
        console.error('unlabeled generated edit rejected:', r.errors[0]);
        process.exit(1);
      `],
      ['G-SILENT', `
        import { scanSourceForSilentCatches } from './tools/validation/no-silent-catch.mjs';
        const hits = scanSourceForSilentCatches('try { foo(); } catch (e) {}');
        if (hits.length === 0) process.exit(0);
        console.error('silent catch detected at line', hits[0].line);
        process.exit(1);
      `],
    ];

    for (const [gate, code] of inlineChecks) {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8' });
      results.push({ gate, failedAsExpected: r.status !== 0, status: r.status, detail: (r.stderr || r.stdout).trim().split('\n')[0] });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const allFailedClosed = results.every((r) => r.failedAsExpected);
  return { ok: allFailedClosed, results };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = proveAllGatesFailClosed();
  for (const r of res.results) {
    console.log(`[neg-proof] ${r.failedAsExpected ? 'PASS (blocked as expected)' : 'FAIL (gate bypassed!)'} ${r.gate} exit=${r.status} :: ${r.detail}`);
  }
  if (!res.ok) process.exit(1);
  console.log(`[neg-proof] ALL ${res.results.length} WO-2 gates proved fail-closed.`);
}
