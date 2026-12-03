#!/usr/bin/env node
/**
 * WO-1 Stage Q: Decompiler C Output Quality Measurement (§4.2).
 *
 * Supports two modes:
 *  1. Golden manifest mode (default CLI / `measureGoldenManifest`):
 *     Measures `tests/fixtures/decomp-golden/manifest.json` using a lightweight C lexer.
 *  2. Corpus mode (`--corpus <corpus.json>` / `measureCorpus`):
 *     Runs the native C++20 decompiler runner (`native-decompile-runner.cpp`) over
 *     every function in the corpus, prepends `"#include <stdint.h>\n"` to `status === 0`
 *     outputs, runs `clang -fsyntax-only -x c -std=gnu11 -w -Wno-implicit-function-declaration`,
 *     and reports per-stratum & overall:
 *       - success rate (`status === 0`)
 *       - clang syntax pass rate
 *       - undeclared name count
 *       - empty block count
 *       - clang error kind counts
 *     Supports `--compare <baseline.json>` for G-RECOMPILE regression gating.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const CLANG_CORPUS_PRELUDE = '#include <stdint.h>\n';
export const CLANG_CORPUS_ARGS = [
  '-fsyntax-only',
  '-x', 'c',
  '-std=gnu11',
  '-w',
  '-Wno-implicit-function-declaration',
  '-',
];

const C_TYPE_KEYWORDS = new Set([
  'char', 'const', 'double', 'enum', 'float', 'int', 'long', 'restrict', 'short',
  'signed', 'static', 'struct', 'union', 'unsigned', 'void', 'volatile', '_Bool', 'bool',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'intptr_t', 'uintptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', '__int128', '__uint128_t',
  '__int64', '__int32', '__int16', '__int8', 'uint', 'uchar', 'ushort', 'ulong',
  'id', 'SEL', 'Class', 'IMP', 'BOOL', 'NSInteger', 'NSUInteger', 'CGFloat',
]);

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', '_Bool',
  'bool', 'true', 'false', 'NULL', 'nullptr',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'intptr_t', 'uintptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', '__int128', '__uint128_t',
  '__int64', '__int32', '__int16', '__int8', 'uint', 'uchar', 'ushort', 'ulong',
  'id', 'SEL', 'Class', 'IMP', 'BOOL', 'NSInteger', 'NSUInteger', 'CGFloat',
]);

export function lexC(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    if (ch <= ' ') { i++; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === '\\') i += 2;
        else i++;
      }
      i++;
      tokens.push({ kind: 'lit', text: q });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-zA-Z_.]/.test(source[i])) i++;
      tokens.push({ kind: 'num', text: source.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ kind: 'ident', text: source.slice(start, i) });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '->' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '<<' || two === '>>' || two === '++' || two === '--') {
      tokens.push({ kind: 'punct', text: two });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch });
    i++;
  }
  return tokens;
}

export function analyzeDecompiledC(text, { runClang = false } = {}) {
  const src = String(text || '');
  const tokens = lexC(src);
  const declared = new Set();
  let gotoCount = 0;
  let emptyBlocks = 0;
  let castCount = 0;

  // Locate opening `{` of function body and collect parameter names before it.
  let bodyStart = -1;
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'punct' && t.text === '(') parenDepth++;
    else if (t.kind === 'punct' && t.text === ')') parenDepth--;
    else if (t.kind === 'punct' && t.text === '{' && parenDepth === 0) {
      bodyStart = i;
      break;
    }
    if (parenDepth === 1 && t.kind === 'ident' && !C_KEYWORDS.has(t.text)) {
      const next = tokens[i + 1];
      if (next && next.kind === 'punct' && (next.text === ',' || next.text === ')' || next.text === '[')) {
        declared.add(t.text);
      }
    }
  }

  // First pass over body: collect local declarations and labels.
  if (bodyStart >= 0) {
    for (let i = bodyStart + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind === 'punct' && t.text === '{' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.text === '}') {
        emptyBlocks++;
      }
      if (t.kind === 'ident' && t.text === 'goto') gotoCount++;
      // Detect C cast: `( type *? )`
      if (t.kind === 'punct' && t.text === '(' && tokens[i + 1]?.kind === 'ident' && C_KEYWORDS.has(tokens[i + 1].text)) {
        let j = i + 2;
        while (j < tokens.length && tokens[j].kind === 'punct' && tokens[j].text === '*') j++;
        if (tokens[j]?.kind === 'punct' && tokens[j]?.text === ')') castCount++;
      }
      // Label: `ident :`
      if (t.kind === 'ident' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.text === ':') {
        declared.add(t.text);
      }
      // Local declaration: `<type-kw> [*]* <ident> [;|=|[]`
      if (t.kind === 'ident' && C_TYPE_KEYWORDS.has(t.text)) {
        let j = i + 1;
        while (j < tokens.length && (
          (tokens[j].kind === 'ident' && C_TYPE_KEYWORDS.has(tokens[j].text))
          || (tokens[j].kind === 'punct' && tokens[j].text === '*')
        )) j++;
        if (tokens[j]?.kind === 'ident' && !C_KEYWORDS.has(tokens[j].text)) {
          const after = tokens[j + 1];
          if (after && after.kind === 'punct' && (after.text === ';' || after.text === '=' || after.text === '[' || after.text === ',')) {
            declared.add(tokens[j].text);
          }
        }
      }
    }
  }

  // Second pass over body: find undeclared value identifiers.
  const undeclared = new Set();
  if (bodyStart >= 0) {
    for (let i = bodyStart + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== 'ident') continue;
      if (C_KEYWORDS.has(t.text) || declared.has(t.text)) continue;
      if (t.text.startsWith('__') || t.text.startsWith('sub_') || t.text.startsWith('loc_')) continue;
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      // Skip function calls `foo(`, struct members `.foo` / `->foo`, labels `goto L1` / `L1:`
      if (next?.kind === 'punct' && (next.text === '(' || next.text === ':')) continue;
      if (prev?.kind === 'punct' && (prev.text === '.' || prev.text === '->')) continue;
      if (prev?.kind === 'ident' && (prev.text === 'goto' || prev.text === 'struct' || prev.text === 'union' || prev.text === 'enum')) continue;
      undeclared.add(t.text);
    }
  }

  let clangSyntaxOk = null;
  let clangError = null;
  if (runClang) {
    const prelude = [
      '#include <stdint.h>',
      '#include <stdbool.h>',
      '#include <stddef.h>',
      'typedef unsigned int uint;',
      'typedef unsigned char uchar;',
      'typedef unsigned short ushort;',
      'typedef unsigned long ulong;',
      'typedef long long __int64;',
      'typedef void* id;',
      'typedef void* SEL;',
      'typedef void* Class;',
      src,
    ].join('\n');
    const r = spawnSync('clang', ['-x', 'c', '-fsyntax-only', '-std=gnu11', '-Wno-implicit-function-declaration', '-Wno-int-conversion', '-Wno-incompatible-pointer-types', '-'], {
      input: prelude,
      encoding: 'utf8',
    });
    clangSyntaxOk = r.status === 0;
    if (!clangSyntaxOk) {
      clangError = (r.stderr || '').split('\n').find((l) => l.includes('error:')) || 'syntax error';
    }
  }

  const unknownArgCalls = (src.match(/\/\*\s*arguments unknown\s*\*\//g) || []).length;
  return {
    bytes: Buffer.byteLength(src, 'utf8'),
    lines: src ? src.split('\n').length : 0,
    gotoCount,
    castCount,
    emptyBlocks,
    unknownArgCalls,
    undeclaredCount: undeclared.size,
    undeclaredNames: [...undeclared].sort(),
    clangSyntaxOk,
    clangError,
  };
}

export function measureGoldenManifest({ repoRoot = DEFAULT_ROOT, runClang = false } = {}) {
  const manifestPath = path.join(repoRoot, 'tests/fixtures/decomp-golden/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = manifest.functions || manifest.entries || [];
  let totalBytes = 0;
  let totalLines = 0;
  let totalGotos = 0;
  let totalCasts = 0;
  let totalEmptyBlocks = 0;
  let totalUndeclared = 0;
  let clangPass = 0;
  const perFunction = [];

  for (const fn of entries) {
    let code = fn.expected_c || fn.c || fn.output || '';
    if (!code && fn.id) {
      const cPath = path.join(repoRoot, 'tests/fixtures/decomp-golden/outputs', `${fn.id}.c`);
      const cPathAlt = path.join(repoRoot, 'tests/fixtures/decomp-golden', `${fn.id}.c`);
      if (fs.existsSync(cPath)) code = fs.readFileSync(cPath, 'utf8');
      else if (fs.existsSync(cPathAlt)) code = fs.readFileSync(cPathAlt, 'utf8');
    }
    const m = analyzeDecompiledC(code, { runClang });
    totalBytes += m.bytes;
    totalLines += m.lines;
    totalGotos += m.gotoCount;
    totalCasts += m.castCount;
    totalEmptyBlocks += m.emptyBlocks;
    totalUndeclared += m.undeclaredCount;
    if (m.clangSyntaxOk === true) clangPass++;
    perFunction.push({ name: fn.name || fn.id, ...m });
  }

  return {
    count: entries.length,
    totalBytes,
    totalLines,
    totalGotos,
    totalCasts,
    totalEmptyBlocks,
    totalUndeclared,
    clangPass: runClang ? clangPass : null,
    perFunction,
  };
}

// ---------------------------------------------------------------------------
// Corpus & Native Decompiler Quality Measurement (WO-1 Stage Q)
// ---------------------------------------------------------------------------

export function classifyClangError(stderr) {
  const lines = String(stderr || '').split('\n');
  const errLine = lines.find((l) => /\berror:\s*/.test(l));
  if (!errLine) return 'other_error';
  let msg = errLine.replace(/^.*?\berror:\s*/, '').trim();
  // Strip trailing `; did you mean '...'?` suggestion suffix
  msg = msg.replace(/;\s*did you mean '[^']*'\?$/, '');
  // Normalize quoted identifiers/types/tokens and numeric literals for stable grouping
  msg = msg.replace(/'[^']*'/g, "'...'");
  msg = msg.replace(/\b0x[0-9a-fA-F]+\b/g, '0x...');
  msg = msg.replace(/\b\d+\b/g, 'N');
  return msg || 'other_error';
}

export function checkClangSyntaxC(text, { clangBin = 'clang' } = {}) {
  const input = `${CLANG_CORPUS_PRELUDE}${String(text || '')}`;
  const r = spawnSync(clangBin, CLANG_CORPUS_ARGS, {
    input,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error) {
    throw new Error(`Failed to execute ${clangBin}: ${r.error.message}`);
  }
  const ok = r.status === 0;
  return {
    ok,
    errorKind: ok ? null : classifyClangError(r.stderr),
  };
}

export function checkClangSyntaxCAsync(text, { clangBin = 'clang' } = {}) {
  const input = `${CLANG_CORPUS_PRELUDE}${String(text || '')}`;
  return new Promise((resolve, reject) => {
    const child = spawn(clangBin, CLANG_CORPUS_ARGS, {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => reject(new Error(`Failed to execute ${clangBin}: ${err.message}`)));
    child.on('close', (code) => {
      const ok = code === 0;
      resolve({
        ok,
        errorKind: ok ? null : classifyClangError(stderr),
      });
    });
    child.stdin.end(input);
  });
}

function collectCppSources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCppSources(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.cpp')) {
      if (entry.name.endsWith('_wasm.cpp')) continue;
      if (entry.name.startsWith('ida_')) continue;
      out.push(full);
    }
  }
  return out;
}

export function compileNativeRunner({
  repoRoot = DEFAULT_ROOT,
  outBin = path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner'),
  cxx = 'clang++',
} = {}) {
  const cppSrcDir = path.join(repoRoot, 'cpp/src');
  const runnerSrc = path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner.cpp');
  const sources = collectCppSources(cppSrcDir).sort();
  fs.mkdirSync(path.dirname(outBin), { recursive: true });
  const args = [
    '-std=c++20',
    '-O2',
    `-I${path.join(repoRoot, 'cpp/include')}`,
    `-I${cppSrcDir}`,
    runnerSrc,
    ...sources,
    '-o',
    outBin,
  ];
  const r = spawnSync(cxx, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new Error(`Native runner compile failed (exit ${r.status}): ${r.stderr || r.error?.message || ''}`);
  }
  return outBin;
}

export function runNativeCorpus({ corpus, nativeBin }) {
  const fns = corpus.functions || [];
  const tsvLines = new Array(fns.length);
  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i];
    const idx = fn.idx ?? i;
    const base = String(fn.base ?? '0');
    const name = String(fn.name || `sub_${idx}`).replace(/[\t\r\n]/g, '_');
    const hex = String(fn.words_hex || '');
    tsvLines[i] = `${idx}\t${base}\t${name}\t${hex}`;
  }
  const input = `${tsvLines.join('\n')}\n`;
  const r = spawnSync(nativeBin, [], {
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`Native runner failed (exit ${r.status}): ${r.stderr || r.error?.message || ''}`);
  }
  const byIdx = new Map();
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    byIdx.set(rec.idx, rec);
  }
  return byIdx;
}

function createAccumulator() {
  return {
    total: 0,
    successCount: 0,
    clangCheckedCount: 0,
    clangPassCount: 0,
    undeclaredNames: 0,
    emptyBlocks: 0,
    totalGotos: 0,
    totalCasts: 0,
    totalBytes: 0,
    totalLines: 0,
    statusCounts: {},
    errorKinds: {},
  };
}

function sortErrorKinds(obj) {
  const entries = Object.entries(obj).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(entries);
}

function finalizeAccumulator(acc, runClang) {
  const successRate = acc.total > 0 ? Number((acc.successCount / acc.total).toFixed(6)) : 0;
  const clangPassRate = runClang && acc.clangCheckedCount > 0
    ? Number((acc.clangPassCount / acc.clangCheckedCount).toFixed(6))
    : (runClang ? 0 : null);
  const clangPassRateOfTotal = runClang && acc.total > 0
    ? Number((acc.clangPassCount / acc.total).toFixed(6))
    : (runClang ? 0 : null);
  return {
    total: acc.total,
    successCount: acc.successCount,
    successRate,
    clangCheckedCount: runClang ? acc.clangCheckedCount : 0,
    clangPassCount: runClang ? acc.clangPassCount : 0,
    clangPassRate,
    clangPassRateOfTotal,
    undeclaredNames: acc.undeclaredNames,
    emptyBlocks: acc.emptyBlocks,
    totalGotos: acc.totalGotos,
    totalCasts: acc.totalCasts,
    totalBytes: acc.totalBytes,
    totalLines: acc.totalLines,
    statusCounts: acc.statusCounts,
    errorKinds: sortErrorKinds(acc.errorKinds),
  };
}

export async function measureCorpus({
  corpus = null,
  corpusPath = null,
  nativeBin = null,
  nativeResults = null,
  repoRoot = DEFAULT_ROOT,
  runClang = true,
  clangBin = 'clang',
  concurrency = Math.max(1, Math.min(8, os.cpus().length || 4)),
  commitSha = null,
} = {}) {
  const loadedCorpus = corpus || JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  const fns = loadedCorpus.functions || [];

  let resultsByIdx = nativeResults;
  if (!resultsByIdx) {
    let binPath = nativeBin;
    if (!binPath || !fs.existsSync(binPath)) {
      binPath = compileNativeRunner({
        repoRoot,
        outBin: binPath || path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner'),
      });
    }
    resultsByIdx = runNativeCorpus({ corpus: loadedCorpus, nativeBin: binPath });
  }

  const overallAcc = createAccumulator();
  const stratumAccs = new Map();
  const clangJobs = [];

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i];
    const idx = fn.idx ?? i;
    const stratum = fn.stratum || 'unknown';
    if (!stratumAccs.has(stratum)) stratumAccs.set(stratum, createAccumulator());
    const sAcc = stratumAccs.get(stratum);

    const rec = resultsByIdx.get(idx) || { idx, status: -1, text: '' };
    const statusKey = String(rec.status);
    overallAcc.total++;
    sAcc.total++;
    overallAcc.statusCounts[statusKey] = (overallAcc.statusCounts[statusKey] || 0) + 1;
    sAcc.statusCounts[statusKey] = (sAcc.statusCounts[statusKey] || 0) + 1;

    if (rec.status === 0) {
      overallAcc.successCount++;
      sAcc.successCount++;
      const text = String(rec.text || '');
      const m = analyzeDecompiledC(text, { runClang: false });
      overallAcc.undeclaredNames += m.undeclaredCount;
      overallAcc.emptyBlocks += m.emptyBlocks;
      overallAcc.totalGotos += m.gotoCount;
      overallAcc.totalCasts += m.castCount;
      overallAcc.totalBytes += m.bytes;
      overallAcc.totalLines += m.lines;

      sAcc.undeclaredNames += m.undeclaredCount;
      sAcc.emptyBlocks += m.emptyBlocks;
      sAcc.totalGotos += m.gotoCount;
      sAcc.totalCasts += m.castCount;
      sAcc.totalBytes += m.bytes;
      sAcc.totalLines += m.lines;

      if (runClang) {
        clangJobs.push({ stratum, text });
      }
    }
  }

  if (runClang && clangJobs.length > 0) {
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, clangJobs.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const jobIdx = cursor++;
        if (jobIdx >= clangJobs.length) break;
        const job = clangJobs[jobIdx];
        const res = await checkClangSyntaxCAsync(job.text, { clangBin });
        const sAcc = stratumAccs.get(job.stratum);
        overallAcc.clangCheckedCount++;
        sAcc.clangCheckedCount++;
        if (res.ok) {
          overallAcc.clangPassCount++;
          sAcc.clangPassCount++;
        } else {
          const kind = res.errorKind || 'other_error';
          overallAcc.errorKinds[kind] = (overallAcc.errorKinds[kind] || 0) + 1;
          sAcc.errorKinds[kind] = (sAcc.errorKinds[kind] || 0) + 1;
        }
      }
    });
    await Promise.all(workers);
  }

  const byStratum = {};
  for (const [sid, acc] of stratumAccs.entries()) {
    byStratum[sid] = finalizeAccumulator(acc, runClang);
  }
  const overall = finalizeAccumulator(overallAcc, runClang);

  return {
    schemaVersion: 1,
    commitSha,
    corpusVersion: loadedCorpus.version || 'v1',
    corpusSha256: loadedCorpus.corpusSha256 || null,
    totalFunctions: fns.length,
    clangCommand: runClang ? `${clangBin} ${CLANG_CORPUS_ARGS.join(' ')}` : null,
    overall,
    byStratum,
    errorKinds: overall.errorKinds,
  };
}

export function compareCorpusReports(current, baseline) {
  const cur = current?.overall;
  const base = baseline?.overall;
  if (!cur || !base) {
    throw new Error('Invalid report structure: missing overall metrics');
  }
  const eps = 1e-9;
  const regressions = [];

  if (cur.successRate + eps < base.successRate) {
    regressions.push({
      metric: 'successRate',
      baseline: base.successRate,
      current: cur.successRate,
      delta: Number((cur.successRate - base.successRate).toFixed(6)),
    });
  }
  if (cur.clangPassRate !== null && base.clangPassRate !== null && cur.clangPassRate + eps < base.clangPassRate) {
    regressions.push({
      metric: 'clangPassRate',
      baseline: base.clangPassRate,
      current: cur.clangPassRate,
      delta: Number((cur.clangPassRate - base.clangPassRate).toFixed(6)),
    });
  }
  if (cur.undeclaredNames > base.undeclaredNames) {
    regressions.push({
      metric: 'undeclaredNames',
      baseline: base.undeclaredNames,
      current: cur.undeclaredNames,
      delta: cur.undeclaredNames - base.undeclaredNames,
    });
  }
  if (cur.emptyBlocks > base.emptyBlocks) {
    regressions.push({
      metric: 'emptyBlocks',
      baseline: base.emptyBlocks,
      current: cur.emptyBlocks,
      delta: cur.emptyBlocks - base.emptyBlocks,
    });
  }

  return {
    ok: regressions.length === 0,
    regressions,
    deltas: {
      successRate: Number((cur.successRate - base.successRate).toFixed(6)),
      clangPassRate: (cur.clangPassRate !== null && base.clangPassRate !== null)
        ? Number((cur.clangPassRate - base.clangPassRate).toFixed(6))
        : null,
      undeclaredNames: cur.undeclaredNames - base.undeclaredNames,
      emptyBlocks: cur.emptyBlocks - base.emptyBlocks,
    },
  };
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function parseCliArgs(argv) {
  const opts = {
    runClang: false,
    corpusPath: null,
    nativeBin: null,
    outPath: null,
    comparePath: null,
    noClang: false,
    concurrency: undefined,
    commitSha: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--clang') opts.runClang = true;
    else if (a === '--no-clang') opts.noClang = true;
    else if (a === '--corpus') opts.corpusPath = path.resolve(argv[++i]);
    else if (a === '--native-bin') opts.nativeBin = path.resolve(argv[++i]);
    else if (a === '--out') opts.outPath = path.resolve(argv[++i]);
    else if (a === '--compare') opts.comparePath = path.resolve(argv[++i]);
    else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--sha') opts.commitSha = argv[++i];
  }
  return opts;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.corpusPath) {
    const report = await measureCorpus({
      corpusPath: opts.corpusPath,
      nativeBin: opts.nativeBin,
      runClang: !opts.noClang,
      concurrency: opts.concurrency,
      commitSha: opts.commitSha,
    });
    if (opts.outPath) {
      writeJsonAtomic(opts.outPath, report);
    }
    if (opts.comparePath && fs.existsSync(opts.comparePath)) {
      const baseline = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8'));
      const cmp = compareCorpusReports(report, baseline);
      report.comparison = cmp;
      if (opts.outPath) {
        writeJsonAtomic(opts.outPath, report);
      }
      console.log(JSON.stringify(report, null, 2));
      if (!cmp.ok) {
        console.error('G-RECOMPILE regression detected:', JSON.stringify(cmp.regressions));
        process.exit(1);
      }
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
  } else {
    const res = measureGoldenManifest({ runClang: opts.runClang });
    console.log(JSON.stringify({
      count: res.count,
      totalBytes: res.totalBytes,
      totalLines: res.totalLines,
      totalGotos: res.totalGotos,
      totalCasts: res.totalCasts,
      totalEmptyBlocks: res.totalEmptyBlocks,
      totalUndeclared: res.totalUndeclared,
      clangPass: res.clangPass,
    }, null, 2));
  }
}
