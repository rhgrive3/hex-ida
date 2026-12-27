import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRebuildTransaction } from '../js/rebuild/transaction-v2.js';
import { createRebuildPlan } from '../js/rebuild/index.js';
import { analyzeSolverExpressions } from '../js/symbolic/solver/query-analysis.js';
import { collectSymbols } from '../js/symbolic/solver/exhaustive-backend.js';
import { bvSort, restoreFreshSymbol } from '../js/symbolic/expr/index.js';
import { queryFunctionsFast } from '../js/ui/explorer-index.js';
import { readBoundedJson } from '../tools/lib/bounded-json.mjs';
import { canonicalJson } from '../tools/validation/machine-effects/differential-harness.mjs';
import { stableStringify } from '../tools/validation/semantic-v2/core.mjs';
import { parseLldbOutput } from '../tools/validation/stage2/a7-lldb-real-fixture.mjs';
import { describeCandidate } from '../scripts/jev-realgame-final-contract.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('R4-T07-1: rebuild transaction-v2 and rebuild/index break equal-offset ties by UTF-16 code unit', () => {
  const sourceHash = `bytes:${'a'.repeat(32)}`;
  const tx = createRebuildTransaction({
    binaryId: 'bin:test',
    sourceHash,
    loaderVersion: '1.0.0',
    profile: 'elf:64',
    format: 'elf',
    architecture: 'x86_64',
    operations: [
      { id: 'ä', offset: 16n, before: [], after: [0x90] },
      { id: 'z', offset: 16n, before: [], after: [0x91] },
      { id: 'Z', offset: 16n, before: [], after: [0x92] },
    ],
  });
  assert.deepEqual(tx.operations.map((op) => op.id), ['Z', 'z', 'ä']);

  const plan = createRebuildPlan({
    binaryId: 'bin:test',
    sourceHash,
    operations: [
      { id: 'ä', offset: 32n, before: [0x01], after: [0x02] },
      { id: 'Z', offset: 16n, before: [0x01], after: [0x02] },
    ],
  });
  assert.deepEqual(plan.operations.map((op) => op.id), ['Z', 'ä']);
  const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'js/rebuild/index.js'), 'utf8');
  assert.doesNotMatch(indexSrc, /\.localeCompare\s*\(/);
});

test('R4-T07-2: symbolic solver query-analysis and exhaustive-backend sort symbols by UTF-16 code unit', () => {
  const sort8 = bvSort(8);
  const exprs = [
    restoreFreshSymbol(sort8, 'ä', 'sym_1_ä'),
    restoreFreshSymbol(sort8, 'z', 'sym_2_z'),
    restoreFreshSymbol(sort8, 'Z', 'sym_1_Z'),
  ];
  const analyzed = analyzeSolverExpressions(exprs);
  assert.equal(analyzed.unsupportedReason, null);
  assert.deepEqual(analyzed.symbols.map((s) => s.key), ['sym_1_Z', 'sym_1_ä', 'sym_2_z']);
  const collected = collectSymbols(exprs);
  assert.deepEqual(collected.symbols.map((s) => s.key), ['sym_1_Z', 'sym_1_ä', 'sym_2_z']);
  // Also test equal prefix with ä vs z directly:
  const exprs2 = [
    restoreFreshSymbol(sort8, 'ä', 'sym_1_ä'),
    restoreFreshSymbol(sort8, 'z', 'sym_1_z'),
  ];
  assert.deepEqual(analyzeSolverExpressions(exprs2).symbols.map((s) => s.key), ['sym_1_z', 'sym_1_ä']);
  assert.deepEqual(collectSymbols(exprs2).symbols.map((s) => s.key), ['sym_1_z', 'sym_1_ä']);
});

test('R4-T08-1: explorer-index sorts names by UTF-16 code unit', async () => {
  const symbols = {
    gen: 1,
    funcs: [0x1000n, 0x2000n, 0x3000n],
    addrs: [0x1000n, 0x2000n, 0x3000n],
    names: ['ä_fn', 'z_fn', 'a_fn'],
  };
  const res = await queryFunctionsFast({ symbols }, '', { sort: 'name', limit: 10 });
  assert.deepEqual(res.items.map((e) => e.name), ['a_fn', 'z_fn', 'ä_fn']);
});

test('R4-T09-1 & R4-T09-2: bounded-json and trials attach .catch(() => {}) before Promise.race', async () => {
  const boundedSrc = fs.readFileSync(path.join(REPO_ROOT, 'tools/lib/bounded-json.mjs'), 'utf8');
  assert.match(boundedSrc, /const closing = Promise\.resolve\(file\.close\(\)\);\s*closing\.catch\(\(\) => \{\}\);/);
  const trialsSrc = fs.readFileSync(path.join(REPO_ROOT, 'tools/competitive-arm64/trials.mjs'), 'utf8');
  assert.match(trialsSrc, /const stopping = Promise\.resolve\(worker\.terminate\(\)\);\s*stopping\.catch\(\(\) => \{\}\);/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-r4-c-'));
  const jsonFile = path.join(tmpDir, 'sample.json');
  try {
    fs.writeFileSync(jsonFile, JSON.stringify({ ok: true, n: 42 }), 'utf8');
    const work = {
      checkpoint() {},
      charge() {},
      async await(fn) { return await fn(); },
    };
    const parsed = await readBoundedJson(jsonFile, { maxBytes: 4096, work });
    assert.deepEqual(parsed, { ok: true, n: 42 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R4-T09-3: scripts/jev-realgame-final-contract sorts contexts by UTF-16 code unit', () => {
  const desc = describeCandidate({
    className: 'Player',
    fieldName: 'hp',
    offset: 0x10,
    size: 4,
    readCount: 1,
    writeCount: 1,
    functionContexts: [
      { address: 'ä', name: 'fn_umlaut', receiverProven: true, readCount: 1, writeCount: 0, rule: 'r' },
      { address: 'z', name: 'fn_z', receiverProven: true, readCount: 1, writeCount: 0, rule: 'r' },
      { address: 'Z', name: 'fn_Z', receiverProven: true, readCount: 1, writeCount: 0, rule: 'r' },
    ],
  }, 'D');
  const posZ = desc.indexOf('fn_Z');
  const posz = desc.indexOf('fn_z');
  const posUmlaut = desc.indexOf('fn_umlaut');
  assert.ok(posZ > 0 && posZ < posz && posz < posUmlaut, `Expected Z < z < ä order in: ${desc}`);
});

test('R4-T10-1: differential-harness canonicalJson uses code-unit order and survives undefined in Map/Set', () => {
  assert.equal(canonicalJson(new Set(['ä', 'z', 'Z'])), '{"$set":["Z","z","ä"]}');
  assert.equal(canonicalJson(new Map([['ä', 1], ['z', 2], ['Z', 3]])), '{"$map":[["Z",3],["z",2],["ä",1]]}');
  assert.doesNotThrow(() => canonicalJson(new Set([undefined, 'a', 'Z'])));
  assert.doesNotThrow(() => canonicalJson(new Map([[undefined, 1], ['a', 2], [Symbol('s'), 3]])));
});

test('R4-T10-2: semantic-v2 core stableStringify uses code-unit order and survives undefined in Map/Set', () => {
  assert.equal(stableStringify(new Set(['ä', 'z', 'Z'])), '{"$set":["Z","z","ä"]}');
  assert.equal(stableStringify(new Map([['ä', 1], ['z', 2], ['Z', 3]])), '{"$map":[["Z",3],["z",2],["ä",1]]}');
  assert.doesNotThrow(() => stableStringify(new Set([undefined, 'a', 'Z'])));
  assert.doesNotThrow(() => stableStringify(new Map([[undefined, 1], ['a', 2], [Symbol('s'), 3]])));
});

test('R4-T10-3: a7-lldb-real-fixture parseLldbOutput escapes regex metacharacters in fixturePath', () => {
  const fixturePath = '/tmp/ci+(1)[test]$^/x86_64-long64-a.elf';
  const lldbOutput = [
    `Current executable set to '${fixturePath}' (x86_64).`,
    `[  0] 00000000 ${fixturePath}`,
    'Process 12345 launched: ... (x86_64)',
    'Process 12345 stopped',
    '* thread #1: tid = 12345, stop reason = breakpoint 1.1',
    'stop reason = instruction step into',
    'rip = 0x0000000000401000',
    'rsp = 0x00007fffffffdf00',
    'rax = 0x0000000000000042',
    'Breakpoint 1: address = 0x0000000000401001',
    '0x0000000000402000: 0x1020304050607080',
    '0x0000000000402000: 0x8877665544332211',
    '1 breakpoints deleted; 0 breakpoint locations disabled.',
    'Process 12345 exited with status = 9 (0x00000009) killed',
  ].join('\n');
  const parsed = parseLldbOutput(lldbOutput, {
    fixturePath,
    entry: 0x401000n,
    probeWord: 0x402000n,
  });
  assert.equal(parsed.pid, 12345);
  assert.equal(parsed.threadId, 12345);

  const forged = lldbOutput.replace('x86_64-long64-a.elf', 'x86_64-long64-aXelf');
  assert.throws(() => parseLldbOutput(forged, { fixturePath }), /a7-lldb-target-profile-mismatch/);
});

test('R4-T10-4: reexec/run-ida.mjs has single-settlement spawn error handling and guarded hostCc stdout', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools/validation/reexec/run-ida.mjs'), 'utf8');
  assert.match(src, /let settled = false;/);
  assert.match(src, /const finish = \(code\) => \{/);
  assert.match(src, /try \{\s*child = spawn\(/);
  assert.match(src, /child\.on\('error', \(err\) => \{ out \+= String\(err\); finish\(null\); \}\);/);
  assert.match(src, /String\(spawnSync\(CC, \['--version'\], \{ encoding: 'utf8' \}\)\.stdout \?\? ''\)\.split\('\\n'\)\[0\] \|\| null/);
});

test('Static verification: zero remaining .localeCompare() in all fixed Group C files', () => {
  const localeFixedFiles = [
    'js/rebuild/transaction-v2.js',
    'js/rebuild/index.js',
    'js/symbolic/solver/exhaustive-backend.js',
    'js/symbolic/solver/query-analysis.js',
    'js/ui/explorer-index.js',
    'scripts/pinpoint-probe-scheduler.mjs',
    'scripts/jev-realgame-final-contract.mjs',
    'scripts/jev-realgame-recovery-contract.mjs',
    'scripts/jev-realgame-stability-contract.mjs',
    'scripts/aggregate-pinpoint-confidence-plan-a.mjs',
    'tools/validation/machine-effects/differential-harness.mjs',
  ];
  for (const rel of localeFixedFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /\.localeCompare\s*\(/, `Unexpected .localeCompare() remaining in ${rel}`);
  }
  const semCore = fs.readFileSync(path.join(REPO_ROOT, 'tools/validation/semantic-v2/core.mjs'), 'utf8');
  const stableSection = semCore.slice(0, semCore.indexOf('export function sortedUnique'));
  assert.doesNotMatch(stableSection, /\.localeCompare\s*\(/, 'Unexpected .localeCompare() in semantic-v2/core.mjs stableValue');
});

test('#10194 CLI-R5-002: persistent publication allows the root and only cleans its own pending file', async t => {
  const { persistentWrite } = await import('../scripts/jev-realgame-final-contract.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-publish-'));
  const root = path.join(dir, 'root');
  const previous = process.env.HEX_PERSISTENT_ROOT;
  t.after(() => {
    if (previous === undefined) delete process.env.HEX_PERSISTENT_ROOT;
    else process.env.HEX_PERSISTENT_ROOT = previous;
    fs.rmSync(dir, { recursive:true, force:true });
  });
  fs.mkdirSync(root);
  process.env.HEX_PERSISTENT_ROOT = root;
  const target = path.join(root, 'evidence');
  persistentWrite(target, 'ok');
  assert.equal(fs.readFileSync(target, 'utf8'), 'ok');
  assert.throws(() => persistentWrite(path.join(dir, 'root-other', 'x'), 'bad'), /persistent storage/);
  fs.symlinkSync(dir, path.join(root, 'escape'), 'dir');
  assert.throws(() => persistentWrite(path.join(root, 'escape', 'x'), 'bad'), /persistent storage/);
  const blocked = path.join(root, 'blocked');
  fs.mkdirSync(blocked);
  assert.throws(() => persistentWrite(blocked, 'bad'));
  const pending = blocked + '.pending-' + process.pid;
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(pending, 'other writer');
  assert.throws(() => persistentWrite(blocked, 'bad'));
  assert.equal(fs.readFileSync(pending, 'utf8'), 'other writer');
});
