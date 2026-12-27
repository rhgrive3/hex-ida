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
    let hits;
    if (typeof ex?.hex_number_search === 'function') {
      hits = nativeBlock(ex, bytes, starts, alignment, narrow ?? 0, wide, flags, cap + 1);
    } else {
      if (autoWasm) autoWasmRequired('byte_search', 'hex_number_search');
      recordFallback('byte_search:manual_number');
      hits = manualBlock(bytes, starts, alignment, narrow ?? 0, wide, flags, cap + 1);
    }
    let consumed = starts;
    for (const hit of hits) {
      const i = hit >>> 3, tag = hit & 7;
      const byteOff = pos + BigInt(i);
      const addr = base + byteOff;
      const size = tag === 1 ? 8 : tag > 2 && tag < 6 ? (tag - 1) * 4 : 4;
      if (tag >= 2 && dataInCode?.(addr, BigInt(size))) continue;
      if (results.length === cap) return finish(false, true);
      const text = tag === 6 ? 'FMOV' : tag >= 2
        ? (bytes[i+3] & 64 ? 'MOVZ' : 'MOVN') + ' + MOVK'.repeat(tag - 2)
        : Array.from(bytes.subarray(i, i + size), b => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
      results.push({ addr, byteOff:external(byteOff), row:external(byteOff / 4n), text });
    }
    // Some instruction hits can fall in a declared data-in-code interval.
    if (hits.length === cap + 1) consumed = (hits[hits.length - 1] >>> 3) + 1;
    pos += BigInt(consumed);
    progress(external(pos - BigInt(from)), external(total - BigInt(from)), results.length);
    if (pos < total) await yieldTask();
  }
  return finish(false);
}
