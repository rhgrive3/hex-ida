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
 *   node tools/perf/large-binary-memory.mjs --stress   # synthetic, no external fixtures
 *   node tools/perf/large-binary-memory.mjs [--json] [--synthetic-170mb] [--out <md-path>]
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open, stat, writeFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import v8 from 'node:v8';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { wasmCreateArm64ProgramScanSession } from '../../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import { openBinarySource } from '../../js/binary/index.js';
import { describeBinaryImage } from '../../js/platform/describe.js';
import { scanSourceStrings } from '../../js/bytesource/strings.js';
import { RangeReader } from '../../js/bytesource/range-reader.js';
import { resolveStrippedObjcMethods, resolveStrippedObjcMethodsFromReader } from '../../js/analysis/apple/objc-method-resolver.js';

const MIB = 1024 * 1024;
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
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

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

export class MemoryPeaks {
  sampledPeakHeapBytes = 0;
  sampledPeakArrayBuffersBytes = 0;
  sampledPeakCombinedBytes = 0;

  sample({ heapUsed, arrayBuffers }) {
    this.sampledPeakHeapBytes = Math.max(this.sampledPeakHeapBytes, heapUsed);
    this.sampledPeakArrayBuffersBytes = Math.max(this.sampledPeakArrayBuffersBytes, arrayBuffers);
    this.sampledPeakCombinedBytes = Math.max(this.sampledPeakCombinedBytes, heapUsed + arrayBuffers);
  }

  // REG-WO5-B1 (tests/performance/large-file-stability.test.mjs): a 128 MiB
  // file fails above 384 MiB on either metric. Heap and buffer peaks can
  // occur at different stages, so only sum values from the same sample.
  passesB1(size, peakRss) {
    const limit = size + 256 * MIB;
    return peakRss <= limit && this.sampledPeakCombinedBytes <= limit;
  }
}

async function profileBinary(label, filePath) {
  const started = performance.now();
  const { size, sha256 } = await sha256FileStream(filePath);
  const stages = [];
  const peaks = new MemoryPeaks();

  const recordStage = (name, ms, extra = {}) => {
    const m = snapMem();
    peaks.sample(m);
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
    const strRes = await scanSourceStrings(image, image.source, { limit: 200_000 });
    const strMs = performance.now() - t2;
    recordStage('3_scanSourceStrings', strMs, {
      strings: strRes.results.length, capped: strRes.capped, cancelled: strRes.cancelled,
      readerBytesReadMiB: mb(reader.stats().bytesRead),
      readerCachedMiB: mb(reader.stats().cachedBytes),
    });

    const heapStats = v8.getHeapStatistics();
    const spaceStats = v8.getHeapSpaceStatistics().map((s) => ({
      space: s.space_name,
      usedMiB: mb(s.space_used_size),
      sizeMiB: mb(s.space_size),
    }));

    const peakRss = process.resourceUsage().maxRSS * 1024;
    return {
      label,
      filePath,
      elapsedMs: performance.now() - started,
      peakRssBytes: peakRss,
      ...peaks,
      sizeBytes: size,
      sizeMiB: mb(size),
      sha256,
      peakRssMiB: mb(peakRss),
      peakHeapMiB: mb(peaks.sampledPeakHeapBytes),
      peakArrayBuffersMiB: mb(peaks.sampledPeakArrayBuffersBytes),
      peakCombinedMiB: mb(peaks.sampledPeakCombinedBytes),
      rssRatio: Number((peakRss / size).toFixed(2)),
      firstScreenMs: Number((openMs + descMs).toFixed(1)),
      b1LimitMiB: Number((mb(size) + 256).toFixed(2)),
      b1Pass: peaks.passesB1(size, peakRss),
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

// One process per fixture and mode: resourceUsage().maxRSS is a process
// high-water mark, so measuring both modes in one process is not a comparison.
const OBJC_FIXTURES = ['battlecats', 'bainary-test', 'YWP'];
async function profileObjcMode(name, mode) {
  if (!OBJC_FIXTURES.includes(name) || !['full', 'range'].includes(mode)) throw new Error('invalid ObjC comparison target');
  const filePath = path.join(FIXTURES_DIR, name);
  const info = await stat(filePath);
  const fh = await open(filePath, 'r');
  const reader = RangeReader.fromFileHandle(fh, info.size);
  try {
    const started = performance.now();
    const image = await openBinarySource(reader.toByteSource(), {
      ranges: { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: 64 * 1024 * 1024, maxReads: 4096 },
    });
    const slice = describeBinaryImage(image, { name }).slices?.[0];
    if (!slice) throw new Error(name + ': missing image slice');
    const regions = slice.regions || [];
    const exec = regions.filter(r => r.exec && r.size > 0n);
    if (!exec.length) throw new Error(name + ': missing executable regions');
    const text = exec.find(r => r.section === '__text') || exec[0];
    const sections = regions.filter(r => !r.zerofill).map(r => ({
      name: r.section || r.name || '', segname: r.segment || '',
      addr: BigInt(r.vmAddr ?? 0n), size: BigInt(r.size ?? 0n),
      offset: Number(r.fileOffset ?? 0), fileSize: r.fileSize ?? r.size,
      exec: !!r.exec,
    }));
    const opts = {
      sections,
      imageBase: BigInt(slice.info?.textVM ?? (BigInt(text.vmAddr) & ~0xfffn)),
      textLo: exec.reduce((v, r) => BigInt(r.vmAddr) < v ? BigInt(r.vmAddr) : v, BigInt(exec[0].vmAddr)),
      textHi: exec.reduce((v, r) => BigInt(r.vmAddr) + BigInt(r.size) > v ? BigInt(r.vmAddr) + BigInt(r.size) : v, 0n),
      pointerFormat: slice.info?.pointerFormat ?? slice.pointerFormat ?? 6,
      stripPac: true,
    };
    const openMs = performance.now() - started;
    const openReadBytes = reader.stats().bytesRead;
    reader.clear(); // identical cold metadata start for each mode
    if (globalThis.gc) globalThis.gc();
    const before = process.memoryUsage();
    const peakBefore = process.resourceUsage().maxRSS;
    const t0 = performance.now();
    let result;
    if (mode === 'full') {
      const bytes = await readFile(filePath);
      result = resolveStrippedObjcMethods({ ...opts, bytes });
    } else {
      result = await resolveStrippedObjcMethodsFromReader({ ...opts, reader });
    }
    const metadataMs = performance.now() - t0;
    const after = process.memoryUsage();
    // The OS peak captures short-lived allocations that a JS timer cannot
    // observe during the synchronous baseline. Heap/ArrayBuffer are samples.
    const peakRssKiB = process.resourceUsage().maxRSS;
    const digest = createHash('sha256');
    const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);
    for (const key of ['classes', 'methodsByIMP', 'classSymbols', 'ivarSymbols']) {
      digest.update(key + '\n');
      const value = result[key];
      const entries = value instanceof Map
        ? [...value.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
        : value;
      for (const row of entries) digest.update(json(row) + '\n');
    }
    digest.update(json({ completeness: result.completeness, truncated: result.truncated,
      classListCount: result.stats?.classListCount, catListCount: result.stats?.catListCount }));
    return {
      name, mode, fileBytes: info.size, openMs, openReadBytes, metadataMs,
      metadataReadBytes: mode === 'full' ? info.size : reader.stats().bytesRead - openReadBytes,
      rssBeforeBytes: before.rss, rssAfterBytes: after.rss,
      peakRssBeforeKiB: peakBefore, peakRssKiB,
      heapBeforeBytes: before.heapUsed, heapAfterBytes: after.heapUsed,
      arrayBuffersBeforeBytes: before.arrayBuffers, arrayBuffersAfterBytes: after.arrayBuffers,
      cachedBytes: reader.stats().cachedBytes,
      classes: result.classes.length, methods: result.methodsByIMP.size,
      completeness: result.completeness, digest: digest.digest('hex'),
    };
  } finally {
    await reader.close();
    await fh.close();
  }
}

function compareObjcModes() {
  const script = fileURLToPath(import.meta.url);
  const rows = [];
  for (const name of OBJC_FIXTURES) {
    const run = mode => JSON.parse(execFileSync(process.execPath,
      ['--expose-gc', script, '--objc-child', name, mode],
      { encoding: 'utf8', timeout: 180_000, maxBuffer: 2 * 1024 * 1024 }));
    const full = run('full'), range = run('range');
    rows.push({ name, full, range, parity: full.digest === range.digest,
      rangeReadRatio: range.metadataReadBytes / full.metadataReadBytes });
  }
  const evidence = { head: process.env.CIRCLE_SHA1 || process.env.GITHUB_SHA || null,
    node: process.version, results: rows };
  console.log(JSON.stringify(evidence, null, 2));
  if (rows.some(r => !r.parity || r.range.completeness !== 'complete' || r.rangeReadRatio >= 0.5)) {
    throw new Error('WO-5 ObjC real-fixture parity/completeness/read-volume gate failed');
  }
}

const TEXT_VA = 0x100000300n;

// Keep the files sparse even on machines without sparse filesystem support.
// Every valid image has live data near EOF, so a prefix-only parser fails.
function sparseReader(size, parts, sample) {
  return new RangeReader({
    size,
    async readRaw(offset, length) {
      assert.ok(length <= 2 * MIB, 'oversized physical read');
      const out = new Uint8Array(length);
      for (const [at, bytes] of parts) {
        const lo = Math.max(at, offset), hi = Math.min(at + bytes.length, offset + length);
        if (lo < hi) out.set(bytes.subarray(lo - at, hi - at), lo - offset);
      }
      sample();
      return out;
    },
  }, { maxCachedBytes: 4 * MIB });
}

function denseMachO(header, size, count, dataSize = 2 * MIB) {
  // Extend the test fixture's executable section. Replace LC_FUNCTION_STARTS
  // and LC_MAIN with LC_SYMTAB and a non-executable string segment near EOF.
  const dv = new DataView(header.buffer);
  const u32 = (at, n) => dv.setUint32(at, n, true);
  const u64 = (at, n) => dv.setBigUint64(at, BigInt(n), true);
  const code = new Uint32Array(count * 2);
  const symbols = new Uint8Array(count * 16);
  const names = new Uint8Array(1 + count * 16);
  const table = new DataView(symbols.buffer);
  const encoder = new TextEncoder();
  const namesOff = size - dataSize;
  const symOff = namesOff - symbols.length;
  for (let i = 0; i < count; i++) {
    code[2 * i] = 0x94000000; // BL to the function itself
    code[2 * i + 1] = 0xd65f03c0;
    const pos = i * 16;
    table.setUint32(pos, pos + 1, true);
    symbols[pos + 4] = 0x0e; // N_SECT
    symbols[pos + 5] = 1;
    table.setBigUint64(pos + 8, TEXT_VA + BigInt(i * 8), true);
    names.set(encoder.encode('_stress_' + i), pos + 1);
  }
  const textEnd = 0x300 + code.byteLength;
  u64(64, textEnd); u64(80, textEnd); u64(144, code.byteLength);
  header.fill(0, 240);
  u32(20, 240 + 24 + 152 - 32);
  u32(240, 2); u32(244, 24); u32(248, symOff); u32(252, count);
  u32(256, namesOff); u32(260, names.length);
  const seg = 264, sec = seg + 72;
  const dataVA = 0x100000000n + BigInt(namesOff);
  u32(seg, 0x19); u32(seg + 4, 152);
  header.set(encoder.encode('__DATA'), seg + 8);
  u64(seg + 24, dataVA); u64(seg + 32, dataSize);
  u64(seg + 40, namesOff); u64(seg + 48, dataSize);
  u32(seg + 56, 3); u32(seg + 60, 3); u32(seg + 64, 1);
  header.set(encoder.encode('__cstring'), sec);
  header.set(encoder.encode('__DATA'), sec + 16);
  u64(sec + 32, dataVA); u64(sec + 40, dataSize);
  u32(sec + 48, namesOff); u32(sec + 64, 2);
  return [[0, header.subarray(0, 0x300)], [0x300, new Uint8Array(code.buffer)],
    [symOff, symbols], [namesOff, names]];
}

async function analyzeDense(image, count, cancel, sample) {
  assert.equal(image.functions.length, count);
  assert.equal(image.symbols.length, count);
  const bytes = await image.readVirtualAsync(TEXT_VA, count * 8);
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, count * 2);
  const session = wasmCreateArm64ProgramScanSession({
    rangeStart: TEXT_VA, totalWords: words.length, functionStarts: image.functions.map(f => f.address),
  });
  assert.ok(session, 'WASM scan must be available on every reopen');
  let calls = 0;
  try {
    session.scanChunk(words, words.length, (_, from, to, n) => {
      assert.equal(from[0], TEXT_VA + BigInt(calls * 8));
      assert.equal(to[n - 1], TEXT_VA + BigInt((calls + n - 1) * 8));
      calls += n;
      sample();
    });
  } finally {
    session.dispose();
  }
  assert.equal(calls, count);
  const wasmBytes = getHexEngineExports().memory.buffer.byteLength;
  assert.ok(wasmBytes <= 64 * MIB);
  const ac = new AbortController();
  const scan = await scanSourceStrings(image, image.source, {
    signal: ac.signal, utf16: false, limit: count + 1,
    onProgress() {
      sample();
      if (cancel) ac.abort();
    },
  });
  assert.equal(scan.cancelled, cancel);
  assert.equal(scan.capped, false);
  assert.ok(scan.results.length > 0);
  if (!cancel) assert.equal(scan.results.length, count);
  return { functions: image.functions.length, symbols: image.symbols.length, calls, strings: scan.results.length, wasmBytes };
}

export async function stressLargeFiles({ count = 32768, cycles = 12 } = {}) {
  const started = performance.now();
  const { makeElf64Fixture, makePe64Fixture, makeFatMachOFixture, makeMachO64Fixture } =
    await import('../../tests/universal-binary.mjs');
  const cases = [];
  const peaks = new MemoryPeaks();
  const sample = () => peaks.sample(process.memoryUsage());
  async function run(label, size, parts, check) {
    const reader = sparseReader(size, parts, sample);
    const t0 = performance.now();
    try {
      const image = openBinarySource(reader.toByteSource(), {
        ranges: { pageSize: 65536, maxPageSize: 2 * MIB, maxReads: 128, maxCachedBytes: 4 * MIB },
      });
      const result = await check(image);
      sample();
      const { bytesRead, cachedBytes } = reader.stats();
      assert.ok(bytesRead <= 8 * MIB && cachedBytes <= 4 * MIB, label);
      cases.push({ label, size, bytesRead, cachedBytes, ...result, ms: performance.now() - t0 });
    } finally {
      await reader.close();
      assert.equal(reader.stats().cachedBytes, 0);
    }
  }
  const small = 64 * MIB, large = 128 * MIB;
  const elf = makeElf64Fixture();
  new DataView(elf.buffer).setBigUint64(40, BigInt(small - 384), true);
  await run('ELF', small, [[0, elf.subarray(0, 0x280)], [small - 384, elf.subarray(0x280)]], async pending => {
    const image = await pending;
    assert.equal(image.imports[0].name, 'puts');
    assert.equal(image.bytes, null);
  });
  const pe = makePe64Fixture();
  new DataView(pe.buffer).setUint32(0x188 + 40 + 20, large - 0x200, true);
  await run('PE', large, [[0, pe.subarray(0, 0x400)], [0x600, pe.subarray(0x600)],
    [large - 0x200, pe.subarray(0x400, 0x600)]], async pending => {
    assert.equal((await pending).imports[0].name, 'ExitProcess');
  });
  const fat = makeFatMachOFixture();
  new DataView(fat.buffer).setUint32(16, large - 0x4000);
  await run('Fat', large, [[0, fat.subarray(0, 28)], [large - 0x4000, fat.subarray(0x4000)]], async pending => {
    assert.equal((await pending).metadata.fat.selected.offset, BigInt(large - 0x4000));
  });
  const bad = makeMachO64Fixture();
  new DataView(bad.buffer).setUint32(20, 0xffffffff, true);
  await run('Mach-O oversized commands', large, [[0, bad]], p => assert.rejects(p, /load commands exceed file/));
  new DataView(pe.buffer).setUint16(0x86, 65535, true);
  await run('PE oversized sections', large, [[0, pe]], p => assert.rejects(p, /NumberOfSections/));
  new DataView(fat.buffer).setUint32(20, 0xffffffff);
  await run('Fat truncated slice', large, [[0, fat]], p => assert.rejects(p, /outside file bounds/));
  new DataView(elf.buffer).setUint16(60, 65535, true);
  await run('ELF truncated sections', small, [[0, elf.subarray(0, 0x280)]], async pending => {
    assert.ok((await pending).warnings.some(w => w.includes('invalid ELF section count')));
  });

  const parts = denseMachO(makeMachO64Fixture(), large, count);
  const opened = [];
  const openDense = (label, cancel) => run(label, large, parts, async pending => {
    const image = await pending;
    assert.equal(image.bytes, null);
    opened.push(new WeakRef(image));
    return analyzeDense(image, count, cancel, sample);
  });
  await openDense('Mach-O', false);
  const retained = [];
  for (let i = 0; i < cycles; i++) {
    await openDense('cancel-' + i, true);
    if (globalThis.gc) {
      // Weak references remain live until the current job finishes. Give
      // pending reads and weak-map values separate turns to be released.
      for (let turn = 0; turn < 3; turn++) {
        await new Promise(resolve => setImmediate(resolve));
        globalThis.gc();
      }
      const { heapUsed, arrayBuffers, rss } = process.memoryUsage();
      // A just-finished async job can still root its most recent image.
      // An image from a previous open must never survive the next close.
      assert.ok(opened.slice(0, -1).every(ref => !ref.deref()), 'old image survived reopen');
      const liveImages = opened.at(-1).deref() ? 1 : 0;
      retained.push({ heapUsed, arrayBuffers, rss, liveImages });
    }
  }
  // Compare post-GC samples with no live image, so a transient VM root
  // is not confused with leaked buffers. Require a clean sample in every
  // group of three cycles, including the final group.
  if (retained.length >= 6) {
    const idle = retained.filter(m => m.liveImages === 0);
    for (let i = 0; i + 3 <= retained.length; i++) {
      assert.ok(retained.slice(i, i + 3).some(m => !m.liveImages), 'no idle sample after three closes');
    }
    for (const m of idle) {
      assert.ok(m.heapUsed <= idle[0].heapUsed + 4 * MIB, 'retained heap grew after disposal');
      assert.ok(m.arrayBuffers <= idle[0].arrayBuffers + MIB, 'retained byte windows grew after disposal');
    }
  }
  await openDense('reopen', false);
  return { cases, retained, peakRssBytes: process.resourceUsage().maxRSS * 1024,
    ...peaks, elapsedMs: performance.now() - started };
}

// REG-PROFILE-RSS: the 170 MiB sample previously inherited the allocator
// footprint of three real fixtures. Measure the OS high-water mark once
// per process. Heap and ArrayBuffer values remain stage samples.
function profileInChild(label, filePath) {
  return JSON.parse(execFileSync(process.execPath,
    ['--expose-gc', '--no-concurrent-array-buffer-sweeping', fileURLToPath(import.meta.url),
      '--profile-child', label, filePath], { encoding: 'utf8', timeout: 180_000 }));
}

async function stressFileBackedMachO() {
  const { makeMachO64Fixture } = await import('../../tests/universal-binary.mjs');
  const size = 128 * MIB, count = 32768, dataSize = 72 * MIB;
  const cache = path.join(ROOT, '.cache');
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(path.join(cache, 'stress-'));
  try {
    const filePath = path.join(dir, 'large.macho');
    const fh = await open(filePath, 'wx');
    try {
      // Materialize the entire file. Scanning __cstring must cross the
      // 64 MiB file reader cache boundary even on a zero-filled fixture.
      const block = new Uint8Array(MIB);
      for (let offset = 0; offset < size; offset += MIB) await fh.writeFile(block);
      for (const [offset, bytes] of denseMachO(makeMachO64Fixture(), size, count, dataSize)) {
        const { bytesWritten } = await fh.write(bytes, 0, bytes.length, offset);
        assert.equal(bytesWritten, bytes.length);
      }
    } finally {
      await fh.close();
    }
    const profile = profileInChild('Mach-O file-backed', filePath);
    const { label, sizeBytes, elapsedMs, peakRssBytes, sampledPeakHeapBytes, sampledPeakArrayBuffersBytes,
      sampledPeakCombinedBytes, firstScreenMs, b1Pass, b2Pass, readerStats, stages } = profile;
    assert.equal(sizeBytes, size);
    assert.equal(stages[1].functions, count);
    assert.equal(stages[1].symbols, count);
    assert.ok(stages[3].strings >= count && !stages[3].capped && !stages[3].cancelled);
    assert.ok(readerStats.bytesRead >= dataSize);
    assert.ok(b1Pass, `B1 peak RSS ${peakRssBytes} or heap + ArrayBuffers ${sampledPeakCombinedBytes} exceeded ${size + 256 * MIB} bytes`);
    assert.ok(b2Pass, `B2 first screen ${firstScreenMs} exceeded 10000 ms`);
    return { label, size, bytesRead: readerStats.bytesRead, cachedBytes: readerStats.cachedBytes,
      functions: stages[1].functions, symbols: stages[1].symbols, strings: stages[3].strings,
      ms: elapsedMs, peakRssBytes, sampledPeakHeapBytes, sampledPeakArrayBuffersBytes,
      sampledPeakCombinedBytes, firstScreenMs, b1Pass, b2Pass };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--stress') {
    const started = performance.now();
    // A separate process bounds even synchronous hangs and isolates OS maxRSS.
    // V8 normally releases ArrayBuffers on a background thread after gc()
    // returns. Finish sweeping before sampling the retained window count.
    const output = execFileSync(process.execPath, ['--expose-gc', '--no-concurrent-array-buffer-sweeping',
      '--max-old-space-size=256',
      fileURLToPath(import.meta.url), '--stress-child'], { timeout: 240_000, encoding: 'utf8' });
    const result = JSON.parse(output);
    const fileCase = await stressFileBackedMachO();
    result.cases.push(fileCase);
    for (const metric of ['peakRssBytes', 'sampledPeakHeapBytes', 'sampledPeakArrayBuffersBytes', 'sampledPeakCombinedBytes']) {
      result[metric] = Math.max(result[metric], fileCase[metric]);
    }
    result.elapsedMs = performance.now() - started;
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (args[0] === '--stress-child') {
    assert.equal(typeof globalThis.gc, 'function', 'stress mode requires explicit GC');
    console.log(JSON.stringify(await stressLargeFiles(), null, 2));
    return;
  }
  if (args[0] === '--profile-child') {
    console.log(JSON.stringify(await profileBinary(args[1], args[2])));
    return;
  }
  if (args[0] === '--objc-child') {
    console.log(JSON.stringify(await profileObjcMode(args[1], args[2])));
    return;
  }
  if (args[0] === '--objc-compare') {
    compareObjcModes();
    return;
  }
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
    const synthPath = await ensureSynthetic170MbMachO(path.join(ROOT, '.cache', 'hex-w5', 'synth-170mb.macho'));
    targets.push({ label: 'synthetic-170MiB-macho', filePath: synthPath });
  }

  const results = targets.map(({ label, filePath }) => profileInChild(label, filePath));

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
  lines.push('RSS is the per-process high-water mark. Heap and ArrayBuffer peaks are post-GC stage samples.');
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Binary | Size (MiB) | SHA-256 (prefix) | First Screen (ms) | Peak RSS (MiB) | Peak Heap (MiB) | Peak ArrayBuf (MiB) | Peak Heap + ArrayBuf (MiB) | B1 Limit (MiB) | B1 | B2 (<10s) |');
  lines.push('|---|---:|---|---:|---:|---:|---:|---:|---:|---|---|');
  for (const r of results) {
    lines.push(`| ${r.label} | ${r.sizeMiB} | \`${r.sha256.slice(0, 12)}\` | ${r.firstScreenMs} | ${r.peakRssMiB} | ${r.peakHeapMiB} | ${r.peakArrayBuffersMiB} | ${r.peakCombinedMiB} | ${r.b1LimitMiB} | ${r.b1Pass ? 'PASS' : 'FAIL'} | ${r.b2Pass ? 'PASS' : 'FAIL'} |`);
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
