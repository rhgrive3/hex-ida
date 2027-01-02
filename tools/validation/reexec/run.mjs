#!/usr/bin/env node
/**
 * HumanEval-Decompile re-executability lane for the Hex ARM64 WASM decompiler.
 *
 * For every frozen task x optimisation level (denominator frozen at
 * tasks.length * opts.length, never shrunk):
 *   1. build the original program (func_dep + func + test) for AArch64 at -O<n>
 *      without debug info, and run it under the AArch64 user-mode runner; the
 *      original must pass (corpus sanity, reported as ORIGINAL_FAIL otherwise);
 *   2. decompile `func0` through the shipped product path (`subject.mjs`, one
 *      child process per case) and record the exact engine that produced it;
 *   3. for each presentation (`raw`, `clean`), build func_dep + decompiled
 *      text + test at -O0 for AArch64 and run it; exit 0 within the time limit
 *      is PASS, everything else is a typed failure.
 *
 * WASM metrics count only results attributed to the WASM engine; a JS-routed
 * result is never credited to WASM. Nothing is skipped silently: every case
 * gets a receipt with a terminal state.
 *
 * Usage:
 *   node tools/validation/reexec/run.mjs --out <dir> [--corpus <corpus.json>]
 *     [--opts O0,O1,O2,O3] [--jobs N] [--limit N] [--resume]
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REEXEC_CASE_SCHEMA = 'hex-reexec-case/v1';
export const REEXEC_SUMMARY_SCHEMA = 'hex-reexec-summary/v1';
export const PRESENTATIONS = Object.freeze(['raw', 'clean']);
export const PRESENTATION_STATES = Object.freeze([
  'PASS', 'COMPILE_FAIL', 'RUN_FAIL', 'RUN_TIMEOUT', 'NO_OUTPUT', 'NOT_RUN',
]);

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SUBJECT = path.join(REPOSITORY_ROOT, 'tools/validation/reexec/subject.mjs');
const DEFAULT_CORPUS = path.join(REPOSITORY_ROOT, 'benchmarks/public/humaneval-decompile/corpus.json');

export const DEFAULT_TOOLCHAIN = Object.freeze({
  cc: process.env.HEX_REEXEC_CC || 'aarch64-linux-gnu-gcc',
  runner: process.env.HEX_REEXEC_RUNNER || 'qemu-aarch64',
  sysroot: process.env.HEX_REEXEC_SYSROOT || '/usr/aarch64-linux-gnu',
});

const COMPILE_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 10_000;
const SUBJECT_TIMEOUT_MS = 180_000;

function optionValue(args, name, fallback = null) {
  const i = args.indexOf(name);
  return i < 0 || i + 1 >= args.length ? fallback : args[i + 1];
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  fs.renameSync(tmp, file);
}

function tail(text, n = 2000) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(-n) : s;
}

function versionLine(cmd, args = ['--version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return String(r.stdout).split('\n')[0].trim() || null;
}

export function toolchainIdentity(toolchain = DEFAULT_TOOLCHAIN) {
  return {
    cc: toolchain.cc,
    ccVersion: versionLine(toolchain.cc),
    runner: toolchain.runner,
    runnerVersion: versionLine(toolchain.runner),
    sysroot: toolchain.sysroot,
    node: process.version,
  };
}

export function gitIdentity(root = REPOSITORY_ROOT) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=no'], { cwd: root, encoding: 'utf8' });
  const sha = head.status === 0 ? head.stdout.trim() : null;
  const dirtyEntries = status.status === 0 ? status.stdout.split('\n').filter(Boolean) : null;
  const dirty = dirtyEntries == null ? null : dirtyEntries.length > 0;
  // EP-018: a dirty tree is never attested as the clean commit.
  return { sha: dirty === false ? sha : null, headSha: sha, dirty, dirtyEntries: dirtyEntries ?? [] };
}

function runProcess(cmd, args, { cwd, timeoutMs, input = null } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, signal: null, timedOut: false, stdout: '', stderr: String(error) });
      return;
    }
    const cap = 16 * 1024 * 1024;
    child.stdout.on('data', (c) => { if (stdout.length < cap) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < cap) stderr += c; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (error) => { stderr += String(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

async function compileAarch64(toolchain, source, exe, opt, cwd) {
  const r = await runProcess(toolchain.cc, [`-${opt}`, '-U_FORTIFY_SOURCE', '-o', exe, source, '-lm'], { cwd, timeoutMs: COMPILE_TIMEOUT_MS });
  return { ok: r.code === 0 && !r.timedOut, timedOut: r.timedOut, log: tail(r.stderr) };
}

async function runAarch64(toolchain, exe, cwd) {
  const r = await runProcess(toolchain.runner, ['-L', toolchain.sysroot, exe], { cwd, timeoutMs: RUN_TIMEOUT_MS });
  return { ok: r.code === 0 && !r.timedOut, code: r.code, signal: r.signal, timedOut: r.timedOut, log: tail(`${r.stdout}\n${r.stderr}`, 1000) };
}

/** Joins the dataset header block, decompiled function text and test driver. */
export function composeRecompileUnit(task, decompiled) {
  return `${task.funcDep}\n${decompiled}\n\n${task.test}\n`;
}

export async function evaluatePresentation({ toolchain, task, text, dir, name }) {
  if (typeof text !== 'string' || !text.trim()) return { state: 'NO_OUTPUT' };
  const src = path.join(dir, `${name}.c`);
  const exe = path.join(dir, `${name}.elf`);
  fs.writeFileSync(src, composeRecompileUnit(task, text));
  const built = await compileAarch64(toolchain, src, exe, 'O0', dir);
  if (!built.ok) return { state: 'COMPILE_FAIL', log: built.log, timedOut: built.timedOut };
  const ran = await runAarch64(toolchain, exe, dir);
  if (ran.timedOut) return { state: 'RUN_TIMEOUT' };
  if (!ran.ok) return { state: 'RUN_FAIL', code: ran.code, signal: ran.signal, log: ran.log };
  return { state: 'PASS' };
}

async function runSubject(binary, functionName) {
  const r = await runProcess(process.execPath, [SUBJECT, binary, functionName], { cwd: REPOSITORY_ROOT, timeoutMs: SUBJECT_TIMEOUT_MS });
  if (r.timedOut) return { state: 'SUBJECT_TIMEOUT' };
  const line = String(r.stdout).trim().split('\n').filter(Boolean).pop();
  try {
    const parsed = JSON.parse(line);
    if (parsed?.schema !== 'hex-reexec-subject/v1') throw new Error('schema');
    return parsed;
  } catch {
    return { state: 'SUBJECT_ERROR', reason: tail(`${r.stdout}\n${r.stderr}`, 2000), code: r.code, signal: r.signal };
  }
}

export async function runOneCase({ task, opt, outDir, toolchain }) {
  const id = `${task.id}-${opt}`;
  const dir = path.join(outDir, 'work', id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const receipt = {
    schema: REEXEC_CASE_SCHEMA,
    id,
    task: task.id,
    opt,
    original: null,
    subject: null,
    engine: null,
    presentations: Object.fromEntries(PRESENTATIONS.map((p) => [p, { state: 'NOT_RUN' }])),
  };
  const origSrc = path.join(dir, 'original.c');
  const origExe = path.join(dir, 'original.elf');
  fs.writeFileSync(origSrc, `${task.funcDep}\n${task.func}\n\n${task.test}\n`);
  const built = await compileAarch64(toolchain, origSrc, origExe, opt, dir);
  if (!built.ok) {
    receipt.original = { state: 'BUILD_FAIL', log: built.log };
    return receipt;
  }
  const ran = await runAarch64(toolchain, origExe, dir);
  receipt.original = { state: ran.ok ? 'PASS' : 'ORIGINAL_FAIL', sha256: sha256(fs.readFileSync(origExe)) };
  if (!ran.ok) return receipt;

  const subject = await runSubject(origExe, task.funcName);
  receipt.subject = {
    state: subject.state,
    productEngineOnly: subject.productEngineOnly === true,
    completeness: subject.completeness ?? null,
    lossReasons: subject.lossReasons ?? [],
    telemetry: subject.telemetry ?? null,
    reason: subject.reason ?? null,
  };
  receipt.engine = subject.engine ?? null;
  if (subject.state !== 'DECOMPILED') return receipt;
  for (const p of PRESENTATIONS) {
    const codeText = String(subject[p] ?? '');
    receipt.presentations[p] = await evaluatePresentation({ toolchain, task, text: subject[p], dir, name: `recompiled-${p}` });
    receipt.presentations[p].registerLevel = /^\s*uint64 x\d+ = /m.test(codeText);
    receipt.presentations[p].gotoCount = (codeText.match(/\bgoto\s+[A-Za-z_]/g) || []).length;
    receipt.presentations[p].nzcvCount = (codeText.match(/\b__hex_nzcv\b/g) || []).length;
  }
  fs.writeFileSync(path.join(dir, 'decompiled-raw.c'), String(subject.raw ?? ''));
  fs.writeFileSync(path.join(dir, 'decompiled-clean.c'), String(subject.clean ?? ''));
  return receipt;
}

function rate(n, d) {
  return d > 0 ? Number((n / d).toFixed(6)) : null;
}

/** Aggregates receipts against the frozen denominator. Missing receipts count as failures. */
export function summarize({ receipts, denominator, opts }) {
  const byOpt = Object.fromEntries(opts.map((o) => [o, receipts.filter((r) => r.opt === o)]));
  const block = (rows, den) => {
    const engines = {};
    for (const r of rows) engines[r.engine ?? 'none'] = (engines[r.engine ?? 'none'] ?? 0) + 1;
    const out = {
      denominator: den,
      receipts: rows.length,
      originalPass: rows.filter((r) => r.original?.state === 'PASS').length,
      engines,
      wasmCoverage: rate(rows.filter((r) => r.engine === 'wasm').length, den),
    };
    for (const p of PRESENTATIONS) {
      const states = {};
      for (const r of rows) {
        const s = r.presentations?.[p]?.state ?? 'NOT_RUN';
        states[s] = (states[s] ?? 0) + 1;
      }
      const wasmPass = rows.filter((r) => r.engine === 'wasm' && r.presentations?.[p]?.state === 'PASS').length;
      const anyPass = rows.filter((r) => r.presentations?.[p]?.state === 'PASS').length;
      const wasmRows = rows.filter((r) => r.engine === 'wasm');
      const wasmRegisterLevel = wasmRows.filter((r) => r.presentations?.[p]?.registerLevel === true).length;
      const wasmGotoTotal = wasmRows.reduce((acc, r) => acc + (r.presentations?.[p]?.gotoCount ?? 0), 0);
      const wasmGotoFunctions = wasmRows.filter((r) => (r.presentations?.[p]?.gotoCount ?? 0) > 0).length;
      const wasmNzcvTotal = wasmRows.reduce((acc, r) => acc + (r.presentations?.[p]?.nzcvCount ?? 0), 0);
      const wasmNzcvFunctions = wasmRows.filter((r) => (r.presentations?.[p]?.nzcvCount ?? 0) > 0).length;
      out[p] = {
        states,
        wasmPass,
        wasmReexecRate: rate(wasmPass, den),
        productPass: anyPass,
        productReexecRate: rate(anyPass, den),
        wasmRegisterLevel,
        wasmRegisterLevelRate: rate(wasmRegisterLevel, wasmRows.length),
        wasmStructuredCount: wasmRows.length - wasmRegisterLevel,
        wasmGotoTotal,
        wasmGotoFunctions,
        wasmNzcvTotal,
        wasmNzcvFunctions,
      };
    }
    return out;
  };
  const perOptDen = denominator / opts.length;
  return {
    total: block(receipts, denominator),
    byOpt: Object.fromEntries(opts.map((o) => [o, block(byOpt[o], perOptDen)])),
  };
}

async function pool(items, jobs, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, jobs) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = path.resolve(optionValue(args, '--out', ''));
  if (!optionValue(args, '--out')) throw new Error('--out is required');
  const corpusFile = path.resolve(optionValue(args, '--corpus', DEFAULT_CORPUS));
  const corpusBytes = fs.readFileSync(corpusFile);
  const corpus = JSON.parse(corpusBytes);
  if (corpus.schema !== 'hex-reexec-corpus/v1') throw new Error('corpus schema mismatch');
  const opts = String(optionValue(args, '--opts', corpus.opts.join(','))).split(',').filter(Boolean);
  for (const o of opts) if (!corpus.opts.includes(o)) throw new Error(`unknown opt ${o}`);
  const limit = optionValue(args, '--limit') == null ? corpus.tasks.length : Number(optionValue(args, '--limit'));
  const jobs = Number(optionValue(args, '--jobs', String(os.availableParallelism?.() ?? os.cpus().length)));
  const resume = args.includes('--resume');
  const mergeOnly = args.includes('--merge');
  const shardArg = optionValue(args, '--shard', null);
  let shardIndex = null;
  let shardTotal = null;
  if (shardArg != null) {
    const m = /^(\d+)\/(\d+)$/.exec(String(shardArg).trim());
    if (!m) throw new Error(`invalid --shard format (expected <index>/<total>): ${shardArg}`);
    shardIndex = Number(m[1]);
    shardTotal = Number(m[2]);
    if (!Number.isInteger(shardTotal) || shardTotal < 1 || shardIndex < 0 || shardIndex >= shardTotal) {
      throw new Error(`invalid --shard range: ${shardArg}`);
    }
  }
  const tasks = corpus.tasks.slice(0, limit);
  const fullDenominator = tasks.length === corpus.tasks.length && opts.length === corpus.opts.length;
  const toolchain = DEFAULT_TOOLCHAIN;
  const identity = toolchainIdentity(toolchain);
  if (!mergeOnly && (!identity.ccVersion || !identity.runnerVersion)) {
    throw new Error(`toolchain unavailable: ${JSON.stringify(identity)}`);
  }

  const casesDir = path.join(outDir, 'cases');
  fs.mkdirSync(casesDir, { recursive: true });
  const items = tasks.flatMap((task) => opts.map((opt) => ({ task, opt })));

  if (!mergeOnly) {
    const targetItems = shardTotal != null
      ? items.filter((_, idx) => idx % shardTotal === shardIndex)
      : items;
    let done = 0;
    const started = Date.now();
    await pool(targetItems, jobs, async ({ task, opt }) => {
      const file = path.join(casesDir, `${task.id}-${opt}.json`);
      if (resume && fs.existsSync(file)) { done++; return; }
      let receipt;
      try {
        receipt = await runOneCase({ task, opt, outDir, toolchain });
      } catch (error) {
        receipt = { schema: REEXEC_CASE_SCHEMA, id: `${task.id}-${opt}`, task: task.id, opt, harnessError: String(error?.stack || error), presentations: {} };
      }
      atomicWriteJson(file, receipt);
      done++;
      if (done % 25 === 0 || done === targetItems.length) {
        const tag = shardTotal != null ? ` shard ${shardIndex}/${shardTotal}` : '';
        process.stderr.write(`[reexec${tag}] ${done}/${targetItems.length} (${Math.round((Date.now() - started) / 1000)}s)\n`);
      }
    });
    if (shardTotal != null) {
      console.log(JSON.stringify({ shard: `${shardIndex}/${shardTotal}`, completed: targetItems.length }));
      return;
    }
  }

  const receipts = items.map(({ task, opt }) => {
    const file = path.join(casesDir, `${task.id}-${opt}.json`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  });
  const wasmBytes = fs.readFileSync(path.join(REPOSITORY_ROOT, 'wasm/hex_engine.wasm'));
  const summary = {
    schema: REEXEC_SUMMARY_SCHEMA,
    suite: optionValue(args, '--suite', null) || corpus.suite || 'humaneval-decompile-c-aarch64',
    measuredAt: new Date().toISOString(),
    denominatorFrozen: fullDenominator,
    denominator: items.length,
    provenance: {
      git: gitIdentity(),
      corpus: { path: path.relative(REPOSITORY_ROOT, corpusFile), sha256: sha256(corpusBytes), source: corpus.source },
      wasm: { path: 'wasm/hex_engine.wasm', sha256: sha256(wasmBytes), bytes: wasmBytes.length },
      toolchain: identity,
      recompileFlags: '-O0 -U_FORTIFY_SOURCE -lm',
    },
    metrics: summarize({ receipts, denominator: items.length, opts }),
    harnessErrors: receipts.filter((r) => r.harnessError).map((r) => r.id),
  };
  atomicWriteJson(path.join(outDir, 'summary.json'), summary);
  const t = summary.metrics.total;
  console.log(JSON.stringify({
    denominator: summary.denominator,
    denominatorFrozen: summary.denominatorFrozen,
    originalPass: t.originalPass,
    engines: t.engines,
    rawWasmReexec: `${t.raw.wasmPass}/${summary.denominator} (${t.raw.wasmReexecRate})`,
    cleanWasmReexec: `${t.clean.wasmPass}/${summary.denominator} (${t.clean.wasmReexecRate})`,
    harnessErrors: summary.harnessErrors.length,
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
  });
}
