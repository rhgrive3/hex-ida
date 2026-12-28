#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signalOwnedProcessTree } from './run-quiet-command.mjs';
import { compilerCommand } from '../tools/ci/compiler-cache.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CPP_SRC_DIR = path.join(ROOT, 'cpp', 'src');
const CPP_INC_DIR = path.join(ROOT, 'cpp', 'include');
const CPP_TESTS_DIR = path.join(ROOT, 'cpp', 'tests');

/*
 * A test that drives external compilers (for example the x86-64 ISA execution
 * oracle) may declare a longer run budget in its source:
 *   // hex-native-timeout-ms: 240000
 * The budget only extends the run time limit; it never lowers the global
 * --timeout-ms and is capped so that a hung test still fails.
 */
const MAX_DECLARED_TEST_TIMEOUT_MS = 600_000;
function resolveTestTimeoutMs(testPath, defaultTimeoutMs) {
  let src = '';
  try {
    src = fs.readFileSync(testPath, 'utf8');
  } catch {
    return defaultTimeoutMs;
  }
  const m = /^\s*\/\/\s*hex-native-timeout-ms:\s*(\d+)\s*$/m.exec(src);
  if (!m) return defaultTimeoutMs;
  const declared = Math.min(Number.parseInt(m[1], 10), MAX_DECLARED_TEST_TIMEOUT_MS);
  return Number.isFinite(declared) && declared > defaultTimeoutMs ? declared : defaultTimeoutMs;
}

function parseArgs(argv) {
  let filter = null;
  let jobs = Math.max(1, Math.min(os.cpus().length || 4, 8));
  let timeoutMs = 60_000;
  let sanitize = false;
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--sanitize' && inline == null) { sanitize = true; continue; }
    if (!['--jobs','--timeout-ms','--filter'].includes(flag)) throw Error(`Unknown option: ${flag}`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith('--')) throw Error(`Missing value for ${flag}`);
    if (flag === '--filter') { filter = value; continue; }
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < (flag === '--jobs' ? 1 : 1000) || n > 2147483647)
      throw Error(`Invalid value for ${flag}: ${value}`);
    if (flag === '--jobs') jobs = n;
    else timeoutMs = n;
  }
  return { filter, jobs, timeoutMs, sanitize };
}

function resolveCompiler() {
  const candidates = process.env.CXX ? [process.env.CXX] : ['clang++', 'g++'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (!res.error && res.status === 0) return bin;
  }
  throw new Error(`No C++20 compiler found (tried: ${candidates.join(', ')})`);
}

function walkCppFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCppFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.cpp')) {
      out.push(full);
    }
  }
  return out;
}

function isNativeLibrarySource(filePath) {
  const base = path.basename(filePath);
  // Exclude WASM-only entrypoints (*_wasm.cpp) and 32-bit WASM alignas(4) IDA ABI units (ida_*.cpp).
  if (base.endsWith('_wasm.cpp')) return false;
  if (base.startsWith('ida_')) return false;
  return true;
}

function createWorkDir() {
  const runId = `run-${process.pid}-${Date.now()}`;
  const cacheBase = path.join(ROOT, '.cache', 'cpp-native-tests');
  try {
    fs.mkdirSync(cacheBase, { recursive: true });
    const dir = path.join(cacheBase, runId);
    fs.mkdirSync(dir, { recursive: true });
    return { dir, cacheBase, createdInCache: true };
  } catch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-cpp-native-'));
    return { dir, cacheBase: null, createdInCache: false };
  }
}

function cleanupWorkDir(work) {
  if (!work) return;
  try {
    fs.rmSync(work.dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
  if (work.createdInCache && work.cacheBase) {
    try {
      const remaining = fs.readdirSync(work.cacheBase);
      if (remaining.length === 0) fs.rmdirSync(work.cacheBase);
    } catch {
      // ignore
    }
  }
}

// CLI-02 / B-R8-004: a compiler may itself launch a linker. The
// workspace remains in use until all active children close.
const active = new Set();
let interrupted = null;

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? ROOT,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    active.add(child);
    child.once('close', () => active.delete(child));
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    let timer = null;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        signalOwnedProcessTree(child, 'SIGKILL');
      }, opts.timeoutMs);
    }

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: null,
        signal: null,
        timedOut,
        error: err,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({
        code,
        signal,
        timedOut,
        error: null,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  const settled = await Promise.allSettled(workers);
  const failed = settled.find(item => item.status === 'rejected');
  if (failed) throw failed.reason;
  if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
  return results;
}

function formatSnippet(text, maxLines = 10, { tail = false } = {}) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return '';
  if (tail) {
    // A timed-out test is killed mid-run: its last lines show where it stalled.
    const shown = lines.slice(-maxLines).map((l) => `    ${l}`);
    if (lines.length > maxLines) shown.unshift(`    ... (${lines.length - maxLines} earlier lines)`);
    return shown.join('\n');
  }
  const shown = lines.slice(0, maxLines).map((l) => `    ${l}`);
  if (lines.length > maxLines) {
    shown.push(`    ... (${lines.length - maxLines} more lines)`);
  }
  return shown.join('\n');
}

async function main() {
  const startedAll = Date.now();
  const { filter, jobs, timeoutMs, sanitize } = parseArgs(process.argv.slice(2));
  const cxx = resolveCompiler();
  const commonFlags = [
    '-std=c++20',
    '-O1',
    ...(sanitize ? ['-fsanitize=address,undefined', '-fno-omit-frame-pointer'] : []),
    `-I${CPP_INC_DIR}`,
    `-I${CPP_SRC_DIR}`,
  ];
  const runEnv = sanitize
    ? {
        ...process.env,
        ASAN_OPTIONS: process.env.ASAN_OPTIONS || 'detect_leaks=0:halt_on_error=1',
        UBSAN_OPTIONS: process.env.UBSAN_OPTIONS || 'print_stacktrace=1:halt_on_error=1',
      }
    : process.env;

  const allTests = fs.readdirSync(CPP_TESTS_DIR)
    .filter((name) => name.endsWith('_native.cpp'))
    .sort()
    .map((name) => path.join(CPP_TESTS_DIR, name));

  const selectedTests = filter
    ? allTests.filter((t) => path.basename(t).includes(filter))
    : allTests;

  if (selectedTests.length === 0) {
    console.error(`No *_native.cpp tests matched${filter ? ` filter "${filter}"` : ''}.`);
    process.exit(1);
  }

  const libSources = walkCppFiles(CPP_SRC_DIR)
    .filter(isNativeLibrarySource)
    .sort();

  const work = createWorkDir();
  const onSignal = (sig) => {
    interrupted ??= sig;
    for (const child of active) signalOwnedProcessTree(child, 'SIGKILL');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    console.log(`[cpp-native] Compiler: ${cxx}${sanitize ? ' (ASan+UBSan)' : ''} | Jobs: ${jobs} | Library units: ${libSources.length} | Tests: ${selectedTests.length}`);

    // 1. Compile shared native library objects in parallel.
    const objDir = path.join(work.dir, 'obj');
    const binDir = path.join(work.dir, 'bin');
    fs.mkdirSync(objDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const compileResults = await mapPool(libSources, jobs, async (srcPath, idx) => {
      const rel = path.relative(CPP_SRC_DIR, srcPath).replace(/[\\/]/g, '__');
      const objPath = path.join(objDir, `${idx}_${rel}.o`);
      const invocation = compilerCommand(cxx, [...commonFlags, '-c', srcPath, '-o', objPath]);
      const res = await execAsync(invocation.command, invocation.args, { env: invocation.env });
      return { srcPath, objPath, res };
    });

    const libFailures = compileResults.filter((r) => r.res.code !== 0);
    if (libFailures.length > 0) {
      console.error(`[cpp-native] Library compilation failed (${libFailures.length}/${libSources.length}):`);
      for (const fail of libFailures) {
        console.error(`  [LIB_FAIL] ${path.relative(ROOT, fail.srcPath)}`);
        const snippet = formatSnippet(fail.res.stderr || fail.res.stdout);
        if (snippet) console.error(snippet);
      }
      process.exitCode = 1;
      return;
    }

    // 2. Archive shared static library.
    const libArchive = path.join(work.dir, 'libhex_native.a');
    const objPaths = compileResults.map((r) => r.objPath);
    const arRes = await execAsync('ar', ['rcs', libArchive, ...objPaths]);
    if (arRes.code !== 0) {
      console.error('[cpp-native] Failed to archive libhex_native.a:');
      console.error(formatSnippet(arRes.stderr || arRes.stdout));
      process.exitCode = 1;
      return;
    }

    // 3. Build and run all native test binaries in parallel.
    const testResults = await mapPool(selectedTests, jobs, async (testPath) => {
      const name = path.basename(testPath, '.cpp');
      const binPath = path.join(binDir, name);
      const testTimeoutMs = resolveTestTimeoutMs(testPath, timeoutMs);

      // The expression OOM regression needs the real IDA expression units,
      // which the generic native archive intentionally excludes. Compile only
      // those units for this test; rename the allocator call at compile time
      // to a test-owned fault-injection wrapper. No platform linker wrapping.
      const extraObjects = [];
      if (name === 'test_ida_expr_tidy_oom_native') {
        for (const unit of ['ida_expr_wasm.cpp','ida_expr_ast.cpp','ida_expr_narrow.cpp','ida_expr_tidy.cpp']) {
          const source = path.join(CPP_SRC_DIR, 'decompiler', unit);
          const object = path.join(objDir, name + '_' + unit + '.o');
          const result = await execAsync(cxx, [...commonFlags, '-Dhex_type_arena_bump_alloc=hex_test_limited_bump_alloc', '-c', source, '-o', object]);
          if (result.code !== 0) return {
            name, status:'COMPILE_FAIL', detail:'extra expression unit ' + unit,
            durationMs:result.durationMs, output:result.stderr || result.stdout,
          };
          extraObjects.push(object);
        }
      }
      // Exercise the actual freestanding demangler entrypoint without adding
      // its WASM-specific translation units to the shared native archive.
      if (name === 'test_demangler_engine_native') {
        const demangleHeaders = path.join(work.dir, 'native-demangle-inc');
        const llvmHeaders = path.join(demangleHeaders, 'llvm-native');
        const msvcHeaders = path.join(demangleHeaders, 'msvc-freestanding');
        for (const dir of [llvmHeaders, msvcHeaders]) {
          fs.mkdirSync(path.join(dir, 'llvm', 'Demangle'), { recursive: true });
          for (const stub of ['Demangle.h', 'DemangleConfig.h', 'StringViewExtras.h', 'Utility.h']) {
            fs.writeFileSync(path.join(dir, 'llvm', 'Demangle', stub), '#pragma once\n');
          }
        }
        for (const stub of [
          'array', 'cassert', 'cctype', 'cstdint', 'cstdio', 'cstdlib',
          'cstring', 'optional', 'string', 'string_view', 'tuple', 'utility', 'DemangleConfig.h',
        ]) fs.writeFileSync(path.join(msvcHeaders, stub), '#pragma once\n');
        for (const header of ['MicrosoftDemangle.h', 'MicrosoftDemangleNodes.h']) {
          const vendoredHeader = path.join(ROOT, 'third_party', 'llvm-demangle', header);
          fs.writeFileSync(path.join(msvcHeaders, 'llvm', 'Demangle', header),
            `#include "${vendoredHeader.replaceAll('\\', '/')}"\n`);
        }
        for (const [unit, flags] of [
          ['call_abi_table_wasm.cpp', []],
          ['llvm_demangle_wasm.cpp', [`-I${llvmHeaders}`, '-DHEX_HAS_MSVC_DEMANGLE=1']],
          ['msvc_demangle_wasm.cpp', [`-I${msvcHeaders}`, '-fno-builtin']],
        ]) {
          const source = path.join(CPP_SRC_DIR, 'analysis', unit);
          const object = path.join(objDir, name + '_' + unit + '.o');
          const result = await execAsync(cxx, [...commonFlags, ...flags, '-c', source, '-o', object]);
          if (result.code !== 0) return {
            name, status:'COMPILE_FAIL', detail:'extra freestanding demangler unit ' + unit,
            durationMs:result.durationMs, output:result.stderr || result.stdout,
          };
          extraObjects.push(object);
        }
      }
      // PR #9993 B7/43 exercises the real stage export in the recovery
      // contract test. Keep WASM entrypoint units out of the generic archive.
      // REG-IDA-UNIT needs the same signature/declaration parser as WASM.
      const idaUnits = name === 'test_demangler_engine_native' ? ['clean_view_wasm.cpp']
        : name === 'test_wasm_batch_native' ? ['ida_passes_wasm.cpp', 'ida_style_prep.cpp']
        : name === 'test_pr9993_recovery_contracts_native' ? ['ida_stages_wasm.cpp']
        : name === 'test_part3_c7_native' ? [
          'ida_structure_common.cpp', 'ida_structure_loops_a.cpp', 'ida_structure_loops_b.cpp',
          'ida_structure_wasm.cpp', 'ida_passes_wasm.cpp', 'ida_style_prep.cpp',
        ]
        : name === 'test_part3_c8_native' ? [
          'ida_layout_decls.cpp', 'ida_frame_match.cpp', 'ida_expr_ast.cpp',
          'ida_expr_wasm.cpp', 'ida_webs_cfg.cpp', 'ida_webs_solve.cpp',
        ]
        : name === 'test_ida_output_native' ? [
          'ida_style_ctrl.cpp', 'ida_frame_match.cpp', 'ida_frame_promote.cpp',
          'ida_structure_common.cpp', 'ida_structure_loops_a.cpp', 'ida_structure_loops_b.cpp',
          'ida_structure_sm.cpp', 'ida_structure_wasm.cpp', 'ida_pointers_parse.cpp',
          'ida_pointers_analyze.cpp', 'ida_pointers_rewrite.cpp', 'ida_passes_wasm.cpp',
          'ida_style_prep.cpp', 'ida_expr_wasm.cpp', 'ida_expr_tidy.cpp', 'ida_expr_narrow.cpp', 'ida_expr_ast.cpp',
        ] : [];
      for (const unit of idaUnits) {
        const source = path.join(CPP_SRC_DIR, 'decompiler', unit);
        const object = path.join(objDir, name + '_' + unit + '.o');
        const result = await execAsync(cxx, [...commonFlags, '-c', source, '-o', object]);
        if (result.code !== 0) return {
          name, status:'COMPILE_FAIL', detail:'extra IDA unit ' + unit,
          durationMs:result.durationMs, output:result.stderr || result.stdout,
        };
        extraObjects.push(object);
      }
      const buildRes = await execAsync(cxx, [...commonFlags, testPath, ...extraObjects, libArchive, '-o', binPath]);
      if (buildRes.code !== 0) {
        return {
          name,
          status: 'COMPILE_FAIL',
          detail: `exit=${buildRes.code}`,
          durationMs: buildRes.durationMs,
          output: buildRes.stderr || buildRes.stdout,
        };
      }

      let runRes;
      try {
        runRes = await execAsync(binPath, [], { cwd: ROOT, env: { ...runEnv, HEX_NATIVE_TEST_WORK_DIR: work.dir }, timeoutMs: testTimeoutMs });
      } finally {
        try { fs.rmSync(binPath, { force: true }); } catch {}
      }
      if (runRes.error) {
        return {
          name,
          status: 'RUN_FAIL',
          detail: runRes.error.message,
          durationMs: runRes.durationMs,
          output: runRes.stderr || runRes.stdout,
        };
      }
      if (runRes.timedOut) {
        return {
          name,
          status: 'TIMEOUT',
          detail: `>${testTimeoutMs}ms`,
          durationMs: runRes.durationMs,
          output: runRes.stderr || runRes.stdout,
        };
      }
      if (runRes.code !== 0) {
        const detail = runRes.signal ? `signal=${runRes.signal}` : `exit=${runRes.code}`;
        return {
          name,
          status: 'RUN_FAIL',
          detail,
          durationMs: runRes.durationMs,
          output: `${runRes.stderr}\n${runRes.stdout}`.trim(),
        };
      }

      return {
        name,
        status: 'PASS',
        detail: '',
        durationMs: runRes.durationMs,
        output: '',
      };
    });

    // 4. Print deterministic summary.
    let passCount = 0;
    let failCount = 0;
    for (const r of testResults) {
      if (r.status === 'PASS') {
        passCount++;
        console.log(`  [PASS] ${r.name} (${r.durationMs}ms)`);
      } else {
        failCount++;
        console.log(`  [FAIL] ${r.name} (${r.status}${r.detail ? ` ${r.detail}` : ''}, ${r.durationMs}ms)`);
        const snippet = r.status === 'TIMEOUT'
          ? formatSnippet(r.output, 40, { tail: true })
          : formatSnippet(r.output);
        if (snippet) console.log(snippet);
      }
    }

    const totalSec = ((Date.now() - startedAll) / 1000).toFixed(2);
    console.log(`\n[cpp-native] Summary: ${passCount}/${testResults.length} passed, ${failCount} failed (${totalSec}s)`);

    if (failCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    cleanupWorkDir(work);
  }
}

main().catch((err) => {
  console.error('[cpp-native] Fatal error:', err?.message ?? err);
  process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted ? 143 : 1;
});
