#!/usr/bin/env node
// Build cross-version AArch64 glibc HSIG1 signature packs strictly from this VM's
// independent Debian 12 `libc6-dev-arm64-cross` static archives:
//   /usr/aarch64-linux-gnu/lib/libc.a
//   /usr/aarch64-linux-gnu/lib/libm.a
//   /usr/aarch64-linux-gnu/lib/libpthread.a
//
// Usage:
//   node tools/hexsig/build-glibc-arm64-pack.mjs

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';

import {
  HEXSIG_ARCH_ARM64,
  HEXSIG_PATTERN_LEN,
  HEXSIG_ENTRY_FLAGS,
} from '../../js/analysis/signature/hex-sig-extractor.js';
import {
  HSIG1_HEADER_SIZE,
  HSIG1_ENTRY_SIZE,
  HSIG1_MAX_SLOT4_BYTES,
  encodeHsig1Pack,
  decodeHsig1Pack,
} from '../../js/analysis/signature/hex-sig-pack.js';
import { HEXSIG_HUB_SCHEMA } from '../../js/analysis/signature/hexsig-hub-loader.js';
import { ensureHexSigWasmReady } from '../../js/core/hex-engine-bridge.js';
import {
  stripArm64LandingPads,
  normalizeArm64Slice,
  computeArm64TailCrc16,
} from '../../js/analysis/signature/hexsig-wasm-runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(REPO_ROOT, 'js/analysis/signature/packs');

const ARCHIVES = [
  { path: '/usr/aarch64-linux-gnu/lib/libc.a', lib: 'libc' },
  { path: '/usr/aarch64-linux-gnu/lib/libm.a', lib: 'libm' },
  { path: '/usr/aarch64-linux-gnu/lib/libpthread.a', lib: 'libpthread' },
];

const ELFCLASS64 = 2;
const EM_AARCH64 = 183;
const SHT_PROGBITS = 1;
const SHT_SYMTAB = 2;
const SHF_EXECINSTR = 0x4;
const STT_FUNC = 2;
const STT_GNU_IFUNC = 10;
const STB_LOCAL = 0;
const STB_GLOBAL = 1;
const STB_WEAK = 2;

const MIN_FUNC_BYTES = 16;
const MIN_CONSENSUS_BITS = 160;
const EXTRA_LANDING_PADS = new Set([
  0xd503201f, // nop
  0xd503241f, // bti
  0xd503245f, // bti c
  0xd503249f, // bti j
  0xd50324df, // bti jc
  0xd503233f, // paciasp
  0xd503237f, // pacibsp
]);

function stripLandingPadsEx(bytes, maxSkip = 3) {
  const { bytes: afterWasm, skippedCount } = stripArm64LandingPads(bytes, maxSkip);
  let cur = afterWasm;
  let totalSkipped = skippedCount;
  while (totalSkipped < maxSkip && cur.length >= 8) {
    const w = (cur[0] | (cur[1] << 8) | (cur[2] << 16) | (cur[3] << 24)) >>> 0;
    if (!EXTRA_LANDING_PADS.has(w)) break;
    cur = cur.subarray(4);
    totalSkipped++;
  }
  return { bytes: cur, skippedCount: totalSkipped };
}

function isUsefulLocalSymbol(name) {
  if (!name || name.length < 4) return false;
  if (/^(CSWTCH|__func__|__PRETTY_FUNCTION__|C\.|__compound_literal)/i.test(name)) return false;
  return true;
}
const MIN_ACTIVE_BITS_FULL = 128; // >= 128 significant bits for 32-byte prologues
const MIN_ACTIVE_BITS_SHORT = 96; // >= 96 significant bits for 16..28-byte functions

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readCString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  return buf.subarray(off, end).toString('utf8');
}

function cleanSymbolName(raw) {
  if (!raw) return '';
  let name = raw.replace(/@@.*$/, '').replace(/@.*$/, '');
  if (!name || name.startsWith('$') || name.startsWith('.L') || name.startsWith('.')) return '';
  if (/\.(cold|part|isra|constprop|lto_priv)\b/.test(name)) return '';
  return name;
}

/**
 * Rank alias names at the exact same (section, offset) in an object file.
 * Lower score = preferred canonical public name (e.g. `strlen` > `__strlen` > `__GI_strlen`).
 */
function aliasNameRank(name, bind) {
  let score = 0;
  if (bind === STB_LOCAL) score += 500;
  else if (bind === STB_WEAK) score += 10;
  if (name.startsWith('__GI_')) score += 200;
  else if (name.startsWith('__libc_')) score += 40;
  else if (name.startsWith('__')) score += 100;
  else if (name.startsWith('_IO_')) score += 60;
  else if (name.startsWith('_')) score += 50;
  // Prefer shorter canonical names as tie-breaker
  score += Math.min(30, name.length / 2);
  return score;
}

/**
 * Parse all defined AArch64 ELF64 `STT_FUNC` functions from a GNU `ar` archive.
 */
function extractFunctionsFromArchive(arPath, libTag) {
  if (!fs.existsSync(arPath)) return [];
  const buf = fs.readFileSync(arPath);
  if (buf.length < 8 || buf.subarray(0, 8).toString('ascii') !== '!<arch>\n') {
    return [];
  }

  const out = [];
  let off = 8;

  while (off + 60 <= buf.length) {
    const memberName = buf.subarray(off, off + 16).toString('ascii').trim();
    const sizeStr = buf.subarray(off + 48, off + 58).toString('ascii').trim();
    const size = parseInt(sizeStr, 10);
    off += 60;
    if (!Number.isFinite(size) || size < 0 || off + size > buf.length) break;

    const data = buf.subarray(off, off + size);
    off += size + (size & 1);

    if (memberName === '/' || memberName === '//' || memberName === '/SYM64/') continue;
    if (data.length < 64) continue;
    if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) continue;
    if (data[4] !== ELFCLASS64 || data[5] !== 1) continue; // 64-bit little-endian

    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const eMachine = dv.getUint16(18, true);
    if (eMachine !== EM_AARCH64) continue;

    const eShoff = Number(dv.getBigUint64(40, true));
    const eShentsize = dv.getUint16(58, true);
    const eShnum = dv.getUint16(60, true);
    if (!eShoff || !eShnum || eShoff + eShnum * eShentsize > data.length) continue;

    const sections = [];
    for (let i = 0; i < eShnum; i++) {
      const sh = eShoff + i * eShentsize;
      sections.push({
        type: dv.getUint32(sh + 4, true),
        flags: Number(dv.getBigUint64(sh + 8, true)),
        offset: Number(dv.getBigUint64(sh + 24, true)),
        size: Number(dv.getBigUint64(sh + 32, true)),
        link: dv.getUint32(sh + 40, true),
        entsize: Number(dv.getBigUint64(sh + 56, true)),
      });
    }

    for (const sec of sections) {
      if (sec.type !== SHT_SYMTAB) continue;
      const strSec = sections[sec.link];
      if (!strSec || strSec.offset + strSec.size > data.length) continue;
      const strBuf = data.subarray(strSec.offset, strSec.offset + strSec.size);
      const entsize = sec.entsize || 24;

      // Group aliases sharing the same (shndx, st_value) within this .o file
      const byAddr = new Map();
      for (let s = 0; s + entsize <= sec.size; s += entsize) {
        const p = sec.offset + s;
        const stName = dv.getUint32(p, true);
        const stInfo = data[p + 4];
        const stType = stInfo & 0xf;
        const stBind = stInfo >> 4;
        const stShndx = dv.getUint16(p + 6, true);
        const stValue = Number(dv.getBigUint64(p + 8, true));
        const stSize = Number(dv.getBigUint64(p + 16, true));

        if (stType !== STT_FUNC && stType !== STT_GNU_IFUNC) continue;
        if (stBind !== STB_GLOBAL && stBind !== STB_WEAK && stBind !== STB_LOCAL) continue;
        if (stShndx === 0 || stShndx >= sections.length) continue;
        if (stSize < MIN_FUNC_BYTES) continue;

        const targetSec = sections[stShndx];
        if (!targetSec || targetSec.type !== SHT_PROGBITS) continue;
        if ((targetSec.flags & SHF_EXECINSTR) === 0) continue;
        if (stValue + stSize > targetSec.size) continue;
        if (targetSec.offset + stValue + stSize > data.length) continue;

        const rawName = readCString(strBuf, stName);
        const name = cleanSymbolName(rawName);
        if (!name) continue;
        if (stBind === STB_LOCAL && !isUsefulLocalSymbol(name)) continue;

        const key = `${stShndx}:${stValue}`;
        const rank = aliasNameRank(name, stBind);
        const prev = byAddr.get(key);
        if (!prev || rank < prev.rank || (rank === prev.rank && stSize > prev.stSize)) {
          byAddr.set(key, {
            name,
            rank,
            bind: stBind,
            stSize,
            libTag,
            bytes: data.slice(targetSec.offset + stValue, targetSec.offset + stValue + stSize),
          });
        }
      }

      for (const fn of byAddr.values()) {
        out.push(fn);
      }
    }
  }

  return out;
}

function patternKey(norm) {
  let hex = '';
  for (let i = 0; i < norm.length; i++) {
    hex += norm.pattern[i].toString(16).padStart(2, '0');
    hex += norm.mask[i].toString(16).padStart(2, '0');
  }
  return `${norm.length}:${hex}`;
}

/**
 * Deduplicate and strictly suppress colliding signatures.
 */
function buildSignatureEntries(rawFuncs) {
  const candidates = [];

  for (const fn of rawFuncs) {
    const { bytes: effBytes } = stripLandingPadsEx(fn.bytes, 3);
    if (effBytes.length < MIN_FUNC_BYTES) continue;

    const prologueLen = Math.min(HEXSIG_PATTERN_LEN, effBytes.length) & ~3;
    if (prologueLen < MIN_FUNC_BYTES) continue;

    const norm = normalizeArm64Slice(effBytes, prologueLen);
    if (norm.length !== prologueLen) continue;

    const minBits = prologueLen === HEXSIG_PATTERN_LEN ? MIN_ACTIVE_BITS_FULL : MIN_ACTIVE_BITS_SHORT;
    if (norm.activeBits < minBits) continue;

    candidates.push({
      symbolName: fn.name,
      bind: fn.bind,
      rank: fn.rank,
      libTag: fn.libTag,
      effBytes,
      prologueLen,
      pattern: norm.pattern,
      mask: norm.mask,
      patternHash64: norm.patternHash64,
      activeBits: norm.activeBits,
      pKey: patternKey(norm),
    });
  }

  // Group by normalized prologue pattern+mask
  const groups = new Map();
  for (const c of candidates) {
    let g = groups.get(c.pKey);
    if (!g) {
      g = [];
      groups.set(c.pKey, g);
    }
    g.push(c);
  }

  const entries = [];
  let droppedCollisions = 0;
  let disambiguatedByTail = 0;

  for (const group of groups.values()) {
    const distinctNames = new Set(group.map((c) => c.symbolName));

    if (distinctNames.size === 1) {
      // Unique prologue across all archives — keep without requiring tail CRC for max cross-version recall
      const bestInGroup = group.reduce((a, b) => (a.rank <= b.rank ? a : b));
      const c = bestInGroup;
      const isLocalOnly = group.every((x) => x.bind === STB_LOCAL);
      const baseConfidence = c.prologueLen === HEXSIG_PATTERN_LEN ? (isLocalOnly ? 880 : 920) : (isLocalOnly ? 840 : 880);
      entries.push({
        symbolName: c.symbolName,
        rank: c.rank,
        arch: HEXSIG_ARCH_ARM64,
        prologueLen: c.prologueLen,
        minFuncLen: c.prologueLen,
        pattern: c.pattern,
        mask: c.mask,
        prologueHash64: c.patternHash64,
        tailOffset: 0,
        tailLen: 0,
        tailCrc16: 0,
        flags: HEXSIG_ENTRY_FLAGS.NONE,
        libId: 0,
        baseConfidence,
      });
      continue;
    }

    // Multiple distinct names share the same prologue -> disambiguate with normalized tail CRC16
    // Try progressive tail offsets [prologueLen, 64, 96, 128] so variadic functions (printf/fprintf/snprintf)
    // whose va_start register-save area spans bytes 0..96 can be cleanly disambiguated at their body.
    let remaining = group.slice();
    const candidateOffsets = [32, 64, 96, 128];
    for (const rawOff of candidateOffsets) {
      if (remaining.length === 0) break;
      const nextRemaining = [];
      const byTail = new Map();
      for (const c of remaining) {
        const tailOffset = Math.max(c.prologueLen, rawOff);
        const rem = (c.effBytes.length - tailOffset) & ~3;
        const tailLen = Math.min(32, rem);
        if (tailLen < 8) {
          // Cannot disambiguate at this offset or any later offset
          droppedCollisions++;
          continue;
        }
        const tailCrc16 = computeArm64TailCrc16(c.effBytes, tailOffset, tailLen);
        if (tailCrc16 === null) {
          droppedCollisions++;
          continue;
        }
        const tKey = `${tailOffset}:${tailLen}:${tailCrc16}`;
        let tg = byTail.get(tKey);
        if (!tg) {
          tg = [];
          byTail.set(tKey, tg);
        }
        tg.push({ c, tailOffset, tailLen, tailCrc16 });
      }
      for (const tg of byTail.values()) {
        const tNames = new Set(tg.map((x) => x.c.symbolName));
        if (tNames.size === 1) {
          const { c, tailOffset, tailLen, tailCrc16 } = tg[0];
          // Ensure no OTHER member of the full prologue group has the exact same tail CRC at this offset
          let collidesWithOther = false;
          for (const other of group) {
            if (other.symbolName === c.symbolName) continue;
            if (other.effBytes.length < tailOffset + tailLen) continue;
            const otherCrc = computeArm64TailCrc16(other.effBytes, tailOffset, tailLen);
            if (otherCrc === tailCrc16) {
              collidesWithOther = true;
              break;
            }
          }
          if (!collidesWithOther) {
            disambiguatedByTail++;
            entries.push({
              symbolName: c.symbolName,
              rank: c.rank,
              arch: HEXSIG_ARCH_ARM64,
              prologueLen: c.prologueLen,
              minFuncLen: tailOffset + tailLen,
              pattern: c.pattern,
              mask: c.mask,
              prologueHash64: c.patternHash64,
              tailOffset,
              tailLen,
              tailCrc16,
              flags: HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC,
              libId: 0,
              baseConfidence: 900,
            });
          } else {
            nextRemaining.push(c);
          }
        } else {
          for (const x of tg) nextRemaining.push(x.c);
        }
      }
      remaining = nextRemaining;
    }
    droppedCollisions += remaining.length;
  }

  // Build cross-version consensus VERSION_MASKED entries for functions with multiple 32B variants
  const byName32 = new Map();
  for (const c of candidates) {
    if (c.prologueLen !== HEXSIG_PATTERN_LEN) continue;
    let arr = byName32.get(c.symbolName);
    if (!arr) { arr = []; byName32.set(c.symbolName, arr); }
    arr.push(c);
  }

  let versionMaskedCount = 0;
  const all32 = candidates.filter((c) => c.prologueLen === HEXSIG_PATTERN_LEN);
  for (const [symName, list] of byName32) {
    const distinctKeys = new Set(list.map((x) => x.pKey));
    if (distinctKeys.size < 2) continue;

    const cPat = new Uint8Array(HEXSIG_PATTERN_LEN);
    const cMask = new Uint8Array(HEXSIG_PATTERN_LEN);
    let fixedBits = 0;
    for (let b = 0; b < HEXSIG_PATTERN_LEN; b++) {
      let commonMask = 0xff;
      const refVal = list[0].pattern[b];
      for (let i = 0; i < list.length; i++) {
        commonMask &= list[i].mask[b];
        commonMask &= ~(list[i].pattern[b] ^ refVal);
      }
      commonMask &= 0xff;
      cMask[b] = commonMask;
      cPat[b] = refVal & commonMask;
      let v = commonMask;
      while (v) { v &= v - 1; fixedBits++; }
    }
    if (fixedBits < MIN_CONSENSUS_BITS) continue;

    // Verify zero collision against all other symbol names' 32B prologues
    let collides = false;
    for (const other of all32) {
      if (other.symbolName === symName) continue;
      let ok = true;
      for (let b = 0; b < HEXSIG_PATTERN_LEN; b++) {
        const m = cMask[b] & other.mask[b];
        if ((other.pattern[b] & m) !== (cPat[b] & m)) {
          ok = false;
          break;
        }
      }
      if (ok) { collides = true; break; }
    }
    if (collides) continue;

    const bestRank = Math.min(...list.map((x) => x.rank));
    const isLocalOnly = list.every((x) => x.bind === STB_LOCAL);
    versionMaskedCount++;
    entries.push({
      symbolName: symName,
      rank: bestRank + 5, // place after exact entries in shard priority
      arch: HEXSIG_ARCH_ARM64,
      prologueLen: HEXSIG_PATTERN_LEN,
      minFuncLen: HEXSIG_PATTERN_LEN,
      pattern: cPat,
      mask: cMask,
      prologueHash64: 0n,
      tailOffset: 0,
      tailLen: 0,
      tailCrc16: 0,
      flags: HEXSIG_ENTRY_FLAGS.HAS_WILDCARDS | HEXSIG_ENTRY_FLAGS.VERSION_MASKED,
      libId: 0,
      baseConfidence: isLocalOnly ? 830 : 860,
    });
  }

  // Sort by canonical public symbol priority (cleanest public libc/libm names first in shard 1),
  // then lexicographically by symbolName for deterministic builds.
  entries.sort((a, b) => (a.rank - b.rank) || (a.symbolName < b.symbolName ? -1 : a.symbolName > b.symbolName ? 1 : 0));

  return { entries, droppedCollisions, disambiguatedByTail, versionMaskedCount };
}

/**
 * Shard entries into HSIG1 packs strictly under `HSIG1_MAX_SLOT4_BYTES` (224 KiB).
 */
function shardEntries(entries) {
  const encoder = new TextEncoder();
  const shards = [];
  let cur = [];
  let curBytes = HSIG1_HEADER_SIZE;
  const curStrs = new Set();

  for (const e of entries) {
    const strCost = curStrs.has(e.symbolName) ? 0 : (encoder.encode(e.symbolName).length + 1);
    const entryCost = HSIG1_ENTRY_SIZE + strCost;
    if (cur.length > 0 && curBytes + entryCost > HSIG1_MAX_SLOT4_BYTES - 256) {
      shards.push(cur);
      cur = [];
      curBytes = HSIG1_HEADER_SIZE;
      curStrs.clear();
    }
    cur.push(e);
    curBytes += entryCost;
    curStrs.add(e.symbolName);
  }
  if (cur.length > 0) shards.push(cur);
  return shards;
}

function parseCliArgs(argv) {
  const extra = [];
  let archivesIndexPath = path.join(REPO_ROOT, '.cache/glibc-arm64/archives-index.json');
  let useDefaultSystem = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--extra-archive' && argv[i + 1]) {
      const p = argv[++i];
      const base = path.basename(p);
      const lib = base.startsWith('libm') ? 'libm' : base.startsWith('libpthread') ? 'libpthread' : 'libc';
      extra.push({ path: p, lib });
    } else if (argv[i] === '--archives-index' && argv[i + 1]) {
      archivesIndexPath = path.resolve(argv[++i]);
    } else if (argv[i] === '--no-system') {
      useDefaultSystem = false;
    }
  }
  return { extra, archivesIndexPath, useDefaultSystem };
}

async function main() {
  await ensureHexSigWasmReady();
  const { extra, archivesIndexPath, useDefaultSystem } = parseCliArgs(process.argv.slice(2));
  const archives = [];
  const seenPaths = new Set();
  const sourceTags = [];
  if (fs.existsSync(archivesIndexPath)) {
    const idx = JSON.parse(fs.readFileSync(archivesIndexPath, 'utf8'));
    for (const ent of (idx.entries || [])) {
      sourceTags.push(`${ent.distro} ${ent.glibcVersion}`);
      for (const a of (ent.archives || [])) {
        if (a?.path && fs.existsSync(a.path) && !seenPaths.has(a.path)) {
          seenPaths.add(a.path);
          archives.push({ path: a.path, lib: a.lib || 'libc' });
        }
      }
    }
  }
  if (useDefaultSystem) {
    for (const a of ARCHIVES) {
      if (fs.existsSync(a.path) && !seenPaths.has(a.path)) {
        seenPaths.add(a.path);
        archives.push(a);
      }
    }
  }
  for (const a of extra) {
    if (fs.existsSync(a.path) && !seenPaths.has(a.path)) {
      seenPaths.add(a.path);
      archives.push(a);
    }
  }
  const rawFuncs = [];
  for (const ar of archives) {
    const fns = extractFunctionsFromArchive(ar.path, ar.lib);
    console.log(`[build-glibc-arm64] ${ar.path}: extracted ${fns.length} global/weak functions`);
    rawFuncs.push(...fns);
  }

  if (rawFuncs.length === 0) {
    throw new Error('No AArch64 glibc functions found in /usr/aarch64-linux-gnu/lib/*.a');
  }

  const { entries, droppedCollisions, disambiguatedByTail, versionMaskedCount } = buildSignatureEntries(rawFuncs);
  const shards = shardEntries(entries);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const fname of fs.readdirSync(OUT_DIR)) {
    if (/^glibc-arm64(-part\d+)?\.hsig1\.gz$/.test(fname)) {
      fs.unlinkSync(path.join(OUT_DIR, fname));
    }
  }

  const packMetas = [];
  for (let i = 0; i < shards.length; i++) {
    const shardEntriesList = shards[i];
    const packId = i === 0 ? 'glibc-arm64' : `glibc-arm64-part${i + 1}`;
    const file = `${packId}.hsig1.gz`;
    const rawBlob = encodeHsig1Pack({
      entries: shardEntriesList.map((e) => ({ ...e, libId: i })),
      archMask: HEXSIG_ARCH_ARM64,
      version: 2, // writeback-aware continuous-tail normalization
      normalizationMode: 'cross-toolchain',
    });
    if (rawBlob.length > HSIG1_MAX_SLOT4_BYTES) {
      throw new Error(`Shard ${packId} exceeds Slot 4 limit: ${rawBlob.length} > ${HSIG1_MAX_SLOT4_BYTES}`);
    }
    // Round-trip validate
    const decoded = decodeHsig1Pack(rawBlob);
    if (decoded.entryCount !== shardEntriesList.length) {
      throw new Error(`Round-trip entry count mismatch for ${packId}`);
    }

    const gzBlob = gzipSync(rawBlob, { level: 9 });
    fs.writeFileSync(path.join(OUT_DIR, file), gzBlob);

    packMetas.push({
      packId,
      file,
      arch: 'arm64',
      archMask: HEXSIG_ARCH_ARM64,
      format: 'elf',
      platforms: ['linux'],
      vendor: 'GNU',
      libKind: 'libc',
      libName: i === 0 ? `glibc-arm64 (${sourceTags.length > 0 ? sourceTags.join(', ') : 'multi-version libc/libm'})` : `glibc-arm64 part ${i + 1}`,
      libId: i,
      entryCount: shardEntriesList.length,
      rawBytes: rawBlob.length,
      gzipBytes: gzBlob.length,
      rawSha256: sha256Hex(rawBlob),
      gzipSha256: sha256Hex(gzBlob),
    });

    console.log(
      `[build-glibc-arm64] wrote ${file}: entries=${shardEntriesList.length}, raw=${rawBlob.length}B, gz=${gzBlob.length}B`
    );
  }

  // Merge with any existing non-glibc-arm64 packs in manifest.json if present
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  let preservedPacks = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(existing.packs)) {
        preservedPacks = existing.packs.filter((p) => !String(p.packId || '').startsWith('glibc-arm64'));
      }
    } catch { /* overwrite corrupt manifest */ }
  }

  let structDbMeta = undefined;
  const structGzPath = path.join(OUT_DIR, 'glibc-arm64-struct.json.gz');
  if (fs.existsSync(structGzPath)) {
    const gz = fs.readFileSync(structGzPath);
    const raw = gunzipSync(gz);
    structDbMeta = {
      file: 'glibc-arm64-struct.json.gz',
      rawBytes: raw.length,
      gzipBytes: gz.length,
      rawSha256: sha256Hex(raw),
      gzipSha256: sha256Hex(gz),
    };
  }

  const manifest = {
    schema: HEXSIG_HUB_SCHEMA,
    format: 'HSIG1',
    generatedBy: 'tools/hexsig/build-glibc-arm64-pack.mjs',
    packs: [...preservedPacks, ...packMetas],
    ...(structDbMeta ? { structDb: structDbMeta } : {}),
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(
    `[build-glibc-arm64] total entries=${entries.length}, shards=${shards.length}, versionMasked=${versionMaskedCount}, disambiguatedByTail=${disambiguatedByTail}, droppedCollisions=${droppedCollisions}`
  );
}

await main();
