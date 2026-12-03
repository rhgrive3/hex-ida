#!/usr/bin/env node
/**
 * WO-1 Stage Q (§4.1): Deterministic ARM64 Decompiler Corpus Builder.
 *
 * Extracts ARM64 functions deterministically (fixed seed, address-ordered) from:
 *  1. Golden 45 (`tests/fixtures/decomp-golden/manifest.json`)
 *  2. `benchmarks/public/codefuse-arm64/inputs/*.bin` (ELF64 STT_FUNC)
 *  3. `npm run fixtures:large` iOS 3 apps (`LC_FUNCTION_STARTS` within `__TEXT,__text`)
 *
 * Strata (in 4-byte ARM64 words):
 *  - 1-16, 17-64, 65-512, 513-2048, 2049-8192 (target total: 5,000 functions)
 *
 * App bytes are NEVER committed: only this extractor and `corpus-v1.sha256.json`
 * (metadata + SHA-256 digest) are tracked in git.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const CORPUS_VERSION = 'v1';
export const DEFAULT_SEED = 0x574f3151; // "WO1Q"

export const STRATA = [
  { id: '1-16', min: 1, max: 16, quota: 1000 },
  { id: '17-64', min: 17, max: 64, quota: 1200 },
  { id: '65-512', min: 65, max: 512, quota: 1400 },
  { id: '513-2048', min: 513, max: 2048, quota: 900 },
  { id: '2049-8192', min: 2049, max: 8192, quota: 500 },
];

export function stratumOf(wordCount) {
  for (const s of STRATA) {
    if (wordCount >= s.min && wordCount <= s.max) return s.id;
  }
  return null;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytesToWordsHex(buf, foff, wordCount) {
  const out = new Array(wordCount);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < wordCount; i++) {
    const w = dv.getUint32(foff + i * 4, true);
    out[i] = `0x${w.toString(16).padStart(8, '0')}`;
  }
  return out;
}

export function extractGoldenFunctions(repoRoot = DEFAULT_ROOT) {
  const manifestPath = path.join(repoRoot, 'tests/fixtures/decomp-golden/manifest.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = manifest.functions || manifest.entries || [];
  const out = [];
  for (const fn of entries) {
    const words = Array.isArray(fn.words_hex) ? fn.words_hex : [];
    const stratum = stratumOf(words.length);
    if (!stratum) continue;
    out.push({
      id: `golden:${fn.id || fn.name}`,
      source: 'golden',
      stratum,
      name: String(fn.name || fn.id || 'sub_golden'),
      base: typeof fn.base === 'string' ? fn.base : `0x${BigInt(fn.base || 0).toString(16)}`,
      wordCount: words.length,
      words_hex: words,
      pinned: true,
    });
  }
  return out;
}

/**
 * Extract ARM64 STT_FUNC functions from a 64-bit little-endian ELF binary.
 */
export function extractElfFunctions(buf, sourceLabel) {
  if (buf.length < 64) return [];
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return [];
  if (buf[4] !== 2 || buf[5] !== 1) return []; // ELF64, little-endian
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eMachine = dv.getUint16(18, true);
  if (eMachine !== 183) return []; // EM_AARCH64 = 183
  const eShoff = Number(dv.getBigUint64(40, true));
  const eShentsize = dv.getUint16(58, true);
  const eShnum = dv.getUint16(60, true);
  if (!eShoff || !eShnum || eShentsize < 64 || eShoff + eShentsize * eShnum > buf.length) return [];

  const sections = [];
  for (let i = 0; i < eShnum; i++) {
    const off = eShoff + i * eShentsize;
    sections.push({
      index: i,
      type: dv.getUint32(off + 4, true),
      flags: dv.getBigUint64(off + 8, true),
      addr: dv.getBigUint64(off + 16, true),
      offset: Number(dv.getBigUint64(off + 24, true)),
      size: Number(dv.getBigUint64(off + 32, true)),
      link: dv.getUint32(off + 40, true),
      entsize: Number(dv.getBigUint64(off + 56, true)),
    });
  }

  const readCStr = (strSec, strOff) => {
    if (!strSec || strOff >= strSec.size) return '';
    const start = strSec.offset + strOff;
    let end = start;
    const limit = Math.min(buf.length, strSec.offset + strSec.size);
    while (end < limit && buf[end] !== 0) end++;
    return buf.subarray(start, end).toString('utf8');
  };

  const seen = new Set();
  const out = [];
  for (const sec of sections) {
    if (sec.type !== 2 && sec.type !== 11) continue; // SHT_SYMTAB or SHT_DYNSYM
    const entsize = sec.entsize || 24;
    if (entsize < 24) continue;
    const strSec = sections[sec.link];
    const count = Math.floor(sec.size / entsize);
    for (let i = 0; i < count; i++) {
      const off = sec.offset + i * entsize;
      if (off + 24 > buf.length) break;
      const stName = dv.getUint32(off, true);
      const stInfo = buf[off + 4];
      const stShndx = dv.getUint16(off + 6, true);
      const stValue = dv.getBigUint64(off + 8, true);
      const stSize = Number(dv.getBigUint64(off + 16, true));
      if ((stInfo & 0xf) !== 2) continue; // STT_FUNC
      if (stShndx === 0 || stShndx >= sections.length) continue;
      if (stSize < 4 || (stSize % 4) !== 0) continue;
      const wordCount = stSize >>> 2;
      const stratum = stratumOf(wordCount);
      if (!stratum) continue;

      const targetSec = sections[stShndx];
      if ((targetSec.flags & 0x4n) === 0n) continue; // SHF_EXECINSTR
      if (stValue < targetSec.addr) continue;
      const rel = Number(stValue - targetSec.addr);
      if (rel + stSize > targetSec.size) continue;
      const foff = targetSec.offset + rel;
      if (foff < 0 || foff + stSize > buf.length) continue;

      const key = stValue.toString(16);
      if (seen.has(key)) continue;
      seen.add(key);

      const name = readCStr(strSec, stName) || `sub_${stValue.toString(16)}`;
      out.push({
        id: `${sourceLabel}:0x${stValue.toString(16)}`,
        source: sourceLabel,
        stratum,
        name,
        base: `0x${stValue.toString(16)}`,
        wordCount,
        words_hex: bytesToWordsHex(buf, foff, wordCount),
        pinned: false,
      });
    }
  }
  out.sort((a, b) => (BigInt(a.base) < BigInt(b.base) ? -1 : BigInt(a.base) > BigInt(b.base) ? 1 : 0));
  return out;
}

/**
 * Extract ARM64 functions from a 64-bit Mach-O binary via LC_FUNCTION_STARTS
 * bounded within __TEXT,__text.
 */
export function extractMachoFunctions(buf, sourceLabel) {
  if (buf.length < 32) return [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let sliceOff = 0;
  let sliceSize = buf.length;
  const magic0 = dv.getUint32(0, false);
  // Handle Fat Mach-O (big-endian 0xcafebabe)
  if (magic0 === 0xcafebabe) {
    if (buf.length < 8) return [];
    const nfat = dv.getUint32(4, false);
    if (nfat === 0 || 8 + nfat * 20 > buf.length) return [];
    let found = false;
    for (let i = 0; i < nfat; i++) {
      const off = 8 + i * 20;
      const cputype = dv.getUint32(off, false);
      if (cputype === 0x0100000c) { // CPU_TYPE_ARM64
        sliceOff = dv.getUint32(off + 8, false);
        sliceSize = dv.getUint32(off + 12, false);
        found = true;
        break;
      }
    }
    if (!found) return [];
    if (sliceSize < 32 || sliceOff + sliceSize > buf.length) return [];
  }
  const sub = (sliceOff === 0 && sliceSize === buf.length) ? buf : buf.subarray(sliceOff, sliceOff + sliceSize);
  if (sub.length < 32) return [];
  const sdv = new DataView(sub.buffer, sub.byteOffset, sub.byteLength);
  if (sdv.getUint32(0, true) !== 0xfeedfacf) return []; // MH_MAGIC_64
  if (sdv.getUint32(4, true) !== 0x0100000c) return []; // CPU_TYPE_ARM64

  const ncmds = sdv.getUint32(16, true);
  let off = 32;
  let imageBase = 0x100000000n;
  let textVa = 0n;
  let textEnd = 0n;
  let textFoff = 0;
  let funcStartsOff = 0;
  let funcStartsSz = 0;

  for (let i = 0; i < ncmds; i++) {
    if (off + 8 > sub.length) break;
    const cmd = sdv.getUint32(off, true);
    const sz = sdv.getUint32(off + 4, true);
    if (sz < 8 || off + sz > sub.length) break;
    if (cmd === 0x19) { // LC_SEGMENT_64
      const segName = sub.subarray(off + 8, off + 24).toString('ascii').replace(/\0.*/, '');
      if (segName === '__TEXT') imageBase = sdv.getBigUint64(off + 24, true);
      const nsects = sdv.getUint32(off + 64, true);
      for (let s = 0, q = off + 72; s < nsects && q + 80 <= off + sz; s++, q += 80) {
        const sname = sub.subarray(q, q + 16).toString('ascii').replace(/\0.*/, '');
        const segname = sub.subarray(q + 16, q + 32).toString('ascii').replace(/\0.*/, '');
        if (segname === '__TEXT' && sname === '__text') {
          textVa = sdv.getBigUint64(q + 32, true);
          const textSz = sdv.getBigUint64(q + 40, true);
          textEnd = textVa + textSz;
          textFoff = sdv.getUint32(q + 48, true);
        }
      }
    } else if (cmd === 0x26) { // LC_FUNCTION_STARTS
      funcStartsOff = sdv.getUint32(off + 8, true);
      funcStartsSz = sdv.getUint32(off + 12, true);
    }
    off += sz;
  }

  if (!textEnd || !funcStartsOff || !funcStartsSz || funcStartsOff + funcStartsSz > sub.length) {
    return [];
  }

  const starts = [];
  for (let p = funcStartsOff, end = funcStartsOff + funcStartsSz, cur = imageBase; p < end;) {
    let sh = 0n;
    let v = 0n;
    while (p < end) {
      const b = sub[p++];
      v |= BigInt(b & 0x7f) << sh;
      if (!(b & 0x80)) break;
      sh += 7n;
    }
    if (v === 0n) break;
    cur += v;
    if (cur >= textVa && cur < textEnd) starts.push(cur);
  }
  starts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const out = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : textEnd;
    if (end <= start) continue;
    const byteLen = Number(end - start);
    if (byteLen < 4 || (byteLen % 4) !== 0) continue;
    const wordCount = byteLen >>> 2;
    const stratum = stratumOf(wordCount);
    if (!stratum) continue;
    const foff = textFoff + Number(start - textVa);
    if (foff < 0 || foff + byteLen > sub.length) continue;

    out.push({
      id: `${sourceLabel}:0x${start.toString(16)}`,
      source: sourceLabel,
      stratum,
      name: `sub_${start.toString(16)}`,
      base: `0x${start.toString(16)}`,
      wordCount,
      words_hex: null, // lazily materialized only for sampled functions
      _buf: sub,
      _foff: foff,
      pinned: false,
    });
  }
  return out;
}

export function buildCorpus({
  repoRoot = DEFAULT_ROOT,
  seed = DEFAULT_SEED,
  includeLarge = true,
  strata = STRATA,
} = {}) {
  const allCandidates = [];

  const appendAll = (arr) => { for (let i = 0; i < arr.length; i++) allCandidates.push(arr[i]); };

  // 1. Golden 45
  appendAll(extractGoldenFunctions(repoRoot));

  // 2. CodeFuse ARM64 ELF inputs
  const codefuseDir = path.join(repoRoot, 'benchmarks/public/codefuse-arm64/inputs');
  if (fs.existsSync(codefuseDir)) {
    const files = fs.readdirSync(codefuseDir).filter((f) => f.endsWith('.bin')).sort();
    for (const f of files) {
      const buf = fs.readFileSync(path.join(codefuseDir, f));
      const label = `codefuse:${f.slice(0, 12)}`;
      appendAll(extractElfFunctions(buf, label));
    }
  }

  // 3. Large iOS Mach-O fixtures
  if (includeLarge) {
    const largeFixtures = [
      { label: 'ios:battlecats', rel: 'tests/.real-fixtures/battlecats' },
      { label: 'ios:bainary-test', rel: 'tests/.real-fixtures/bainary-test' },
      { label: 'ios:YWP', rel: 'tests/.real-fixtures/YWP' },
    ];
    for (const fx of largeFixtures) {
      const fullPath = path.join(repoRoot, fx.rel);
      if (!fs.existsSync(fullPath)) continue;
      const buf = fs.readFileSync(fullPath);
      appendAll(extractMachoFunctions(buf, fx.label));
    }
  }

  // Group by stratum, keeping golden pinned and deterministically sampling the rest.
  const rng = mulberry32(seed);
  const targetCount = strata.reduce((acc, s) => acc + s.quota, 0);
  const pickedByStratum = new Map();
  const leftoverByStratum = new Map();

  for (const st of strata) {
    const pinned = allCandidates.filter((c) => c.stratum === st.id && c.pinned);
    const pool = allCandidates.filter((c) => c.stratum === st.id && !c.pinned);
    // Deterministic Fisher-Yates shuffle over address-ordered pool
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }
    const need = Math.max(0, st.quota - pinned.length);
    pickedByStratum.set(st.id, [...pinned, ...pool.slice(0, need)]);
    leftoverByStratum.set(st.id, pool.slice(need));
  }

  // If any stratum had fewer candidates than its quota, spill the shortfall
  // deterministically into mid/large strata so the full corpus reaches targetCount (5,000).
  let currentTotal = 0;
  for (const arr of pickedByStratum.values()) currentTotal += arr.length;
  let shortfall = Math.max(0, targetCount - currentTotal);
  const spillOrder = ['65-512', '513-2048', '17-64', '1-16', '2049-8192'];
  for (const sid of spillOrder) {
    if (shortfall <= 0) break;
    const extraPool = leftoverByStratum.get(sid);
    if (!extraPool || extraPool.length === 0) continue;
    const take = Math.min(shortfall, extraPool.length);
    const targetArr = pickedByStratum.get(sid);
    for (let i = 0; i < take; i++) targetArr.push(extraPool[i]);
    shortfall -= take;
  }

  const selected = [];
  const strataCounts = {};
  const sourceCounts = {};

  for (const st of strata) {
    const picked = pickedByStratum.get(st.id) || [];
    // Re-sort picked deterministically by (source, base) for stable output & SHA-256
    picked.sort((a, b) => {
      if (a.source !== b.source) return a.source < b.source ? -1 : 1;
      const ba = BigInt(a.base);
      const bb = BigInt(b.base);
      return ba < bb ? -1 : ba > bb ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    strataCounts[st.id] = picked.length;
    for (const item of picked) {
      const wordsHex = item.words_hex || bytesToWordsHex(item._buf, item._foff, item.wordCount);
      const srcGroup = item.source.split(':')[0];
      sourceCounts[srcGroup] = (sourceCounts[srcGroup] || 0) + 1;
      selected.push({
        idx: selected.length,
        id: item.id,
        source: item.source,
        stratum: item.stratum,
        name: item.name,
        base: item.base,
        wordCount: item.wordCount,
        words_hex: wordsHex,
      });
    }
  }

  const corpus = {
    version: CORPUS_VERSION,
    seed,
    targetCount,
    actualCount: selected.length,
    strataQuotas: Object.fromEntries(strata.map((s) => [s.id, s.quota])),
    strataCounts,
    sourceCounts,
    functions: selected,
  };
  const serialized = `${JSON.stringify(corpus)}\n`;
  const corpusSha256 = crypto.createHash('sha256').update(serialized).digest('hex');

  const shaManifest = {
    version: CORPUS_VERSION,
    seed,
    targetCount,
    actualCount: selected.length,
    strataQuotas: corpus.strataQuotas,
    strataCounts,
    sourceCounts,
    corpusSha256,
  };

  return { corpus, serialized, shaManifest };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
  };
  const seed = Number(getArg('--seed', String(DEFAULT_SEED))) >>> 0;
  const includeLarge = !args.includes('--no-large');
  const writeSha = args.includes('--write-sha');
  const verifySha = args.includes('--verify-sha');
  const outPath = path.resolve(DEFAULT_ROOT, getArg('--out', `tools/decompiler/corpus/corpus-${CORPUS_VERSION}.json`));
  const shaPath = path.resolve(DEFAULT_ROOT, getArg('--sha-file', `tools/decompiler/corpus/corpus-${CORPUS_VERSION}.sha256.json`));

  const { serialized, shaManifest } = buildCorpus({ repoRoot: DEFAULT_ROOT, seed, includeLarge });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpOut, serialized, 'utf8');
  fs.renameSync(tmpOut, outPath);

  if (writeSha) {
    fs.mkdirSync(path.dirname(shaPath), { recursive: true });
    fs.writeFileSync(shaPath, `${JSON.stringify(shaManifest, null, 2)}\n`, 'utf8');
  }
  if (verifySha) {
    if (!fs.existsSync(shaPath)) {
      console.error(`Missing SHA manifest: ${shaPath}`);
      process.exit(1);
    }
    const expected = JSON.parse(fs.readFileSync(shaPath, 'utf8'));
    if (expected.corpusSha256 !== shaManifest.corpusSha256) {
      console.error(`Corpus SHA-256 mismatch: expected ${expected.corpusSha256}, got ${shaManifest.corpusSha256}`);
      process.exit(1);
    }
  }
  console.log(JSON.stringify(shaManifest, null, 2));
}
