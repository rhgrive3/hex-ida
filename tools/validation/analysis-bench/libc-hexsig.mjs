import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import {
  HEXSIG_ARCH_ARM64,
  HEXSIG_ENTRY_FLAGS,
  HEXSIG_PATTERN_LEN,
  fnv1a64,
  crc16Ccitt,
  computeSimHash64,
  computeMinHash4,
} from '../../../js/analysis/signature/hex-sig-extractor.js';
import { HexSigIndex } from '../../../js/analysis/signature/hex-sig-index.js';
import { BUILTIN_HEXSIG_ENTRIES, BUILTIN_HEXSIG_LIBS } from '../../../js/analysis/signature/hexsig-db-data.js';
import { createHexSigAutoScanner } from '../../../js/analysis/signature/hexsig-auto-scanner.js';

const execFileAsync = promisify(execFile);

const DEFAULT_ARCHIVE_PATHS = [
  '/usr/aarch64-linux-gnu/lib/libc.a',
  '/usr/aarch64-linux-gnu/lib/libm.a',
];

function readCString(buf, off) {
  if (off < 0 || off >= buf.length) return '';
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  return new TextDecoder().decode(buf.subarray(off, end));
}

/**
 * Parse an AArch64 ELF64 relocatable object (.o) and extract HexSig entries
 * for defined functions in executable PROGBITS sections, masking relocated
 * 4-byte instructions via SHT_RELA.
 */
export function extractHsigEntriesFromElfObject(bytes, { libId = 0, minFuncSize = 12 } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 64) return [];
  // ELF magic + ELFCLASS64 (2) + ELFDATA2LSB (1) + ET_REL (1) + EM_AARCH64 (183)
  if (
    bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46
    || bytes[4] !== 2 || bytes[5] !== 1
  ) {
    return [];
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eType = dv.getUint16(16, true);
  const eMachine = dv.getUint16(18, true);
  if (eType !== 1 || eMachine !== 183) return [];

  const eShoff = Number(dv.getBigUint64(40, true));
  const eShentsize = dv.getUint16(58, true);
  const eShnum = dv.getUint16(60, true);
  const eShstrndx = dv.getUint16(62, true);
  if (!eShoff || eShentsize < 64 || eShnum === 0 || eShoff + eShnum * eShentsize > bytes.length) {
    return [];
  }

  const sections = [];
  for (let i = 0; i < eShnum; i++) {
    const off = eShoff + i * eShentsize;
    sections.push({
      index: i,
      shName: dv.getUint32(off + 0, true),
      shType: dv.getUint32(off + 4, true),
      shFlags: dv.getBigUint64(off + 8, true),
      shOffset: Number(dv.getBigUint64(off + 24, true)),
      shSize: Number(dv.getBigUint64(off + 32, true)),
      shLink: dv.getUint32(off + 40, true),
      shInfo: dv.getUint32(off + 44, true),
      shEntsize: Number(dv.getBigUint64(off + 56, true)),
    });
  }

  const shstr = sections[eShstrndx];
  const shstrBuf = shstr && shstr.shOffset + shstr.shSize <= bytes.length
    ? bytes.subarray(shstr.shOffset, shstr.shOffset + shstr.shSize)
    : new Uint8Array(0);
  for (const s of sections) {
    s.name = readCString(shstrBuf, s.shName);
  }

  // Collect SHT_RELA (type 4) offsets per target section index.
  const relocsBySec = new Map();
  for (const s of sections) {
    if (s.shType !== 4 || s.shEntsize < 24 || s.shOffset + s.shSize > bytes.length) continue;
    const set = relocsBySec.get(s.shInfo) || new Set();
    const count = Math.floor(s.shSize / s.shEntsize);
    for (let i = 0; i < count; i++) {
      const roff = Number(dv.getBigUint64(s.shOffset + i * s.shEntsize, true));
      set.add(roff & ~3);
    }
    relocsBySec.set(s.shInfo, set);
  }

  const symtab = sections.find((s) => s.shType === 2); // SHT_SYMTAB
  if (!symtab || symtab.shEntsize < 24 || symtab.shOffset + symtab.shSize > bytes.length) return [];
  const strtab = sections[symtab.shLink];
  if (!strtab || strtab.shOffset + strtab.shSize > bytes.length) return [];
  const strBuf = bytes.subarray(strtab.shOffset, strtab.shOffset + strtab.shSize);

  const entries = [];
  const symCount = Math.floor(symtab.shSize / symtab.shEntsize);
  for (let i = 0; i < symCount; i++) {
    const off = symtab.shOffset + i * symtab.shEntsize;
    const stName = dv.getUint32(off + 0, true);
    const stInfo = bytes[off + 4];
    const stShndx = dv.getUint16(off + 6, true);
    const stValue = Number(dv.getBigUint64(off + 8, true));
    const stSize = Number(dv.getBigUint64(off + 16, true));

    const bind = stInfo >>> 4; // 1=GLOBAL, 2=WEAK
    const type = stInfo & 0xf; // 2=STT_FUNC
    if (type !== 2 || (bind !== 1 && bind !== 2)) continue;
    if (stShndx === 0 || stShndx >= sections.length) continue;
    if (stSize < minFuncSize) continue;

    const sec = sections[stShndx];
    if ((sec.shFlags & 0x4n) === 0n || sec.shType !== 1) continue; // SHF_EXECINSTR & SHT_PROGBITS
    if (stValue + stSize > sec.shSize || sec.shOffset + stValue + stSize > bytes.length) continue;

    const name = readCString(strBuf, stName);
    if (!name || name.startsWith('$')) continue;

    const funcBytes = bytes.subarray(sec.shOffset + stValue, sec.shOffset + stValue + Math.min(64, stSize));
    const relocSet = relocsBySec.get(sec.index);
    const prologueLen = Math.min(HEXSIG_PATTERN_LEN, funcBytes.length);
    if (prologueLen < 12) continue;

    const pattern = new Uint8Array(HEXSIG_PATTERN_LEN);
    const mask = new Uint8Array(HEXSIG_PATTERN_LEN);
    let hasWildcard = false;
    let activeBytes = 0;
    for (let b = 0; b < prologueLen; b++) {
      const insnOff = (stValue + b) & ~3;
      const isReloc = relocSet ? relocSet.has(insnOff) : false;
      if (isReloc) {
        pattern[b] = 0;
        mask[b] = 0;
        hasWildcard = true;
      } else {
        pattern[b] = funcBytes[b];
        mask[b] = 0xff;
        activeBytes++;
      }
    }
    if (activeBytes < 12) continue;

    // Only attach tail CRC16 when [prologueLen .. prologueLen + tailLen) is relocation-free.
    let tailLen = 0;
    let tailOffset = 0;
    let crc16 = 0;
    const candTailLen = funcBytes.length > prologueLen ? Math.min(32, funcBytes.length - prologueLen) : 0;
    if (candTailLen >= 4) {
      let tailHasReloc = false;
      if (relocSet) {
        for (let b = prologueLen; b < prologueLen + candTailLen; b += 4) {
          if (relocSet.has((stValue + b) & ~3)) {
            tailHasReloc = true;
            break;
          }
        }
      }
      if (!tailHasReloc) {
        tailOffset = prologueLen;
        tailLen = candTailLen;
        crc16 = crc16Ccitt(funcBytes, prologueLen, prologueLen + tailLen);
      }
    }

    const maskedSlice = pattern.subarray(0, prologueLen);
    const patternHash64 = fnv1a64(maskedSlice);
    const tokens = Array.from(maskedSlice, (b, idx) => ((b << 8) | mask[idx]) & 0xffff);
    const l1Simhash64 = computeSimHash64(tokens);
    const l1Minhash = computeMinHash4(tokens);

    let flags = HEXSIG_ENTRY_FLAGS.VENDOR_LIB;
    if (hasWildcard) flags |= HEXSIG_ENTRY_FLAGS.HAS_WILDCARDS;
    if (tailLen > 0) flags |= HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC;

    entries.push({
      symbolName: name,
      bind,
      arch: HEXSIG_ARCH_ARM64,
      archId: HEXSIG_ARCH_ARM64,
      libId,
      pattern,
      mask,
      prologueLen,
      length: prologueLen,
      patternHash64,
      tailOffset,
      tailLen,
      crc16,
      minFuncLen: stSize,
      baseConfidence: 880,
      flags,
      fingerprint: {
        l1Simhash64,
        l1Minhash,
        l1OpProfile32: 0,
        l2BbCount: 1,
        l2EdgeCount: 0,
        l2LoopCount: 0,
        l2WlHash64: 0n,
        l3ConstHash64: 0n,
        l3StrHash64: 0n,
        l3CryptoMask: 0,
        l3LibHintMask: 1,
      },
    });
  }

  return entries;
}

export async function buildLibcHexSigIndex(workDir, archives = DEFAULT_ARCHIVE_PATHS) {
  const extractDir = path.join(workDir, 'libc_objs');
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });

  const allRawEntries = [];
  const libs = [
    { libId: 0, libName: 'glibc-aarch64-libc.a' },
    { libId: 1, libName: 'glibc-aarch64-libm.a' },
  ];

  const expandedArchives = [];
  for (const arPath of archives) {
    try {
      await access(arPath);
      const head = (await readFile(arPath)).subarray(0, 256).toString('utf8');
      if (head.startsWith('!<arch>')) {
        expandedArchives.push(arPath);
      } else {
        const matches = head.match(/\/[^\s)]+\.a/g) || [];
        for (const m of matches) expandedArchives.push(m);
      }
    } catch {
      // ignore missing archive
    }
  }

  for (let aIdx = 0; aIdx < expandedArchives.length; aIdx++) {
    const arPath = expandedArchives[aIdx];
    try {
      await access(arPath);
    } catch {
      continue;
    }
    const subDir = path.join(extractDir, `ar_${aIdx}`);
    await mkdir(subDir, { recursive: true });
    try {
      await execFileAsync('aarch64-linux-gnu-ar', ['x', arPath], { cwd: subDir });
    } catch {
      continue;
    }
    const files = (await readdir(subDir)).filter((f) => f.endsWith('.o')).sort();
    for (const f of files) {
      const buf = await readFile(path.join(subDir, f));
      const ents = extractHsigEntriesFromElfObject(buf, { libId: aIdx });
      allRawEntries.push(...ents);
    }
  }

  // Deduplicate by symbolName (prefer GLOBAL over WEAK, non-__ over __).
  const byName = new Map();
  for (const e of allRawEntries) {
    const prev = byName.get(e.symbolName);
    if (!prev || (e.bind === 1 && prev.bind !== 1) || (e.bind === prev.bind && e.tailLen > prev.tailLen)) {
      byName.set(e.symbolName, e);
    }
  }
  const entries = [...byName.values()];
  return {
    index: new HexSigIndex(entries, libs),
    entryCount: entries.length,
    archivesChecked: archives,
  };
}

export function buildBuiltinHexSigIndex() {
  return new HexSigIndex(BUILTIN_HEXSIG_ENTRIES, BUILTIN_HEXSIG_LIBS);
}

export async function runHexSigOnStrippedElf({
  product,
  hexSigIndex,
  gtFunctions,
  preferWasm = false,
}) {
  const funcs = product.app.symbols.funcs ? Array.from(product.app.symbols.funcs) : [];
  const funcEnds = product.app.symbols.funcEnds ? Array.from(product.app.symbols.funcEnds) : [];
  const gtByStart = new Map(gtFunctions.map((f) => [f.start, f]));

  const funcRecords = funcs.map((addr, i) => {
    const start = BigInt(addr);
    const end = funcEnds[i] ? BigInt(funcEnds[i]) : 0n;
    const size = end > start ? Number(end - start) : 64;
    return {
      va: start,
      vaHex: `0x${start.toString(16)}`,
      name: `sub_${start.toString(16)}`,
      size: Math.min(256, Math.max(16, size)),
    };
  });

  const scanner = createHexSigAutoScanner({
    hexSigIndex,
    maxBudgetMs: 60_000,
    chunkSize: 128,
    yieldFn: async () => {},
    matchOpts: {
      preferWasm,
      enableAnchorMatch: false,
    },
  });

  const readFunctionBytes = async (vaHex, len) => {
    const addr = BigInt(vaHex);
    const res = await product.app.backend.readAt(addr, len, false);
    return res?.found ? res.bytes : null;
  };

  const scanRes = await scanner.run({
    binaryMeta: { arch: 'arm64', format: 'elf' },
    functions: funcRecords,
    readFunctionBytes,
  });

  // Score against Ground Truth names (allowing alias match, e.g., __printf / printf).
  let tp = 0;
  let fp = 0;
  const matchedGtStarts = new Set();
  const sampleMatches = [];
  const sampleMismatches = [];

  for (const r of scanRes.results) {
    const va = BigInt(r.vaHex);
    const gt = gtByStart.get(va);
    if (!gt) {
      fp++;
      if (sampleMismatches.length < 5) {
        sampleMismatches.push({ vaHex: r.vaHex, predicted: r.newName, actual: '<not-in-gt>' });
      }
      continue;
    }
    const isAliasMatch = gt.name === r.newName
      || gt.aliases.includes(r.newName)
      || gt.name.replace(/^_+/, '') === r.newName.replace(/^_+/, '');
    if (isAliasMatch) {
      tp++;
      matchedGtStarts.add(va);
      if (sampleMatches.length < 10) {
        sampleMatches.push({ vaHex: r.vaHex, predicted: r.newName, actual: gt.name, score: r.score });
      }
    } else {
      fp++;
      if (sampleMismatches.length < 5) {
        sampleMismatches.push({ vaHex: r.vaHex, predicted: r.newName, actual: gt.name, score: r.score });
      }
    }
  }

  // Ground truth functions that were actually discovered in Axis 1 vs total GT.
  const discoveredGtCount = funcRecords.filter((f) => gtByStart.has(f.va)).length;
  const fn = discoveredGtCount - matchedGtStarts.size;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recallDiscovered = discoveredGtCount > 0 ? tp / discoveredGtCount : 0;
  const recallTotalGt = gtFunctions.length > 0 ? tp / gtFunctions.length : 0;
  const f1 = precision + recallDiscovered > 0 ? (2 * precision * recallDiscovered) / (precision + recallDiscovered) : 0;

  return {
    scanned: scanRes.scanned,
    named: scanRes.named,
    tp,
    fp,
    fn,
    discoveredGtCount,
    totalGtCount: gtFunctions.length,
    precision,
    recallDiscovered,
    recallTotalGt,
    f1,
    sampleMatches,
    sampleMismatches,
  };
}
