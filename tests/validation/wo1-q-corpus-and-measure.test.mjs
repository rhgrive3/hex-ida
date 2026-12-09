import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  STRATA,
  buildCorpus,
  extractElfFunctions,
  extractMachoFunctions,
  stratumOf,
} from '../../tools/decompiler/corpus/build-corpus.mjs';
import {
  ABI_MODE_CORPUS_ACCURATE,
  ABI_MODE_LEGACY_AAPCS64,
  CLANG_CORPUS_ARGS,
  analyzeDecompiledC,
  checkClangSyntaxC,
  checkClangSyntaxCAsync,
  classifyClangError,
  compareCorpusReports,
  isEmptyDecompiledOutput,
  measureCorpus,
  parseCliArgs,
  resolveFunctionAbi,
  runNativeCorpus,
  selectQualityClang,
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

function buildSyntheticElf64({ eShentsize = 64, duplicateSameAddr = false } = {}) {
  // Layout:
  // 0..63: ELF64 header
  // 64..79: .text (16 bytes = 4 words)
  // 80..127: .strtab ("", "fn_a", "fn_a_alias", "fn_b")
  // 128..199: .symtab (3 symbols * 24 bytes = 72 bytes)
  // 256..511: 4 section headers * 64 bytes (null, .text, .strtab, .symtab)
  const buf = Buffer.alloc(600);
  // e_ident
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf.writeUInt16LE(183, 18); // EM_AARCH64
  buf.writeBigUInt64LE(256n, 40); // e_shoff
  buf.writeUInt16LE(eShentsize, 58); // e_shentsize
  buf.writeUInt16LE(4, 60); // e_shnum

  // .text instructions at offset 64 (addr 0x1000)
  for (let i = 0; i < 4; i++) {
    buf.writeUInt32LE(0xd65f03c0, 64 + i * 4);
  }

  // .strtab at offset 80
  const strtab = '\0fn_a\0fn_a_alias\0fn_b\0';
  buf.write(strtab, 80, 'utf8');

  // .symtab at offset 128 (entries of 24 bytes)
  const writeSym = (idx, stName, stInfo, stShndx, stValue, stSize) => {
    const o = 128 + idx * 24;
    buf.writeUInt32LE(stName, o);
    buf[o + 4] = stInfo;
    buf.writeUInt16LE(stShndx, o + 6);
    buf.writeBigUInt64LE(stValue, o + 8);
    buf.writeBigUInt64LE(stSize, o + 16);
  };
  writeSym(0, 1, 0x12, 1, 0x1000n, 8n); // fn_a at 0x1000, size 8
  if (duplicateSameAddr) {
    // Same stValue (0x1000) with different size (4): must be deduplicated
    writeSym(1, 6, 0x12, 1, 0x1000n, 4n);
  } else {
    writeSym(1, 17, 0x12, 1, 0x1008n, 8n);
  }
  writeSym(2, 17, 0x12, 1, 0x1008n, 8n); // fn_b at 0x1008

  // Section headers at offset 256
  const writeShdr = (idx, type, flags, addr, offset, size, link, entsize) => {
    const o = 256 + idx * 64;
    buf.writeUInt32LE(type, o + 4);
    buf.writeBigUInt64LE(flags, o + 8);
    buf.writeBigUInt64LE(addr, o + 16);
    buf.writeBigUInt64LE(offset, o + 24);
    buf.writeBigUInt64LE(size, o + 32);
    buf.writeUInt32LE(link, o + 40);
    buf.writeBigUInt64LE(entsize, o + 56);
  };
  writeShdr(0, 0, 0n, 0n, 0n, 0n, 0, 0n); // SHT_NULL
  writeShdr(1, 1, 0x6n, 0x1000n, 64n, 16n, 0, 0n); // .text (SHF_EXECINSTR)
  writeShdr(2, 3, 0n, 0n, 80n, BigInt(strtab.length), 0, 0n); // .strtab
  writeShdr(3, 2, 0n, 0n, 128n, 72n, 2, 24n); // .symtab (SHT_SYMTAB)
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

test('WO1-Q: both clang pass count and pass rate are gated over the same corpus', () => {
  const base = { overall: { total: 5000, successRate: 0.4352, successCount: 2176, clangCheckedCount: 2176,
    clangPassCount: 827, clangPassRate: 0.380055, undeclaredNames: 0, emptyBlocks: 0 } };
  // More functions decompile and pass clang, but the per-success rate drops: regression.
  const grew = { overall: { ...base.overall, successRate: 0.687, successCount: 3435, clangCheckedCount: 3435,
    clangPassCount: 918, clangPassRate: 0.267249 } };
  const grewResult = compareCorpusReports(grew, base);
  assert.equal(grewResult.ok, false);
  assert.ok(grewResult.regressions.some((x) => x.metric === 'clangPassRate'));
  const sameCount = { overall: { ...grew.overall, clangPassCount: 827, clangPassRate: 0.240757 } };
  assert.ok(compareCorpusReports(sameCount, base).regressions.some((x) => x.metric === 'clangPassRate'));
  assert.equal(compareCorpusReports({ overall: { ...base.overall, clangPassCount: 900, clangPassRate: 0.413603 } }, base).ok, true);
  // Fewer functions pass clang: regression, even when the per-success rate rises.
  const fewer = { overall: { ...base.overall, successRate: 0.3, successCount: 1500, clangCheckedCount: 1500,
    clangPassCount: 826, clangPassRate: 0.550667 } };
  const r = compareCorpusReports(fewer, base);
  assert.equal(r.ok, false);
  assert.ok(r.regressions.some((x) => x.metric === 'clangPassCount' && x.delta === -1));
  // Different corpus totals: counts are not comparable, so the legacy rate gate applies.
  const otherTotal = { overall: { ...grew.overall, total: 4999 } };
  assert.ok(compareCorpusReports(otherTotal, base).regressions.some((x) => x.metric === 'clangPassRate'));
});

test('WO1-Q: G-RECOMPILE workflow checks exact SHA, verifies corpus SHA, fails closed on PR missing baseline, and uploads artifact', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/decompiler-quality.yml');
  assert.ok(fs.existsSync(wfPath), 'decompiler-quality.yml must exist');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /Assert exact target SHA/);
  assert.match(wf, /build-corpus\.mjs --verify-sha/);
  assert.match(wf, /measure\.mjs/);
  assert.match(wf, /--compare/);
  assert.match(wf, /actions\/upload-artifact@/);
  assert.match(wf, /"\$EVENT_NAME" = "pull_request"/);
  assert.match(wf, /G-RECOMPILE fail-closed/);
  assert.match(wf, /workflow_dispatch/);

  const prGatePath = path.join(REPO_ROOT, '.github/workflows/pr-fast-gate.yml');
  const prGate = fs.readFileSync(prGatePath, 'utf8');
  assert.match(prGate, /tests\/validation\/wo1-q-corpus-and-measure\.test\.mjs/);
});

test('WO1-Q: empty and bodyless outputs are rejected as empty_output and gated in compareCorpusReports', async () => {
  assert.equal(isEmptyDecompiledOutput(''), true);
  assert.equal(isEmptyDecompiledOutput('   \n\t '), true);
  assert.equal(isEmptyDecompiledOutput('int f(void);'), true);
  assert.equal(isEmptyDecompiledOutput('// comment only\n'), true);
  assert.equal(isEmptyDecompiledOutput('void f(void) { return; }'), false);

  const syncEmpty = checkClangSyntaxC('');
  assert.equal(syncEmpty.ok, false);
  assert.equal(syncEmpty.errorKind, 'empty_output');

  const syncDeclOnly = checkClangSyntaxC('uint64_t f(uint64_t a1);');
  assert.equal(syncDeclOnly.ok, false);
  assert.equal(syncDeclOnly.errorKind, 'empty_output');

  const asyncEmpty = await checkClangSyntaxCAsync('   \n');
  assert.equal(asyncEmpty.ok, false);
  assert.equal(asyncEmpty.errorKind, 'empty_output');

  const asyncDeclOnly = await checkClangSyntaxCAsync('void stub(void);');
  assert.equal(asyncDeclOnly.ok, false);
  assert.equal(asyncDeclOnly.errorKind, 'empty_output');

  const corpus = {
    version: 'v1-empty-test',
    corpusSha256: 'a'.repeat(64),
    functions: [
      { idx: 0, stratum: '1-16', name: 'f0', base: '0x1000', wordCount: 1, words_hex: ['0xd65f03c0'] },
      { idx: 1, stratum: '1-16', name: 'f1', base: '0x1004', wordCount: 1, words_hex: ['0xd65f03c0'] },
    ],
  };
  const nativeResults = new Map([
    [0, { idx: 0, status: 0, text: '' }],
    [1, { idx: 1, status: 0, text: 'void f1(void);' }],
  ]);
  const report = await measureCorpus({ corpus, nativeResults, runClang: true, concurrency: 2 });
  assert.equal(report.overall.emptyOutputCount, 2);
  assert.equal(report.overall.clangPassCount, 0);
  assert.equal(report.overall.clangPassRate, 0);
  assert.equal(report.errorKinds.empty_output, 2);

  const base = {
    corpusSha256: 'b'.repeat(64),
    overall: {
      successRate: 0.8,
      clangPassRate: 0.5,
      undeclaredNames: 10,
      emptyBlocks: 0,
      emptyOutputCount: 0,
      totalBytes: 10000,
    },
  };
  const rEmpty = compareCorpusReports({
    corpusSha256: base.corpusSha256,
    overall: { ...base.overall, emptyOutputCount: 1 },
  }, base);
  assert.equal(rEmpty.ok, false);
  assert.ok(rEmpty.regressions.some((r) => r.metric === 'emptyOutputCount'));

  const rBytes14 = compareCorpusReports({
    corpusSha256: base.corpusSha256,
    overall: { ...base.overall, totalBytes: 8600 },
  }, base);
  assert.equal(rBytes14.ok, true);

  const rBytes15 = compareCorpusReports({
    corpusSha256: base.corpusSha256,
    overall: { ...base.overall, totalBytes: 8500 },
  }, base);
  assert.equal(rBytes15.ok, false);
  assert.ok(rBytes15.regressions.some((r) => r.metric === 'totalBytes'));
});

test('WO1-Q: CLI --compare fails closed when baseline file does not exist', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo1-q-cli-'));
  try {
    const corpusPath = path.join(tmpDir, 'corpus.json');
    const missingBaseline = path.join(tmpDir, 'does-not-exist.json');
    fs.writeFileSync(corpusPath, JSON.stringify({ version: 'v1-cli', functions: [] }), 'utf8');

    const r = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'tools/decompiler/quality/measure.mjs'),
        '--corpus', corpusPath,
        '--compare', missingBaseline,
        '--no-clang',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(r.status, 0, 'CLI must exit non-zero when --compare file is missing');
    assert.match(r.stderr, /fail-closed/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q: measureCorpus computes real SHA-256 from corpus file bytes and compareCorpusReports rejects mismatch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo1-q-sha-'));
  try {
    const corpusPath = path.join(tmpDir, 'corpus.json');
    const payload = `${JSON.stringify({
      version: 'v1-sha-test',
      functions: [
        { idx: 0, stratum: '1-16', name: 'f0', base: '0x1000', wordCount: 1, words_hex: ['0xd65f03c0'] },
      ],
    })}\n`;
    fs.writeFileSync(corpusPath, payload, 'utf8');
    const expectedSha = crypto.createHash('sha256').update(Buffer.from(payload, 'utf8')).digest('hex');

    const nativeResults = new Map([
      [0, { idx: 0, status: 0, text: 'void f0(void) { return; }\n' }],
    ]);
    const report = await measureCorpus({ corpusPath, nativeResults, runClang: false });
    assert.equal(report.corpusSha256, expectedSha);

    const cmpSame = compareCorpusReports(report, { ...report });
    assert.equal(cmpSame.ok, true);

    const cmpMismatch = compareCorpusReports(report, { ...report, corpusSha256: 'f'.repeat(64) });
    assert.equal(cmpMismatch.ok, false);
    assert.ok(cmpMismatch.regressions.some((r) => r.metric === 'corpusSha256'));

    const cmpNullBase = compareCorpusReports(report, { ...report, corpusSha256: null });
    assert.equal(cmpNullBase.ok, false);
    assert.ok(cmpNullBase.regressions.some((r) => r.metric === 'corpusSha256'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q: compareCorpusReports uses paired and per-success rate comparisons to avoid false positives on coverage gain', () => {
  // 1. Paired comparison: function 0 unchanged, new function 1 succeeds with 5 undeclared & 1 empty block
  const basePaired = {
    corpusSha256: 'c'.repeat(64),
    overall: {
      successCount: 1,
      successRate: 0.5,
      clangPassRate: 0.5,
      undeclaredNames: 2,
      emptyBlocks: 0,
      emptyOutputCount: 0,
      totalBytes: 200,
    },
    functionMetrics: {
      0: [2, 0],
    },
  };
  const improvedCoveragePaired = {
    corpusSha256: 'c'.repeat(64),
    overall: {
      successCount: 2,
      successRate: 1.0,
      clangPassRate: 0.5,
      undeclaredNames: 7,
      emptyBlocks: 1,
      emptyOutputCount: 0,
      totalBytes: 400,
    },
    functionMetrics: {
      0: [2, 0],
      1: [5, 1],
    },
  };
  const rPairedOk = compareCorpusReports(improvedCoveragePaired, basePaired);
  assert.equal(rPairedOk.ok, true);
  assert.equal(rPairedOk.qualityMode, 'paired');

  const regressedPaired = {
    ...improvedCoveragePaired,
    functionMetrics: {
      0: [3, 0],
      1: [5, 1],
    },
  };
  const rPairedFail = compareCorpusReports(regressedPaired, basePaired);
  assert.equal(rPairedFail.ok, false);
  assert.ok(rPairedFail.regressions.some((r) => r.metric === 'undeclaredNames' && r.mode === 'paired'));

  // 2. Per-success rate comparison (no functionMetrics): coverage jumps 100 -> 150, undeclared 200 -> 250 (rate 2.0 -> 1.667)
  const baseRate = {
    corpusSha256: 'd'.repeat(64),
    overall: {
      successCount: 100,
      successRate: 0.5,
      clangPassRate: 0.2,
      undeclaredNames: 200,
      emptyBlocks: 10,
      emptyOutputCount: 0,
      totalBytes: 10000,
    },
  };
  const improvedCoverageRate = {
    corpusSha256: 'd'.repeat(64),
    overall: {
      successCount: 150,
      successRate: 0.75,
      clangPassRate: 0.2,
      undeclaredNames: 250,
      emptyBlocks: 15,
      emptyOutputCount: 0,
      totalBytes: 15000,
    },
  };
  const rRateOk = compareCorpusReports(improvedCoverageRate, baseRate);
  assert.equal(rRateOk.ok, true);
  assert.equal(rRateOk.qualityMode, 'rate');

  const regressedRate = {
    corpusSha256: 'd'.repeat(64),
    overall: {
      ...improvedCoverageRate.overall,
      undeclaredNames: 301, // 301/150 > 200/100
    },
  };
  const rRateFail = compareCorpusReports(regressedRate, baseRate);
  assert.equal(rRateFail.ok, false);
  assert.ok(rRateFail.regressions.some((r) => r.metric === 'undeclaredNames' && r.mode === 'rate'));
});

test('WO1-Q: compareCorpusReports guards against severe per-stratum regression', () => {
  const base = {
    corpusSha256: 'e'.repeat(64),
    overall: {
      successCount: 100,
      successRate: 0.8,
      clangPassRate: 0.5,
      undeclaredNames: 10,
      emptyBlocks: 0,
      emptyOutputCount: 0,
      totalBytes: 10000,
    },
    byStratum: {
      '1-16': { total: 80, successRate: 0.85, clangPassRate: 0.6 },
      '2049-8192': { total: 20, successRate: 0.6, clangPassRate: 0.3 },
    },
  };
  const stratumDrop = {
    ...base,
    byStratum: {
      '1-16': { total: 80, successRate: 0.9, clangPassRate: 0.65 },
      '2049-8192': { total: 20, successRate: 0.5, clangPassRate: 0.3 },
    },
  };
  const rDrop = compareCorpusReports(stratumDrop, base);
  assert.equal(rDrop.ok, false);
  assert.ok(rDrop.regressions.some((r) => r.metric === 'byStratum.2049-8192.successRate'));

  const stratumMissing = {
    ...base,
    byStratum: {
      '1-16': { total: 80, successRate: 0.9, clangPassRate: 0.65 },
    },
  };
  const rMissing = compareCorpusReports(stratumMissing, base);
  assert.equal(rMissing.ok, false);
  assert.ok(rMissing.regressions.some((r) => r.metric === 'byStratum.2049-8192'));
});

test('WO1-Q: runNativeCorpus executes in chunks and reports failing chunk range on crash or timeout', () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-wo1-q-runner-'));
  try {
    const corpus = {
      functions: [0, 1, 2, 3, 4].map((idx) => ({
        idx,
        base: `0x${(0x1000 + idx * 4).toString(16)}`,
        name: `fn_${idx}`,
        words_hex: ['0xd65f03c0'],
      })),
    };

    const okRunner = path.join(tmpDir, 'ok-runner.sh');
    fs.writeFileSync(
      okRunner,
      `#!/bin/sh\nwhile IFS='\t' read -r idx base name hex; do\n  [ -z "$idx" ] && continue\n  printf '{"idx":%s,"status":0,"tier":1,"text":"void %s(void) { return; }"}\\n' "$idx" "$name"\ndone\n`,
      { mode: 0o755 },
    );
    const okMap = runNativeCorpus({ corpus, nativeBin: okRunner, chunkSize: 2, chunkTimeoutMs: 5000 });
    assert.equal(okMap.size, 5);
    assert.equal(okMap.get(4).status, 0);

    const crashRunner = path.join(tmpDir, 'crash-runner.sh');
    fs.writeFileSync(
      crashRunner,
      `#!/bin/sh\nwhile IFS='\t' read -r idx base name hex; do\n  if [ "$idx" = "3" ]; then exit 139; fi\n  printf '{"idx":%s,"status":0,"tier":1,"text":"void f(void){}"}\\n' "$idx"\ndone\n`,
      { mode: 0o755 },
    );
    assert.throws(
      () => runNativeCorpus({ corpus, nativeBin: crashRunner, chunkSize: 2, chunkTimeoutMs: 5000 }),
      /chunk 1 \(items 2\.\.3, idx 2\.\.3\)/,
    );

    const hangRunner = path.join(tmpDir, 'hang-runner.sh');
    fs.writeFileSync(hangRunner, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    assert.throws(
      () => runNativeCorpus({ corpus, nativeBin: hangRunner, chunkSize: 2, chunkTimeoutMs: 100 }),
      /chunk 0 \(items 0\.\.1, idx 0\.\.1\): timed out/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q: checkClangSyntaxCAsync handles timeout, signal termination, and stdin EPIPE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-wo1-q-clang-'));
  try {
    const hangBin = path.join(tmpDir, 'hang-clang.sh');
    fs.writeFileSync(hangBin, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    await assert.rejects(
      () => checkClangSyntaxCAsync('void f(void) { return; }\n', { clangBin: hangBin, timeoutMs: 100 }),
      /timed out/,
    );

    const sigBin = path.join(tmpDir, 'sig-clang.sh');
    fs.writeFileSync(sigBin, '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
    await assert.rejects(
      () => checkClangSyntaxCAsync('void f(void) { return; }\n', { clangBin: sigBin, timeoutMs: 5000 }),
      /signal SIGKILL/,
    );

    const epipeBin = path.join(tmpDir, 'epipe-clang.sh');
    fs.writeFileSync(epipeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const bigBody = `void f(void) {\n${'  int x = 0;\n'.repeat(20000)}}\n`;
    const res = await checkClangSyntaxCAsync(bigBody, { clangBin: epipeBin, timeoutMs: 5000 });
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q: build-corpus enforces Fat Mach-O and ELF64 bounds and deduplicates same stValue', () => {
  // Fat Mach-O with out-of-bounds nfat
  const badFatNfat = Buffer.alloc(40);
  badFatNfat.writeUInt32BE(0xcafebabe, 0);
  badFatNfat.writeUInt32BE(100, 4); // 8 + 100*20 > 40
  assert.deepEqual(extractMachoFunctions(badFatNfat, 'ios:bad-nfat'), []);

  // Fat Mach-O with out-of-bounds sliceOff + sliceSize
  const badFatSlice = Buffer.alloc(64);
  badFatSlice.writeUInt32BE(0xcafebabe, 0);
  badFatSlice.writeUInt32BE(1, 4);
  badFatSlice.writeUInt32BE(0x0100000c, 8); // CPU_TYPE_ARM64
  badFatSlice.writeUInt32BE(32, 16); // sliceOff
  badFatSlice.writeUInt32BE(128, 20); // sliceOff + sliceSize = 160 > 64
  assert.deepEqual(extractMachoFunctions(badFatSlice, 'ios:bad-slice'), []);

  // ELF64 with eShentsize < 64
  const badElfSh = buildSyntheticElf64({ eShentsize: 32 });
  assert.deepEqual(extractElfFunctions(badElfSh, 'elf:bad-shentsize'), []);

  // ELF64 deduplicating same stValue across different sizes
  const dupElf = buildSyntheticElf64({ eShentsize: 64, duplicateSameAddr: true });
  const fns = extractElfFunctions(dupElf, 'elf:dup-addr');
  assert.equal(fns.length, 2, 'duplicate symbols sharing stValue must be deduplicated');
  assert.deepEqual(fns.map((f) => f.base), ['0x1000', '0x1008']);
});

test('WO1-Q: file-scope object declarations count as declared names', () => {
  const declaredSrc = [
    '#include <stdint.h>',
    'extern unsigned char unk_1000[];',
    'extern const uint8_t unk_2000;',
    'void f(uint64_t a1)',
    '{',
    '    *(uint64_t*)((uint8_t*)unk_1000 + 8) = a1 + unk_2000;',
    '}',
  ].join('\n');
  assert.equal(analyzeDecompiledC(declaredSrc).undeclaredCount, 0);
  // A prototype or a reference without any declaration is still undeclared.
  const undeclaredSrc = [
    'int unk_1000(void);',
    'void f(uint64_t a1)',
    '{',
    '    *(uint64_t*)((uint8_t*)unk_1000 + 8) = a1 + unk_2000;',
    '}',
  ].join('\n');
  assert.deepEqual(analyzeDecompiledC(undeclaredSrc).undeclaredNames.sort(), ['unk_1000', 'unk_2000']);
});

test('WO1-Q: new metric extraction cannot compare against an older baseline', async () => {
  const corpus = { version: 'v1-test', corpusSha256: 'a'.repeat(64),
    functions: [{ idx: 0, stratum: 'tiny' }] };
  const nativeResults = new Map([[0, { idx: 0, status: 0, text: 'int f(void) { return 1; }' }]]);
  const current = await measureCorpus({ corpus, nativeResults, runClang: false });
  assert.equal(current.measurementVersion, 7);
  assert.equal(compareCorpusReports(current, { ...current }).ok, true);
  for (const old of [undefined, 1, 2, 3, 4, 5, 6]) {
    const cmp = compareCorpusReports(current, { ...current, measurementVersion: old });
    assert.equal(cmp.ok, false);
    assert.ok(cmp.regressions.some(r => r.metric === 'measurementVersion'));
  }
});

test('WO1-Q: analyzeDecompiledC handles __attribute__((vector_size(...))) typedefs, anonymous unions, and HEX_A64_NEON_* helpers', () => {
  const neonSrc = [
    '#include <stdint.h>',
    '#ifndef HEX_A64_VEC64_TYPEDEF',
    '#define HEX_A64_VEC64_TYPEDEF',
    'typedef unsigned char hex_vec64_t __attribute__((vector_size(8)));',
    '#endif',
    '#ifndef HEX_A64_VEC128_TYPEDEF',
    '#define HEX_A64_VEC128_TYPEDEF',
    'typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));',
    '#endif',
    '#ifndef HEX_A64_FP_MINMAX',
    '#define HEX_A64_FP_MINMAX',
    'static inline float __hex_a64_fmaxf(float a, float b) { return a > b ? a : b; }',
    '#endif',
    '#ifndef HEX_A64_NEON_ARITH',
    '#define HEX_A64_NEON_ARITH',
    'static inline unsigned __int128 __hex_a64_neon_bin(unsigned op, unsigned esize, unsigned w, unsigned __int128 a, unsigned __int128 b) {',
    '    unsigned __int128 out = 0;',
    '    return out + a + b + op + esize + w;',
    '}',
    '#endif',
    '#ifndef HEX_A64_NEON_FP_HELPERS',
    '#define HEX_A64_NEON_FP_HELPERS',
    'static inline unsigned __int128 __hex_neon_fp_bin(unsigned op, unsigned __int128 a, unsigned __int128 b) {',
    '    return a + b + op;',
    '}',
    '#endif',
    '#ifndef HEX_A64_NEON_STRUCT_HELPERS',
    '#define HEX_A64_NEON_STRUCT_HELPERS',
    'static inline void __hex_neon_st_struct_reg(void* p, unsigned __int128 v, unsigned k, unsigned r, unsigned esize, unsigned lanes) {',
    '    (void)p; (void)v; (void)k; (void)r; (void)esize; (void)lanes;',
    '}',
    '#endif',
    'hex_vec128_t sub_1000(hex_vec128_t fa1_q, hex_vec64_t fa2_d, uint64_t in_x30)',
    '{',
    '    unsigned __int128 v1 = ((union { hex_vec128_t from; unsigned __int128 to; }){ .from = fa1_q }).to;',
    '    hex_vec128_t v2 = ((union { unsigned __int128 from; hex_vec128_t to; }){ .from = v1 + in_x30 }).to;',
    '    (void)fa2_d;',
    '    return v2;',
    '}',
  ].join('\n');

  const m = analyzeDecompiledC(neonSrc);
  assert.equal(m.undeclaredCount, 0, `unexpected undeclared names: ${JSON.stringify(m.undeclaredNames)}`);
  assert.deepEqual(m.undeclaredNames, []);

  // Genuine undeclared identifiers inside the target function must still be detected.
  const neonWithBug = neonSrc.replace('return v2;', 'return v2 + truly_missing_var;');
  const mBug = analyzeDecompiledC(neonWithBug);
  assert.deepEqual(mBug.undeclaredNames, ['truly_missing_var']);
});

test('WO1-Q: resolveFunctionAbi and runNativeCorpus support legacy-aapcs64 (4-col) and corpus-accurate (5-col)', () => {
  const iosFn = { idx: 0, source: 'ios:YWP', name: 'sub_1000', base: '0x1000', words_hex: ['0xd65f03c0'] };
  const elfFn = { idx: 1, source: 'codefuse:abc', name: 'elf_fn', base: '0x1004', words_hex: ['0xd65f03c0'] };
  const goldenDefaultFn = { idx: 2, source: 'golden', name: 'g_default', base: '0x1008', words_hex: ['0xd65f03c0'] };
  const goldenDarwinFn = { idx: 3, source: 'golden', abi: 'darwin', name: 'g_darwin', base: '0x100c', words_hex: ['0xd65f03c0'] };
  const goldenSwiftFn = { idx: 4, source: 'golden', abi: 'darwin_swift', name: 'g_swift', base: '0x1010', words_hex: ['0xd65f03c0'] };

  // legacy-aapcs64: every function maps to aapcs64
  for (const fn of [iosFn, elfFn, goldenDefaultFn, goldenDarwinFn, goldenSwiftFn]) {
    assert.equal(resolveFunctionAbi(fn, ABI_MODE_LEGACY_AAPCS64), 'aapcs64');
  }

  // corpus-accurate: source & entry attribute mapping
  assert.equal(resolveFunctionAbi(iosFn, ABI_MODE_CORPUS_ACCURATE), 'darwin');
  assert.equal(resolveFunctionAbi(elfFn, ABI_MODE_CORPUS_ACCURATE), 'aapcs64');
  assert.equal(resolveFunctionAbi(goldenDefaultFn, ABI_MODE_CORPUS_ACCURATE), 'aapcs64');
  assert.equal(resolveFunctionAbi(goldenDarwinFn, ABI_MODE_CORPUS_ACCURATE), 'darwin');
  assert.equal(resolveFunctionAbi(goldenSwiftFn, ABI_MODE_CORPUS_ACCURATE), 'darwin_swift');
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures/decomp-golden/manifest.json'), 'utf8'));
  const swiftFixture = (manifest.functions || manifest.entries).find(
    fn => fn.id === 'p12_ir_pipeline_04_swift_abi_x20_x22',
  );
  assert.ok(swiftFixture && (swiftFixture.emit_flags & 16) !== 0);
  const frozenSwift = { source: 'golden', id: 'golden:' + swiftFixture.id };
  assert.equal(resolveFunctionAbi(frozenSwift, ABI_MODE_CORPUS_ACCURATE), 'darwin_swift');
  assert.equal(resolveFunctionAbi(frozenSwift, ABI_MODE_LEGACY_AAPCS64), 'aapcs64');
  assert.equal(resolveFunctionAbi({ ...frozenSwift, abi: 'darwin' }, ABI_MODE_CORPUS_ACCURATE), 'darwin');
  for (const [abi, expected] of [[0, 'aapcs64'], [1, 'darwin'], [2, 'darwin_swift'], ['0', 'aapcs64'], ['1', 'darwin'], ['2', 'darwin_swift']]) {
    assert.equal(resolveFunctionAbi({ source: 'golden', abi }, ABI_MODE_CORPUS_ACCURATE), expected);
    assert.equal(resolveFunctionAbi({ source: 'golden', abi }, ABI_MODE_LEGACY_AAPCS64), 'aapcs64');
  }
  assert.equal(resolveFunctionAbi({ source: 'ios:YWP', abi: 0 }, ABI_MODE_CORPUS_ACCURATE), 'aapcs64');
  for (const abi of [null, false, {}, [], '', ' ', 3, -1, 1.5, NaN]) {
    assert.throws(() => resolveFunctionAbi({ source: 'ios:YWP', abi }, ABI_MODE_CORPUS_ACCURATE), /Invalid ABI value/);
  }

  assert.throws(() => resolveFunctionAbi(iosFn, 'invalid-mode'), /Invalid --abi-mode/);
  assert.throws(() => resolveFunctionAbi({ source: 'golden', abi: 'x86_64' }, ABI_MODE_CORPUS_ACCURATE), /Invalid ABI value/);

  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-wo1-q-abi-'));
  try {
    const corpus = { functions: [iosFn, elfFn, goldenDefaultFn, goldenDarwinFn, goldenSwiftFn] };
    const inspectRunner = path.join(tmpDir, 'inspect-runner.sh');
    fs.writeFileSync(
      inspectRunner,
      `#!/bin/sh\nwhile IFS='\t' read -r idx base name hex abi; do\n  [ -z "$idx" ] && continue\n  printf '{"idx":%s,"status":0,"tier":1,"abi":"%s","text":"void %s(void) { return; }"}\n' "$idx" "$abi" "$name"\ndone\n`,
      { mode: 0o755 },
    );

    // legacy-aapcs64 omits 5th column for wire-compatibility with older runners
    const legacyMap = runNativeCorpus({ corpus, nativeBin: inspectRunner, abiMode: ABI_MODE_LEGACY_AAPCS64 });
    assert.equal(legacyMap.get(0).abi, '');
    assert.equal(legacyMap.get(3).abi, '');

    // corpus-accurate emits 5th column with per-function ABI
    const accurateMap = runNativeCorpus({ corpus, nativeBin: inspectRunner, abiMode: ABI_MODE_CORPUS_ACCURATE });
    assert.equal(accurateMap.get(0).abi, 'darwin');
    assert.equal(accurateMap.get(1).abi, 'aapcs64');
    assert.equal(accurateMap.get(2).abi, 'aapcs64');
    assert.equal(accurateMap.get(3).abi, 'darwin');
    assert.equal(accurateMap.get(4).abi, 'darwin_swift');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q: compareCorpusReports preserves legacy baseline compatibility and fails closed on abiMode mismatch', async () => {
  const corpus = {
    version: 'v1-abi-test',
    corpusSha256: 'e'.repeat(64),
    functions: [
      { idx: 0, source: 'ios:YWP', stratum: '1-16' },
      { idx: 1, source: 'codefuse:abc', stratum: '1-16' },
    ],
  };
  const nativeResults = new Map([
    [0, { idx: 0, status: 0, text: 'int f0(void) { return 0; }' }],
    [1, { idx: 1, status: 0, text: 'int f1(void) { return 1; }' }],
  ]);

  const legacyReport = await measureCorpus({ corpus, nativeResults, runClang: false, abiMode: ABI_MODE_LEGACY_AAPCS64 });
  await assert.rejects(measureCorpus({ corpus, nativeResults, runClang: false, abiMode: ABI_MODE_CORPUS_ACCURATE }), /ABI protocol mismatch/);
  const accurateResults = new Map([
    [0, { ...nativeResults.get(0), abi: 'darwin' }],
    [1, { ...nativeResults.get(1), abi: 'aapcs64' }],
  ]);
  const accurateReport = await measureCorpus({ corpus, nativeResults: accurateResults, runClang: false, abiMode: ABI_MODE_CORPUS_ACCURATE });
  const wrongResults = new Map(accurateResults);
  wrongResults.set(0, { ...accurateResults.get(0), abi: 'aapcs64' });
  await assert.rejects(measureCorpus({ corpus, nativeResults: wrongResults, runClang: false, abiMode: ABI_MODE_CORPUS_ACCURATE }), /ABI protocol mismatch/);
  // PR #10016 review thread 4838360729: corpus-accurate results passed in
  // legacy mode (abiMode omitted) carry a Darwin echo and are rejected; an
  // explicit aapcs64 echo or a missing/empty one from older runners is kept.
  await assert.rejects(measureCorpus({ corpus, nativeResults: accurateResults, runClang: false }), /ABI protocol mismatch.*legacy-aapcs64 mode got abi 'darwin'/);
  const swiftEcho = new Map(nativeResults);
  swiftEcho.set(1, { ...nativeResults.get(1), abi: 'darwin_swift' });
  await assert.rejects(measureCorpus({ corpus, nativeResults: swiftEcho, runClang: false, abiMode: ABI_MODE_LEGACY_AAPCS64 }), /ABI protocol mismatch/);
  const legacyEchoes = new Map([
    [0, { ...nativeResults.get(0), abi: 'aapcs64' }],
    [1, { ...nativeResults.get(1), abi: '' }],
  ]);
  const legacyEchoReport = await measureCorpus({ corpus, nativeResults: legacyEchoes, runClang: false });
  assert.deepEqual(legacyEchoReport.abiCounts, { aapcs64: 2 });

  assert.equal(legacyReport.abiMode, ABI_MODE_LEGACY_AAPCS64);
  assert.deepEqual(legacyReport.abiCounts, { aapcs64: 2 });
  assert.equal(accurateReport.abiMode, ABI_MODE_CORPUS_ACCURATE);
  assert.deepEqual(accurateReport.abiCounts, { darwin: 1, aapcs64: 1 });

  // Older CI baseline without abiMode field is treated as legacy-aapcs64.
  const oldCiBaseline = { ...legacyReport };
  delete oldCiBaseline.abiMode;
  assert.equal(compareCorpusReports(legacyReport, oldCiBaseline).ok, true);

  // Comparing corpus-accurate against legacy or old CI baseline must fail closed.
  const cmpCross1 = compareCorpusReports(accurateReport, oldCiBaseline);
  assert.equal(cmpCross1.ok, false);
  assert.ok(cmpCross1.regressions.some((r) => r.metric === 'abiMode'));

  const cmpCross2 = compareCorpusReports(accurateReport, legacyReport);
  assert.equal(cmpCross2.ok, false);
  assert.ok(cmpCross2.regressions.some((r) => r.metric === 'abiMode'));

  // Comparing corpus-accurate against corpus-accurate succeeds.
  assert.equal(compareCorpusReports(accurateReport, { ...accurateReport }).ok, true);
  const olderAccurate = { ...accurateReport };
  delete olderAccurate.abiPlanSha256;
  for (const prior of [olderAccurate, { ...accurateReport, abiPlanSha256: '0'.repeat(64) }]) {
    const cmp = compareCorpusReports(accurateReport, prior);
    assert.equal(cmp.ok, false);
    assert.ok(cmp.regressions.some(r => r.metric === 'abiPlanSha256'));
  }
});

test('WO1-Q: explicit syntax compiler must pass the Clang probe', () => {
  assert.throws(
    () => selectQualityClang({}, process.execPath),
    /requires a Clang syntax oracle/,
  );
  const selected = process.env.CLANG || 'clang';
  assert.equal(selectQualityClang({ HEX_QUALITY_CLANG: process.execPath }, selected), selected);
  const cli = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'tools/decompiler/quality/measure.mjs'),
    '--corpus', path.join(REPO_ROOT, 'tests/fixtures/nonexistent.json'),
    '--clang-bin', process.execPath,
  ], { encoding: 'utf8' });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /requires a Clang syntax oracle/);
});

test('WO1-Q: parseCliArgs supports --clang binary selection and --abi-mode validation', () => {
  const bareClang = parseCliArgs(['--clang']);
  assert.equal(bareClang.runClang, true);
  assert.equal(bareClang.clangBin, 'clang');
  assert.equal(bareClang.abiMode, ABI_MODE_LEGACY_AAPCS64);

  const bareClangBeforeFlag = parseCliArgs(['--clang', '--corpus', 'c.json']);
  assert.equal(bareClangBeforeFlag.runClang, true);
  assert.equal(bareClangBeforeFlag.clangBin, 'clang');
  assert.ok(bareClangBeforeFlag.corpusPath.endsWith('c.json'));

  const spaceForm = parseCliArgs(['--clang', 'clang-16', '--abi-mode', 'corpus-accurate']);
  assert.equal(spaceForm.runClang, true);
  assert.equal(spaceForm.clangBin, 'clang-16');
  assert.equal(spaceForm.abiMode, ABI_MODE_CORPUS_ACCURATE);

  const eqForm = parseCliArgs(['--clang=clang-16', '--abi-mode=legacy-aapcs64']);
  assert.equal(eqForm.runClang, true);
  assert.equal(eqForm.clangBin, 'clang-16');
  assert.equal(eqForm.abiMode, ABI_MODE_LEGACY_AAPCS64);

  assert.throws(() => parseCliArgs(['--abi-mode', 'bogus']), /Invalid --abi-mode/);
});

test('WO1-Q: the v7 Clang contract rejects a missing non-void return suppressed by v6', () => {
  const clangBin = process.env.CLANG || 'clang';
  const code = 'int f(void) { }\n';
  const legacy = spawnSync(clangBin, ['-w', ...CLANG_CORPUS_ARGS], {
    input: code, encoding: 'utf8',
  });
  assert.ifError(legacy.error);
  assert.equal(legacy.status, 0, legacy.stderr);
  const strict = checkClangSyntaxC(code, { clangBin });
  assert.equal(strict.ok, false);
  assert.match(strict.errorKind, /return-type/);
});

test('WO1-Q: checkClangSyntaxC enforces integer-to-pointer conversion policy', () => {
  const clangBin = process.env.CLANG || 'clang';
  const invalid = 'extern int source(int); void *f(void) { return source(16); }\n';
  const valid = 'extern void *source(int); void *f(void) { return source(16); }\n';
  const invalidAssign = 'extern int source(int); void f(void **out) { *out = source(16); }\n';
  for (const code of [invalid, invalidAssign]) {
    const result = checkClangSyntaxC(code, { clangBin });
    assert.equal(result.ok, false);
    assert.match(result.errorKind, /-Wint-conversion/);
  }
  assert.deepEqual(checkClangSyntaxC(valid, { clangBin }), { ok: true, errorKind: null });
  // Suppressing unrelated diagnostics must not admit a valueless non-void return.
  assert.equal(checkClangSyntaxC('int f(void) { return; }\n', { clangBin }).ok, false);
  assert.equal(checkClangSyntaxC('int f(void) { return 1; }\n', { clangBin }).ok, true);
  assert.equal(checkClangSyntaxC('void f(void) { return; }\n', { clangBin }).ok, true);
});

test('WO1-Q (R6-2): runNativeCorpus fails closed when runner omits or mismatches abi under corpus-accurate', () => {
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-wo1-q-abi-fc-'));
  try {
    const corpus = {
      functions: [
        { idx: 0, source: 'ios:YWP', name: 'sub_1000', base: '0x1000', words_hex: ['0xd65f03c0'] },
      ],
    };

    // Simulate legacy 4-column main runner that emits JSONL without "abi" field.
    const legacyJsonRunner = path.join(tmpDir, 'legacy-json-runner.sh');
    fs.writeFileSync(
      legacyJsonRunner,
      `#!/bin/sh\nwhile IFS='\t' read -r idx base name hex rest; do\n  [ -z "$idx" ] && continue\n  printf '{"idx":%s,"status":0,"tier":13,"text":"void f(void) { return; }"}\n' "$idx"\ndone\n`,
      { mode: 0o755 },
    );
    // legacy-aapcs64 still succeeds with legacy 4-column runner
    assert.equal(runNativeCorpus({ corpus, nativeBin: legacyJsonRunner, abiMode: ABI_MODE_LEGACY_AAPCS64 }).size, 1);
    // corpus-accurate MUST fail closed when "abi" is absent
    assert.throws(
      () => runNativeCorpus({ corpus, nativeBin: legacyJsonRunner, abiMode: ABI_MODE_CORPUS_ACCURATE }),
      /ABI protocol mismatch.*expected abi 'darwin'.*got '\(missing\)'/,
    );

    // Mismatched ABI echo must also fail closed
    const wrongAbiRunner = path.join(tmpDir, 'wrong-abi-runner.sh');
    fs.writeFileSync(
      wrongAbiRunner,
      `#!/bin/sh\nwhile IFS='\t' read -r idx base name hex abi; do\n  [ -z "$idx" ] && continue\n  printf '{"idx":%s,"status":0,"tier":13,"abi":"aapcs64","text":"void f(void) { return; }"}\n' "$idx"\ndone\n`,
      { mode: 0o755 },
    );
    assert.throws(
      () => runNativeCorpus({ corpus, nativeBin: wrongAbiRunner, abiMode: ABI_MODE_CORPUS_ACCURATE }),
      /ABI protocol mismatch.*expected abi 'darwin'.*got 'aapcs64'/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WO1-Q (R6-3): metricTokens uses explicit allowlist and fails closed on unclosed #ifndef', () => {
  // Unclosed allowlisted guard must throw rather than swallowing the function body as undeclaredCount=0.
  const unclosedSrc = [
    '#ifndef HEX_A64_NEON_ARITH',
    '#define HEX_A64_NEON_ARITH',
    'static inline int helper(void) { return 0; }',
    'int target_fn(void) { return genuinely_undeclared; }',
  ].join('\n');
  assert.throws(() => analyzeDecompiledC(unclosedSrc), /Unclosed generated helper guard/);

  // Non-allowlisted HEX_A64_NEON_* guard must NOT be blindly stripped.
  const unknownGuardSrc = [
    '#ifndef HEX_A64_NEON_UNLISTED_FUTURE_GUARD',
    '#define HEX_A64_NEON_UNLISTED_FUTURE_GUARD',
    'int target_fn(void) { return genuinely_undeclared; }',
    '#endif',
  ].join('\n');
  assert.deepEqual(analyzeDecompiledC(unknownGuardSrc).undeclaredNames, ['genuinely_undeclared']);
});

test('WO1-Q (R6-4a): extractTypedefName does not misregister struct/union/enum tags or solo typedefs', () => {
  const brokenTagSrc = [
    'typedef struct BrokenTag __attribute__((packed));',
    'int f(void) { return BrokenTag; }',
  ].join('\n');
  assert.deepEqual(analyzeDecompiledC(brokenTagSrc).undeclaredNames, ['BrokenTag']);

  const brokenUnionTagSrc = [
    'typedef union BrokenUnion __attribute__((aligned(16)));',
    'int f(void) { return BrokenUnion; }',
  ].join('\n');
  assert.deepEqual(analyzeDecompiledC(brokenUnionTagSrc).undeclaredNames, ['BrokenUnion']);

  const brokenSoloSrc = [
    'typedef BrokenSolo __attribute__((packed));',
    'int f(void) { return BrokenSolo; }',
  ].join('\n');
  assert.deepEqual(analyzeDecompiledC(brokenSoloSrc).undeclaredNames, ['BrokenSolo']);
});

test('WO1-Q (R6-4b): parseCliArgs fails closed on missing or empty flag values', () => {
  for (const badArgv of [
    ['--abi-mode'],
    ['--abi-mode', '--no-clang'],
    ['--abi-mode='],
    ['--clang='],
    ['--clang-bin'],
    ['--clang-bin', '--no-clang'],
    ['--clang-bin='],
  ]) {
    assert.throws(
      () => parseCliArgs(badArgv),
      /Missing or invalid value/,
      `expected parseCliArgs(${JSON.stringify(badArgv)}) to throw`,
    );
  }
});

test('WO1-Q (BeM39): parseCliArgs marks explicit --clang / --clang-bin clang distinctly from default', () => {
  const def = parseCliArgs([]);
  assert.equal(def.clangBin, 'clang');
  assert.equal(def.clangBinExplicit, false);

  const bareFlag = parseCliArgs(['--clang']);
  assert.equal(bareFlag.clangBin, 'clang');
  assert.equal(bareFlag.clangBinExplicit, false);

  const explicitEq = parseCliArgs(['--clang=clang']);
  assert.equal(explicitEq.clangBin, 'clang');
  assert.equal(explicitEq.clangBinExplicit, true);

  const explicitBin = parseCliArgs(['--clang-bin', 'clang']);
  assert.equal(explicitBin.clangBin, 'clang');
  assert.equal(explicitBin.clangBinExplicit, true);
});
