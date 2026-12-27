// @ts-check
// Shared worker implementation for manual Number search. The packed hit
// format belongs to cpp/src/core/byte_search.hpp.
import { withScannerScratch, autoWasmRequired } from './wasm-scratch.js';
import { recordFallback, recordWasmCall } from './wasm-telemetry.js';

const BLOCK = 256 * 1024;
const RAW32 = 1, RAW64 = 2, W = 4, X = 8, S = 16, D = 32;
const external = x => x > BigInt(Number.MAX_SAFE_INTEGER) ? x : Number(x);

function nativeBlock(ex, bytes, starts, alignment, narrow, wide, flags, capacity) {
  const hits = withScannerScratch(ex, 'byte_search', () => {
    const input = ex.hex_engine_scratch_alloc(bytes.length);
    const output = ex.hex_engine_scratch_alloc(capacity * 4);
    if (!input || !output) throw new Error('Number search: out of memory');
    new Uint8Array(ex.memory.buffer, input, bytes.length).set(bytes);
    const count = ex.hex_number_search(input, bytes.length, starts, alignment, narrow, wide, flags, output, capacity);
    if (!Number.isInteger(count) || count < 0 || count > capacity) throw new Error('Invalid number search result');
    return new Uint32Array(ex.memory.buffer, output, count).slice();
  });
  recordWasmCall('byte_search');
  return hits;
}

// Explicit JS mode or an older local engine, for user-initiated searches only.
// Compare a complete run of moves to the query, never just its first half.
// REG-NUMERIC-SEARCH (tests/ui/issue-5511-numeric-pattern.test.mjs).
function manualBlock(bytes, starts, alignment, narrow, wide, flags, capacity) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const hits = [];
  const low = Number(wide & 0xffffffffn);
  for (let i = 0; i < starts && i + 4 <= bytes.length && hits.length < capacity; ++i) {
    const w = view.getUint32(i, true);
    let tag = 0;
    if ((flags & ~3) && ((alignment + i) & 3) === 0) {
      const x = w >>> 31;
      if ((w & 0x3f800000) === 0x12800000 && (w & 31) !== 31 &&
          (flags & (x ? X : W)) && (x || !(w & 0x400000))) {
        let value = BigInt((w >>> 5) & 65535) << BigInt((w >>> 21 & 3) * 16);
        if (!(w & 0x40000000)) value = ~value;
        let count = 1;
        while (count < 4 && i + (count + 1) * 4 <= bytes.length) {
          const k = view.getUint32(i + count * 4, true);
          if ((k & 0xff80001f) !== (0x72800000 | (w & 0x8000001f)) || (!x && (k & 0x400000))) break;
          const shift = BigInt((k >>> 21 & 3) * 16);
          value = (value & ~(65535n << shift)) | (BigInt(k >>> 5 & 65535) << shift);
          ++count;
        }
        if (x ? BigInt.asUintN(64, value) === wide : Number(BigInt.asUintN(32, value)) === narrow) tag = count + 1;
      } else if ((w & 0xffa01fe0) === 0x1e201000) {
        const dbl = !!(w & 0x400000);
        const imm = (w >>> 13) & 255;
        const value = (imm & 128 ? -1 : 1) * (1 + (imm & 15) / 16) * 2 ** (((imm >> 4) & 3) + (imm & 64 ? -3 : 1));
        if (flags & (dbl ? D : S)) {
          const fp = new DataView(new ArrayBuffer(8));
          if (dbl) fp.setFloat64(0, value); else fp.setFloat32(0, value);
          if (dbl ? fp.getBigUint64(0) === wide : fp.getUint32(0) === narrow) tag = 6;
        }
      }
    }
    if (!tag) {
      if ((flags & RAW64) && i + 8 <= bytes.length && w === low && view.getBigUint64(i, true) === wide) tag = 1;
      else if (!(flags & RAW32) || w !== narrow) continue;
    }
    hits.push((i << 3) | tag);
  }
  return hits;
}

// REG-NUMERIC-DATA-LITERAL (issue-5511-numeric-pattern.test.mjs): the words
// 52800000 72aa5000 can build the same number as the first raw literal.
// Mask whole affected instructions before matching so data cannot extend a
// real MOVZ with a false MOVK. Keep the raw scan on the original bytes.
function instructionInput(bytes, addr, overlaps, ranges, next) {
  const limit = addr + BigInt(bytes.length);
  if (overlaps) {
    if (!overlaps(addr, BigInt(bytes.length))) return bytes;
    const copy = new Uint8Array(bytes);
    // The classic worker owns its indexed data-in-code lookup. Prune disjoint
    // spans instead of querying metadata for every instruction in the block.
    function mask(start, words) {
      if (!words || !overlaps(addr + BigInt(start), BigInt(words * 4))) return;
      if (words === 1) {
        copy.fill(0, start, start + 4);
        return;
      }
      const half = words >>> 1;
      mask(start, half);
      mask(start + half * 4, words - half);
    }
    const first = Number((0n - addr) & 3n);
    mask(first, Math.max(0, (bytes.length - first) >> 2));
    return copy;
  }
  // The platform worker supplies intervals. Round out even partial words.
  let copy = bytes;
  for (let i = next; i < ranges.length && ranges[i].start < limit; i++) {
    const {start, end} = ranges[i];
    if (end <= addr) continue;
    if (copy === bytes) copy = new Uint8Array(bytes);
    copy.fill(0, Number(start > addr ? start - addr : 0n), Number(end < limit ? end - addr : bytes.length));
  }
  return copy;
}

export async function scanWorkerNumbers(getEngine, {
  number, region, from = 0n, cap, read, cancelled, progress, yieldTask, dataInCode = null, autoWasm = false,
}) {
  const { narrow, wide, float, arm64 } = number;
  if ((narrow !== null && (!Number.isInteger(narrow) || narrow < 0 || narrow > 0xffffffff)) ||
      typeof wide !== 'bigint' || BigInt.asUintN(64, wide) !== wide ||
      !Number.isSafeInteger(cap) || cap < 1 || cap > 4095) throw new Error('Invalid numeric query');
  const machine = region.capability?.architecture;
  const code = region.exec && (machine ? /^arm64e?$/i.test(machine) : arm64);
  let flags = narrow === null ? RAW64 : float ? RAW32 | RAW64 : RAW32;
  if (code) flags |= X | (narrow === null ? 0 : W) | (float ? D | (narrow === null ? 0 : S) : 0);
  const ranges = code && !dataInCode && Array.isArray(region.dataInCode)
    ? region.dataInCode.filter(r => r?.address != null && r.length > 0)
      .map(r => ({ start:BigInt(r.address) & ~3n, end:(BigInt(r.address) + BigInt(r.length) + 3n) & ~3n }))
      .sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0) : [];
  let next = 0;
  const total = BigInt(region.size), base = BigInt(region.vmAddr);
  const results = [];
  let pos = BigInt(from);
  const finish = (stopped, capped = false) => ({ cancelled:stopped, results, capped, scanned:external(pos - BigInt(from)) });
  while (pos < total) {
    if (cancelled()) return finish(true);
    const length = Number(total - pos > BigInt(BLOCK) ? BigInt(BLOCK) : total - pos);
    const bytes = await read(pos, length);
    if (cancelled()) return finish(true);
    if (bytes.length !== length) throw new Error('Incomplete number search read');
    // REG-NUMERIC-SEARCH: a four-word MOV sequence may start in the
    // final 15 bytes. Re-read that bounded tail and emit each start once.
    const starts = pos + BigInt(length) === total ? length : length - 15;
    const alignment = Number((base + pos) & 3n);
    const ex = getEngine();
    const native = typeof ex?.hex_number_search === 'function';
    if (!native) {
      if (autoWasm) autoWasmRequired('byte_search', 'hex_number_search');
      recordFallback('byte_search:manual_number');
    }
    const scan = (input, modes) => native
      ? nativeBlock(ex, input, starts, alignment, narrow ?? 0, wide, modes, cap + 1)
      : manualBlock(input, starts, alignment, narrow ?? 0, wide, modes, cap + 1);
    while (next < ranges.length && ranges[next].end <= base + pos) ++next;
    const codeBytes = code ? instructionInput(bytes, base + pos, dataInCode, ranges, next) : bytes;
    let hits;
    if (codeBytes === bytes) hits = scan(bytes, flags);
    else {
      // At most one row per address, preferring a real instruction to raw data.
      const unique = new Map();
      for (const hit of scan(bytes, flags & (RAW32 | RAW64))) unique.set(hit >>> 3, hit);
      for (const hit of scan(codeBytes, flags & ~(RAW32 | RAW64))) unique.set(hit >>> 3, hit);
      hits = [...unique.values()].sort((a, b) => a - b);
    }
    for (const hit of hits) {
      const i = hit >>> 3, tag = hit & 7;
      const byteOff = pos + BigInt(i);
      const addr = base + byteOff;
      const size = tag === 1 ? 8 : tag > 2 && tag < 6 ? (tag - 1) * 4 : 4;
      if (results.length === cap) return finish(false, true);
      const text = tag === 6 ? 'FMOV' : tag >= 2
        ? (bytes[i+3] & 64 ? 'MOVZ' : 'MOVN') + ' + MOVK'.repeat(tag - 2)
        : Array.from(bytes.subarray(i, i + size), b => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
      results.push({ addr, byteOff:external(byteOff), row:external(byteOff / 4n), text });
    }
    pos += BigInt(starts);
    progress(external(pos - BigInt(from)), external(total - BigInt(from)), results.length);
    if (pos < total) await yieldTask();
  }
  return finish(false);
}
