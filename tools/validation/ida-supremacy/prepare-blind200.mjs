#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseIdaFunctions } from '../public-benchmark/ida-parser.mjs';
import {
  assertNoToolLeak,
  buildCaseFileIndex,
  caseIdToHexFilename,
  createPrng,
  normalizeAddress,
  sanitizeDecompiledCode,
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

const blindManifestPath = path.resolve(getOpt('--blind-manifest', 'tools/validation/ida-supremacy/blind200-manifest.json'));
const suiteRoot = path.resolve(getOpt('--suite-root', 'benchmarks/public/codefuse-arm64'));
const shardsRoot = getOpt('--shards-root', null);
const casesDir = getOpt('--cases-dir', null);
const outDir = path.resolve(getOpt('--out-dir', '/tmp/blind200-out'));
const blindSeed = getOpt('--blind-seed', 'blind200-round-v1');
const sanitizeMode = getOpt('--sanitize-mode', 'standard');
const passId = getOpt('--pass-id', 'pass-1-ab');
const flip = hasFlag('--flip');
const emitBothPasses = hasFlag('--emit-both-passes');
const roundShaOpt = getOpt('--round-sha', null);

if (!shardsRoot && !casesDir) {
  throw new Error('Either --shards-root or --cases-dir must be provided');
}
if (sanitizeMode !== 'standard' && sanitizeMode !== 'strip-preamble') {
  throw new Error(`Invalid --sanitize-mode: ${sanitizeMode}`);
}

const manifestRaw = fs.readFileSync(blindManifestPath, 'utf8');
const manifestSha256 = sha256Hex(manifestRaw);
const blindManifest = JSON.parse(manifestRaw);
const pairs = blindManifest.pairs ?? [];
if (pairs.length === 0) {
  throw new Error(`No pairs found in ${blindManifestPath}`);
}

const caseIndex = buildCaseFileIndex({ shardsRoot, casesDir });
const idaCache = new Map();
const hexCache = new Map();

function getIdaFuncMap(referencePath) {
  if (!idaCache.has(referencePath)) {
    const absRef = path.resolve(suiteRoot, referencePath);
    const base = path.resolve(suiteRoot) + path.sep;
    if (!absRef.startsWith(base)) {
      throw new Error(`Reference path escapes suite root: ${referencePath}`);
    }
    const parsed = parseIdaFunctions(fs.readFileSync(absRef, 'utf8'));
    const map = new Map();
    for (const fn of parsed) {
      map.set(normalizeAddress(fn.address), fn);
    }
    idaCache.set(referencePath, map);
  }
  return idaCache.get(referencePath);
}

function getHexCaseData(caseId, caseFile) {
  const fileKey = caseFile || caseIdToHexFilename(caseId);
  if (!hexCache.has(fileKey)) {
    const filePath = caseIndex.get(fileKey);
    if (!filePath) {
      throw new Error(`Missing Hex case JSON for ${caseId} (${fileKey})`);
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const byAddr = new Map();
    for (const fn of raw.functions ?? []) {
      byAddr.set(normalizeAddress(fn.address), fn);
    }
    hexCache.set(fileKey, { raw, byAddr });
  }
  return hexCache.get(fileKey);
}

// Stratified 50:50 A/B assignment within each (compiler, optimization, debug) stratum
const prng = createPrng(blindSeed);
const byStratum = new Map();
for (const p of pairs) {
  const sk = `${p.compiler}|${p.optimization}|${p.debug ? 'g' : 'no_g'}`;
  if (!byStratum.has(sk)) byStratum.set(sk, []);
  byStratum.get(sk).push(p);
}

const baseSwapByPairId = new Map();
for (const sk of [...byStratum.keys()].sort()) {
  const group = byStratum.get(sk);
  const half = Math.floor(group.length / 2);
  const flags = [];
  for (let i = 0; i < group.length; i++) {
    flags.push(i < half);
  }
  const shuffled = prng.shuffle(flags);
  group.forEach((p, idx) => {
    baseSwapByPairId.set(p.pairId, shuffled[idx]);
  });
}

// Precompute sanitized snippets once
const preparedEntries = pairs.map((p) => {
  const idaMap = getIdaFuncMap(p.referencePath);
  const idaFn = idaMap.get(normalizeAddress(p.address));
  if (!idaFn || !idaFn.pseudocode) {
    throw new Error(`Missing IDA reference function for ${p.pairId} (${p.caseId} @ ${p.address})`);
  }

  const hexCase = getHexCaseData(p.caseId, p.caseFile);
  const hexFn = hexCase.byAddr.get(normalizeAddress(p.address)) ?? null;
  const hexPresent = Boolean(hexFn && hexFn.pseudocode);
  const hexState = hexFn?.state ?? (hexFn ? 'NO_PSEUDOCODE' : 'MISSING_FUNCTION');
  const hexCompleteness = hexFn?.completeness ?? 'missing';

  const rawHexCode = hexPresent
    ? hexFn.pseudocode
    : `/* [DECOMPILATION FAILED: ${hexState}] */`;

  const cleanHex = sanitizeDecompiledCode(rawHexCode, { mode: sanitizeMode });
  const cleanIda = sanitizeDecompiledCode(idaFn.pseudocode, { mode: sanitizeMode });

  assertNoToolLeak(cleanHex, `${p.pairId}:hex`);
  assertNoToolLeak(cleanIda, `${p.pairId}:ida`);

  return {
    pair: p,
    cleanHex,
    cleanIda,
    hexPresent,
    hexState,
    hexCompleteness,
    identicalAfterSanitize: cleanHex === cleanIda,
  };
});

function writePassOutput({ targetDir, passName, invertAll, pairsOutPath = null, keyOutPath = null }) {
  fs.mkdirSync(targetDir, { recursive: true });
  const blindItems = [];
  const keys = {};
  let aIsHex = 0;
  let aIsIda = 0;

  for (const entry of preparedEntries) {
    const p = entry.pair;
    const baseSwap = baseSwapByPairId.get(p.pairId);
    const swap = invertAll ? !baseSwap : baseSwap;
    // swap === false => A = hex, B = ida; swap === true => A = ida, B = hex
    const aSide = swap ? 'ida' : 'hex';
    const bSide = swap ? 'hex' : 'ida';
    const codeA = swap ? entry.cleanIda : entry.cleanHex;
    const codeB = swap ? entry.cleanHex : entry.cleanIda;

    if (aSide === 'hex') aIsHex++;
    else aIsIda++;

    blindItems.push({
      pairId: p.pairId,
      codeA,
      codeB,
    });

    keys[p.pairId] = {
      caseId: p.caseId,
      address: p.address,
      canonicalName: p.canonicalName,
      category: p.category,
      compiler: p.compiler,
      optimization: p.optimization,
      debug: p.debug,
      A: aSide,
      B: bSide,
      hexPresent: entry.hexPresent,
      hexState: entry.hexState,
      hexCompleteness: entry.hexCompleteness,
      identicalAfterSanitize: entry.identicalAfterSanitize,
      codeASha256: sha256Hex(codeA),
      codeBSha256: sha256Hex(codeB),
    };
  }

  const pairsPayload = {
    schema: 'hex.ida-supremacy.blind200-pairs.v1',
    passId: passName,
    sanitizeMode,
    count: blindItems.length,
    items: blindItems,
  };

  const keyPayload = {
    schema: 'hex.ida-supremacy.blind200-answer-key.v1',
    passId: passName,
    blindSeed,
    sanitizeMode,
    manifestSha256,
    roundGitSha: roundShaOpt ?? blindManifest.sourceRun?.gitSha ?? null,
    count: blindItems.length,
    balance: {
      A_is_hex: aIsHex,
      A_is_ida: aIsIda,
    },
    keys,
  };

  const resolvedPairsOut = pairsOutPath ? path.resolve(pairsOutPath) : path.join(targetDir, 'blind-pairs.json');
  const resolvedKeyOut = keyOutPath ? path.resolve(keyOutPath) : path.join(targetDir, 'answer-key.json');
  const resolvedJsonlOut = /\.json$/i.test(resolvedPairsOut)
    ? resolvedPairsOut.replace(/\.json$/i, '.jsonl')
    : `${resolvedPairsOut}.jsonl`;

  fs.mkdirSync(path.dirname(resolvedPairsOut), { recursive: true });
  fs.mkdirSync(path.dirname(resolvedKeyOut), { recursive: true });

  fs.writeFileSync(resolvedPairsOut, `${JSON.stringify(pairsPayload, null, 2)}\n`);
  fs.writeFileSync(resolvedJsonlOut, `${blindItems.map((it) => JSON.stringify(it)).join('\n')}\n`);
  fs.writeFileSync(resolvedKeyOut, `${JSON.stringify(keyPayload, null, 2)}\n`);

  return { resolvedPairsOut, resolvedKeyOut, aIsHex, aIsIda };
}

if (emitBothPasses) {
  const p1 = writePassOutput({
    targetDir: path.join(outDir, 'pass-1-ab'),
    passName: 'pass-1-ab',
    invertAll: false,
  });
  const p2 = writePassOutput({
    targetDir: path.join(outDir, 'pass-2-ba'),
    passName: 'pass-2-ba',
    invertAll: true,
  });
  console.log(`Prepared Pass 1 (A_is_hex=${p1.aIsHex}, A_is_ida=${p1.aIsIda}) -> ${p1.resolvedPairsOut}`);
  console.log(`Prepared Pass 2 (A_is_hex=${p2.aIsHex}, A_is_ida=${p2.aIsIda}) -> ${p2.resolvedPairsOut}`);
} else {
  const res = writePassOutput({
    targetDir: outDir,
    passName: passId,
    invertAll: flip,
    pairsOutPath: getOpt('--pairs-out', null),
    keyOutPath: getOpt('--key-out', null),
  });
  console.log(`Prepared ${passId} (A_is_hex=${res.aIsHex}, A_is_ida=${res.aIsIda}) -> ${res.resolvedPairsOut}`);
}
