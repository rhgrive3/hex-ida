#!/usr/bin/env node
/**
 * Reference lane: re-executability of the *published* IDA Pro (Hex-Rays)
 * x86-64 pseudo-C shipped in the HumanEval-Decompile corpus.
 *
 * This is not a native IDA run and not an ARM64 measurement. Each artifact is
 * joined with the dataset headers, `ida-compat.h` (hex compat header v1) and
 * the test driver, built with the host x86-64 GCC at -O0 and run natively.
 * The original program is built and run first as a corpus sanity check.
 *
 * Usage: node tools/validation/reexec/run-ida.mjs --out <dir> [--jobs N]
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIdentity } from './run.mjs';

export const IDA_SUMMARY_SCHEMA = 'hex-reexec-ida-reference-summary/v1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const COMPAT = path.join(ROOT, 'tools/validation/reexec/ida-compat.h');
const CC = process.env.HEX_REEXEC_HOST_CC || 'gcc';

function opt(args, name, fallback = null) {
  const i = args.indexOf(name);
  return i < 0 || i + 1 >= args.length ? fallback : args[i + 1];
}

function run(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      resolve({ code, timedOut, log: out.slice(-1500) });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      out += String(err);
      finish(null);
      return;
    }
    child.stdout.on('data', (c) => { if (out.length < 1 << 20) out += c; });
    child.stderr.on('data', (c) => { if (out.length < 1 << 20) out += c; });
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (err) => { out += String(err); finish(null); });
    child.on('close', (code) => { finish(code); });
  });
}

async function buildAndRun(dir, name, source) {
  const src = path.join(dir, `${name}.c`);
  const exe = path.join(dir, `${name}.out`);
  fs.writeFileSync(src, source);
  const b = await run(CC, ['-O0', '-o', exe, src, '-lm'], { cwd: dir, timeoutMs: 60_000 });
  if (b.code !== 0 || b.timedOut) return { state: 'COMPILE_FAIL', log: b.log };
  const r = await run(exe, [], { cwd: dir, timeoutMs: 10_000 });
  if (r.timedOut) return { state: 'RUN_TIMEOUT' };
  return r.code === 0 ? { state: 'PASS' } : { state: 'RUN_FAIL', code: r.code, log: r.log };
}

export function idaUnit(task, pseudo) {
  return `#include "${COMPAT}"\n${task.funcDep}\n${pseudo}\n\n${task.test}\n`;
}

export function buildIdaReferenceSummary({ corpus, engine, opts, receipts, provenance }) {
  const count = (rows, pred) => rows.filter(pred).length;
  const block = (rows) => {
    const states = {};
    for (const r of rows) states[r.state] = (states[r.state] ?? 0) + 1;
    return {
      denominator: rows.length,
      originalPass: count(rows, (r) => r.original === 'PASS'),
      pass: count(rows, (r) => r.state === 'PASS'),
      reexecRate: rows.length > 0 ? Number((count(rows, (r) => r.state === 'PASS') / rows.length).toFixed(6)) : 0,
      states,
      compatLimited: count(rows, (r) => r.compatLimited),
    };
  };
  return {
    schema: IDA_SUMMARY_SCHEMA,
    suite: `${corpus.suite || 'humaneval-decompile-c-aarch64'}-x86_64-published-${engine}`,
    engine,
    artifactArch: 'x86_64',
    targetArch: corpus.arch || 'aarch64',
    archMatch: false,
    validForArm64Supremacy: false,
    measuredAt: new Date().toISOString(),
    claimScope: `published ${engine === 'ghidra' ? 'Ghidra' : 'IDA Pro'} x86-64 artifact under hex compat header v1; not a native run; not ARM64`,
    provenance,
    total: block(receipts),
    byOpt: Object.fromEntries(opts.map((o) => [o, block(receipts.filter((r) => r.opt === o))])),
    receipts: receipts.map(({ log, ...r }) => r),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const out = path.resolve(opt(args, '--out', ''));
  if (!opt(args, '--out')) throw new Error('--out is required');
  const jobs = Number(opt(args, '--jobs', String(os.availableParallelism?.() ?? 4)));
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error(`invalid --jobs: ${jobs}`);
  const engine = opt(args, '--engine', 'ida');
  if (engine !== 'ida' && engine !== 'ghidra') throw new Error(`unknown engine ${engine}`);
  const corpusFile = path.resolve(opt(args, '--corpus', path.join(ROOT, 'benchmarks/public/humaneval-decompile/corpus.json')));
  const corpusBytes = fs.readFileSync(corpusFile);
  const corpus = JSON.parse(corpusBytes);
  const opts = String(opt(args, '--opts', corpus.opts.join(','))).split(',').filter(Boolean);
  for (const o of opts) if (!corpus.opts.includes(o)) throw new Error(`unknown opt ${o}`);
  const limit = opt(args, '--limit') == null ? corpus.tasks.length : Number(opt(args, '--limit'));
  const items = corpus.tasks.slice(0, limit).flatMap((task) => opts.map((o) => ({ task, o })));
  const receipts = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next < items.length) {
      const i = next++;
      const { task, o } = items[i];
      const dir = path.join(out, 'work', `${task.id}-${o}`);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      const pseudo = engine === 'ghidra' ? (task.ghidraX86_64Pseudo?.[o] ?? null) : (task.idaX86_64Pseudo?.[o] ?? null);
      const original = await buildAndRun(dir, 'original', `${task.funcDep}\n${task.func}\n\n${task.test}\n`);
      const ida = typeof pseudo === 'string' && pseudo.trim()
        ? await buildAndRun(dir, 'ida', idaUnit(task, pseudo))
        : { state: 'NO_OUTPUT' };
      receipts[i] = {
        id: `${task.id}-${o}`, opt: o, original: original.state, state: ida.state,
        compatLimited: /\.m128[a-z]?_[a-z0-9]+/.test(pseudo ?? ''),
        log: ida.log ?? null,
      };
    }
  }));
  const summary = buildIdaReferenceSummary({
    corpus,
    engine,
    opts,
    receipts,
    provenance: {
      git: gitIdentity(),
      corpus: { sha256: createHash('sha256').update(corpusBytes).digest('hex'), source: corpus.source },
      compatHeaderSha256: createHash('sha256').update(fs.readFileSync(COMPAT)).digest('hex'),
      hostCc: String(spawnSync(CC, ['--version'], { encoding: 'utf8' }).stdout ?? '').split('\n')[0] || null,
    },
  });
  const file = path.join(out, 'summary.json');
  const tmp = `${file}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`);
  fs.renameSync(tmp, file);
  console.log(JSON.stringify({ total: summary.total, byOpt: Object.fromEntries(Object.entries(summary.byOpt).map(([k, v]) => [k, `${v.pass}/${v.denominator}`])) }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
}
