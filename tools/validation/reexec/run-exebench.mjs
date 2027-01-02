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

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const JSON_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;

/**
 * Parses JSON while preserving exact integer precision for integers outside
 * IEEE-754 safe integer range (> 2^53 - 1 or < -(2^53 - 1)) as BigInt.
 */
export function parseJsonPreservingLargeInts(text) {
  const s = String(text);
  let i = 0;
  const skipWs = () => {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
  };
  const parseString = () => {
    const start = i;
    if (s[i] !== '"') throw new SyntaxError(`Expected '"' at ${i}`);
    i++;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') {
        i++;
        return JSON.parse(s.slice(start, i));
      }
      i++;
    }
    throw new SyntaxError('Unterminated JSON string');
  };
  const parseValue = () => {
    skipWs();
    if (i >= s.length) throw new SyntaxError('Unexpected end of JSON');
    const ch = s[i];
    if (ch === '"') return parseString();
    if (ch === '{') {
      i++;
      skipWs();
      const obj = {};
      if (s[i] === '}') { i++; return obj; }
      while (true) {
        skipWs();
        const key = parseString();
        skipWs();
        if (s[i] !== ':') throw new SyntaxError(`Expected ':' at ${i}`);
        i++;
        obj[key] = parseValue();
        skipWs();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return obj; }
        throw new SyntaxError(`Expected ',' or '}' at ${i}`);
      }
    }
    if (ch === '[') {
      i++;
      skipWs();
      const arr = [];
      if (s[i] === ']') { i++; return arr; }
      while (true) {
        arr.push(parseValue());
        skipWs();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return arr; }
        throw new SyntaxError(`Expected ',' or ']' at ${i}`);
      }
    }
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('null', i)) { i += 4; return null; }
    const m = JSON_NUM_RE.exec(s.slice(i));
    if (m) {
      const token = m[0];
      i += token.length;
      if (!/[.eE]/.test(token)) {
        const bi = BigInt(token);
        if (bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT) return Number(bi);
        return bi;
      }
      return Number(token);
    }
    throw new SyntaxError(`Unexpected token '${ch}' at ${i}`);
  };
  const value = parseValue();
  skipWs();
  if (i !== s.length) throw new SyntaxError(`Unexpected trailing content at ${i}`);
  return value;
}

export function stringifyJsonWithBigInt(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stringifyJsonWithBigInt(v))).join(',')}]`;
  }
  const entries = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${stringifyJsonWithBigInt(v)}`);
  }
  return `{${entries.join(',')}}`;
}

export function buildIoInputJson(ioEntry) {
  const obj = {};
  const vars = ioEntry?.var || [];
  const vals = ioEntry?.value || [];
  for (let i = 0; i < vars.length; i++) {
    const raw = vals[i];
    try {
      obj[vars[i]] = parseJsonPreservingLargeInts(raw);
    } catch {
      obj[vars[i]] = raw;
    }
  }
  return obj;
}

export function normalizeExpectedJson(ioOut) {
  return buildIoInputJson(ioOut);
}

export function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
    const bi = typeof a === 'bigint' ? a : b;
    const other = typeof a === 'bigint' ? b : a;
    if (typeof other !== 'number' || !Number.isSafeInteger(other)) return false;
    return BigInt(other) === bi;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    // Require exact equality for integers; apply relative FP tolerance ONLY to non-integer floats.
    if (Number.isInteger(a) && Number.isInteger(b)) return a === b;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return a === b;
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

export function validateIoPairs(ioPairs) {
  const inputs = ioPairs?.input ?? [];
  const outputs = ioPairs?.output ?? [];
  if (!Array.isArray(inputs) || !Array.isArray(outputs)) {
    throw new Error('ioPairs.input and ioPairs.output must be arrays');
  }
  if (inputs.length !== outputs.length) {
    throw new Error(`ioPairs length mismatch: inputs (${inputs.length}) !== outputs (${outputs.length})`);
  }
  return { inputs, outputs, count: inputs.length };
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
  let inputs;
  let outputs;
  let count;
  try {
    ({ inputs, outputs, count } = validateIoPairs(ioPairs));
  } catch (err) {
    return { state: 'IO_LENGTH_MISMATCH', log: String(err?.message || err), objPath, exePath };
  }
  if (count === 0) return { state: 'NO_IO', log: 'no io pairs', objPath, exePath };
  for (let i = 0; i < count; i++) {
    const inFile = path.join(workDir, `in_${i}.json`);
    const outFile = path.join(workDir, `out_${i}.json`);
    fs.writeFileSync(inFile, stringifyJsonWithBigInt(buildIoInputJson(inputs[i])));
    const runRes = await runProc(RUNNER, ['-L', SYSROOT, exePath, inFile, outFile], { cwd: workDir, timeoutMs: 10_000 });
    if (runRes.timedOut) return { state: 'RUN_TIMEOUT', log: `io[${i}] timeout`, objPath, exePath };
    if (runRes.code !== 0 || !fs.existsSync(outFile)) {
      return { state: 'RUN_FAIL', log: `io[${i}] exit=${runRes.code} ${runRes.stderr}`.slice(-800), objPath, exePath };
    }
    try {
      const actual = parseJsonPreservingLargeInts(fs.readFileSync(outFile, 'utf8'));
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

async function runOneCase({ task, opt, outDir, provenance = null }) {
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
      provenance,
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
      provenance,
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
    provenance,
    original: 'PASS',
    engine: parsed.engine ?? null,
    productEngineOnly: parsed.productEngineOnly === true,
    raw: results.raw,
    clean: results.clean,
    rawLog: logs.raw,
    cleanLog: logs.clean,
  };
}

function receiptGitSha(git) {
  if (!git || typeof git !== 'object') return null;
  const candidate = git.sha ?? git.headSha ?? null;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

/**
 * Validates receipt identity (`id`, `opt`) and `provenance.git` SHA consistency
 * across all merged receipts. Throws if any receipt is missing provenance or
 * disagrees on `id`, `opt`, git SHA, or corpus SHA.
 */
export function validateMergedReceipts(receipts, { tasks, opt, expectedGit = null, expectedCorpusSha256 = null }) {
  if (!Array.isArray(receipts) || !Array.isArray(tasks) || receipts.length !== tasks.length) {
    throw new Error(`merge receipt count mismatch: got ${receipts?.length ?? 0}, expected ${tasks?.length ?? 0}`);
  }
  const expectedGitSha = expectedGit ? receiptGitSha(expectedGit) : null;
  let baselineGit = null;
  let baselineGitSha = null;
  let baselineGitDirty = null;

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const receipt = receipts[i];
    const expectedId = `${task.id}-${opt}`;
    if (!receipt || typeof receipt !== 'object') {
      throw new Error(`merge receipt[${i}] (${expectedId}): invalid receipt object`);
    }
    if (receipt.id !== expectedId) {
      throw new Error(`merge receipt[${i}]: id mismatch (got ${JSON.stringify(receipt.id)}, expected ${JSON.stringify(expectedId)})`);
    }
    if (receipt.opt !== opt) {
      throw new Error(`merge receipt ${expectedId}: opt mismatch (got ${JSON.stringify(receipt.opt)}, expected ${JSON.stringify(opt)})`);
    }
    const rGit = receipt.provenance?.git;
    const rSha = receiptGitSha(rGit);
    if (!rSha) {
      throw new Error(`merge receipt ${expectedId}: missing provenance.git SHA`);
    }
    const rDirty = Boolean(rGit.dirty);
    if (baselineGitSha === null) {
      baselineGit = rGit;
      baselineGitSha = rSha;
      baselineGitDirty = rDirty;
    } else if (rSha !== baselineGitSha || rDirty !== baselineGitDirty) {
      throw new Error(
        `merge receipt ${expectedId}: provenance.git mismatch (got sha=${rSha} dirty=${rDirty}, expected sha=${baselineGitSha} dirty=${baselineGitDirty})`,
      );
    }
    if (expectedGitSha && rSha !== expectedGitSha) {
      throw new Error(
        `merge receipt ${expectedId}: stale provenance.git SHA (${rSha}) does not match checkout SHA (${expectedGitSha})`,
      );
    }
    if (expectedGit && expectedGit.sha != null && rGit.sha !== expectedGit.sha) {
      throw new Error(
        `merge receipt ${expectedId}: provenance.git clean sha (${rGit.sha}) does not match checkout clean sha (${expectedGit.sha})`,
      );
    }
    if (expectedCorpusSha256 && receipt.provenance?.corpusSha256 !== expectedCorpusSha256) {
      throw new Error(
        `merge receipt ${expectedId}: corpusSha256 mismatch (${receipt.provenance?.corpusSha256 ?? 'missing'} !== ${expectedCorpusSha256})`,
      );
    }
  }
  return { git: baselineGit ?? expectedGit };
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
    if (!Number.isSafeInteger(shardTotal) || shardTotal < 1 || !Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardTotal) {
      throw new Error(`invalid --shard range: ${shardArg}`);
    }
  }
  const tasks = corpus.tasks.slice(0, limit);
  const casesDir = path.join(outDir, 'cases');
  fs.mkdirSync(casesDir, { recursive: true });
  const currentGit = gitIdentity();
  const corpusSha256 = sha256(corpusBytes);
  const runProvenance = { git: currentGit, corpusSha256 };

  if (!mergeOnly) {
    const targets = shardTotal != null ? tasks.filter((_, i) => i % shardTotal === shardIndex) : tasks;
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
      while (next < targets.length) {
        const t = targets[next++];
        const receipt = await runOneCase({ task: t, opt, outDir, provenance: runProvenance });
        atomicWriteJson(path.join(casesDir, `${t.id}-${opt}.json`), receipt);
      }
    }));
    if (shardTotal != null) {
      console.log(JSON.stringify({ shard: `${shardIndex}/${shardTotal}`, completed: targets.length }));
      return;
    }
  }

  const receipts = tasks.map((t) => JSON.parse(fs.readFileSync(path.join(casesDir, `${t.id}-${opt}.json`), 'utf8')));
  const validated = validateMergedReceipts(receipts, {
    tasks,
    opt,
    expectedGit: currentGit,
    expectedCorpusSha256: corpusSha256,
  });
  const wasmPass = (pres) => receipts.filter((r) => r.engine === 'wasm' && r[pres] === 'PASS').length;
  const summary = {
    schema: EXEBENCH_SUMMARY_SCHEMA,
    suite: corpus.suite || 'exebench-fhd-test-real-aarch64',
    opt,
    measuredAt: new Date().toISOString(),
    denominator: tasks.length,
    provenance: { git: validated.git, corpusSha256 },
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
