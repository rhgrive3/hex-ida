#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { aggregateComparisons } from '../public-benchmark/compare.mjs';

const argv = process.argv.slice(2);
function getOpt(name, fallback = null) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : fallback;
}

const shardsRoot = path.resolve(getOpt('--shards-root', '/tmp/codefuse-out'));
const mergedDir = path.resolve(getOpt('--merged', '/tmp/codefuse-merged'));
const manifestPath = path.resolve(getOpt('--manifest', 'benchmarks/public/codefuse-arm64/manifest.json'));
const metricsOut = path.resolve(getOpt('--metrics-out', path.join(mergedDir, 'ida-supremacy-metrics.json')));
const worstOut = path.resolve(getOpt('--worst-out', path.join(mergedDir, 'worst-functions.json')));

const CRT_NAMES = new Set([
  '_start', '_init', '_fini', 'frame_dummy', 'register_tm_clones', 'deregister_tm_clones',
  '__do_global_dtors_aux', '__libc_csu_init', '__libc_csu_fini', 'call_weak_fn',
  'abort', 'exit', '__stack_chk_fail', '_dl_relocate_static_pie',
]);

function isUserFunction(name) {
  if (!name) return false;
  const n = String(name).trim();
  if (!n) return false;
  if (n.startsWith('_') || n.startsWith('sub_') || n.startsWith('.')) return false;
  if (CRT_NAMES.has(n)) return false;
  if (/^crt/i.test(n)) return false;
  if (/^\$[xadtn](\.|$)/.test(n)) return false;
  return true;
}

const MAPPING_SYM_RE = /^\$[xadtn](?:\.|$)/;
const RAW_PTR_OFF_RE = /\*\s*\(\s*[^()\n]+\*\s*\)\s*\(\s*(?:\([^()\n]+\)\s*)?[A-Za-z_]\w*\s*[+-]\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)/g;
const VARARGS_OR_ALLOCA_RE = /\b(?:va_start|va_arg|va_list|__builtin_va_|alloca|__builtin_alloca)\b/;

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const caseMetaById = new Map(manifest.cases.map(c => [c.id, c]));

fs.mkdirSync(mergedDir, { recursive: true });

const shardDirs = fs.readdirSync(shardsRoot)
  .map(name => path.join(shardsRoot, name))
  .filter(p => fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'summary.json')))
  .sort();

if (shardDirs.length === 0) {
  throw new Error(`No shard directories with summary.json found under ${shardsRoot}`);
}

const allComparisons = [];
const allResults = [];
const states = {};
const functionStates = {};
let firstSummary = null;

for (const sd of shardDirs) {
  const summary = JSON.parse(fs.readFileSync(path.join(sd, 'summary.json'), 'utf8'));
  if (!firstSummary) firstSummary = summary;
  for (const file of fs.readdirSync(sd)) {
    if (file === 'summary.json' || !file.endsWith('.json')) continue;
    fs.copyFileSync(path.join(sd, file), path.join(mergedDir, file));
  }
  for (const [k, v] of Object.entries(summary.states ?? {})) {
    states[k] = (states[k] || 0) + v;
  }
  for (const [k, v] of Object.entries(summary.functionStates ?? {})) {
    functionStates[k] = (functionStates[k] || 0) + v;
  }
  allResults.push(...(summary.results ?? []));
  allComparisons.push(...(summary.comparison?.cases ?? []));
}

const mergedSummary = {
  ...firstSummary,
  total: allResults.length,
  states,
  functionStates,
  comparison: {
    scope: 'published-artifact-quality-only',
    aggregate: aggregateComparisons(allComparisons),
    cases: allComparisons,
  },
  results: allResults,
};
fs.writeFileSync(path.join(mergedDir, 'summary.json'), `${JSON.stringify(mergedSummary, null, 2)}\n`);

// Compute user-function IDA supremacy metrics
const userStats = {
  totalUserFunctions: 0,
  completeCount: 0,
  partialOrFallbackCount: 0,
  hexBodyLines: 0,
  idaBodyLines: 0,
  hexNonEmptyLines: 0,
  idaNonEmptyLines: 0,
  hexCasts: 0,
  idaCasts: 0,
  hexRegisterLeakLines: 0,
  idaRegisterLeakLines: 0,
  hexGotoCount: 0,
  idaGotoCount: 0,
  pseudoStackTotal: 0,
  pseudoStackNonVarargsAlloca: 0,
  stateMachineCount: 0,
  mappingSymbolNamesTotal: 0,
  debugUserFunctions: 0,
  debugRawPtrOffFunctions: 0,
  debugRawPtrOffCount: 0,
  byCompilerOpt: {},
};

const worst = {
  incomplete: [],
  lineRatio: [],
  casts: [],
  registerLeak: [],
  pseudoStack: [],
  gotoCount: [],
  mappingSymbols: [],
  debugRawPtrOff: [],
};

for (const c of allComparisons) {
  const meta = caseMetaById.get(c.caseId) ?? { compiler: 'unknown', optimization: 'unknown', debug: false };
  const hexCaseFile = path.join(mergedDir, `${Buffer.from(c.caseId).toString('hex')}.json`);
  let hexCodeByAddr = new Map();
  if (fs.existsSync(hexCaseFile)) {
    const raw = JSON.parse(fs.readFileSync(hexCaseFile, 'utf8'));
    for (const fn of raw.functions ?? []) {
      const addrKey = '0x' + BigInt(fn.address).toString(16);
      hexCodeByAddr.set(addrKey, fn.pseudocode ?? '');
      if (fn.name && MAPPING_SYM_RE.test(fn.name)) {
        userStats.mappingSymbolNamesTotal++;
        if (worst.mappingSymbols.length < 30) {
          worst.mappingSymbols.push({ caseId: c.caseId, address: addrKey, name: fn.name });
        }
      }
    }
  }

  const bucketKey = `${meta.compiler}_${meta.optimization}`;
  if (!userStats.byCompilerOpt[bucketKey]) {
    userStats.byCompilerOpt[bucketKey] = {
      compiler: meta.compiler,
      optimization: meta.optimization,
      total: 0,
      complete: 0,
      hexBodyLines: 0,
      idaBodyLines: 0,
      hexCasts: 0,
      idaCasts: 0,
      hexRegisterLeakLines: 0,
      idaRegisterLeakLines: 0,
      pseudoStackNonVarargsAlloca: 0,
      hexGotoCount: 0,
      idaGotoCount: 0,
    };
  }
  const bucket = userStats.byCompilerOpt[bucketKey];

  for (const row of c.rows ?? []) {
    if (!row.idaPresent || !row.hexPresent || !row.hexMetrics || !row.idaMetrics) continue;
    const effectiveName = row.idaName || row.hexName;
    if (!isUserFunction(effectiveName)) continue;

    const hm = row.hexMetrics;
    const im = row.idaMetrics;
    const code = hexCodeByAddr.get(row.address) ?? '';

    const isIncomplete = (row.hexState && row.hexState !== 'PASS')
      || row.hexCompleteness === 'partial'
      || row.hexCompleteness === 'fallback'
      || row.hexCompleteness === 'incomplete'
      || hm.hasStateMachine
      || hm.hasPseudoStack;

    userStats.totalUserFunctions++;
    bucket.total++;
    if (isIncomplete) {
      userStats.partialOrFallbackCount++;
      worst.incomplete.push({
        caseId: c.caseId,
        address: row.address,
        name: effectiveName,
        compiler: meta.compiler,
        optimization: meta.optimization,
        hexState: row.hexState,
        hexCompleteness: row.hexCompleteness,
        hasPseudoStack: hm.hasPseudoStack,
        hasStateMachine: hm.hasStateMachine,
        hexBodyLines: hm.bodyLines,
        idaBodyLines: im.bodyLines,
      });
    } else {
      userStats.completeCount++;
      bucket.complete++;
    }

    userStats.hexBodyLines += hm.bodyLines ?? 0;
    userStats.idaBodyLines += im.bodyLines ?? 0;
    userStats.hexNonEmptyLines += hm.nonEmptyLines ?? 0;
    userStats.idaNonEmptyLines += im.nonEmptyLines ?? 0;
    userStats.hexCasts += hm.castCount ?? 0;
    userStats.idaCasts += im.castCount ?? 0;
    userStats.hexRegisterLeakLines += hm.registerLeakLines ?? 0;
    userStats.idaRegisterLeakLines += im.registerLeakLines ?? 0;
    userStats.hexGotoCount += hm.gotoCount ?? 0;
    userStats.idaGotoCount += im.gotoCount ?? 0;

    bucket.hexBodyLines += hm.bodyLines ?? 0;
    bucket.idaBodyLines += im.bodyLines ?? 0;
    bucket.hexCasts += hm.castCount ?? 0;
    bucket.idaCasts += im.castCount ?? 0;
    bucket.hexRegisterLeakLines += hm.registerLeakLines ?? 0;
    bucket.idaRegisterLeakLines += im.registerLeakLines ?? 0;
    bucket.hexGotoCount += hm.gotoCount ?? 0;
    bucket.idaGotoCount += im.gotoCount ?? 0;

    if (hm.hasStateMachine) userStats.stateMachineCount++;
    if (hm.hasPseudoStack) {
      userStats.pseudoStackTotal++;
      if (!VARARGS_OR_ALLOCA_RE.test(code)) {
        userStats.pseudoStackNonVarargsAlloca++;
        bucket.pseudoStackNonVarargsAlloca++;
        worst.pseudoStack.push({
          caseId: c.caseId,
          address: row.address,
          name: effectiveName,
          compiler: meta.compiler,
          optimization: meta.optimization,
          hexBodyLines: hm.bodyLines,
          idaBodyLines: im.bodyLines,
        });
      }
    }

    if (im.bodyLines >= 5) {
      worst.lineRatio.push({
        caseId: c.caseId,
        address: row.address,
        name: effectiveName,
        compiler: meta.compiler,
        optimization: meta.optimization,
        hexBodyLines: hm.bodyLines,
        idaBodyLines: im.bodyLines,
        delta: hm.bodyLines - im.bodyLines,
        ratio: +(hm.bodyLines / Math.max(1, im.bodyLines)).toFixed(2),
      });
    }

    if ((hm.castCount ?? 0) > (im.castCount ?? 0)) {
      worst.casts.push({
        caseId: c.caseId,
        address: row.address,
        name: effectiveName,
        compiler: meta.compiler,
        optimization: meta.optimization,
        hexCasts: hm.castCount,
        idaCasts: im.castCount,
        delta: hm.castCount - im.castCount,
      });
    }

    if ((hm.registerLeakLines ?? 0) > (im.registerLeakLines ?? 0)) {
      worst.registerLeak.push({
        caseId: c.caseId,
        address: row.address,
        name: effectiveName,
        compiler: meta.compiler,
        optimization: meta.optimization,
        hexRegisterLeakLines: hm.registerLeakLines,
        idaRegisterLeakLines: im.registerLeakLines,
        delta: hm.registerLeakLines - im.registerLeakLines,
      });
    }

    if ((hm.gotoCount ?? 0) > (im.gotoCount ?? 0)) {
      worst.gotoCount.push({
        caseId: c.caseId,
        address: row.address,
        name: effectiveName,
        compiler: meta.compiler,
        optimization: meta.optimization,
        hexGotoCount: hm.gotoCount,
        idaGotoCount: im.gotoCount,
        delta: hm.gotoCount - im.gotoCount,
      });
    }

    if (meta.debug) {
      userStats.debugUserFunctions++;
      const matches = [...code.matchAll(RAW_PTR_OFF_RE)];
      if (matches.length > 0) {
        userStats.debugRawPtrOffFunctions++;
        userStats.debugRawPtrOffCount += matches.length;
        worst.debugRawPtrOff.push({
          caseId: c.caseId,
          address: row.address,
          name: effectiveName,
          compiler: meta.compiler,
          optimization: meta.optimization,
          rawPtrOffCount: matches.length,
        });
      }
    }
  }
}

for (const b of Object.values(userStats.byCompilerOpt)) {
  b.completeRate = b.total > 0 ? +(b.complete / b.total).toFixed(4) : 0;
  b.lineRatio = b.idaBodyLines > 0 ? +(b.hexBodyLines / b.idaBodyLines).toFixed(3) : 0;
  b.castRatio = b.idaCasts > 0 ? +(b.hexCasts / b.idaCasts).toFixed(3) : 0;
}

const completeRate = userStats.totalUserFunctions > 0
  ? userStats.completeCount / userStats.totalUserFunctions
  : 0;
const bucketCompleteRates = Object.values(userStats.byCompilerOpt).map(b => b.completeRate);
const minCompilerOptCompleteRate = bucketCompleteRates.length > 0
  ? Math.min(...bucketCompleteRates)
  : 0;

const report = {
  sha: firstSummary?.provenance?.git?.sha ?? null,
  casesMerged: allComparisons.length,
  userFunctions: userStats,
  derived: {
    completeRate: +completeRate.toFixed(4),
    minCompilerOptCompleteRate: +minCompilerOptCompleteRate.toFixed(4),
    bodyLineRatio: +(userStats.hexBodyLines / Math.max(1, userStats.idaBodyLines)).toFixed(3),
    nonEmptyLineRatio: +(userStats.hexNonEmptyLines / Math.max(1, userStats.idaNonEmptyLines)).toFixed(3),
    castRatio: +(userStats.hexCasts / Math.max(1, userStats.idaCasts)).toFixed(3),
    registerLeakRatio: +(userStats.hexRegisterLeakLines / Math.max(1, userStats.idaRegisterLeakLines)).toFixed(3),
    gotoRatio: +(userStats.hexGotoCount / Math.max(1, userStats.idaGotoCount)).toFixed(3),
  },
  gates: {
    c1_complete_overall_ge_95: completeRate >= 0.95,
    c1_complete_all_buckets_ge_90: minCompilerOptCompleteRate >= 0.90,
    c2_lines_le_1_10: (userStats.hexBodyLines / Math.max(1, userStats.idaBodyLines)) <= 1.10,
    c3_casts_le_1_30: (userStats.hexCasts / Math.max(1, userStats.idaCasts)) <= 1.30,
    c4_regleak_le_ida: userStats.hexRegisterLeakLines <= userStats.idaRegisterLeakLines,
    c5_pseudostack_eq_0: userStats.pseudoStackNonVarargsAlloca === 0,
    c6_goto_le_ida: userStats.hexGotoCount <= userStats.idaGotoCount,
    c12_mapping_symbols_eq_0: userStats.mappingSymbolNamesTotal === 0,
  },
};

const topWorst = {
  incomplete: worst.incomplete.sort((a, b) => (b.hexBodyLines - a.hexBodyLines)).slice(0, 25),
  lineRatio: worst.lineRatio.sort((a, b) => (b.delta - a.delta)).slice(0, 25),
  casts: worst.casts.sort((a, b) => (b.delta - a.delta)).slice(0, 25),
  registerLeak: worst.registerLeak.sort((a, b) => (b.delta - a.delta)).slice(0, 25),
  pseudoStack: worst.pseudoStack.sort((a, b) => (b.hexBodyLines - a.hexBodyLines)).slice(0, 25),
  gotoCount: worst.gotoCount.sort((a, b) => (b.delta - a.delta)).slice(0, 25),
  mappingSymbols: worst.mappingSymbols.slice(0, 25),
  debugRawPtrOff: worst.debugRawPtrOff.sort((a, b) => (b.rawPtrOffCount - a.rawPtrOffCount)).slice(0, 25),
};

fs.mkdirSync(path.dirname(metricsOut), { recursive: true });
fs.writeFileSync(metricsOut, `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(worstOut, `${JSON.stringify(topWorst, null, 2)}\n`);

console.log('=== IDA SUPREMACY SUMMARY ===');
console.log(JSON.stringify({
  sha: report.sha,
  casesMerged: report.casesMerged,
  totalUserFunctions: userStats.totalUserFunctions,
  complete: `${userStats.completeCount}/${userStats.totalUserFunctions} (${(completeRate * 100).toFixed(2)}%, min bucket ${(minCompilerOptCompleteRate * 100).toFixed(2)}%)`,
  bodyLines: `${userStats.hexBodyLines} / ${userStats.idaBodyLines} (${report.derived.bodyLineRatio}x)`,
  casts: `${userStats.hexCasts} / ${userStats.idaCasts} (${report.derived.castRatio}x)`,
  registerLeakLines: `${userStats.hexRegisterLeakLines} / ${userStats.idaRegisterLeakLines} (${report.derived.registerLeakRatio}x)`,
  pseudoStackNonVarargsAlloca: `${userStats.pseudoStackNonVarargsAlloca} (total ${userStats.pseudoStackTotal})`,
  gotoCount: `${userStats.hexGotoCount} / ${userStats.idaGotoCount}`,
  mappingSymbolNamesTotal: userStats.mappingSymbolNamesTotal,
  debugRawPtrOffFunctions: `${userStats.debugRawPtrOffFunctions}/${userStats.debugUserFunctions} (${userStats.debugRawPtrOffCount} sites)`,
  gates: report.gates,
}, null, 2));
