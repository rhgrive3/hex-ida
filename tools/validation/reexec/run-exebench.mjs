#!/usr/bin/env node
/**
 * ExeBench-FHD ARM64 re-executability runner (10-shard capable).
 *
 * Compiles each real-world C function (`realDeps` + externalized `funcDef`) to
 * an AArch64 object (`func.o`) at `-O<opt>` with C compiler (`CC`), links it
 * with `realExeWrapper` (`driver.cpp` declaring `funcHead;` inside `extern "C"`)
 * into a linked AArch64 ELF (`driver.elf`) via `CXX`, runs the shipped WASM
 * decompiler (`subject.mjs`) on `driver.elf`, then compiles each decompiled C
 * output (`raw`/`clean`) at `-O0` with `CC`, links with `driver.cpp`, and
 * executes all `realIoPairs` under qemu-aarch64 to verify identical JSON output.
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIdentity } from './run.mjs';

export const EXEBENCH_SUMMARY_SCHEMA = 'hex-exebench-summary/v1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SUBJECT = path.join(ROOT, 'tools/validation/reexec/subject.mjs');
const CC = process.env.HEX_REEXEC_CC || 'aarch64-linux-gnu-gcc';
const CXX = process.env.HEX_REEXEC_CXX || 'aarch64-linux-gnu-g++';
const RUNNER = process.env.HEX_REEXEC_RUNNER || 'qemu-aarch64';
const SYSROOT = process.env.HEX_REEXEC_SYSROOT || '/usr/aarch64-linux-gnu';

function optVal(args, name, fallback = null) {
  const i = args.indexOf(name);
  return i < 0 || i + 1 >= args.length ? fallback : args[i + 1];
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  fs.renameSync(tmp, file);
}

function runProc(cmd, args, { cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      resolve({ code, timedOut, stdout, stderr });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      done(null);
      return;
    }
    child.stdout.on('data', (c) => { if (stdout.length < 1 << 20) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < 1 << 20) stderr += c; });
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (e) => { stderr += String(e); done(null); });
    child.on('close', (code) => done(code));
  });
}

function findBodyBraceIndex(src) {
  const s = String(src ?? '');
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inChar = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (inChar) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") inChar = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === '"') { inString = true; continue; }
    if (ch === "'") { inChar = true; continue; }
    if (ch === '{') return i;
  }
  return -1;
}

/**
 * Strips leading `static` / `inline` storage-class specifiers from the function
 * header (at top-level paren/bracket depth before `{`) so the compiled object
 * exposes an external symbol for separate linking.
 */
export function externalizeFuncDef(funcDef) {
  const s = String(funcDef ?? '');
  const braceIdx = findBodyBraceIndex(s);
  const head = braceIdx >= 0 ? s.slice(0, braceIdx) : s;
  const body = braceIdx >= 0 ? s.slice(braceIdx) : '';
  let out = '';
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inChar = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  const keywords = new Set(['static', 'inline', '__inline__', '__inline']);
  for (let i = 0; i < head.length; ) {
    const ch = head[i];
    const next = head[i + 1];
    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < head.length) { out += next; i += 2; continue; }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (inChar) {
      out += ch;
      if (ch === '\\' && i + 1 < head.length) { out += next; i += 2; continue; }
      if (ch === "'") inChar = false;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') { out += '//'; inLineComment = true; i += 2; continue; }
    if (ch === '/' && next === '*') { out += '/*'; inBlockComment = true; i += 2; continue; }
    if (ch === '"') { out += ch; inString = true; i++; continue; }
    if (ch === "'") { out += ch; inChar = true; i++; continue; }
    if (ch === '(') { parenDepth++; out += ch; i++; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); out += ch; i++; continue; }
    if (ch === '[') { bracketDepth++; out += ch; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); out += ch; i++; continue; }
    if (parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < head.length && /[A-Za-z0-9_]/.test(head[j])) j++;
      const word = head.slice(i, j);
      if (keywords.has(word)) {
        while (j < head.length && (head[j] === ' ' || head[j] === '\t')) j++;
        i = j;
        continue;
      }
      out += word;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out + body;
}

/** Extracts the externalized C function prototype (without trailing semicolon). */
export function extractFuncHead(funcDef) {
  const ext = externalizeFuncDef(funcDef);
  const braceIdx = findBodyBraceIndex(ext);
  const raw = braceIdx >= 0 ? ext.slice(0, braceIdx) : ext;
  return raw.trim().replace(/;+$/, '').trim();
}

export function rewriteWrapperInclude(wrapper, cFileName) {
  return String(wrapper).replace(/#include\s+"[^"]+\.c"/, () => `#include "${cFileName}"`);
}

/**
 * Replaces `#include "...c"` in the C++ ExeBench wrapper with an `extern "C"`
 * declaration block containing `realDeps` and the original function prototype
 * (`funcHead;`) so `func.c` can be compiled separately as C and linked via AAPCS64.
 */
export function rewriteWrapperWithDecl(wrapper, realDeps, funcHead) {
  const deps = String(realDeps ?? '').trim();
  const head = String(funcHead ?? '').trim().replace(/;+$/, '');
  const declBlock = `extern "C" {\n${deps ? `${deps}\n` : ''}${head};\n}`;
  return String(wrapper).replace(/#include\s+"[^"]+\.c"/, () => declBlock);
}

const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripCComments(src) {
  return String(src ?? '').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
}

function definesCFunction(source, name) {
  if (!C_IDENT_RE.test(name)) return false;
  const cleaned = stripCComments(source);
  const re = new RegExp(`(?:^|\\n)[^\\n;#]*\\b${escapeRegExp(name)}\\s*\\([^;{}]*\\)\\s*\\{`);
  return re.test(cleaned);
}

/**
 * Builds the C translation unit for decompiled output:
 *  1. Includes `<stdint.h>`, `<stddef.h>`, and `<stdbool.h>` after `realDeps`
 *     so fixed-width integer types used by emitted bitcast helpers (such as
 *     `uint32_t` / `uint64_t`) are always defined even when `realDeps` omits
 *     `<stdint.h>`.
 *  2. When the original symbol `funcName` starts with `_` and the decompiler
 *     stripped leading underscore(s) from the emitted C function name, appends
 *     an ELF symbol alias so `driver.cpp` links cleanly against `funcName`.
 */
export function buildDecompiledSource(realDeps, decompiledCode, funcName) {
  const deps = String(realDeps ?? '');
  const code = String(decompiledCode ?? '');
  const stdHeaders = '#include <stdint.h>\n#include <stddef.h>\n#include <stdbool.h>';
  let alias = '';
  const target = String(funcName ?? '').trim();
  if (C_IDENT_RE.test(target) && target.startsWith('_') && !definesCFunction(code, target)) {
    const candidates = [target.slice(1), target.replace(/^_+/, '')];
    const emitted = candidates.find((c, i) => c && candidates.indexOf(c) === i && definesCFunction(code, c));
    if (emitted) {
      alias = `\n__asm__(".globl ${target}\\n.set ${target}, ${emitted}\\n");`;
    }
  }
  return `${deps}\n${stdHeaders}\n${code}${alias}\n`;
}

export function buildIoInputJson(ioEntry) {
  const obj = {};
  const vars = ioEntry?.var || [];
  const vals = ioEntry?.value || [];
  for (let i = 0; i < vars.length; i++) {
    const raw = vals[i];
    try {
      obj[vars[i]] = JSON.parse(raw);
    } catch {
      obj[vars[i]] = raw;
    }
  }
  return obj;
}

export function normalizeExpectedJson(ioOut) {
  return buildIoInputJson(ioOut);
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(a), Math.abs(b));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && jsonEqual(a[k], b[k]));
  }
  return false;
}

function ensureSynthesizerStub(dir) {
  const clibDir = path.join(dir, 'clib');
  fs.mkdirSync(clibDir, { recursive: true });
  fs.writeFileSync(
    path.join(clibDir, 'synthesizer.h'),
    '#pragma once\nvoid StartAcceleratorTimer(void);\nvoid StopAcceleratorTimer(void);\n',
  );
}

async function compileAndRunWrapper({ workDir, cCode, realDeps, funcHead, wrapper, ioPairs, opt }) {
  ensureSynthesizerStub(workDir);
  const cPath = path.join(workDir, 'func.c');
  const objPath = path.join(workDir, 'func.o');
  const cppPath = path.join(workDir, 'driver.cpp');
  const exePath = path.join(workDir, 'driver.elf');
  fs.writeFileSync(cPath, cCode);
  const ccRes = await runProc(CC, [`-${opt}`, '-c', '-U_FORTIFY_SOURCE', cPath, '-o', objPath], { cwd: workDir });
  if (ccRes.code !== 0 || ccRes.timedOut) {
    return {
      state: 'COMPILE_FAIL',
      log: `${ccRes.timedOut ? 'cc timeout\n' : ''}${ccRes.stderr}`.slice(-1000),
      objPath: null,
      exePath: null,
    };
  }
  const patchedWrapper = rewriteWrapperWithDecl(wrapper, realDeps, funcHead);
  fs.writeFileSync(cppPath, patchedWrapper);
  const cxxRes = await runProc(
    CXX,
    [
      '-std=c++17', '-O0',
      '-I', workDir, '-I', '/usr/include',
      '-Wl,--allow-multiple-definition',
      cppPath, objPath,
      '-o', exePath, '-lm',
    ],
    { cwd: workDir },
  );
  if (cxxRes.code !== 0 || cxxRes.timedOut) {
    return {
      state: 'COMPILE_FAIL',
      log: `${cxxRes.timedOut ? 'cxx timeout\n' : ''}${cxxRes.stderr}`.slice(-1000),
      objPath,
      exePath: null,
    };
  }
  const inputs = ioPairs?.input || [];
  const outputs = ioPairs?.output || [];
  const count = Math.min(inputs.length, outputs.length);
  if (count === 0) return { state: 'NO_IO', log: 'no io pairs', objPath, exePath };
  for (let i = 0; i < count; i++) {
    const inFile = path.join(workDir, `in_${i}.json`);
    const outFile = path.join(workDir, `out_${i}.json`);
    fs.writeFileSync(inFile, JSON.stringify(buildIoInputJson(inputs[i])));
    const runRes = await runProc(RUNNER, ['-L', SYSROOT, exePath, inFile, outFile], { cwd: workDir, timeoutMs: 10_000 });
    if (runRes.timedOut) return { state: 'RUN_TIMEOUT', log: `io[${i}] timeout`, objPath, exePath };
    if (runRes.code !== 0 || !fs.existsSync(outFile)) {
      return { state: 'RUN_FAIL', log: `io[${i}] exit=${runRes.code} ${runRes.stderr}`.slice(-800), objPath, exePath };
    }
    try {
      const actual = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const expected = normalizeExpectedJson(outputs[i]);
      if (!jsonEqual(actual, expected)) return { state: 'RUN_FAIL', log: `io[${i}] output mismatch`, objPath, exePath };
    } catch {
      return { state: 'RUN_FAIL', log: `io[${i}] invalid output json`, objPath, exePath };
    }
  }
  return { state: 'PASS', log: null, objPath, exePath };
}

function tailLog(log, limit = 600) {
  if (log == null) return null;
  const s = String(log).trim();
  if (!s) return null;
  return s.slice(-limit);
}

async function runOneCase({ task, opt, outDir }) {
  const workRoot = path.join(outDir, 'work', `${task.id}-${opt}`);
  const origDir = path.join(workRoot, 'orig');
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(origDir, { recursive: true });
  const extOrigFunc = externalizeFuncDef(task.funcDef);
  const funcHead = task.funcHead ? extractFuncHead(task.funcHead) : extractFuncHead(extOrigFunc);
  const origCode = `${task.realDeps}\n${extOrigFunc}\n`;
  const orig = await compileAndRunWrapper({
    workDir: origDir,
    cCode: origCode,
    realDeps: task.realDeps,
    funcHead,
    wrapper: task.realExeWrapper,
    ioPairs: task.realIoPairs,
    opt,
  });
  if (orig.state !== 'PASS' || !orig.exePath) {
    return {
      id: `${task.id}-${opt}`,
      opt,
      original: orig.state,
      originalLog: tailLog(orig.log),
      engine: null,
      raw: 'NOT_RUN',
      clean: 'NOT_RUN',
      rawLog: null,
      cleanLog: null,
    };
  }
  // Pass the linked AArch64 ELF executable (`driver.elf`) whose `func.o` was compiled at `-O<opt>`.
  const sub = await runProc(process.execPath, [SUBJECT, orig.exePath, task.funcName], { cwd: ROOT, timeoutMs: 180_000 });
  const line = String(sub.stdout).trim().split('\n').filter(Boolean).pop();
  let parsed = null;
  try { parsed = JSON.parse(line); } catch { parsed = null; }
  if (!parsed || parsed.schema !== 'hex-reexec-subject/v1') {
    const subLog = tailLog(`${sub.stdout}\n${sub.stderr}`);
    return {
      id: `${task.id}-${opt}`,
      opt,
      original: 'PASS',
      engine: null,
      raw: 'NO_OUTPUT',
      clean: 'NO_OUTPUT',
      rawLog: subLog,
      cleanLog: subLog,
    };
  }
  const results = {};
  const logs = {};
  for (const pres of ['raw', 'clean']) {
    const text = parsed?.[pres];
    if (typeof text !== 'string' || !text.trim()) {
      results[pres] = 'NO_OUTPUT';
      logs[pres] = tailLog(
        parsed.reason || (parsed.state && parsed.state !== 'DECOMPILED' ? `subject:${parsed.state}` : null),
      );
      continue;
    }
    const pDir = path.join(workRoot, pres);
    fs.mkdirSync(pDir, { recursive: true });
    const r = await compileAndRunWrapper({
      workDir: pDir,
      cCode: buildDecompiledSource(task.realDeps, text, task.funcName),
      realDeps: task.realDeps,
      funcHead,
      wrapper: task.realExeWrapper,
      ioPairs: task.realIoPairs,
      opt: 'O0',
    });
    results[pres] = r.state;
    logs[pres] = r.state === 'PASS' ? null : tailLog(r.log);
  }
  return {
    id: `${task.id}-${opt}`,
    opt,
    original: 'PASS',
    engine: parsed.engine ?? null,
    raw: results.raw,
    clean: results.clean,
    rawLog: logs.raw,
    cleanLog: logs.clean,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = path.resolve(optVal(args, '--out', ''));
  if (!optVal(args, '--out')) throw new Error('--out is required');
  const corpusFile = path.resolve(optVal(args, '--corpus', ''));
  if (!optVal(args, '--corpus')) throw new Error('--corpus is required');
  const corpusBytes = fs.readFileSync(corpusFile);
  const corpus = JSON.parse(corpusBytes);
  const opt = optVal(args, '--opt', 'O2');
  const limit = optVal(args, '--limit') == null ? corpus.tasks.length : Number(optVal(args, '--limit'));
  const jobs = Number(optVal(args, '--jobs', '4'));
  const mergeOnly = args.includes('--merge');
  const shardArg = optVal(args, '--shard', null);
  let shardIndex = null;
  let shardTotal = null;
  if (shardArg != null) {
    const m = /^(\d+)\/(\d+)$/.exec(String(shardArg).trim());
    if (!m) throw new Error(`invalid --shard: ${shardArg}`);
    shardIndex = Number(m[1]);
    shardTotal = Number(m[2]);
  }
  const tasks = corpus.tasks.slice(0, limit);
  const casesDir = path.join(outDir, 'cases');
  fs.mkdirSync(casesDir, { recursive: true });

  if (!mergeOnly) {
    const targets = shardTotal != null ? tasks.filter((_, i) => i % shardTotal === shardIndex) : tasks;
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
      while (next < targets.length) {
        const t = targets[next++];
        const receipt = await runOneCase({ task: t, opt, outDir });
        atomicWriteJson(path.join(casesDir, `${t.id}-${opt}.json`), receipt);
      }
    }));
    if (shardTotal != null) {
      console.log(JSON.stringify({ shard: `${shardIndex}/${shardTotal}`, completed: targets.length }));
      return;
    }
  }

  const receipts = tasks.map((t) => JSON.parse(fs.readFileSync(path.join(casesDir, `${t.id}-${opt}.json`), 'utf8')));
  const wasmPass = (pres) => receipts.filter((r) => r.engine === 'wasm' && r[pres] === 'PASS').length;
  const summary = {
    schema: EXEBENCH_SUMMARY_SCHEMA,
    suite: corpus.suite || 'exebench-fhd-test-real-aarch64',
    opt,
    measuredAt: new Date().toISOString(),
    denominator: tasks.length,
    provenance: { git: gitIdentity(), corpusSha256: sha256(corpusBytes) },
    originalPass: receipts.filter((r) => r.original === 'PASS').length,
    rawWasmPass: wasmPass('raw'),
    cleanWasmPass: wasmPass('clean'),
  };
  atomicWriteJson(path.join(outDir, 'summary.json'), summary);
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
}
