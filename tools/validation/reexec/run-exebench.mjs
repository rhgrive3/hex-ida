#!/usr/bin/env node
/**
 * ExeBench-FHD ARM64 re-executability runner (10-shard capable).
 *
 * Compiles each real-world C function (`realDeps` + `funcDef`) to an AArch64
 * object/executable, runs the shipped WASM decompiler (`subject.mjs`), then
 * links the decompiled output with `realExeWrapper` (aarch64-linux-gnu-g++)
 * and executes all `realIoPairs` under qemu-aarch64 to verify identical JSON output.
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

export function rewriteWrapperInclude(wrapper, cFileName) {
  return String(wrapper).replace(/#include\s+"[^"]+\.c"/, `#include "${cFileName}"`);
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

async function compileAndRunWrapper({ workDir, cCode, wrapper, ioPairs, opt }) {
  ensureSynthesizerStub(workDir);
  const cPath = path.join(workDir, 'func.c');
  const objPath = path.join(workDir, 'func.o');
  const cppPath = path.join(workDir, 'driver.cpp');
  const exePath = path.join(workDir, 'driver.elf');
  fs.writeFileSync(cPath, cCode);
  const ccRes = await runProc(CC, [`-${opt}`, '-c', '-U_FORTIFY_SOURCE', cPath, '-o', objPath], { cwd: workDir });
  if (ccRes.code !== 0 || ccRes.timedOut) {
    return { state: 'COMPILE_FAIL', log: ccRes.stderr.slice(-1000), objPath: null };
  }
  const patchedWrapper = rewriteWrapperInclude(wrapper, 'func.c');
  fs.writeFileSync(cppPath, patchedWrapper);
  const cxxRes = await runProc(
    CXX,
    ['-std=c++17', '-O0', '-I', workDir, '-I', '/usr/include', cppPath, '-o', exePath, '-lm'],
    { cwd: workDir },
  );
  if (cxxRes.code !== 0 || cxxRes.timedOut) {
    return { state: 'COMPILE_FAIL', log: cxxRes.stderr.slice(-1000), objPath };
  }
  const inputs = ioPairs?.input || [];
  const outputs = ioPairs?.output || [];
  const count = Math.min(inputs.length, outputs.length);
  if (count === 0) return { state: 'NO_IO', objPath };
  for (let i = 0; i < count; i++) {
    const inFile = path.join(workDir, `in_${i}.json`);
    const outFile = path.join(workDir, `out_${i}.json`);
    fs.writeFileSync(inFile, JSON.stringify(buildIoInputJson(inputs[i])));
    const runRes = await runProc(RUNNER, ['-L', SYSROOT, exePath, inFile, outFile], { cwd: workDir, timeoutMs: 10_000 });
    if (runRes.timedOut) return { state: 'RUN_TIMEOUT', objPath };
    if (runRes.code !== 0 || !fs.existsSync(outFile)) {
      return { state: 'RUN_FAIL', log: runRes.stderr.slice(-800), objPath };
    }
    try {
      const actual = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const expected = normalizeExpectedJson(outputs[i]);
      if (!jsonEqual(actual, expected)) return { state: 'RUN_FAIL', log: 'output mismatch', objPath };
    } catch {
      return { state: 'RUN_FAIL', log: 'invalid output json', objPath };
    }
  }
  return { state: 'PASS', objPath };
}

async function runOneCase({ task, opt, outDir }) {
  const workRoot = path.join(outDir, 'work', `${task.id}-${opt}`);
  const origDir = path.join(workRoot, 'orig');
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(origDir, { recursive: true });
  const origCode = `${task.realDeps}\n${task.funcDef}\n`;
  const orig = await compileAndRunWrapper({
    workDir: origDir,
    cCode: origCode,
    wrapper: task.realExeWrapper,
    ioPairs: task.realIoPairs,
    opt,
  });
  if (orig.state !== 'PASS' || !orig.objPath) {
    return { id: `${task.id}-${opt}`, opt, original: orig.state, engine: null, raw: 'NOT_RUN', clean: 'NOT_RUN' };
  }
  // Link standalone ELF from object for WASM subject (or pass object directly)
  const sub = await runProc(process.execPath, [SUBJECT, orig.objPath, task.funcName], { cwd: ROOT, timeoutMs: 180_000 });
  const line = String(sub.stdout).trim().split('\n').filter(Boolean).pop();
  let parsed = null;
  try { parsed = JSON.parse(line); } catch { parsed = null; }
  if (!parsed || parsed.schema !== 'hex-reexec-subject/v1') {
    return { id: `${task.id}-${opt}`, opt, original: 'PASS', engine: null, raw: 'NO_OUTPUT', clean: 'NO_OUTPUT' };
  }
  const results = {};
  for (const pres of ['raw', 'clean']) {
    const text = parsed.presentations?.[pres]?.text;
    if (typeof text !== 'string' || !text.trim()) {
      results[pres] = 'NO_OUTPUT';
      continue;
    }
    const pDir = path.join(workRoot, pres);
    fs.mkdirSync(pDir, { recursive: true });
    const r = await compileAndRunWrapper({
      workDir: pDir,
      cCode: `${task.realDeps}\n${text}\n`,
      wrapper: task.realExeWrapper,
      ioPairs: task.realIoPairs,
      opt: 'O0',
    });
    results[pres] = r.state;
  }
  return {
    id: `${task.id}-${opt}`,
    opt,
    original: 'PASS',
    engine: parsed.engine ?? null,
    raw: results.raw,
    clean: results.clean,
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
