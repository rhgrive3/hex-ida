import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  STRATA,
  buildCorpus,
  extractMachoFunctions,
  stratumOf,
} from '../../tools/decompiler/corpus/build-corpus.mjs';
import {
  checkClangSyntaxC,
  classifyClangError,
  compareCorpusReports,
  measureCorpus,
} from '../../tools/decompiler/quality/measure.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function encodeUleb128(value) {
  const bytes = [];
  let v = value;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return bytes;
}

function buildSyntheticMacho64() {
  // Header (32) + LC_SEGMENT_64 with 1 section (72 + 80 = 152) + LC_FUNCTION_STARTS (16) = 200 bytes
  const headerSize = 32;
  const segCmdSize = 72 + 80;
  const fnStartsCmdSize = 16;
  const textOff = 256;
  const textWords = [
    0xd65f03c0, // func0: ret (1 word)
    0x52800020, 0xd65f03c0, // func1: mov w0, #1; ret (2 words)
  ];
  const textSize = textWords.length * 4;
  const fnStartsOff = 320;
  const uleb = [
    ...encodeUleb128(textOff), // func0 at file offset 256
    ...encodeUleb128(4), // func1 at file offset 260
    0x00,
  ];
  const buf = Buffer.alloc(400);

  // mach_header_64
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  buf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  buf.writeUInt32LE(2, 16); // ncmds = 2
  buf.writeUInt32LE(segCmdSize + fnStartsCmdSize, 20); // sizeofcmds

  // LC_SEGMENT_64 (__TEXT)
  let o = headerSize;
  buf.writeUInt32LE(0x19, o); // LC_SEGMENT_64
  buf.writeUInt32LE(segCmdSize, o + 4);
  buf.write('__TEXT', o + 8, 'ascii');
  buf.writeBigUInt64LE(0x100000000n, o + 24); // vmaddr
  buf.writeBigUInt64LE(0x4000n, o + 32); // vmsize
  buf.writeBigUInt64LE(0n, o + 40); // fileoff
  buf.writeBigUInt64LE(400n, o + 48); // filesize
  buf.writeUInt32LE(1, o + 64); // nsects

  // section_64 (__text, __TEXT)
  const s = o + 72;
  buf.write('__text', s, 'ascii');
  buf.write('__TEXT', s + 16, 'ascii');
  buf.writeBigUInt64LE(0x100000000n + BigInt(textOff), s + 32); // addr
  buf.writeBigUInt64LE(BigInt(textSize), s + 40); // size
  buf.writeUInt32LE(textOff, s + 48); // offset

  // LC_FUNCTION_STARTS
  const f = o + segCmdSize;
  buf.writeUInt32LE(0x26, f); // LC_FUNCTION_STARTS
  buf.writeUInt32LE(fnStartsCmdSize, f + 4);
  buf.writeUInt32LE(fnStartsOff, f + 8); // dataoff
  buf.writeUInt32LE(uleb.length, f + 12); // datasize

  for (let i = 0; i < textWords.length; i++) {
    buf.writeUInt32LE(textWords[i], textOff + i * 4);
  }
  for (let i = 0; i < uleb.length; i++) {
    buf[fnStartsOff + i] = uleb[i];
  }
  return buf;
}

test('WO1-Q: stratumOf maps all 5 WO1 §4.1 strata accurately', () => {
  assert.equal(stratumOf(0), null);
  assert.equal(stratumOf(1), '1-16');
  assert.equal(stratumOf(16), '1-16');
  assert.equal(stratumOf(17), '17-64');
  assert.equal(stratumOf(64), '17-64');
  assert.equal(stratumOf(65), '65-512');
  assert.equal(stratumOf(512), '65-512');
  assert.equal(stratumOf(513), '513-2048');
  assert.equal(stratumOf(2048), '513-2048');
  assert.equal(stratumOf(2049), '2049-8192');
  assert.equal(stratumOf(8192), '2049-8192');
  assert.equal(stratumOf(8193), null);
});

test('WO1-Q: extractMachoFunctions parses LC_FUNCTION_STARTS ULEB128 table', () => {
  const buf = buildSyntheticMacho64();
  const fns = extractMachoFunctions(buf, 'ios:synthetic');
  assert.equal(fns.length, 2);
  assert.equal(fns[0].wordCount, 1);
  assert.equal(fns[0].stratum, '1-16');
  assert.equal(fns[0].base, '0x100000100');
  assert.equal(fns[1].wordCount, 2);
  assert.equal(fns[1].stratum, '1-16');
  assert.equal(fns[1].base, '0x100000104');
});

test('WO1-Q: buildCorpus is deterministic across repeated runs (golden + codefuse ELF)', () => {
  const a = buildCorpus({ repoRoot: REPO_ROOT, includeLarge: false });
  const b = buildCorpus({ repoRoot: REPO_ROOT, includeLarge: false });
  assert.equal(a.shaManifest.corpusSha256, b.shaManifest.corpusSha256);
  assert.equal(a.shaManifest.sourceCounts.golden, 45);
  assert.ok(a.shaManifest.sourceCounts.codefuse > 0, 'must extract CodeFuse ARM64 ELF STT_FUNC functions');
  const validStrata = new Set(STRATA.map((s) => s.id));
  for (const fn of a.corpus.functions) {
    assert.ok(validStrata.has(fn.stratum), `unexpected stratum ${fn.stratum}`);
    assert.ok(Array.isArray(fn.words_hex));
    assert.equal(fn.words_hex.length, fn.wordCount);
  }
});

test('WO1-Q: committed corpus-v1.sha256.json records 5,000 functions without app bytes', () => {
  const shaPath = path.join(REPO_ROOT, 'tools/decompiler/corpus/corpus-v1.sha256.json');
  assert.ok(fs.existsSync(shaPath), 'corpus-v1.sha256.json must exist');
  const raw = fs.readFileSync(shaPath, 'utf8');
  assert.ok(!raw.includes('words_hex'), 'SHA manifest must not contain app instruction bytes');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.targetCount, 5000);
  assert.equal(manifest.actualCount, 5000);
  assert.match(manifest.corpusSha256, /^[0-9a-f]{64}$/);
  for (const st of STRATA) {
    assert.ok(manifest.strataCounts[st.id] > 0, `stratum ${st.id} must be populated`);
  }
});

test('WO1-Q: classifyClangError and checkClangSyntaxC verify C with stdint.h prelude', () => {
  const ok = checkClangSyntaxC('uint64_t f(uint64_t a1) { return a1 + 1; }\n');
  assert.equal(ok.ok, true);
  assert.equal(ok.errorKind, null);

  const bad = checkClangSyntaxC('uint64_t f(uint64_t a1) { return undeclared_xyz + a1; }\n');
  assert.equal(bad.ok, false);
  assert.equal(bad.errorKind, "use of undeclared identifier '...'");
  assert.equal(
    classifyClangError("<stdin>:2:10: error: use of undeclared identifier 'v42'; did you mean 'v4'?\n"),
    "use of undeclared identifier '...'",
  );
});

test('WO1-Q: measureCorpus aggregates per-stratum rates, undeclared names, empty blocks, and error kinds', async () => {
  const corpus = {
    version: 'v1-test',
    corpusSha256: '0'.repeat(64),
    functions: [
      { idx: 0, stratum: '1-16', name: 'f0', base: '4096', wordCount: 2, words_hex: 'd65f03c0d65f03c0' },
      { idx: 1, stratum: '1-16', name: 'f1', base: '4104', wordCount: 2, words_hex: 'd65f03c0d65f03c0' },
      { idx: 2, stratum: '17-64', name: 'f2', base: '4112', wordCount: 20, words_hex: 'd65f03c0'.repeat(20) },
    ],
  };
  const nativeResults = new Map([
    [0, { idx: 0, status: 0, text: 'uint64_t f0(uint64_t a1) {\n    return a1;\n}\n' }],
    [1, { idx: 1, status: 0, text: 'void f1(uint64_t a1) {\n    if (a1) {}\n    return missing_var;\n}\n' }],
    [2, { idx: 2, status: 2, text: '' }],
  ]);

  const report = await measureCorpus({ corpus, nativeResults, runClang: true, concurrency: 2 });
  assert.equal(report.totalFunctions, 3);
  assert.equal(report.overall.successCount, 2);
  assert.equal(report.overall.clangPassCount, 1);
  assert.equal(report.overall.clangPassRate, 0.5);
  assert.equal(report.overall.emptyBlocks, 1);
  assert.equal(report.overall.undeclaredNames, 1);
  assert.equal(report.byStratum['1-16'].successRate, 1);
  assert.equal(report.byStratum['1-16'].clangPassRate, 0.5);
  assert.equal(report.byStratum['17-64'].successRate, 0);
  assert.ok(report.errorKinds["use of undeclared identifier '...'"] === 1);
});

test('WO1-Q: compareCorpusReports fails closed on every G-RECOMPILE regression axis', () => {
  const base = {
    overall: {
      successRate: 0.525,
      clangPassRate: 0.146667,
      undeclaredNames: 13226,
      emptyBlocks: 16,
    },
  };
  assert.equal(compareCorpusReports(base, base).ok, true);
  assert.equal(compareCorpusReports({
    overall: { successRate: 0.6, clangPassRate: 0.2, undeclaredNames: 12000, emptyBlocks: 10 },
  }, base).ok, true);

  const r1 = compareCorpusReports({ overall: { ...base.overall, successRate: 0.5 } }, base);
  assert.equal(r1.ok, false);
  assert.equal(r1.regressions[0].metric, 'successRate');

  const r2 = compareCorpusReports({ overall: { ...base.overall, clangPassRate: 0.1 } }, base);
  assert.equal(r2.ok, false);
  assert.equal(r2.regressions[0].metric, 'clangPassRate');

  const r3 = compareCorpusReports({ overall: { ...base.overall, undeclaredNames: 13227 } }, base);
  assert.equal(r3.ok, false);
  assert.equal(r3.regressions[0].metric, 'undeclaredNames');

  const r4 = compareCorpusReports({ overall: { ...base.overall, emptyBlocks: 17 } }, base);
  assert.equal(r4.ok, false);
  assert.equal(r4.regressions[0].metric, 'emptyBlocks');
});

test('WO1-Q: G-RECOMPILE workflow checks exact SHA, verifies corpus SHA, and uploads artifact', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/decompiler-quality.yml');
  assert.ok(fs.existsSync(wfPath), 'decompiler-quality.yml must exist');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /Assert exact target SHA/);
  assert.match(wf, /build-corpus\.mjs --verify-sha/);
  assert.match(wf, /measure\.mjs/);
  assert.match(wf, /--compare/);
  assert.match(wf, /actions\/upload-artifact@/);
});
