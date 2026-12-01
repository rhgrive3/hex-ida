import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertNoToolLeak,
  caseIdToHexFilename,
  createPrng,
  findToolLeaks,
  isUserFunction,
  normalizeAddress,
  sanitizeDecompiledCode,
  sha256Hex,
} from '../tools/validation/ida-supremacy/blind200-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('createPrng is deterministic for identical seeds and distinct for different seeds', () => {
  const a1 = createPrng('blind200-v1');
  const a2 = createPrng('blind200-v1');
  const b1 = createPrng('blind200-v2');

  const seqA1 = Array.from({ length: 16 }, () => a1.nextU32());
  const seqA2 = Array.from({ length: 16 }, () => a2.nextU32());
  const seqB1 = Array.from({ length: 16 }, () => b1.nextU32());

  assert.deepEqual(seqA1, seqA2);
  assert.notDeepEqual(seqA1, seqB1);
  assert.deepEqual(a1.shuffle([1, 2, 3, 4, 5]), a2.shuffle([1, 2, 3, 4, 5]));
});

test('isUserFunction and normalizeAddress handle edge cases', () => {
  assert.equal(isUserFunction('loop_for_fixed'), true);
  assert.equal(isUserFunction('main'), true);
  assert.equal(isUserFunction('_start'), false);
  assert.equal(isUserFunction('sub_1000'), false);
  assert.equal(isUserFunction('.init_proc'), false);
  assert.equal(isUserFunction('$x.0'), false);
  assert.equal(isUserFunction('crt0_init'), false);
  assert.equal(isUserFunction('call_weak_fn'), false);
  assert.equal(normalizeAddress(2420), '0x974');
  assert.equal(normalizeAddress('0x0974'), '0x974');
});

test('sanitizeDecompiledCode removes tool leaks while preserving preamble in standard mode', () => {
  const hexSample = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    '/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */',
    '#ifndef __HEX_ANY_ARGS',
    '#define __HEX_ANY_ARGS',
    '#endif',
    'static uint64 __hex_global_1000_buf[4] = {0};',
    'int foo(int a) {',
    '    return a + 1;',
    '}',
  ].join('\n');

  const stdOut = sanitizeDecompiledCode(hexSample, { mode: 'standard' });
  assert.equal(findToolLeaks(stdOut).length, 0);
  assert.match(stdOut, /typedef __UINT64_TYPE__ uint64;/);
  assert.match(stdOut, /__DECOMP_ANY_ARGS/);
  assert.match(stdOut, /__decomp_global_1000_buf/);
  assert.doesNotMatch(stdOut, /\/\* hex:/);

  const strippedOut = sanitizeDecompiledCode(hexSample, { mode: 'strip-preamble' });
  assert.equal(findToolLeaks(strippedOut).length, 0);
  assert.doesNotMatch(strippedOut, /typedef __UINT64_TYPE__/);
  assert.match(strippedOut, /^int foo\(int a\)/);

  const idaSample = [
    '/*',
    ' * Decompiled by IDA Pro 9.1 with Hex-Rays',
    ' */',
    '/* Function: foo @ 0x1000 */',
    '__int64 __fastcall foo(int a1)',
    '{',
    '  return (unsigned int)(a1 + 1);',
    '}',
  ].join('\n');
  const idaClean = sanitizeDecompiledCode(idaSample, { mode: 'standard' });
  assert.equal(findToolLeaks(idaClean).length, 0);
  assert.doesNotMatch(idaClean, /Decompiled by IDA Pro/);
  assert.doesNotMatch(idaClean, /Function: foo @/);
  assert.match(idaClean, /^__int64 __fastcall foo\(int a1\)/);

  assert.throws(() => assertNoToolLeak('/* hex: leaked */', 'test'), /Tool-identifying leak/);
  assert.throws(() => assertNoToolLeak('__hex_stack_frame[0] = 0;', 'test'), /Tool-identifying leak/);
});

test('committed blind200-manifest.json satisfies frozen 200-pair stratification invariants', () => {
  const manifestPath = path.join(REPO_ROOT, 'tools/validation/ida-supremacy/blind200-manifest.json');
  const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(data.schema, 'hex.ida-supremacy.blind200-manifest.v1');
  assert.equal(data.frozen, true);
  assert.equal(data.seed, 'blind200-v1');
  assert.equal(data.count, 200);
  assert.equal(data.pairs.length, 200);

  const uniq = new Set();
  const strataCounts = new Map();
  let nonTrivial = 0;

  for (const p of data.pairs) {
    assert.ok(isUserFunction(p.canonicalName), `Non-user function: ${p.canonicalName}`);
    const key = `${p.caseId}::${p.address}`;
    assert.equal(uniq.has(key), false, `Duplicate pair: ${key}`);
    uniq.add(key);

    const sk = `${p.compiler}|${p.optimization}|${p.debug ? 'g' : 'no_g'}`;
    strataCounts.set(sk, (strataCounts.get(sk) ?? 0) + 1);
    if ((p.baselineMetrics?.idaBodyLines ?? 0) >= 5) nonTrivial++;
  }

  assert.equal(strataCounts.size, 20);
  for (const [sk, cnt] of strataCounts.entries()) {
    assert.equal(cnt, 10, `Stratum ${sk} has ${cnt} pairs instead of 10`);
  }
  assert.ok(nonTrivial >= 120, `Expected >= 120 non-trivial pairs, got ${nonTrivial}`);
});

test('generate-blind200-manifest.mjs refuses overwrite without --force and is deterministic', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blind200-gen-'));
  try {
    const manifestPath = path.join(tmpDir, 'manifest.json');
    const mergedPath = path.join(tmpDir, 'merged-summary.json');
    const outPath = path.join(tmpDir, 'blind200.json');

    const compilers = ['clang', 'gcc'];
    const opts = ['O0', 'O1', 'O2', 'O3', 'Os'];
    const debugs = [true, false];
    const manifestCases = [];
    const compCases = [];

    let addrCounter = 0x1000;
    for (const compiler of compilers) {
      for (const optimization of opts) {
        for (const debug of debugs) {
          const cid = `1/1_${compiler}_${optimization}_${debug ? 'g' : 'no_g'}`;
          manifestCases.push({
            id: cid,
            compiler,
            optimization,
            debug,
            reference: { path: `reference/${cid}.c` },
          });
          const rows = [];
          for (let k = 0; k < 15; k++) {
            addrCounter += 16;
            rows.push({
              address: `0x${addrCounter.toString(16)}`,
              idaName: `fn_${compiler}_${optimization}_${k}`,
              hexName: `fn_${compiler}_${optimization}_${k}`,
              idaPresent: true,
              hexPresent: true,
              idaMetrics: { bodyLines: k < 10 ? 12 : 3 },
              hexMetrics: { bodyLines: k < 10 ? 14 : 4 },
            });
          }
          compCases.push({ caseId: cid, rows });
        }
      }
    }

    fs.writeFileSync(manifestPath, JSON.stringify({ cases: manifestCases }));
    fs.writeFileSync(mergedPath, JSON.stringify({
      provenance: { git: { sha: 'deadbeef' } },
      comparison: { cases: compCases },
    }));

    const genScript = path.join(REPO_ROOT, 'tools/validation/ida-supremacy/generate-blind200-manifest.mjs');
    const r1 = spawnSync(process.execPath, [
      genScript, '--manifest', manifestPath, '--merged-summary', mergedPath, '--out', outPath, '--seed', 'test-seed',
    ], { encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stderr);
    const firstBytes = fs.readFileSync(outPath, 'utf8');

    // Without --force must fail
    const rFail = spawnSync(process.execPath, [
      genScript, '--manifest', manifestPath, '--merged-summary', mergedPath, '--out', outPath, '--seed', 'test-seed',
    ], { encoding: 'utf8' });
    assert.notEqual(rFail.status, 0);

    // Shuffle input rows and regenerate with --force: output must match byte-for-byte
    const revCompCases = [...compCases].reverse().map((c) => ({ ...c, rows: [...c.rows].reverse() }));
    fs.writeFileSync(mergedPath, JSON.stringify({
      provenance: { git: { sha: 'deadbeef' } },
      comparison: { cases: revCompCases },
    }));
    const r2 = spawnSync(process.execPath, [
      genScript, '--manifest', manifestPath, '--merged-summary', mergedPath, '--out', outPath, '--seed', 'test-seed', '--force',
    ], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stderr);
    const secondBytes = fs.readFileSync(outPath, 'utf8');
    assert.equal(secondBytes, firstBytes);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prepare-blind200.mjs supports shards-root/cases-dir, balances 50:50 per stratum, flips cleanly, and handles missing Hex functions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blind200-prep-'));
  try {
    const suiteRoot = path.join(tmpDir, 'suite');
    const shardsRoot = path.join(tmpDir, 'shards');
    const casesDir = path.join(tmpDir, 'cases');
    const shard0 = path.join(shardsRoot, 'codefuse-shard-0');
    fs.mkdirSync(path.join(suiteRoot, 'reference/1'), { recursive: true });
    fs.mkdirSync(shard0, { recursive: true });
    fs.mkdirSync(casesDir, { recursive: true });

    const caseId = '1/1_clang_O0_g';
    const caseFile = caseIdToHexFilename(caseId);
    const pairs = [];
    const idaParts = ['/*\n * Decompiled by IDA Pro 9.1 with Hex-Rays\n */\n'];
    const hexFuncs = [];

    for (let i = 0; i < 10; i++) {
      const addr = `0x${(0x1000 + i * 0x20).toString(16)}`;
      const fnName = `user_fn_${i}`;
      pairs.push({
        pairId: `B200-${String(i + 1).padStart(3, '0')}`,
        caseId,
        caseFile,
        referencePath: 'reference/1/1_clang_O0_g.c',
        address: addr,
        canonicalName: fnName,
        category: '1',
        compiler: 'clang',
        optimization: 'O0',
        debug: true,
      });
      idaParts.push(`/* Function: ${fnName} @ ${addr} */\nint ${fnName}(int x) {\n  return x + ${i};\n}\n`);
      if (i < 9) {
        hexFuncs.push({
          address: String(0x1000 + i * 0x20),
          name: fnName,
          state: 'PASS',
          completeness: 'complete',
          pseudocode: `/* hex: fixed-width */\nint ${fnName}(int a1) {\n  return a1 + ${i};\n}\n`,
        });
      }
      // i === 9 intentionally omitted from Hex to verify denominator preservation
    }

    fs.writeFileSync(path.join(suiteRoot, 'reference/1/1_clang_O0_g.c'), idaParts.join('\n'));
    const hexJson = JSON.stringify({ state: 'PASS', functions: hexFuncs });
    fs.writeFileSync(path.join(shard0, caseFile), hexJson);
    fs.writeFileSync(path.join(casesDir, caseFile), hexJson);

    const blindManifestPath = path.join(tmpDir, 'blind-manifest.json');
    fs.writeFileSync(blindManifestPath, JSON.stringify({
      schema: 'hex.ida-supremacy.blind200-manifest.v1',
      frozen: true,
      seed: 'test',
      sourceRun: { gitSha: 'abc123' },
      count: pairs.length,
      pairs,
    }));

    const prepScript = path.join(REPO_ROOT, 'tools/validation/ida-supremacy/prepare-blind200.mjs');
    const outShards = path.join(tmpDir, 'out-shards');
    const outCases = path.join(tmpDir, 'out-cases');

    const r1 = spawnSync(process.execPath, [
      prepScript,
      '--blind-manifest', blindManifestPath,
      '--suite-root', suiteRoot,
      '--shards-root', shardsRoot,
      '--out-dir', outShards,
      '--blind-seed', 's1',
      '--emit-both-passes',
    ], { encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stderr);

    const r2 = spawnSync(process.execPath, [
      prepScript,
      '--blind-manifest', blindManifestPath,
      '--suite-root', suiteRoot,
      '--cases-dir', casesDir,
      '--out-dir', outCases,
      '--blind-seed', 's1',
      '--emit-both-passes',
    ], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stderr);

    const p1Pairs = JSON.parse(fs.readFileSync(path.join(outShards, 'pass-1-ab/blind-pairs.json'), 'utf8'));
    const p1Key = JSON.parse(fs.readFileSync(path.join(outShards, 'pass-1-ab/answer-key.json'), 'utf8'));
    const p2Pairs = JSON.parse(fs.readFileSync(path.join(outShards, 'pass-2-ba/blind-pairs.json'), 'utf8'));
    const p2Key = JSON.parse(fs.readFileSync(path.join(outShards, 'pass-2-ba/answer-key.json'), 'utf8'));
    const casesPairs = JSON.parse(fs.readFileSync(path.join(outCases, 'pass-1-ab/blind-pairs.json'), 'utf8'));

    assert.deepEqual(p1Pairs, casesPairs);
    assert.equal(p1Pairs.schema, 'hex.ida-supremacy.blind200-pairs.v1');
    assert.equal(p1Key.schema, 'hex.ida-supremacy.blind200-answer-key.v1');
    assert.equal(p1Pairs.items.length, 10);
    assert.equal(p1Key.balance.A_is_hex, 5);
    assert.equal(p1Key.balance.A_is_ida, 5);
    assert.equal(p2Key.balance.A_is_hex, 5);
    assert.equal(p2Key.balance.A_is_ida, 5);

    for (let i = 0; i < 10; i++) {
      const it1 = p1Pairs.items[i];
      const it2 = p2Pairs.items[i];
      assert.deepEqual(Object.keys(it1).sort(), ['codeA', 'codeB', 'pairId']);
      assert.equal(it1.codeA, it2.codeB);
      assert.equal(it1.codeB, it2.codeA);
      assert.equal(findToolLeaks(it1.codeA).length, 0);
      assert.equal(findToolLeaks(it1.codeB).length, 0);

      const k1 = p1Key.keys[it1.pairId];
      const k2 = p2Key.keys[it1.pairId];
      assert.notEqual(k1.A, k2.A);
      assert.equal(k1.codeASha256, sha256Hex(it1.codeA));
      assert.equal(k1.codeBSha256, sha256Hex(it1.codeB));
    }

    // Missing Hex function preserves denominator and records failure metadata
    assert.equal(p1Key.keys['B200-010'].hexPresent, false);
    assert.equal(p1Key.keys['B200-010'].hexState, 'MISSING_FUNCTION');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
