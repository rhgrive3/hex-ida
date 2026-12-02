#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  caseIdToHexFilename,
  createPrng,
  isUserFunction,
  normalizeAddress,
  sha256Hex,
} from './blind200-lib.mjs';

const argv = process.argv.slice(2);
function getOpt(name, fallback = null) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : fallback;
}
function hasFlag(name) {
  return argv.includes(name);
}

const manifestPath = path.resolve(getOpt('--manifest', 'benchmarks/public/codefuse-arm64/manifest.json'));
const mergedSummaryPath = path.resolve(
  getOpt('--merged-summary', '/working_dir/c_1c89f9c4918aca1b/artifacts/baseline/run-46660093553/ida-supremacy-codefuse-results/merged-summary.json'),
);
const outPath = path.resolve(getOpt('--out', 'tools/validation/ida-supremacy/blind200-manifest.json'));
const seed = getOpt('--seed', 'blind200-v1');
const targetCount = Number(getOpt('--count', '200'));
const force = hasFlag('--force');

if (!Number.isSafeInteger(targetCount) || targetCount < 20 || targetCount % 20 !== 0) {
  throw new Error(`--count must be a positive multiple of 20, got: ${targetCount}`);
}
if (fs.existsSync(outPath) && !force) {
  throw new Error(`Refusing to overwrite existing frozen manifest without --force: ${outPath}`);
}

const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(manifestRaw);
const mergedSummary = JSON.parse(fs.readFileSync(mergedSummaryPath, 'utf8'));

const caseMetaById = new Map((manifest.cases ?? []).map((c) => [c.id, c]));
const candidates = [];

for (const c of mergedSummary.comparison?.cases ?? []) {
  const meta = caseMetaById.get(c.caseId);
  if (!meta) continue;
  const category = String(c.caseId).split('/')[0];
  const stratum = `${meta.compiler}|${meta.optimization}|${meta.debug ? 'g' : 'no_g'}`;

  for (const row of c.rows ?? []) {
    if (!row.idaPresent || !row.hexPresent || !row.idaMetrics || !row.hexMetrics) continue;
    const canonicalName = row.idaName || row.hexName;
    if (!isUserFunction(canonicalName)) continue;
    const address = normalizeAddress(row.address);

    candidates.push({
      caseId: c.caseId,
      caseFile: caseIdToHexFilename(c.caseId),
      referencePath: meta.reference.path,
      address,
      canonicalName,
      category,
      compiler: meta.compiler,
      optimization: meta.optimization,
      debug: Boolean(meta.debug),
      stratum,
      idaBodyLines: Number(row.idaMetrics.bodyLines ?? 0),
      hexBodyLines: Number(row.hexMetrics.bodyLines ?? 0),
    });
  }
}

candidates.sort((a, b) => (
  a.caseId.localeCompare(b.caseId)
  || a.address.localeCompare(b.address)
  || a.canonicalName.localeCompare(b.canonicalName)
));

const strataKeys = [...new Set(candidates.map((c) => c.stratum))].sort();
if (strataKeys.length !== 20) {
  throw new Error(`Expected 20 compiler/opt/debug strata, found ${strataKeys.length}`);
}

const perStratumQuota = targetCount / strataKeys.length;
const minNonTrivialPerStratum = Math.ceil((targetCount * 0.6) / strataKeys.length); // >= 120 / 200
const prng = createPrng(seed);

const byStratum = new Map(strataKeys.map((k) => [k, []]));
for (const cand of candidates) {
  byStratum.get(cand.stratum).push(cand);
}

const nameCounts = new Map();
const categoryCounts = new Map();
const selected = [];
const selectedKeys = new Set();

const MAX_CAT_5_1 = Math.max(4, Math.floor(targetCount * 0.025));

function pickFromStratum(stratumKey) {
  const pool = prng.shuffle(byStratum.get(stratumKey));
  const stratumPicked = [];
  const stratumCatCounts = new Map();

  function canPick(cand, nameCap, requireNonTrivial, allowCat51) {
    const uniq = `${cand.caseId}::${cand.address}`;
    if (selectedKeys.has(uniq)) return false;
    if (requireNonTrivial && cand.idaBodyLines < 5) return false;
    if (!allowCat51 && cand.category === '5-1') return false;
    if (cand.category === '5-1' && (categoryCounts.get('5-1') ?? 0) >= MAX_CAT_5_1) return false;
    const nc = nameCounts.get(cand.canonicalName) ?? 0;
    if (nc >= nameCap) return false;
    return true;
  }

  function commit(cand) {
    const uniq = `${cand.caseId}::${cand.address}`;
    selectedKeys.add(uniq);
    stratumPicked.push(cand);
    nameCounts.set(cand.canonicalName, (nameCounts.get(cand.canonicalName) ?? 0) + 1);
    categoryCounts.set(cand.category, (categoryCounts.get(cand.category) ?? 0) + 1);
    stratumCatCounts.set(cand.category, (stratumCatCounts.get(cand.category) ?? 0) + 1);
  }

  function scoreCandidate(cand) {
    const catInStratum = stratumCatCounts.get(cand.category) ?? 0;
    const catGlobal = categoryCounts.get(cand.category) ?? 0;
    const nameGlobal = nameCounts.get(cand.canonicalName) ?? 0;
    return catInStratum * 1000 + catGlobal * 10 + nameGlobal * 50;
  }

  // Phase A: satisfy non-trivial quota (>= 6 per stratum) and category spread
  for (let pass = 0; pass < 4 && stratumPicked.length < perStratumQuota; pass++) {
    const requireNonTrivial = stratumPicked.filter((x) => x.idaBodyLines >= 5).length < minNonTrivialPerStratum;
    const nameCap = pass === 0 ? 2 : pass === 1 ? 3 : pass === 2 ? 5 : Infinity;
    const allowCat51 = pass >= 1;

    while (stratumPicked.length < perStratumQuota) {
      const needNonTrivialNow = stratumPicked.filter((x) => x.idaBodyLines >= 5).length < minNonTrivialPerStratum;
      const eligible = pool.filter((c) => canPick(c, nameCap, requireNonTrivial && needNonTrivialNow, allowCat51));
      if (eligible.length === 0) break;
      eligible.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
      const bestScore = scoreCandidate(eligible[0]);
      const tied = eligible.filter((c) => scoreCandidate(c) === bestScore);
      commit(tied[0]);
      if (requireNonTrivial && stratumPicked.filter((x) => x.idaBodyLines >= 5).length >= minNonTrivialPerStratum && pass === 0) {
        // continue with same nameCap=2 without forcing non-trivial
        break;
      }
    }
  }

  // Phase B: fill remaining quota in stratum with lowest category/name overlap
  for (const nameCap of [2, 3, 5, Infinity]) {
    while (stratumPicked.length < perStratumQuota) {
      const eligible = pool.filter((c) => canPick(c, nameCap, false, true));
      if (eligible.length === 0) break;
      eligible.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
      commit(eligible[0]);
    }
  }

  if (stratumPicked.length !== perStratumQuota) {
    throw new Error(`Stratum ${stratumKey} selected ${stratumPicked.length}/${perStratumQuota}`);
  }
  return stratumPicked;
}

for (const sk of strataKeys) {
  selected.push(...pickFromStratum(sk));
}

selected.sort((a, b) => (
  a.stratum.localeCompare(b.stratum)
  || a.caseId.localeCompare(b.caseId)
  || a.address.localeCompare(b.address)
));

const pairs = selected.map((item, idx) => ({
  pairId: `B200-${String(idx + 1).padStart(3, '0')}`,
  caseId: item.caseId,
  caseFile: item.caseFile,
  referencePath: item.referencePath,
  address: item.address,
  canonicalName: item.canonicalName,
  category: item.category,
  compiler: item.compiler,
  optimization: item.optimization,
  debug: item.debug,
  baselineMetrics: {
    idaBodyLines: item.idaBodyLines,
    hexBodyLines: item.hexBodyLines,
  },
}));

const countBy = (arr, fn) => {
  const out = {};
  for (const x of arr) {
    const k = fn(x);
    out[k] = (out[k] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
};

const output = {
  schema: 'hex.ida-supremacy.blind200-manifest.v1',
  frozen: true,
  seed,
  sourceRun: {
    gitSha: mergedSummary.provenance?.git?.sha ?? null,
    manifestSha256: sha256Hex(manifestRaw),
  },
  count: pairs.length,
  stratification: {
    byCompiler: countBy(pairs, (p) => p.compiler),
    byOptimization: countBy(pairs, (p) => p.optimization),
    byDebug: countBy(pairs, (p) => (p.debug ? 'g' : 'no_g')),
    byCategory: countBy(pairs, (p) => p.category),
    nonTrivialIdaBodyLinesGe5: pairs.filter((p) => p.baselineMetrics.idaBodyLines >= 5).length,
    uniqueCanonicalNames: new Set(pairs.map((p) => p.canonicalName)).size,
  },
  pairs,
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(`Generated ${pairs.length} pairs -> ${outPath}`);
console.log(JSON.stringify(output.stratification, null, 2));
