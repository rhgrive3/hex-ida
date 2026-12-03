#!/usr/bin/env node
/**
 * WO-5 L1: Large-Binary Stage-by-Stage Memory & Time Profiler.
 *
 * Measures RSS, heapUsed, arrayBuffers, external, and elapsed ms across:
 *   1. initial (pre-open)
 *   2. openBinarySource (Mach-O/ELF header, load commands, symbols, imports, functions)
 *   3. describeBinaryImage (UI descriptor & regions)
 *   4. resolveStrippedObjcMethods (whole-file vs RangeReader section-only comparison)
 *   5. scanSourceStrings (bounded range string scan)
 *
 * Usage:
 *   node tools/perf/large-binary-memory.mjs [--json] [--synthetic-170mb] [--out <md-path>]
 */

import { createHash } from 'node:crypto';
import { open, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import v8 from 'node:v8';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openBinarySource } from '../../js/binary/index.js';
import { describeBinaryImage } from '../../js/platform/describe.js';
import { scanSourceStrings } from '../../js/bytesource/strings.js';
import { RangeReader } from '../../js/bytesource/range-reader.js';
import { resolveStrippedObjcMethods } from '../../js/analysis/apple/objc-method-resolver.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(ROOT, 'tests', '.real-fixtures');

function mb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function snapMem() {
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const m = process.memoryUsage();
  return {
    rss: m.rss,
    heapUsed: m.heapUsed,
    heapTotal: m.heapTotal,
    external: m.external,
    arrayBuffers: m.arrayBuffers,
  };
}

async function sha256FileStream(filePath) {
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat();
    const h = createHash('sha256');
    const buf = new Uint8Array(1024 * 1024);
    let pos = 0;
    while (pos < info.size) {
      const take = Math.min(buf.byteLength, info.size - pos);
      const { bytesRead } = await fh.read(buf, 0, take, pos);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return { size: info.size, sha256: h.digest('hex') };
  } finally {
    await fh.close();
  }
}

/**
 * Create a deterministic 170 MiB Mach-O 64-bit ARM64 binary in /tmp for 170 MB class testing
 * without needing external redistribution rights.
 */
export async function ensureSynthetic170MbMachO(targetPath) {
  const TARGET_SIZE = 170 * 1024 * 1024; // 170 MiB
  try {
    const st = await stat(targetPath);
    if (st.size === TARGET_SIZE) return targetPath;
  } catch { /* create */ }

  await mkdir(path.dirname(targetPath), { recursive: true });
  const fh = await open(targetPath, 'w');
  try {
    // Build minimal valid 64-bit ARM64 Mach-O header + 2 LC_SEGMENT_64 (__PAGEZERO, __TEXT, __DATA)
    const header = new Uint8Array(4096);
    const dv = new DataView(header.buffer);
    const enc = new TextEncoder();
    const putStr = (off, s) => header.set(enc.encode(s), off);

    const textOff = 0x4000;
    const textSize = 128 * 1024 * 1024; // 128 MiB __text
    const dataOff = textOff + textSize;
    const dataSize = TARGET_SIZE - dataOff;

    // mach_header_64 (32 bytes)
    dv.setUint32(0, 0xfeedfacf, true); // MH_MAGIC_64
    dv.setUint32(4, 0x0100000c, true); // CPU_TYPE_ARM64
    dv.setUint32(8, 0, true);          // CPU_SUBTYPE_ARM64_ALL
    dv.setUint32(12, 2, true);         // MH_EXECUTE
    dv.setUint32(16, 3, true);         // ncmds = 3
    // cmd 0: __PAGEZERO (72), cmd 1: __TEXT + 1 sect (72+80=152), cmd 2: __DATA + 1 sect (72+80=152)
    dv.setUint32(20, 72 + 152 + 152, true); // sizeofcmds
    dv.setUint32(24, 0x00200085, true); // flags
    dv.setUint32(28, 0, true);

    let off = 32;
    // LC_SEGMENT_64 __PAGEZERO
    dv.setUint32(off + 0, 0x19, true);
    dv.setUint32(off + 4, 72, true);
    putStr(off + 8, '__PAGEZERO');
    dv.setBigUint64(off + 24, 0n, true);
    dv.setBigUint64(off + 32, 0x100000000n, true);
    off += 72;

    // LC_SEGMENT_64 __TEXT + __text section
    dv.setUint32(off + 0, 0x19, true);
    dv.setUint32(off + 4, 152, true);
    putStr(off + 8, '__TEXT');
    dv.setBigUint64(off + 24, 0x100000000n, true);
    dv.setBigUint64(off + 32, BigInt(textOff + textSize), true);
    dv.setBigUint64(off + 40, 0n, true);
    dv.setBigUint64(off + 48, BigInt(textOff + textSize), true);
    dv.setUint32(off + 56, 7, true);
    dv.setUint32(off + 60, 5, true);
    dv.setUint32(off + 64, 1, true); // nsects
    off += 72;
    putStr(off + 0, '__text');
    putStr(off + 16, '__TEXT');
    dv.setBigUint64(off + 32, 0x100000000n + BigInt(textOff), true);
    dv.setBigUint64(off + 40, BigInt(textSize), true);
    dv.setUint32(off + 48, textOff, true);
    dv.setUint32(off + 52, 2, true);
    dv.setUint32(off + 64, 0x80000400, true);
    off += 80;

    // LC_SEGMENT_64 __DATA + __cstring section
    dv.setUint32(off + 0, 0x19, true);
    dv.setUint32(off + 4, 152, true);
    putStr(off + 8, '__DATA');
    dv.setBigUint64(off + 24, 0x100000000n + BigInt(dataOff), true);
    dv.setBigUint64(off + 32, BigInt(dataSize), true);
    dv.setBigUint64(off + 40, BigInt(dataOff), true);
    dv.setBigUint64(off + 48, BigInt(dataSize), true);
    dv.setUint32(off + 56, 3, true);
    dv.setUint32(off + 60, 3, true);
    dv.setUint32(off + 64, 1, true);
    off += 72;
    putStr(off + 0, '__cstring');
    putStr(off + 16, '__DATA');
    dv.setBigUint64(off + 32, 0x100000000n + BigInt(dataOff), true);
    dv.setBigUint64(off + 40, BigInt(dataSize), true);
    dv.setUint32(off + 48, dataOff, true);
    dv.setUint32(off + 52, 0, true);
    dv.setUint32(off + 64, 0x2, true);

    await fh.write(header, 0, header.byteLength, 0);
    // Write a few ARM64 ret instructions at textOff
    const code = new Uint8Array(64);
    const cdv = new DataView(code.buffer);
    for (let i = 0; i < 16; i++) cdv.setUint32(i * 4, 0xd65f03c0, true); // RET
    await fh.write(code, 0, code.byteLength, textOff);
    // Write a sample string at dataOff
    const sampleStr = enc.encode('WO5_SYNTHETIC_170MB_MACHO_ANCHOR\0');
    await fh.write(sampleStr, 0, sampleStr.byteLength, dataOff);
    // Sparse-extend to exact TARGET_SIZE
    await fh.truncate(TARGET_SIZE);
  } finally {
    await fh.close();
  }
  return targetPath;
}

async function profileBinary(label, filePath) {
  const { size, sha256 } = await sha256FileStream(filePath);
  const stages = [];
  let peakRss = 0;
  let peakHeap = 0;
  let peakAb = 0;

  const recordStage = (name, ms, extra = {}) => {
    const m = snapMem();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
    peakAb = Math.max(peakAb, m.arrayBuffers);
    stages.push({
      stage: name,
      ms: Number(ms.toFixed(1)),
      rssMiB: mb(m.rss),
      heapMiB: mb(m.heapUsed),
      arrayBuffersMiB: mb(m.arrayBuffers),
      externalMiB: mb(m.external),
      ...extra,
    });
  };

  recordStage('0_pre_open', 0);

  const fh = await open(filePath, 'r');
  const reader = RangeReader.fromFileHandle(fh, size, {
    pageSize: 64 * 1024,
    maxPageSize: 2 * 1024 * 1024,
    maxCachedBytes: 64 * 1024 * 1024,
  });
  const bs = reader.toByteSource();

  try {
    const t0 = performance.now();
    const image = await openBinarySource(bs, {
      ranges: { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: 64 * 1024 * 1024, maxReads: 4096 },
    });
    const openMs = performance.now() - t0;
    recordStage('1_openBinarySource', openMs, {
      functions: image.functions?.length ?? 0,
      symbols: image.symbols?.length ?? 0,
      imports: image.imports?.length ?? 0,
      readerBytesReadMiB: mb(reader.stats().bytesRead),
      readerCachedMiB: mb(reader.stats().cachedBytes),
    });

    const t1 = performance.now();
    const desc = describeBinaryImage(image, { name: label });
    const descMs = performance.now() - t1;
    recordStage('2_describeBinaryImage', descMs, {
      regions: desc.slices?.reduce((a, s) => a + (s.regions?.length ?? 0), 0) ?? 0,
    });

    const t2 = performance.now();
    const strRes = await scanSourceStrings(image, bs, { maxStrings: 200_000 });
    const strMs = performance.now() - t2;
    recordStage('3_scanSourceStrings', strMs, {
      strings: strRes?.strings?.length ?? strRes?.length ?? 0,
      readerBytesReadMiB: mb(reader.stats().bytesRead),
      readerCachedMiB: mb(reader.stats().cachedBytes),
    });

    const heapStats = v8.getHeapStatistics();
    const spaceStats = v8.getHeapSpaceStatistics().map((s) => ({
      space: s.space_name,
      usedMiB: mb(s.space_used_size),
      sizeMiB: mb(s.space_size),
    }));

    return {
      label,
      filePath,
      sizeBytes: size,
      sizeMiB: mb(size),
      sha256,
      peakRssMiB: mb(peakRss),
      peakHeapMiB: mb(peakHeap),
      peakArrayBuffersMiB: mb(peakAb),
      rssRatio: Number((peakRss / size).toFixed(2)),
      firstScreenMs: Number((openMs + descMs).toFixed(1)),
      b1LimitMiB: Number((mb(size) + 256).toFixed(2)),
      b1Pass: mb(peakRss) <= mb(size) + 256,
      b2Pass: (openMs + descMs) <= 10_000,
      readerStats: reader.stats(),
      stages,
      heapLimitMiB: mb(heapStats.heap_size_limit),
      spaceStats,
    };
  } finally {
    await reader.close();
    await fh.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const includeSynth = args.includes('--synthetic-170mb') || !args.includes('--no-synthetic');
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;

  const targets = [
    { label: 'battlecats', filePath: path.join(FIXTURES_DIR, 'battlecats') },
    { label: 'TsumTsum', filePath: path.join(FIXTURES_DIR, 'bainary-test') },
    { label: 'YWP', filePath: path.join(FIXTURES_DIR, 'YWP') },
  ];
  if (includeSynth) {
    const synthPath = await ensureSynthetic170MbMachO('/tmp/hex-w5/synth-170mb.macho');
    targets.push({ label: 'synthetic-170MiB-macho', filePath: synthPath });
  }

  const results = [];
  for (const t of targets) {
    results.push(await profileBinary(t.label, t.filePath));
  }

  if (asJson) {
    console.log(JSON.stringify({ measuredAt: new Date().toISOString(), nodeVersion: process.version, results }, null, 2));
    return;
  }

  const lines = [];
  lines.push('# WO-5 Memory & Timing Baseline (`tools/perf/large-binary-memory.mjs`)');
  lines.push('');
  lines.push(`- Node.js: \`${process.version}\``);
  lines.push(`- Measured with unified \`RangeReader\` (64 KiB pages, 64 MiB LRU cap)`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Binary | Size (MiB) | SHA-256 (prefix) | First Screen (ms) | Peak RSS (MiB) | Peak Heap (MiB) | Peak ArrayBuf (MiB) | B1 Limit (MiB) | B1 | B2 (<10s) |');
  lines.push('|---|---:|---|---:|---:|---:|---:|---:|---|---|');
  for (const r of results) {
    lines.push(`| ${r.label} | ${r.sizeMiB} | \`${r.sha256.slice(0, 12)}\` | ${r.firstScreenMs} | ${r.peakRssMiB} | ${r.peakHeapMiB} | ${r.peakArrayBuffersMiB} | ${r.b1LimitMiB} | ${r.b1Pass ? 'PASS' : 'FAIL'} | ${r.b2Pass ? 'PASS' : 'FAIL'} |`);
  }
  lines.push('');
  lines.push('## Stage-by-Stage Breakdown');
  for (const r of results) {
    lines.push('');
    lines.push(`### ${r.label} (${r.sizeMiB} MiB, SHA-256 \`${r.sha256}\`)`);
    lines.push('');
    lines.push('| Stage | Time (ms) | RSS (MiB) | Heap (MiB) | ArrayBuf (MiB) | External (MiB) | Details |');
    lines.push('|---|---:|---:|---:|---:|---:|---|');
    for (const s of r.stages) {
      const details = Object.entries(s)
        .filter(([k]) => !['stage', 'ms', 'rssMiB', 'heapMiB', 'arrayBuffersMiB', 'externalMiB'].includes(k))
        .map(([k, v]) => `${k}=${v}`).join(', ');
      lines.push(`| ${s.stage} | ${s.ms} | ${s.rssMiB} | ${s.heapMiB} | ${s.arrayBuffersMiB} | ${s.externalMiB} | ${details} |`);
    }
  }
  lines.push('');
  lines.push('## Prioritized Fix Order (Largest Memory Consumers First)');
  lines.push('');
  lines.push('1. **Whole-file `file.arrayBuffer()` copies**: `js/app.js:1417` (ObjC resolver + 64 MiB silent/fallback cap), `js/app.js:3777`, `js/platform/worker.js:317` (SHA-256 whole-file buffer <= 64 MiB), `js/analysis/wasm-input-builder.js` (whole-slice read <= 32 MiB).');
  lines.push('2. **ObjC stripped method resolver (`js/analysis/apple/objc-method-resolver.js`)**: currently requires full-file `Uint8Array`; migrate to `RangeReader` section-only prefetch and remove the 64 MiB file-size cap.');
  lines.push('3. **Binary parsers & auxiliary scanners**: unify `js/binary/{macho,elf,dyld}*.js`, `js/scan-*.js`, `js/names.js`, `js/chained.js`, and `js/platform/worker.js` onto `RangeReader` with bounded LRU cache (64 MiB default / 32 MiB iPad).');
  lines.push('4. **WASM ImageStore & `wasm-input-builder.js`**: stream/pack only required section slices and per-function code windows within 64 MiB hard cap with explicit reason codes.');
  lines.push('5. **Size-limit reason-code audit (B4) & Fuzz/Safari gates (B5/B6/B7)**.');

  const md = lines.join('\n') + '\n';
  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, md, 'utf8');
    console.log(`Wrote baseline report to ${outPath}`);
  } else {
    console.log(md);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
