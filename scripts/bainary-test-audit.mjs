#!/usr/bin/env node
/**
 * 10-way parallel real-binary semantic audit runner for `bainary-test`.
 *
 * Local 10-worker mode (default: 200 random functions across 10 workers):
 *   node scripts/bainary-test-audit.mjs
 *   node scripts/bainary-test-audit.mjs --count=500 --workers=10 --seed=random
 *
 * CI 10-shard matrix mode (use the same seed for every shard):
 *   node scripts/bainary-test-audit.mjs --shard=0/10 --seed=42 --count=500 --json-out=out/shard-0.json
 *   node scripts/bainary-test-audit.mjs --merge=out --summary-md=out/summary.md
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditCallConservation } from './call-conservation.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

// #10194 B-R9-009: --count=NaN used to audit one function and
// --seed=oops silently selected seed 0. See tests/ci/issue-10194-build-audit.test.mjs.
function integer(value, flag, min = 1, max = 0x7fffffff) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`Invalid ${flag}: ${value}`);
  }
  return Number(value);
}

function parseArgs(argv) {
  const opts = {
    binary: null,
    count: 200,
    workers: 10,
    seed: ((Date.now() ^ (process.pid * 2654435761)) >>> 0),
    shard: null,
    jsonOut: null,
    merge: null,
    summaryMd: null,
    strict: false,
    workerMode: false,
    addrsFile: null,
  };
  const fields = {
    '--binary': 'binary', '--count': 'count', '--workers': 'workers', '--seed': 'seed',
    '--shard': 'shard', '--json-out': 'jsonOut', '--merge': 'merge',
    '--summary-md': 'summaryMd', '--addrs-file': 'addrsFile',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--strict' || a === '--fail-on-findings') opts.strict = true;
    else if (a === '--worker-mode') opts.workerMode = true;
    else {
      const flag = a.split('=')[0];
      if (!Object.hasOwn(fields, flag)) throw new Error(`Unknown argument: ${a}`);
      const value = a === flag ? argv[++i] : a.slice(flag.length + 1);
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      if (flag === '--count' || flag === '--workers') opts[fields[flag]] = integer(value, flag);
      else if (flag === '--seed') opts.seed = value === 'random' ? Date.now() >>> 0 : integer(value, flag, 0, 0xffffffff);
      else opts[fields[flag]] = value;
    }
  }
  if (opts.shard && !/^\d+\/\d+$/.test(opts.shard)) throw new Error(`Invalid --shard format: ${opts.shard}`);
  return opts;
}

function resolveBinaryPath(explicit) {
  const candidates = [
    explicit,
    process.env.HEX_BAINARY_TEST_PATH,
    '/tmp/bainary-test/bainary-test',
    path.join(ROOT, 'fixtures', 'bainary-test'),
    path.join(ROOT, 'tests', 'bainary-test'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 1024 * 1024) return p;
    } catch { /* try next */ }
  }
  return null;
}

function sampleFunctions(world, count, seed) {
  const funcs = world.symbols?.funcs;
  if (!funcs || !funcs.length) return [];
  const start = world.region.vmAddr;
  const end = start + world.region.size;
  const all = [];
  for (let i = 0; i < funcs.length; i += 1) {
    const a = BigInt(funcs[i]);
    if (a >= start && a < end) all.push(a);
  }
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  const limit = Math.min(count, all.length);
  const picked = [];
  for (let i = 0; i < limit; i += 1) {
    const j = i + Math.floor(rand() * (all.length - i));
    const tmp = all[i];
    all[i] = all[j];
    all[j] = tmp;
    picked.push('0x' + all[i].toString(16));
  }
  return picked;
}

const IGNORED_NOISE_CALLEES = /objc_retain|objc_release|objc_autorelease|objc_claimAutoreleasedReturnValue|Unwind_Resume|__stack_chk_fail|___chkstk_darwin|__clang_call_terminate/i;

export function checkInvariants(addrHex, model, res, idaText, rawText, world) {
  const findings = [];
  const insns = model?.instructions || model?.insns || [];
  const sigLine = (idaText.split('\n').find((l) => /\)\s*$/.test(l) && !/^\s*(?:extern|typedef|#|\/\*|\/\/|if\b|while\b|for\b|switch\b)/.test(l)) || '').trim();

  // 1. Brace balance
  const opens = (idaText.match(/\{/g) || []).length;
  const closes = (idaText.match(/\}/g) || []).length;
  if (opens !== closes) {
    findings.push({ kind: 'brace-imbalance', detail: `open=${opens}, close=${closes}` });
  }

  // 2. Broken extern syntax (e.g. `extern uint64 uint64;`)
  const badExtern = idaText.match(/^\s*extern\s+(?:const\s+)?(?:unsigned\s+)?(?:uint64|int64_t|uint32_t|int|void)\s+(?:uint64|int64_t|uint32_t|int|void)\s*;/m);
  if (badExtern) {
    findings.push({ kind: 'broken-extern-syntax', detail: badExtern[0].trim() });
  }

  // 3. Empty-arg operator delete / new
  const emptyDelete = idaText.match(/\b(?:operator delete|__ZdlPv|_ZdlPv|__ZdaPv|_ZdaPv|operator new|__Znwm|_Znwm|__Znam|_Znam)\s*\(\s*\)/);
  if (emptyDelete) {
    findings.push({ kind: 'empty-arg-delete-new', detail: emptyDelete[0] });
  }

  // 4. Unsigned 64-bit stack wraparound (`sp + 184467440737095...`)
  const wrap = idaText.match(/\bsp\s*\+\s*184467440737095\d+/);
  if (wrap) {
    findings.push({ kind: 'unsigned-stack-wraparound', detail: wrap[0] });
  }

  // 5. Uninitialized `call_\d+` reference (declared without assignment, then used)
  const callDeclRe = /^\s*(?:uint64|int64_t|id|void\s*\*|unsigned\s+__int64)\s+(call_\d+)\s*;/gm;
  let cm;
  while ((cm = callDeclRe.exec(idaText)) !== null) {
    const name = cm[1];
    const assigned = new RegExp(`\\b${name}\\s*=`).test(idaText);
    const used = (idaText.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length > 1;
    if (!assigned && used) {
      findings.push({ kind: 'uninit-call-ref', detail: `${name} used without assignment` });
      break;
    }
  }

  // 6. Zerofill (__common / __bss) non-zero initializer dump
  const zerofillBufRe = /static\s+(?:_Alignas\(\d+\)\s+)?uint8_t\s+__hex_global_([0-9A-Fa-f]+)_buf\[\d+\]\s*=\s*\{([^}]+)\}/g;
  let zm;
  while ((zm = zerofillBufRe.exec(rawText)) !== null) {
    const gAddr = BigInt('0x' + zm[1]);
    const sec = (world.regions || []).find((r) => gAddr >= BigInt(r.vmAddr) && gAddr < BigInt(r.vmAddr) + BigInt(r.size));
    if (sec && (sec.zerofill || /(?:^|,)__(?:bss|common)$/i.test(String(sec.name || '')))) {
      if (/0x(?:0[1-9a-f]|[1-9a-f][0-9a-f])/i.test(zm[2])) {
        findings.push({ kind: 'zerofill-nonzero-init', detail: `global_${zm[1]} in ${sec.name}` });
        break;
      }
    }
  }

  // 7. Unused 64-bit parameter narrowed to `unsigned int`
  const paramM = /\(([^)]*)\)\s*$/.exec(sigLine);
  if (paramM && paramM[1] && paramM[1] !== 'void') {
    const bodyStart = idaText.indexOf('{');
    const body = bodyStart >= 0 ? idaText.slice(bodyStart + 1) : '';
    for (const part of paramM[1].split(',')) {
      const m = /^\s*unsigned int\s+(a\d+)\s*$/.exec(part);
      if (m && !new RegExp(`\\b${m[1]}\\b`).test(body)) {
        findings.push({ kind: 'unused-param-narrowed', detail: `unused param ${m[1]} narrowed to unsigned int` });
        break;
      }
    }
  }

  // 8. Indirect call (`blr`) count drop (conservative: checks reachable body)
  let asmBlrCount = 0;
  for (const ins of insns) {
    const mn = String(ins.mnemonic || ins.mn || '').toLowerCase();
    if (mn === 'blr' || mn === 'blraa' || mn === 'blrab' || mn === 'blraaz' || mn === 'blrabz') {
      asmBlrCount += 1;
    }
  }
  if (asmBlrCount > 0) {
    const cIndirectCalls = (idaText.match(/\(\s*\*\s*\)\s*\([^)]*\)\s*\)\s*[^;]+\)\s*\(/g) || []).length
      + (idaText.match(/\(\s*\*\s*[A-Za-z_]\w*\s*\)\s*\(/g) || []).length;
    if (cIndirectCalls === 0 && !/\[[^\]]+\s+[A-Za-z_]\w*/.test(idaText)) {
      findings.push({ kind: 'dropped-indirect-call', detail: `asm blr=${asmBlrCount}, pseudocode indirect calls=0` });
    }
  }

  // 9. Direct call (`bl`) target disappearance (excluding known ARC/EH noise & tail-merged helpers)
  // #10194 B-R9-001: 13 calls to one address are one target, not
  // grounds to suppress a missing call (tests/ci/issue-10194-build-audit.test.mjs).
  const blTargets = new Map();
  for (const ins of insns) {
    const mn = String(ins.mnemonic || ins.mn || '').toLowerCase();
    if (mn !== 'bl') continue;
    const tgt = ins.target ?? ins.branchTarget ?? ins.callTarget ?? null;
    if (tgt != null) {
      const big = BigInt(tgt);
      const sym = world.symbols?.nameAt?.(big) || '';
      if (sym && IGNORED_NOISE_CALLEES.test(sym)) continue;
      blTargets.set(big, { hex: big.toString(16).toUpperCase(), sym });
    }
  }
  if (blTargets.size > 0 && blTargets.size <= 30) {
    let missing = 0;
    let firstMissing = null;
    for (const t of blTargets.values()) {
      const subPat = `sub_${t.hex}`;
      const symClean = t.sym ? t.sym.replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_') : '';
      const present = idaText.includes(subPat)
        || rawText.includes(subPat)
        || (symClean && (idaText.includes(symClean) || rawText.includes(symClean)));
      if (!present) {
        missing += 1;
        if (!firstMissing) firstMissing = t.sym || subPat;
      }
    }
    if (missing > 0 && blTargets.size <= 12 && missing === blTargets.size) {
      findings.push({ kind: 'dropped-direct-call', detail: `all ${missing} bl target(s) missing (e.g. ${firstMissing})` });
    }
  }

  // 10. Call conservation per target (REG-AUDIT-CALL-CONSERVATION). A loss in the
  // display stage and a loss before it have different owners, so they are separate.
  const calls = insns
    .filter((ins) => ins.isCall || ins.isTailCall)
    .map((ins) => ({
      target: ins.callTarget ?? null,
      symbol: ins.callTarget == null ? null : world.symbols?.nameAt?.(BigInt(ins.callTarget)) || null,
    }));
  const conservation = auditCallConservation({ calls, rawText, finalText: idaText });
  const describe = (rows) => rows.slice(0, 6).map((r) => `${r.key} asm=${r.asm} raw=${r.raw} shown=${r.final}`).join(', ');
  if (conservation.lostInDisplay.length) {
    findings.push({ kind: 'call-lost-in-display', detail: describe(conservation.lostInDisplay) });
  }
  if (conservation.lostBeforeDisplay.length) {
    findings.push({ kind: 'call-lost-before-display', detail: describe(conservation.lostBeforeDisplay) });
  }

  return findings;
}

async function runAuditList(binaryPath, addrs, identify = false) {
  const { openBinary } = await import('../tests/harness.mjs');
  const { decompile } = await import('../js/decompile.js');
  const { formatCleanViewLines } = await import('../js/decompiler/clean-view.js');
  const { idaStyleLines } = await import('../js/decompiler/ida-style.js');

  const t0 = performance.now();
  const fileBytes = new Uint8Array(fs.readFileSync(binaryPath));
  // Selector names are needed to see (and count) `[recv sel]` as the reader does.
  const world = await openBinary(binaryPath, { objc: true, strings: false, texts: false });
  const sections = world.regions || [world.region];

  const results = [];
  let passed = 0;
  let failed = 0;
  const countsByKind = {};
  const engineCounts = { wasm: 0, semantic: 0, fallback: 0 };
  const fallbackReasons = {};

  for (const addrHex of addrs) {
    const addr = BigInt(addrHex);
    try {
      const model = await world.analyze(addr);
      const res = decompile(model, {
        addr,
        rowOfAddress: (a) => world.rowOf(BigInt(a)),
        addrOfRow: (row) => world.region.vmAddr + BigInt(row) * 4n,
        symbolFor: (a) => world.symbols.nameAt(BigInt(a)) || null,
        fileBytes,
        sections,
      });
      if (res?.wasmAccelerated) engineCounts.wasm += 1;
      else if (res?.semantic) engineCounts.semantic += 1;
      else {
        engineCounts.fallback += 1;
        const w = (res?.warnings && res.warnings[0]) || 'no-warning';
        const reasonKey = w.includes('detached exception regions')
          ? 'detached-exception-regions'
          : w.includes('disconnected or indirect targets')
            ? 'disconnected-or-indirect-targets'
            : w.startsWith('Semantic IR decompiler fallback:')
              ? w
              : w.includes('unsupported instruction')
                ? 'unsupported-instructions'
                : w.includes('Semantic IR is unavailable')
                  ? 'semantic-ir-unavailable'
                  : w;
        fallbackReasons[reasonKey] = (fallbackReasons[reasonKey] || 0) + 1;
      }
      const rawText = (res.lines || []).map((l) => l.text).join('\n');
      const clean = formatCleanViewLines((res.lines || []).map((l, i) => ({ ...l, _origIdx: i })), {
        hideTypedefPrelude: false,
        elideDeadSpills: true,
        refineAppleSwift: true,
      });
      const ida = idaStyleLines(clean.lines, { hideCompilePrelude: false });
      const idaText = (ida.lines || []).map((l) => l.text).join('\n');
      if (!idaText.trim()) {
        const f = [{ kind: 'decompile-crash', detail: 'empty output' }];
        failed += 1;
        countsByKind['decompile-crash'] = (countsByKind['decompile-crash'] || 0) + 1;
        results.push({ addr: addrHex, insns: (model?.instructions || model?.insns || []).length, findings: f });
        continue;
      }
      const findings = checkInvariants(addrHex, model, res, idaText, rawText, world);
      if (findings.length > 0) {
        failed += 1;
        for (const f of findings) countsByKind[f.kind] = (countsByKind[f.kind] || 0) + 1;
        results.push({ addr: addrHex, insns: (model?.instructions || model?.insns || []).length, findings });
      } else {
        passed += 1;
      }
    } catch (err) {
      failed += 1;
      countsByKind['decompile-crash'] = (countsByKind['decompile-crash'] || 0) + 1;
      results.push({ addr: addrHex, insns: 0, findings: [{ kind: 'decompile-crash', detail: String(err?.message || err) }] });
    }
  }

  return {
    ...(identify && { binarySha256: createHash('sha256').update(fileBytes).digest('hex') }),
    total: addrs.length,
    passed,
    failed,
    durationMs: Math.round(performance.now() - t0),
    countsByKind,
    engineCounts,
    fallbackReasons,
    issues: results,
  };
}

function mergeReports(reports) {
  const merged = {
    total: 0,
    passed: 0,
    failed: 0,
    maxWorkerMs: 0,
    countsByKind: {},
    engineCounts: { wasm: 0, semantic: 0, fallback: 0 },
    fallbackReasons: {},
    issues: [],
  };
  for (const r of reports) {
    merged.total += r.total || 0;
    merged.passed += r.passed || 0;
    merged.failed += r.failed || 0;
    if ((r.durationMs || 0) > merged.maxWorkerMs) merged.maxWorkerMs = r.durationMs || 0;
    for (const [k, v] of Object.entries(r.countsByKind || {})) {
      merged.countsByKind[k] = (merged.countsByKind[k] || 0) + v;
    }
    for (const k of ['wasm', 'semantic', 'fallback']) {
      merged.engineCounts[k] = (merged.engineCounts[k] || 0) + (r.engineCounts?.[k] || 0);
    }
    for (const [k, v] of Object.entries(r.fallbackReasons || {})) {
      merged.fallbackReasons[k] = (merged.fallbackReasons[k] || 0) + v;
    }
    if (Array.isArray(r.issues)) merged.issues.push(...r.issues);
  }
  return merged;
}

function formatSummaryMarkdown(summary, meta = {}) {
  const lines = [];
  lines.push('## Bainary-Test 10-Way Parallel Semantic Audit');
  lines.push('');
  lines.push(`- **Functions audited**: ${summary.total} (PASS: **${summary.passed}**, Findings: **${summary.failed}**)`);
  if (summary.engineCounts) {
    lines.push(`- **Decompiler engines**: wasm=${summary.engineCounts.wasm}, semantic=${summary.engineCounts.semantic}, fallback=${summary.engineCounts.fallback}`);
  }
  const fbEntries = Object.entries(summary.fallbackReasons || {}).sort((a, b) => b[1] - a[1]);
  if (fbEntries.length) {
    lines.push(`- **Fallback reasons**: ${fbEntries.map(([k, v]) => `\`${k}\`=${v}`).join(', ')}`);
  }
  if (meta.wallMs != null) lines.push(`- **Wall time**: ${(meta.wallMs / 1000).toFixed(2)}s (${meta.workers || 10} parallel workers)`);
  if (meta.seed != null) lines.push(`- **Seed**: \`${meta.seed}\``);
  lines.push('');
  const entries = Object.entries(summary.countsByKind).sort((a, b) => b[1] - a[1]);
  if (entries.length) {
    lines.push('| Invariant | Count |');
    lines.push('| --- | ---: |');
    for (const [k, v] of entries) lines.push(`| \`${k}\` | ${v} |`);
    lines.push('');
    lines.push('### Sample Findings (top 20)');
    for (const item of summary.issues.slice(0, 20)) {
      const desc = item.findings.map((f) => `\`${f.kind}\`: ${f.detail}`).join('; ');
      lines.push(`- \`${item.addr}\` (${item.insns} insns): ${desc}`);
    }
  } else {
    lines.push('All audited functions passed every semantic invariant.');
  }
  return lines.join('\n') + '\n';
}

function writeReport(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(file), '.tmp-report-'));
  try {
    const temp = path.join(stage, 'report');
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// #10194 B-R9-002: a worker failure or SIGINT must stop the rest and
// wait for close before deleting their files. tests/ci/issue-10194-build-audit.test.mjs.
export async function auditWorkers(binaryPath, buckets, forkWorker = fork) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-bainary-audit-'));
  const active = new Set();
  const stop = () => {
    for (const worker of active) worker.kill('SIGKILL');
  };
  let interrupted = false;
  const interrupt = () => { interrupted = true; stop(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const jobs = buckets.map(async (bucket, idx) => {
    const addrsFile = path.join(tmpDir, `addrs-${idx}.json`);
    const outFile = path.join(tmpDir, `out-${idx}.json`);
    fs.writeFileSync(addrsFile, JSON.stringify(bucket));
    const child = forkWorker(__filename, [
      '--worker-mode', `--binary=${binaryPath}`, `--addrs-file=${addrsFile}`, `--json-out=${outFile}`,
    ], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    active.add(child);
    await new Promise((resolve, reject) => {
      let failure;
      child.once('error', error => { failure = error; stop(); });
      child.once('close', (code, signal) => {
        active.delete(child);
        if (failure) reject(failure);
        else if (code !== 0) reject(new Error(`Worker ${idx} exited with ${signal ?? code}`));
        else resolve();
      });
    });
    return JSON.parse(fs.readFileSync(outFile, 'utf8'));
  });
  try {
    const reports = await Promise.all(jobs);
    if (interrupted) throw new Error('Audit interrupted');
    return reports;
  } finally {
    stop();
    await Promise.allSettled(jobs);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // Merge mode (used by CI summary job)
  if (opts.merge) {
    const dir = opts.merge;
    const outputs = new Set([opts.jsonOut, opts.summaryMd].filter(Boolean).map(file => path.resolve(file)));
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && !outputs.has(path.resolve(dir, f))).sort();
    const reports = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    for (const r of reports) {
      if (![r?.total, r?.passed, r?.failed].every(n => Number.isSafeInteger(n) && n >= 0)
          || r.passed + r.failed !== r.total || Object.hasOwn(r, 'maxWorkerMs')) {
        throw new Error('Expected individual audit shard reports');
      }
    }
    // #10196: the summary job also runs after a shard failure. Never
    // publish a partial, duplicated or mixed run (tests/ci/build-audit).
    const seen = new Set();
    for (const { shardIndex, shardTotal, seed, count, sampleSize, total, binarySha256 } of reports) {
      if (!Number.isSafeInteger(shardIndex) || shardIndex < 0 || shardIndex >= reports.length
          || shardTotal !== reports.length || seen.has(shardIndex)
          || typeof binarySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(binarySha256)
          || binarySha256 !== reports[0].binarySha256
          || !Number.isSafeInteger(count) || count < 1 || count !== reports[0].count
          || !Number.isSafeInteger(sampleSize) || sampleSize < 1 || sampleSize > count || sampleSize !== reports[0].sampleSize
          || total !== Math.ceil((sampleSize - shardIndex) / shardTotal)
          || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff || seed !== reports[0].seed) {
        throw new Error('Expected a complete set of unique audit shards with the same binary, seed and sample size');
      }
      seen.add(shardIndex);
    }
    const merged = mergeReports(reports);
    if (!merged.total) throw new Error('No audited functions to merge');
    const md = formatSummaryMarkdown(merged, { workers: files.length, seed: reports[0].seed });
    if (opts.summaryMd) writeReport(opts.summaryMd, md);
    if (opts.jsonOut) writeReport(opts.jsonOut, JSON.stringify(merged, null, 2));
    console.log(md);
    if (opts.strict && merged.failed > 0) process.exit(1);
    return;
  }

  const binaryPath = resolveBinaryPath(opts.binary);
  if (!binaryPath) {
    console.error('bainary-test binary not found. Download it with:');
    console.error('  gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test');
    process.exit(2);
  }

  // Internal worker mode
  if (opts.workerMode && opts.addrsFile) {
    const addrs = JSON.parse(fs.readFileSync(opts.addrsFile, 'utf8'));
    const report = await runAuditList(binaryPath, addrs);
    if (opts.jsonOut) writeReport(opts.jsonOut, JSON.stringify(report));
    else process.send?.(report);
    return;
  }

  // Single-shard mode (CI 10-way matrix job)
  if (opts.shard) {
    const [kStr, nStr] = opts.shard.split('/');
    const shardIdx = Number(kStr);
    const shardTotal = Number(nStr);
    if (!Number.isSafeInteger(shardIdx) || !Number.isSafeInteger(shardTotal) || shardIdx < 0 || shardIdx >= shardTotal) {
      throw new Error(`Invalid --shard format: ${opts.shard}`);
    }
    const { openBinary } = await import('../tests/harness.mjs');
    const world = await openBinary(binaryPath, { objc: false, strings: false, texts: false });
    const allPicked = sampleFunctions(world, opts.count, opts.seed);
    const myAddrs = allPicked.filter((_, i) => i % shardTotal === shardIdx);
    const report = await runAuditList(binaryPath, myAddrs, true);
    Object.assign(report, { shardIndex: shardIdx, shardTotal, seed: opts.seed, count: opts.count, sampleSize: allPicked.length });
    if (opts.jsonOut) writeReport(opts.jsonOut, JSON.stringify(report, null, 2));
    console.log(`Shard ${shardIdx}/${shardTotal}: total=${report.total} pass=${report.passed} findings=${report.failed} (${(report.durationMs / 1000).toFixed(2)}s)`);
    if (opts.strict && report.failed > 0) process.exit(1);
    return;
  }

  // Local 10-way parallel coordinator mode
  const wallStart = performance.now();
  const { openBinary } = await import('../tests/harness.mjs');
  const world = await openBinary(binaryPath, { objc: false, strings: false, texts: false });
  const picked = sampleFunctions(world, opts.count, opts.seed);
  if (!picked.length) throw new Error('No functions to audit');
  const workerCount = Math.min(opts.workers, picked.length);
  const buckets = Array.from({ length: workerCount }, () => []);
  picked.forEach((a, i) => buckets[i % workerCount].push(a));
  const reports = await auditWorkers(binaryPath, buckets);
  const merged = mergeReports(reports);
  const wallMs = Math.round(performance.now() - wallStart);
  const md = formatSummaryMarkdown(merged, { wallMs, workers: workerCount, seed: opts.seed });
  if (opts.summaryMd) writeReport(opts.summaryMd, md);
  if (opts.jsonOut) writeReport(opts.jsonOut, JSON.stringify(merged, null, 2));
  console.log(md);
  if (opts.strict && merged.failed > 0) process.exit(1);
}

if (import.meta.main) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
