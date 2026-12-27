// @ts-check
// Matches hex_worker_strings in binary/string_scanner.cpp. Only copied spans,
// a short UTF-8 carry and up to 1600 display bytes survive a worker yield.
import { isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';
import { recordFallback, recordWasmCall } from './wasm-telemetry.js';

const domain = 'worker_strings';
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
  if (n > 1048579 || input.buffer === ex.memory.buffer) return null;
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
  const flags = +platform | (utf16 === false ? 0 : utf16 === 'be' || utf16 === 'utf16be' || (platform && utf16 === 'utf-16be') ? 8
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
    if (!block.length) break;
    const input = carry.length ? new Uint8Array(carry.length + block.length) : block;
    if (carry.length) { input.set(carry); input.set(block, carry.length); }
    const base = pos - BigInt(carry.length);
    pos += BigInt(block.length);
    const ex = getEngine();
    if (!ex?.hex_worker_strings || isRetiredEngine(ex)) return null;
    // At min >= 4 even escaped two-byte matches need a separator.
    // The native 500001 limit therefore covers a complete 1 MiB block.
    const last = pos >= total && !(paging && partialInput);
    const active = filter && base < filter.end && pos > filter.start ? filter : null;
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
