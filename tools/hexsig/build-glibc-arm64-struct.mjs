#!/usr/bin/env node
// Offline builder for cross-version AArch64 glibc structural + anchor DB.
// Built EXCLUSIVELY from independent Debian 12 libc6-dev-arm64-cross static
// archives (/usr/aarch64-linux-gnu/lib/libc.a, libm.a) — NEVER from any test binary.
// Emits js/analysis/signature/packs/glibc-arm64-struct.json.gz.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_FILE = path.join(REPO_ROOT, 'js/analysis/signature/packs/glibc-arm64-struct.json.gz');

const ARCHIVE_PATHS = [
  '/usr/aarch64-linux-gnu/lib/libc.a',
  '/usr/aarch64-linux-gnu/lib/libm.a',
];

const LANDING_OR_NOP = new Set([
  0xd503201f, // nop
  0xd503241f, // bti
  0xd503245f, // bti c
  0xd503249f, // bti j
  0xd50324df, // bti jc
  0xd503233f, // paciasp
  0xd503237f, // pacibsp
  0xd50323bf, // autiasp
  0xd50323ff, // autibsp
]);

// 16-bin register-agnostic AArch64 opcode classifier (identical in runner!)
export function classifyArm64Insn(w) {
  w = w >>> 0;
  if (LANDING_OR_NOP.has(w)) return -1;
  if (w === 0xd65f03c0 || ((w & 0xfffffc1f) >>> 0) === 0xd65f0000) return 0; // RET
  if (w === 0xd4000001) return 1; // SVC #0
  if (((w & 0xfc000000) >>> 0) === 0x94000000) return 2; // BL
  if (((w & 0xfc000000) >>> 0) === 0x14000000) return 3; // B
  if (((w & 0xff000010) >>> 0) === 0x54000000 || ((w & 0x7e000000) >>> 0) === 0x34000000 || ((w & 0x7e000000) >>> 0) === 0x36000000) return 4; // B.cond/CBZ/TBZ
  if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000 || ((w & 0xfffffc1f) >>> 0) === 0xd61f0000) return 5; // BLR/BR
  if (((w & 0x1f000000) >>> 0) === 0x10000000) return 6; // ADR/ADRP
  if (((w & 0x3a000000) >>> 0) === 0x28000000) return 7; // LDP/STP
  if (((w & 0x3b000000) >>> 0) === 0x18000000) return 9; // LDR (literal)
  if (((w & 0x3b000000) >>> 0) === 0x39000000 || ((w & 0x3b200c00) >>> 0) === 0x38000000) {
    return ((w >>> 22) & 3) === 0 ? 8 : 9; // STR vs LDR
  }
  if (((w & 0x1f800000) >>> 0) === 0x12800000) return 10; // MOVZ/MOVN/MOVK
  if (((w & 0x1f000000) >>> 0) === 0x11000000 || ((w & 0x1f000000) >>> 0) === 0x0b000000) {
    return (w & 0x20000000) ? 11 : 12; // ADDS/SUBS (CMP) vs ADD/SUB
  }
  if (((w & 0x1f000000) >>> 0) === 0x12000000 || ((w & 0x1f000000) >>> 0) === 0x0a000000 || ((w & 0x1f800000) >>> 0) === 0x13000000) return 13; // Logical / bitfield
  if (((w & 0x1f000000) >>> 0) === 0x1b000000 || ((w & 0x1fe00000) >>> 0) === 0x1ac00000) return 14; // MUL/DIV/data-proc 2-src
  return 15; // SIMD/FP/atomics/other
}

export function extractArm64CodeFeatures(bytes) {
  const hist = new Array(16).fill(0);
  const syscalls = [];
  const consts = new Set();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nInsns = bytes.byteLength >>> 2;
  let effectiveInsns = 0;
  let lastX8Imm = -1;
  let lastX8Age = 99;
  for (let i = 0; i < nInsns; i++) {
    const w = dv.getUint32(i * 4, true);
    const cls = classifyArm64Insn(w);
    if (cls >= 0) {
      hist[cls]++;
      effectiveInsns++;
    }
    // Track mov x8, #imm16 -> svc #0
    if ((w & 0x7fe0001f) === 0x52800008) {
      lastX8Imm = (w >>> 5) & 0xffff;
      lastX8Age = 0;
    } else if (w === 0xd4000001 && lastX8Age <= 10 && lastX8Imm >= 0) {
      syscalls.push(lastX8Imm);
    } else {
      lastX8Age++;
    }
    // Track distinctive MOVZ/MOVK 16-bit constants (>= 0x100, non-trivial)
    if ((w & 0x7f800000) === 0x52800000 || (w & 0x7f800000) === 0x72800000) {
      const imm16 = (w >>> 5) & 0xffff;
      if (imm16 >= 0x100 && imm16 !== 0xffff && imm16 !== 0x1000 && imm16 !== 0x2000 && imm16 !== 0x4000 && imm16 !== 0x8000) {
        consts.add(imm16);
      }
    }
  }
  let seq20 = '', seq12 = '';
  for (let i = 0; i < nInsns && seq20.length < 20; i++) {
    const cls = classifyArm64Insn(dv.getUint32(i * 4, true));
    if (cls >= 0) {
      const ch = cls.toString(16);
      seq20 += ch;
      if (seq12.length < 12) seq12 += ch;
    }
  }
  return { effectiveInsns, hist, syscalls: [...new Set(syscalls)], consts: [...consts].slice(0, 8), seq20, seq12 };
}

function readCString(buf, off, maxLen = 128) {
  if (off < 0 || off >= buf.length) return null;
  let end = off;
  const lim = Math.min(buf.length, off + maxLen);
  while (end < lim && buf[end] !== 0) {
    const c = buf[end];
    if (c < 0x09 || (c > 0x0d && c < 0x20) || c > 0x7e) return null;
    end++;
  }
  if (end === lim || end - off < 5) return null;
  return Buffer.from(buf.buffer, buf.byteOffset + off, end - off).toString('utf8');
}

function parseArMembers(arBuf) {
  if (arBuf.length < 8 || arBuf.subarray(0, 8).toString('ascii') !== '!<arch>\n') return [];
  const members = [];
  let off = 8;
  let extNames = null;
  while (off + 60 <= arBuf.length) {
    const hdr = arBuf.subarray(off, off + 60).toString('ascii');
    const rawName = hdr.slice(0, 16).trim();
    const size = parseInt(hdr.slice(48, 58).trim(), 10);
    off += 60;
    if (!Number.isFinite(size) || size < 0 || off + size > arBuf.length) break;
    const data = arBuf.subarray(off, off + size);
    off += size + (size & 1);
    if (rawName === '/' || rawName === '/SYM64/') continue;
    if (rawName === '//') { extNames = data.toString('ascii'); continue; }
    let name = rawName;
    if (rawName.startsWith('/') && extNames) {
      const idx = parseInt(rawName.slice(1), 10);
      const end = extNames.indexOf('/\n', idx);
      if (end > idx) name = extNames.slice(idx, end);
    } else if (name.endsWith('/')) {
      name = name.slice(0, -1);
    }
    if (name.endsWith('.o') || name.endsWith('.os')) members.push({ name, data });
  }
  return members;
}

function canonicalName(name) {
  return name.replace(/@.*$/, '').replace(/\.(isra|constprop|part|cold|lto_priv)\.\d+.*$/, '');
}

function pickBestAlias(names) {
  // Prefer shortest non-double-underscore public libc name when aliases share an address
  const sorted = [...names].sort((a, b) => {
    const au = a.startsWith('__') ? 2 : (a.startsWith('_') ? 1 : 0);
    const bu = b.startsWith('__') ? 2 : (b.startsWith('_') ? 1 : 0);
    if (au !== bu) return au - bu;
    return a.length - b.length || a.localeCompare(b);
  });
  return sorted[0];
}

function parseElfObject(buf) {
  if (buf.length < 64 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return [];
  if (buf[4] !== 2 || buf[5] !== 1) return []; // ELF64 LE
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eMachine = dv.getUint16(18, true);
  if (eMachine !== 183) return []; // EM_AARCH64
  const eShoff = Number(dv.getBigUint64(40, true));
  const eShentsize = dv.getUint16(58, true);
  const eShnum = dv.getUint16(60, true);
  const eShstrndx = dv.getUint16(62, true);
  if (!eShoff || !eShnum || eShoff + eShnum * eShentsize > buf.length) return [];

  const sections = [];
  for (let i = 0; i < eShnum; i++) {
    const o = eShoff + i * eShentsize;
    sections.push({
      index: i,
      nameOff: dv.getUint32(o, true),
      type: dv.getUint32(o + 4, true),
      flags: Number(dv.getBigUint64(o + 8, true)),
      offset: Number(dv.getBigUint64(o + 24, true)),
      size: Number(dv.getBigUint64(o + 32, true)),
      link: dv.getUint32(o + 40, true),
      info: dv.getUint32(o + 44, true),
      entsize: Number(dv.getBigUint64(o + 56, true)),
    });
  }
  const shstr = sections[eShstrndx];
  const getStr = (sec, off) => {
    if (!sec || off >= sec.size) return '';
    const start = sec.offset + off;
    let end = start;
    const lim = Math.min(buf.length, sec.offset + sec.size);
    while (end < lim && buf[end] !== 0) end++;
    return Buffer.from(buf.buffer, buf.byteOffset + start, end - start).toString('utf8');
  };
  for (const s of sections) s.name = getStr(shstr, s.nameOff);

  const symtab = sections.find((s) => s.type === 2); // SHT_SYMTAB
  if (!symtab || !symtab.entsize) return [];
  const strtab = sections[symtab.link];
  const nSyms = Math.floor(symtab.size / symtab.entsize);
  const syms = [];
  for (let i = 0; i < nSyms; i++) {
    const o = symtab.offset + i * symtab.entsize;
    const name = getStr(strtab, dv.getUint32(o, true));
    const info = buf[o + 4];
    const bind = info >>> 4;
    const type = info & 0xf;
    const shndx = dv.getUint16(o + 6, true);
    const value = Number(dv.getBigUint64(o + 8, true));
    const size = Number(dv.getBigUint64(o + 16, true));
    syms.push({ index: i, name, bind, type, shndx, value, size });
  }

  // Group relocations by target section (info)
  const relasBySec = new Map();
  for (const s of sections) {
    if (s.type !== 4 || !s.entsize) continue; // SHT_RELA
    const list = [];
    const n = Math.floor(s.size / s.entsize);
    for (let i = 0; i < n; i++) {
      const o = s.offset + i * s.entsize;
      const rOff = Number(dv.getBigUint64(o, true));
      const rInfo = dv.getBigUint64(o + 8, true);
      const rSym = Number(rInfo >> 32n);
      const rType = Number(rInfo & 0xffffffffn);
      const rAddend = Number(dv.getBigInt64(o + 16, true));
      list.push({ rOff, rSym, rType, rAddend });
    }
    relasBySec.set(s.info, list);
  }

  // Group defined functions by (shndx, value)
  const fnGroups = new Map();
  for (const sym of syms) {
    if ((sym.type !== 2 && sym.type !== 10) || sym.size < 4) continue; // STT_FUNC | STT_GNU_IFUNC
    if (sym.shndx === 0 || sym.shndx >= sections.length) continue;
    if (!sym.name || sym.name.startsWith('$')) continue;
    const sec = sections[sym.shndx];
    if (!(sec.flags & 4)) continue; // SHF_EXECINSTR
    const key = `${sym.shndx}:${sym.value}`;
    let g = fnGroups.get(key);
    if (!g) { g = { sec, value: sym.value, size: sym.size, names: new Set(), global: false }; fnGroups.set(key, g); }
    g.names.add(canonicalName(sym.name));
    if (sym.size > g.size) g.size = sym.size;
    if (sym.bind === 1 || sym.bind === 2) g.global = true;
  }

  const out = [];
  for (const g of fnGroups.values()) {
    const start = g.sec.offset + g.value;
    const end = start + g.size;
    if (start < 0 || end > buf.length) continue;
    const bytes = buf.subarray(start, end);
    const feat = extractArm64CodeFeatures(bytes);
    const relas = relasBySec.get(g.sec.index) || [];
    const callees = new Set();
    const strings = new Set();
    for (const r of relas) {
      if (r.rOff < g.value || r.rOff >= g.value + g.size) continue;
      const tSym = syms[r.rSym];
      if (!tSym) continue;
      if (r.rType === 283 || r.rType === 282) { // R_AARCH64_CALL26 / JUMP26
        if (tSym.name && !tSym.name.startsWith('$')) callees.add(canonicalName(tSym.name));
      } else if (r.rType === 275 || r.rType === 277) { // ADR_PREL_PG_HI21 / ADD_ABS_LO12_NC
        if (tSym.shndx > 0 && tSym.shndx < sections.length) {
          const tSec = sections[tSym.shndx];
          if (tSec.name.startsWith('.rodata')) {
            const strOff = tSec.offset + tSym.value + r.rAddend;
            const s = readCString(buf, strOff);
            if (s) strings.add(s);
          }
        }
      }
    }
    const primaryName = pickBestAlias(g.names);
    out.push({
      name: primaryName,
      aliases: [...g.names],
      global: g.global,
      effectiveInsns: feat.effectiveInsns,
      hist: feat.hist,
      syscalls: feat.syscalls,
      consts: feat.consts,
      seq20: feat.seq20,
      seq12: feat.seq12,
      callees: [...callees].filter((c) => c !== primaryName),
      strings: [...strings],
    });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const extraArchives = [];
  let archivesIndexPath = path.join(REPO_ROOT, '.cache/glibc-arm64/archives-index.json');
  let useDefaultSystem = true;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--extra-archive' && process.argv[i + 1]) {
      extraArchives.push(process.argv[++i]);
    } else if (process.argv[i] === '--archives-index' && process.argv[i + 1]) {
      archivesIndexPath = path.resolve(process.argv[++i]);
    } else if (process.argv[i] === '--no-system') {
      useDefaultSystem = false;
    }
  }

  const archivePaths = [];
  const sourceLabels = [];
  if (fs.existsSync(archivesIndexPath)) {
    const idx = JSON.parse(fs.readFileSync(archivesIndexPath, 'utf8'));
    for (const ent of (idx.entries || [])) {
      sourceLabels.push(`${ent.distro}:${ent.glibcVersion}`);
      for (const a of (ent.archives || [])) {
        if (a?.path && fs.existsSync(a.path)) archivePaths.push(a.path);
      }
    }
  }
  if (useDefaultSystem) {
    for (const p of ARCHIVE_PATHS) {
      if (fs.existsSync(p) && !archivePaths.includes(p)) archivePaths.push(p);
    }
  }
  for (const p of extraArchives) {
    if (fs.existsSync(p) && !archivePaths.includes(p)) archivePaths.push(p);
  }
  if (archivePaths.length === 0) {
    throw new Error('No glibc arm64 static archives found. Run tools/hexsig/fetch-glibc-arm64-archives.mjs first.');
  }

  const byName = new Map();
  const allVariants = [];
  const calleeCounts = new Map();
  const variantCounts = new Map();

  for (const arPath of archivePaths) {
    const members = parseArMembers(fs.readFileSync(arPath));
    for (const m of members) {
      for (const fn of parseElfObject(m.data)) {
        allVariants.push(fn);
        variantCounts.set(fn.name, (variantCounts.get(fn.name) || 0) + 1);
        let cmap = calleeCounts.get(fn.name);
        if (!cmap) { cmap = new Map(); calleeCounts.set(fn.name, cmap); }
        for (const c of fn.callees) cmap.set(c, (cmap.get(c) || 0) + 1);

        if (!byName.has(fn.name)) {
          byName.set(fn.name, {
            ...fn,
            nMin: fn.effectiveInsns,
            nMax: fn.effectiveInsns,
            aliases: [...fn.aliases],
            callees: [...fn.callees],
            consts: [...fn.consts],
            syscalls: [...fn.syscalls],
          });
        } else {
          const prev = byName.get(fn.name);
          const mergedAliases = [...new Set([...prev.aliases, ...fn.aliases])];
          const mergedCallees = [...new Set([...prev.callees, ...fn.callees])];
          const mergedConsts = [...new Set([...prev.consts, ...fn.consts])].slice(0, 16);
          const mergedSyscalls = [...new Set([...prev.syscalls, ...fn.syscalls])].slice(0, 8);
          const nMin = Math.min(prev.nMin, fn.effectiveInsns);
          const nMax = Math.max(prev.nMax, fn.effectiveInsns);
          if (fn.effectiveInsns > prev.effectiveInsns) {
            byName.set(fn.name, {
              ...fn,
              nMin,
              nMax,
              aliases: mergedAliases,
              callees: mergedCallees,
              consts: mergedConsts,
              syscalls: mergedSyscalls,
            });
          } else {
            prev.nMin = nMin;
            prev.nMax = nMax;
            prev.aliases = mergedAliases;
            prev.callees = mergedCallees;
            prev.consts = mergedConsts;
            prev.syscalls = mergedSyscalls;
          }
        }
      }
    }
  }

  // Build alias -> primary map so callgraph callees normalize cleanly
  const aliasToPrimary = new Map();
  for (const fn of byName.values()) {
    for (const a of fn.aliases) aliasToPrimary.set(a, fn.name);
  }
  for (const fn of byName.values()) {
    fn.callees = [...new Set(fn.callees.map((c) => aliasToPrimary.get(c) || c))].filter((c) => c !== fn.name);
    const totalV = variantCounts.get(fn.name) || 1;
    const cmap = calleeCounts.get(fn.name) || new Map();
    const coreSet = new Set();
    for (const [rawC, cnt] of cmap) {
      const nc = aliasToPrimary.get(rawC) || rawC;
      if (nc !== fn.name && cnt * 2 >= totalV) coreSet.add(nc);
    }
    fn.coreCallees = [...coreSet];
  }

  // 1. Unique .rodata string -> function name (across all glibc versions)
  const strOwners = new Map();
  for (const fn of allVariants) {
    for (const st of fn.strings) {
      if (!strOwners.has(st)) strOwners.set(st, new Set());
      strOwners.get(st).add(fn.name);
    }
  }
  const uniqueStrings = {};
  for (const [st, owners] of strOwners) {
    if (owners.size === 1) uniqueStrings[st] = [...owners][0];
  }

  // 2. Unique single-syscall -> function name (across all glibc versions)
  const sysOwners = new Map();
  for (const fn of allVariants) {
    if (fn.syscalls.length === 1) {
      const nr = fn.syscalls[0];
      if (!sysOwners.has(nr)) sysOwners.set(nr, new Map());
      const m = sysOwners.get(nr);
      if (!m.has(fn.name) || fn.effectiveInsns > m.get(fn.name)) m.set(fn.name, fn.effectiveInsns);
    }
  }
  const uniqueSyscalls = {};
  for (const [nr, m] of sysOwners) {
    if (m.size === 1) {
      const [[name, n]] = [...m.entries()];
      uniqueSyscalls[nr] = { name, n };
    }
  }

  // 3. Compact function records for callgraph + opcode-class propagation
  const funcs = {};
  for (const fn of byName.values()) {
    if (fn.effectiveInsns < 4) continue;
    const rec = {
      n: fn.effectiveInsns,
      h: fn.hist,
      c: fn.callees,
      k: fn.consts,
      s: fn.syscalls,
    };
    if (fn.nMin !== fn.effectiveInsns) rec.nMin = fn.nMin;
    if (fn.nMax !== fn.effectiveInsns) rec.nMax = fn.nMax;
    if (fn.coreCallees && fn.coreCallees.length > 0 && fn.coreCallees.length < fn.callees.length) {
      rec.cc = fn.coreCallees;
    }
    funcs[fn.name] = rec;
  }

  // 2b. Unique 20-insn opcode-class sequence anchors (across all glibc versions)
  const seq20Owners = new Map();
  for (const fn of allVariants) {
    if (fn.seq20 && fn.seq20.length === 20) {
      if (!seq20Owners.has(fn.seq20)) seq20Owners.set(fn.seq20, new Set());
      seq20Owners.get(fn.seq20).add(fn.name);
    }
  }
  const uniqueSeq20 = {};
  for (const [seq, owners] of seq20Owners) {
    if (owners.size === 1) uniqueSeq20[seq] = [...owners][0];
  }

  // 2c. Unique 12-insn opcode-class sequence + exact-size-bucket anchors (across all glibc versions)
  const seq12Owners = new Map();
  for (const fn of allVariants) {
    if (fn.seq12 && fn.seq12.length === 12 && fn.effectiveInsns >= 12 && fn.effectiveInsns <= 40) {
      const key = `${fn.seq12}:${Math.round(fn.effectiveInsns / 2)}`;
      if (!seq12Owners.has(key)) seq12Owners.set(key, new Set());
      seq12Owners.get(key).add(fn.name);
    }
  }
  const uniqueSeq12 = {};
  for (const [k, owners] of seq12Owners) {
    if (owners.size === 1) uniqueSeq12[k] = [...owners][0];
  }

  const db = {
    version: 3,
    source: sourceLabels.length > 0 ? sourceLabels.join(',') : 'debian-12-glibc-2.36-arm64',
    uniqueStrings,
    uniqueSyscalls,
    uniqueSeq20,
    uniqueSeq12,
    funcs,
  };
  const json = JSON.stringify(db);
  const gz = gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, gz);
  console.log(`Built ${OUT_FILE} (v3): ${Object.keys(funcs).length} funcs, ${Object.keys(uniqueStrings).length} unique strings, ${Object.keys(uniqueSyscalls).length} unique syscalls, ${Object.keys(uniqueSeq20).length} seq20 (raw=${json.length} B, gz=${gz.length} B)`);
}
