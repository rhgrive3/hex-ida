#!/usr/bin/env node
/**
 * BringUpBench ARM64 function-level re-executability harness.
 *
 * For each real-world C project in toddmaustin/bringup-bench (pinned SHA),
 * cross-compiles to AArch64 (`TARGET=host`), verifies original execution under
 * qemu-aarch64 to obtain a golden stdout SHA-256, enumerates every defined
 * global text function in the project's object files (excluding main/_start),
 * decompiles each function from the linked ELF through the shipped WASM product
 * path (tools/validation/reexec/subject.mjs), recompiles the decompiled C into
 * a replacement object, weakens the original symbol via objcopy, relinks the
 * full application, and verifies exit code 0 + exact stdout SHA-256 match.
 * A function that only traps is linked first: if the program still passes, the
 * function never ran and its PASS says nothing about the decompiled C.
 */
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SUBJECT_SCRIPT = path.join(__dirname, 'subject.mjs');

export const BRINGUP_SCHEMA = 'hex-bringup-bench-summary/v1';
export const BRINGUP_CASE_SCHEMA = 'hex-bringup-bench-case/v1';
export const PINNED_BRINGUP_SHA = '604470a1d23d37f94be08a750813b3b3d6049c8c';

export function parseBenchmarksList(makefileText) {
  const m = String(makefileText || '').match(/^BMARKS\s*=\s*(.+)$/m);
  if (!m) return [];
  return m[1]
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseLocalObjs(projMakefileText) {
  const m = String(projMakefileText || '').match(/^LOCAL_OBJS\s*=\s*(.+)$/m);
  if (!m) return [];
  return m[1]
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith('.o'));
}

export function parseDefinedGlobalFunctions(nmOutput) {
  const funcs = [];
  const skip = new Set(['main', '_start', '__libc_csu_init', '__libc_csu_fini', '_init', '_fini']);
  for (const line of String(nmOutput || '').split(/\r?\n/)) {
    const m = line.trim().match(/^[0-9a-fA-F]+\s+T\s+([A-Za-z_][A-Za-z0-9_]*)$/);
    if (!m) continue;
    const sym = m[1];
    if (skip.has(sym) || sym.startsWith('libmin_') || sym.startsWith('libtarg_')) continue;
    funcs.push(sym);
  }
  return Array.from(new Set(funcs)).sort();
}

export function buildBringupDecompiledSource(code) {
  const body = String(code || '').trim();
  if (!body) return '';
  const prelude = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    '#include <stdbool.h>',
  ].join('\n');
  return `${prelude}\n${body}\n`;
}

export function summarizeBringupReceipts(receipts, meta = {}) {
  const rawStates = {};
  const cleanStates = {};
  const engines = {};
  const projects = new Set();
  let originalPass = 0;
  let rawWasmPass = 0;
  let cleanWasmPass = 0;
  // A PASS of a function that never ran is not evidence. Report the functions
  // that did run on their own; the totals above keep their denominator.
  const executed = { yes: 0, no: 0, unknown: 0 };
  const executedRawStates = {};
  const executedCleanStates = {};
  // PR #10300: a JS receipt must not dilute a WASM-only success rate.
  // Preserve all-engine counts and the original full-suite denominator.
  let executedWasm = 0;
  let executedRawWasmPass = 0;
  let executedCleanWasmPass = 0;

  for (const r of receipts) {
    if (!r || typeof r !== 'object') continue;
    if (r.project) projects.add(r.project);
    const eng = r.engine || 'unknown';
    engines[eng] = (engines[eng] || 0) + 1;
    if (r.original === 'PASS') {
      originalPass++;
      const rs = r.raw || 'NO_OUTPUT';
      const cs = r.clean || 'NO_OUTPUT';
      rawStates[rs] = (rawStates[rs] || 0) + 1;
      cleanStates[cs] = (cleanStates[cs] || 0) + 1;
      if (eng === 'wasm' && rs === 'PASS') rawWasmPass++;
      if (eng === 'wasm' && cs === 'PASS') cleanWasmPass++;
      executed[r.executed === true ? 'yes' : r.executed === false ? 'no' : 'unknown']++;
      if (r.executed === true) {
        if (eng === 'wasm') executedWasm++;
        executedRawStates[rs] = (executedRawStates[rs] || 0) + 1;
        executedCleanStates[cs] = (executedCleanStates[cs] || 0) + 1;
        if (eng === 'wasm' && rs === 'PASS') executedRawWasmPass++;
        if (eng === 'wasm' && cs === 'PASS') executedCleanWasmPass++;
      }
    }
  }

  return {
    schema: BRINGUP_SCHEMA,
    suite: 'bringup-bench-aarch64',
    opt: meta.opt || 'O2',
    measuredAt: new Date().toISOString(),
    bringupSha: meta.bringupSha || PINNED_BRINGUP_SHA,
    projectCount: projects.size,
    totalFunctions: receipts.length,
    originalPass,
    rawWasmPass,
    cleanWasmPass,
    rawWasmRate: originalPass > 0 ? Number(((rawWasmPass / originalPass) * 100).toFixed(2)) : 0,
    cleanWasmRate: originalPass > 0 ? Number(((cleanWasmPass / originalPass) * 100).toFixed(2)) : 0,
    engines,
    rawStates,
    cleanStates,
    executed,
    executedWasm,
    executedRawWasmPass,
    executedCleanWasmPass,
    executedRawWasmRate: executedWasm > 0 ? Number(((executedRawWasmPass / executedWasm) * 100).toFixed(2)) : 0,
    executedCleanWasmRate: executedWasm > 0 ? Number(((executedCleanWasmPass / executedWasm) * 100).toFixed(2)) : 0,
    executedRawStates,
    executedCleanStates,
    provenance: meta.provenance || null,
  };
}

// REG-BRINGUP-NOT-EXECUTED (tests/public-benchmark/bringup-bench.test.mjs): at
// main f0efd2469, 306 of 317 functions passed after every body was replaced by
// __builtin_trap(). `--redefine-sym f=g` also renamed the calls inside the
// object that defines f, so `main` kept calling the original. A weak original
// keeps the name, and the linker binds every call to the replacement.
export function overrideSymbolArgs(sym, input, output) {
  return ['--weaken-symbol', sym, input, output];
}

// REG-BRINGUP-ADDRESS (tests/public-benchmark/bringup-bench.test.mjs):
// printing &f changes stdout after relinking even without calling f. Require
// both a dedicated fd 3 marker and the probe exit code. An ordinary crash,
// output mismatch or timeout proves nothing about the replacement's entry.
// PR #10300: bind the observed entry to this replacement. Another program
// writing a previous probe's marker on fd 3 and exiting 86 is inconclusive.
export const newTrapMarker = () => 'hex-ida:bringup:' + crypto.randomUUID();
const TRAP_EXIT = 86;
export const TRAP_BODY = (sym, marker) => `
#include <unistd.h>
void ${sym}(void) {
  static const char marker[] = "${marker}";
  if (write(3, marker, sizeof(marker) - 1) != sizeof(marker) - 1) _exit(87);
  _exit(${TRAP_EXIT});
}`;

export function confirmedTrapHit(result, marker) {
  return !!marker && !result.error && !result.signal && result.status === TRAP_EXIT &&
    result.output?.[3]?.toString() === marker;
}

export function executedFromTrap(state) {
  if (state === 'TRAP_HIT') return true;
  return state === 'PASS' ? false : null;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function gitProvenance() {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const dirtyOut = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  return {
    git: {
      sha,
      headSha: sha,
      dirty: dirtyOut.length > 0,
      dirtyEntries: dirtyOut ? dirtyOut.split('\n').slice(0, 20) : [],
    },
  };
}

function runQemu(elfPath, timeoutMs = 20000, marker = null) {
  const res = spawnSync('qemu-aarch64', ['-L', '/usr/aarch64-linux-gnu', elfPath], {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    ...(marker && { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }),
  });
  if (confirmedTrapHit(res, marker)) return { status: 'TRAP_HIT' };
  if (res.error && res.error.code === 'ETIMEDOUT') {
    return { status: 'TIMEOUT', exitCode: null, stdoutHash: null, stderr: 'timeout' };
  }
  if (res.status !== 0) {
    return {
      status: 'FAIL',
      exitCode: res.status,
      signal: res.signal || null,
      stdoutHash: null,
      stderr: String(res.stderr || '').slice(0, 300),
    };
  }
  return {
    status: 'OK',
    exitCode: 0,
    stdoutHash: sha256(res.stdout || Buffer.alloc(0)),
    stderr: '',
  };
}

function evaluatePresentation({
  code,
  sym,
  ownerObj,
  allLocalObjs,
  projDir,
  bringupDir,
  workDir,
  origStdoutHash,
  marker,
  label,
}) {
  const src = buildBringupDecompiledSource(code);
  if (!src) return { state: 'NO_OUTPUT', log: 'empty output' };

  const cPath = path.join(workDir, `${sym}_${label}.c`);
  const decObj = path.join(workDir, `${sym}_${label}.o`);
  const redefObj = path.join(workDir, `${path.basename(ownerObj, '.o')}_${sym}_${label}_redef.o`);
  const relinkElf = path.join(workDir, `${sym}_${label}.elf`);
  fs.writeFileSync(cPath, src);

  const cc = spawnSync('aarch64-linux-gnu-gcc', ['-O0', '-w', '-c', cPath, '-o', decObj], {
    encoding: 'utf8',
    timeout: 20000,
  });
  if (cc.status !== 0) {
    return { state: 'COMPILE_FAIL', log: String(cc.stderr || '').slice(0, 400) };
  }

  const oc = spawnSync(
    'aarch64-linux-gnu-objcopy',
    overrideSymbolArgs(sym, path.join(projDir, ownerObj), redefObj),
    { encoding: 'utf8', timeout: 10000 }
  );
  if (oc.status !== 0) {
    return { state: 'LINK_FAIL', log: `objcopy failed: ${String(oc.stderr || '').slice(0, 200)}` };
  }

  const linkInputs = [decObj];
  for (const obj of allLocalObjs) {
    linkInputs.push(obj === ownerObj ? redefObj : path.join(projDir, obj));
  }
  linkInputs.push(
    path.join(bringupDir, 'target', 'libtarg.o'),
    path.join(bringupDir, 'common', 'libmin.a'),
    '-lm'
  );

  const ld = spawnSync('aarch64-linux-gnu-gcc', ['-o', relinkElf, ...linkInputs], {
    encoding: 'utf8',
    timeout: 20000,
  });
  if (ld.status !== 0) {
    return { state: 'LINK_FAIL', log: String(ld.stderr || '').slice(0, 400) };
  }

  const run = runQemu(relinkElf, 20000, marker);
  if (run.status === 'TRAP_HIT') return { state: 'TRAP_HIT', log: '' };
  if (run.status === 'TIMEOUT') return { state: 'RUN_TIMEOUT', log: 'qemu timeout' };
  if (run.status !== 'OK') {
    return {
      state: 'RUN_FAIL',
      log: `exit=${run.exitCode} sig=${run.signal || ''} ${run.stderr}`.trim(),
    };
  }
  if (run.stdoutHash !== origStdoutHash) {
    return { state: 'RUN_FAIL', log: 'stdout mismatch' };
  }
  return { state: 'PASS', log: '' };
}

function parseArgs(argv) {
  const args = {
    bringupDir: '',
    opt: 'O2',
    out: '',
    shard: '',
    merge: false,
    projects: '',
    maxFuncsPerProject: 0,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bringup-dir') args.bringupDir = argv[++i];
    else if (a === '--opt') args.opt = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--shard') args.shard = argv[++i];
    else if (a === '--merge') args.merge = true;
    else if (a === '--projects') args.projects = argv[++i];
    else if (a === '--max-funcs-per-project') args.maxFuncsPerProject = Number(argv[++i] || 0);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.out) {
    console.error('Usage: run-bringup-bench.mjs --bringup-dir <dir> --out <dir> [--opt O2] [--shard k/n] [--merge]');
    process.exit(1);
  }
  const casesDir = path.join(args.out, 'cases');
  fs.mkdirSync(casesDir, { recursive: true });

  if (args.merge) {
    const receipts = fs
      .readdirSync(casesDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(casesDir, f), 'utf8')));
    let bringupSha = PINNED_BRINGUP_SHA;
    if (args.bringupDir && fs.existsSync(path.join(args.bringupDir, '.git'))) {
      bringupSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: args.bringupDir, encoding: 'utf8' }).trim();
    }
    const summary = summarizeBringupReceipts(receipts, {
      opt: args.opt,
      bringupSha,
      provenance: gitProvenance(),
    });
    fs.writeFileSync(path.join(args.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (!args.bringupDir) {
    console.error('--bringup-dir is required');
    process.exit(1);
  }

  const rootMakefile = fs.readFileSync(path.join(args.bringupDir, 'Makefile'), 'utf8');
  let bmarks = parseBenchmarksList(rootMakefile);
  if (args.projects) {
    const want = new Set(args.projects.split(',').map((s) => s.trim()).filter(Boolean));
    bmarks = bmarks.filter((b) => want.has(b));
  }

  let shardIdx = 0;
  let shardTotal = 1;
  if (args.shard) {
    const [k, n] = args.shard.split('/').map(Number);
    shardIdx = k;
    shardTotal = n;
  }
  const myBmarks = bmarks.filter((_, idx) => idx % shardTotal === shardIdx);
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bringup-reexec-'));

  let builtCommon = false;
  for (const proj of myBmarks) {
    const projDir = path.join(args.bringupDir, proj);
    const mkPath = path.join(projDir, 'Makefile');
    if (!fs.existsSync(mkPath)) continue;
    const mkText = fs.readFileSync(mkPath, 'utf8');
    const localObjs = parseLocalObjs(mkText);
    if (!localObjs.length) continue;

    // Build project for AArch64 (clean only local objects after libmin.a is built once)
    const makeTarget = builtCommon ? ['build'] : ['clean', 'build'];
    const mkRes = spawnSync(
      'make',
      [
        'TARGET=host',
        'TARGET_CC=aarch64-linux-gnu-gcc',
        'TARGET_AR=aarch64-linux-gnu-ar',
        // With -fipa-ra a caller keeps values in registers that it saw the
        // original callee leave alone. A replacement only follows the ABI.
        `OPT_CFLAGS=-${args.opt} -fno-ipa-ra`,
        ...makeTarget,
      ],
      { cwd: projDir, encoding: 'utf8', timeout: 60000 }
    );
    if (mkRes.status !== 0) {
      const receipt = {
        schema: BRINGUP_CASE_SCHEMA,
        id: `${proj}::__build__-${args.opt}`,
        project: proj,
        symbol: '__build__',
        opt: args.opt,
        original: 'BUILD_FAIL',
        engine: 'none',
        raw: 'SKIP',
        clean: 'SKIP',
        rawLog: String(mkRes.stderr || mkRes.stdout || '').slice(0, 400),
        cleanLog: '',
      };
      fs.writeFileSync(path.join(casesDir, `${proj}__build.json`), `${JSON.stringify(receipt, null, 2)}\n`);
      continue;
    }
    builtCommon = true;

    const exePath = path.join(projDir, `${proj}.host`);
    if (!fs.existsSync(exePath)) continue;

    const origRun = runQemu(exePath, 20000);
    if (origRun.status !== 'OK') {
      const receipt = {
        schema: BRINGUP_CASE_SCHEMA,
        id: `${proj}::__orig__-${args.opt}`,
        project: proj,
        symbol: '__orig__',
        opt: args.opt,
        original: origRun.status === 'TIMEOUT' ? 'ORIG_TIMEOUT' : 'ORIG_FAIL',
        engine: 'none',
        raw: 'SKIP',
        clean: 'SKIP',
        rawLog: origRun.stderr,
        cleanLog: '',
      };
      fs.writeFileSync(path.join(casesDir, `${proj}__orig.json`), `${JSON.stringify(receipt, null, 2)}\n`);
      continue;
    }

    // Collect defined global functions per local .o
    const funcOwners = [];
    for (const obj of localObjs) {
      const objPath = path.join(projDir, obj);
      if (!fs.existsSync(objPath)) continue;
      const nm = spawnSync('aarch64-linux-gnu-nm', ['--defined-only', '-g', objPath], {
        encoding: 'utf8',
        timeout: 10000,
      });
      if (nm.status !== 0) continue;
      for (const sym of parseDefinedGlobalFunctions(nm.stdout)) {
        funcOwners.push({ sym, ownerObj: obj });
      }
    }

    const targets = args.maxFuncsPerProject > 0 ? funcOwners.slice(0, args.maxFuncsPerProject) : funcOwners;
    const projWork = path.join(tmpBase, proj);
    fs.mkdirSync(projWork, { recursive: true });

    for (const { sym, ownerObj } of targets) {
      const subj = spawnSync(process.execPath, [SUBJECT_SCRIPT, exePath, sym], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 32 * 1024 * 1024,
      });
      let engine = 'error';
      let rawCode = '';
      let cleanCode = '';
      let subjErr = '';
      if (subj.status === 0) {
        try {
          const parsed = JSON.parse(subj.stdout);
          engine = parsed.engine || 'unknown';
          rawCode = typeof parsed.raw === 'string' ? parsed.raw : (parsed.raw?.text || '');
          cleanCode = typeof parsed.clean === 'string' ? parsed.clean : (parsed.clean?.text || '');
        } catch (e) {
          subjErr = `json parse error: ${e.message}`;
        }
      } else {
        subjErr = String(subj.stderr || subj.stdout || '').slice(0, 300);
      }

      const evaluate = (code, label, marker = null) => evaluatePresentation({
        marker,
        code,
        sym,
        ownerObj,
        allLocalObjs: localObjs,
        projDir,
        bringupDir: args.bringupDir,
        workDir: projWork,
        origStdoutHash: origRun.stdoutHash,
        label,
      });
      const marker = newTrapMarker();
      const trapEval = evaluate(TRAP_BODY(sym, marker), 'trap', marker);
      const rawEval = rawCode ? evaluate(rawCode, 'raw') : { state: 'NO_OUTPUT', log: subjErr || 'empty raw' };
      const cleanEval = cleanCode ? evaluate(cleanCode, 'clean') : { state: 'NO_OUTPUT', log: subjErr || 'empty clean' };

      const caseId = `${proj}__${sym}-${args.opt}`;
      const receipt = {
        schema: BRINGUP_CASE_SCHEMA,
        id: caseId,
        project: proj,
        symbol: sym,
        opt: args.opt,
        original: 'PASS',
        engine,
        executed: executedFromTrap(trapEval.state),
        trap: trapEval.state,
        trapLog: trapEval.log,
        raw: rawEval.state,
        clean: cleanEval.state,
        rawLog: rawEval.log,
        cleanLog: cleanEval.log,
      };
      fs.writeFileSync(path.join(casesDir, `${caseId}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    }
  }

  fs.rmSync(tmpBase, { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
