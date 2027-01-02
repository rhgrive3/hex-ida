// @ts-check
// #2622 and PR #10214: both searches share a static, browser-portable
// worker entry point. Adding a startup module exceeds the graph budget;
// loading it dynamically in the core bridge breaks portable replay.
// tests/issue-2622-startup-module-graph.mjs, tests/scpa/portable-checker.test.mjs
import { withScannerScratch, autoWasmRequired, isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';
import { recordFallback, recordWasmCall } from './wasm-telemetry.js';

// Matches hex_worker_strings in binary/string_scanner.cpp. Only copied spans,
// a short UTF-8 carry and up to 1600 display bytes survive a worker yield.
const domain = 'worker_strings';

// REG-STATE-SCAN-WORKERS (tests/state-scan-workers.test.mjs): the block that
// state-key-wasm.js fills, run in shared memory here or copied into a worker.
// Only these exports take one: everything they need is inside the block.
/** @type {Record<string, string>} */
const BLOCKS = { hex_state_key_scan:'state_key_scan', hex_member_scan:'member_scan' };
/** @param {any} run @param {ArrayBuffer} buffer @param {number} ptr @param {any} spec */
export function callEngineBlock(run, buffer, ptr, { bytes, op, functions, outAt, record, capacity, countAt = 0, counts = 0 }) {
  const count = run(ptr, bytes, op), head = new Uint32Array(buffer, ptr, 16);
  // The engine names its rows again and says how many functions it finished.
  if (count < 0 || count > capacity || head[8] !== count || !head[10] || head[10] > functions) return null;
  const from = ptr + outAt;
  return { count, head:buffer.slice(ptr, ptr + 64), rows:buffer.slice(from, from + count * record),
    counts:counts ? buffer.slice(ptr + countAt, ptr + countAt + counts * 4) : null };
}
/** @param {any} ex @param {any} task */
export function runEngineBlock(ex, task) {
  const { name, block, ...spec } = task;
  const run = Object.hasOwn(BLOCKS, name) && !isRetiredEngine(ex) ? ex?.[name] : null;
  if (typeof run !== 'function' || block.byteLength !== spec.outAt || spec.outAt > spec.bytes) autoWasmRequired(BLOCKS[name] ?? 'engine_block', name);
  const result = withScannerScratch(ex, BLOCKS[name], () => {
    // REG-STATE-SCAN-WORKERS (tests/state-scan-workers.test.mjs): scratch
    // setup can retire the captured exports before the block starts.
    if (isRetiredEngine(ex)) return null;
    const ptr = ex.hex_engine_scratch_alloc(spec.bytes) >>> 0;
    if (isRetiredEngine(ex)) return null;
    const { buffer } = ex.memory;
    if (!ptr || ptr + spec.bytes > buffer.byteLength) return null;
    new Uint8Array(buffer, ptr, spec.outAt).set(new Uint8Array(block));
    return isRetiredEngine(ex) ? null : callEngineBlock(run, buffer, ptr, spec);
  });
  if (!result) autoWasmRequired(BLOCKS[name], name);
  recordWasmCall(BLOCKS[name]);
  return result;
}
const encodings = ['utf16le', 'utf16be'];
const decoders = [new TextDecoder('utf-16le', { fatal:true }), new TextDecoder('utf-16be', { fatal:true })];
const utf8 = new TextDecoder('utf-8', { fatal:true });
const escapeControls = text => text.replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');

// REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
// Phase 1 selects the best candidates, then reports them in address order.
// A wider cap would let an earlier PRE00 displace AFTER-PAYLOAD-00. If a
// selected wide span itself is loader-only, refill only those hidden slots.
function takeWide(take, h, claims) {
  const budget = h[3];
  for (;;) {
    const wide = take(1, 2);
    if (wide.length < 2 * h[3]) return wide;
    let hidden = 0;
    for (let i = 0; i < wide.length && wide[i] < h[13]; i += 2) {
      if (wide[i] >= h[12] && wide[i] + (wide[i+1] >>> 2) <= h[13]) ++hidden;
    }
    if (budget + hidden <= h[3]) return wide;
    // Only selected wide spans changed the phase-0 claim bitmap. Restore
    // those disjoint bytes before ranking the same candidates again.
    for (let i = 0; i < wide.length; i += 2) {
      claims.fill(0, wide[i], wide[i] + (wide[i+1] >>> 2));
    }
    h[3] = budget + hidden;
  }
}

function scanBlock(ex, input, flags, min, budget, previous, filter, base) {
  // Only the address-ordered narrow scan can overfetch unconditionally.
  const limit = Math.min(500001, budget + (filter?.reserve ?? 0));
  const n = input.length;
  // REG-WASM-STRING-INPUT (tests/wasm-trap-recovery.test.mjs):
  // reserve returning 0 after a nested trap must cause zero WASM reads.
  if (n > 1050624 || isRetiredEngine(ex) || input.buffer === ex.memory.buffer) return null;
  const offset = (64 + 2*n + 7) & ~7;
  // Each UTF-16 candidate consumes at least min code units plus a
  // separator, except for a full 400-character run. Four parity/endian passes.
  const candidates = 4 * (1 + Math.floor(n / (2 * Math.min(400, min + 1))));
  const bytes = offset + Math.max(12 * Math.min(limit, 1 + Math.ceil(n/2)), 8 * candidates);
  let result = null;
  try {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(bytes) >>> 0;
    const buffer = ex.memory.buffer;
    if (!ptr || ptr + bytes > buffer.byteLength) return null;
    const h = new Uint32Array(buffer, ptr, 16);
    h.set([n, min, flags, limit, previous?.prefix.length ?? 0, previous?.chars ?? 0, +!!previous?.truncated]);
    new Uint8Array(buffer, ptr + 64, n).set(input);
    const take = (phase, width) => {
      const count = ex.hex_worker_strings(ptr, bytes, phase);
      if (count < 0 || count > h[3] || count * width * 4 > bytes - offset) throw new Error('invalid string span count');
      return new Uint32Array(buffer, ptr + offset, count * width).slice();
    };
    const spans = take(0, 3);
    const [end, start, saved, chars, dropped] = h.subarray(7, 12);
    if (end > n || start > end || saved > 1600 || dropped > 1) return null;
    let eligible = spans.length / 3;
    // Count only visible UTF-8 rows against the shared budget. Keep all
    // narrow claims for UTF-16 boundaries, including the hidden path.
    if ((flags & 12) && filter && end >= 4) {
      // REG-ELF-LOAD-STRINGS: when the NUL starts a block, the carried
      // path ends at local offset 0. Keep its negative start for overlap
      // checks and clip only the native UTF-16 window to this block.
      const left = Number(filter.start - base);
      const right = Math.min(end, Number(filter.end - base));
      if (left < right) {
        h[2] |= 16;
        h[12] = Math.max(0, left);
        h[13] = right;
        for (let i = 0; i < spans.length && spans[i] < right; i += 3) {
          if (spans[i+1] <= left) continue;
          const offset = spans[i] === 0 && previous ? previous.offset : base + BigInt(spans[i]);
          if (filter.exclude(offset, Number(base + BigInt(spans[i+1]) - offset), false)) --eligible;
          // REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs):
          // a filter can trap in another analysis before the UTF-16 pass.
          if (isRetiredEngine(ex)) return null;
        }
      }
    }
    h[3] = Math.max(0, budget - eligible);
    const wide = !(flags & 12) || !h[3] || end < 4 ? []
      : h[2] & 16 ? takeWide(take, h, new Uint8Array(buffer, ptr + 64 + n, end)) : take(1, 2);
    result = { spans, wide, end, start, saved, chars, dropped };
  } catch (error) {
    recordBridgeFailure(ex, domain + ':exception', error);
  } finally {
    if (!resetScratchSafe(ex, domain)) result = null;
  }
  if (result) recordWasmCall(domain);
  return result;
}

export async function scanWorkerStrings(getEngine, {
  platform = false, vmAddr, total, blockSize, min, cap, utf16, read, cancelled, progress, yieldTask,
  pageStart = null, pageSize = null, partialInput = false, filter = null,
}) {
  if (!Number.isSafeInteger(min) || min < 2 || min > 400 || !Number.isSafeInteger(cap) || cap < 1 || cap > 500000) return null;
  const flags = +platform | (utf16 === 'only' ? 36 : utf16 === false ? 0 : utf16 === 'be' || utf16 === 'utf16be' || (platform && utf16 === 'utf-16be') ? 8
    : utf16 === 'le' || utf16 === 'utf16le' || (platform && utf16 === 'utf-16le') ? 4 : 12);
  // REG-10194-PAGES (wasm-worker-strings): limiting UTF-8 before UTF-16
  // arbitration changes earlier rows. Page only the final merged stream.
  const paging = Number.isSafeInteger(pageStart) && pageStart >= 0 &&
    Number.isSafeInteger(pageSize) && pageSize > 0 && min >= 4;
  if (paging) {
    cap = Math.min(cap, pageSize);
    // Preserve block boundaries on replay, including a pending UTF-8 run.
    if (partialInput) total -= total % BigInt(blockSize);
  }
  const rows = [], threshold = cap + Number(platform || paging);
  let skip = paging ? pageStart : 0;
  const external = value => value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
  const add = (offset, byteLength, text, extra) => {
    rows.push({ addr: vmAddr + offset, offset: external(offset), text: escapeControls(text), byteLength, ...extra });
  };
  // REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
  // A loader-only suffix such as loader.so.1 must never consume a page
  // slot. Filter complete byte spans after the native encoding arbitration.
  const skipRow = () => {
    if (!skip) return false;
    --skip;
    return true;
  };
  let pos = 0n, pending = null, remainder = null, carry = new Uint8Array();
  const stopped = () => ({ results:rows.slice(0, cap), cancelled:true, capped:false, scannedBytes:external(pos), complete:false });
  while (pos < total && rows.length < threshold) {
    if (cancelled()) return stopped();
    const block = remainder ?? await read(pos, Number(total-pos > BigInt(blockSize) ? BigInt(blockSize) : total-pos));
    remainder = null;
    if (cancelled()) return stopped();
    // REG-WASM-STRING-INPUT (tests/wasm-trap-recovery.test.mjs):
    // buffer/offset and filter getters may trap. Snapshot them before
    // the live check so scratch and both native scans see plain values.
    const { length, buffer, byteOffset } = block;
    if (!length) break;
    const view = new Uint8Array(buffer, byteOffset, length);
    const input = carry.length ? new Uint8Array(carry.length + length) : view;
    if (carry.length) { input.set(carry); input.set(view, carry.length); }
    const base = pos - BigInt(carry.length);
    pos += BigInt(length);
    const ex = getEngine();
    // At min >= 4 even escaped two-byte matches need a separator.
    // The native 500001 limit therefore covers a complete 1 MiB block.
    const last = pos >= total && !(paging && partialInput);
    let active = null;
    if (filter) {
      const { start, end } = filter;
      if (base < end && pos > start) {
        active = { start, end, reserve: Number(filter.reserve ?? 0), exclude: filter.exclude.bind(filter) };
      }
    }
    if (isRetiredEngine(ex) || !ex?.hex_worker_strings) return null;
    const result = scanBlock(ex, input, flags | (last ? 2 : 0), min,
      paging ? 500001 : threshold - rows.length, pending, active, base);
    if (!result) { recordFallback(domain + ':rejected'); return null; }
    const { spans, wide, end, start, saved, chars, dropped } = result;
    const run = (s, e, length) => {
      const prev = s === 0 ? pending : null;
      const offset = prev?.offset ?? base + BigInt(s);
      const byteLength = Number(base + BigInt(e) - offset);
      const prior = prev?.prefix.length ?? 0;
      if (s > e || e > end || length < prior || length > 1600 || length-prior > e-s) throw new Error('invalid UTF-8 span');
      const prefix = prev ? new Uint8Array(length) : input.subarray(s, s+length);
      if (prev) { prefix.set(prev.prefix); prefix.set(input.subarray(s, s+length-prior), prior); }
      return { offset, byteLength, prefix, truncated:byteLength > length };
    };
    const emit = r => add(r.offset, r.byteLength, utf8.decode(r.prefix), r.truncated ? {truncated:true} : {});
    // Both native span streams are sorted and disjoint. Merge during
    // decoding without sorting or copying the objects a second time.
    let j=0;
    const emitBefore = stop => {
      while (rows.length<threshold && j<spans.length && spans[j]<stop) {
        if (active) {
          const row = run(spans[j],spans[j+1],spans[j+2]);
          if (!active.exclude(row.offset, row.byteLength, false) && !skipRow()) emit(row);
        } else if (!skipRow()) emit(run(spans[j],spans[j+1],spans[j+2]));
        j+=3;
      }
    };
    for (let i=0; rows.length<threshold && i<wide.length; i+=2) {
      const s=wide[i], len=wide[i+1]>>>2, be=wide[i+1]&1;
      if (!len || s+len>end) throw new Error('invalid UTF-16 span');
      emitBefore(s);
      if (rows.length >= threshold) break;
      if (active?.exclude(base+BigInt(s), len, true)) continue;
      if (!skipRow()) add(base+BigInt(s), len, decoders[be].decode(input.subarray(s,s+len)), {encoding:encodings[be]});
    }
    emitBefore(end+1);
    pending = saved ? { ...run(start,end,saved), chars:Math.min(chars,min), truncated:!!dropped } : null;
    if (pending) pending.prefix = pending.prefix.slice();
    carry = rows.length < threshold ? input.slice(end) : new Uint8Array();
    // REG-ELF-LOAD-STRINGS: at min 2 a classic block can contain
    // 524288 escaped tabs. If filtered spans exhausted the native limit,
    // consume the unscanned tail before advancing to the next block.
    if (active && spans.length === 500001 * 3 && carry.length) {
      remainder = carry;
      pos -= BigInt(remainder.length);
      carry = new Uint8Array();
    }
    progress(external(pos), rows.length);
    await yieldTask();
  }
  if (cancelled()) return stopped();
  // REG-INDEX-PAGE-IO (tests/wasm-worker-strings.test.mjs): a short
  // read is not a terminator for a run split across two scan windows.
  if (pos >= total && !(paging && partialInput) && pending && pending.chars >= min
      && !filter?.exclude(pending.offset, pending.byteLength, false) && !skipRow()) {
    add(pending.offset, pending.byteLength, utf8.decode(pending.prefix), pending.truncated ? {truncated:true} : {});
  }
  return { results:rows.slice(0, cap), capped:rows.length >= threshold, cancelled:false,
    scannedBytes:external(pos), ...(paging ? { pageStart, scanLimitBytes:external(total) } : {}) };
}

// Shared worker implementation for manual Number search. The packed hit
// format belongs to cpp/src/core/byte_search.hpp.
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

// REG-MOV-ALIAS (audit-9993-legacy-worker): a move-wide word can be
// printed as MOV by Capstone. Use the numeric row spelling in both views.
export function moveWideText(word) {
  const kind = word & 0x7f800000;
  const op = kind === 0x52800000 ? 'MOVZ' : kind === 0x12800000 ? 'MOVN' : kind === 0x72800000 ? 'MOVK' : '';
  const shift = ((word >>> 21) & 3) * 16;
  if (!op || (!(word >>> 31) && shift >= 32)) return '';
  const rd = word & 31;
  const reg = (word >>> 31 ? 'X' : 'W') + (rd === 31 ? 'ZR' : rd);
  return op + ' ' + reg + ', #0x' + ((word >>> 5) & 65535).toString(16) + (shift ? ', LSL #' + shift : '');
}

// Render only the words matched by the numeric scanner, including MOVK
// continuations. The mnemonic-only text remains the stable search key.
function numericInstruction(bytes, offset, tag, size) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, size);
  const parts = [];
  for (let pos = 0; pos < size; pos += 4) {
    const word = view.getUint32(pos, true);
    const rd = word & 31;
    if (tag === 6) {
      const imm = (word >>> 13) & 255;
      const value = (imm & 128 ? -1 : 1) * (1 + (imm & 15) / 16) * 2 ** (((imm >> 4) & 7) ^ 4) / 8;
      return 'FMOV ' + (word & 0x400000 ? 'D' : 'S') + rd + ', #' + value;
    }
    parts.push(moveWideText(word));
  }
  return parts.join(' · ');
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
    // REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): a provider
    // can return a stale handle after read(). Check before export lookup.
    const native = !isRetiredEngine(ex) && typeof ex?.hex_number_search === 'function';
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
      results.push({ addr, byteOff:external(byteOff), row:external(byteOff / 4n), text,
        ...(tag >= 2 ? { instruction:numericInstruction(bytes, i, tag, size) } : {}) });
    }
    pos += BigInt(starts);
    progress(external(pos - BigInt(from)), external(total - BigInt(from)), results.length);
    if (pos < total) await yieldTask();
  }
  return finish(false);
}
