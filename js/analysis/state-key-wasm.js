// @ts-check
import { requireAutoBatch, runAutoBatch } from '../core/wasm-auto-batch.js';
import { MAX_CODE_BYTES } from './wasm-input-builder.js';

/* Rank hints from the code that saves, loads or uploads program state.
 *
 * A stripped program often has no name, RTTI or string near the function that
 * changes a value, but its serializer still pairs a short key with the field.
 * The engine recovers those pairs and lists every function that touches the
 * same field (cpp/src/analysis/state_key_*.cpp). This module only schedules
 * whole functions, resolves literal addresses to text and copies results.
 * A row is a reason to look, not proof of what the field means. */

const STATE_KEY_WORKSPACE = 512 * 1024; // kWorkspace in state_key_scan.cpp
const POINTEE = 2; // Kind in state_key_scan.cpp: the base holds a pointer
const HEADER = 64, WINDOW = 2 * 1024 * 1024, MAX_FUNCTION = 16384 * 4;
const RECORD = [16, 64, 24, 32], CAPACITY = [0, 8192, 16384, 4096];
// REG-STATE-KEY-BATCH (tests/state-key-scan.test.mjs): 2 MiB of four-byte
// thunks need 4 MiB of extents. Every table together must fit the 8 MiB scratch.
const MAX_FUNCTIONS = 65536;
const MAX_SUMMARIES = 120000, MAX_BINDS = 65536, MAX_KEY = 40;
const STATE_SECTION = /^(?:__data|__bss|__common|\.data|\.bss)$/;
const TEXT_SECTION = /^(?:__cstring|\.rodata)$/;

const big = value => {
  try { return value == null ? null : BigInt(value); } catch { return null; }
};

export function rangesOf(regions, state = STATE_SECTION) {
  const out = [];
  for (const r of regions || []) {
    const lo = big(r?.vmAddr ?? r?.address), size = big(r?.zerofill ? r.declaredSize ?? r.size : r?.size);
    if (lo == null || size == null || size <= 0n || r.exec === true || lo + size > 0xffffffffffffffffn) continue;
    const section = String(r.section ?? r.name ?? '');
    const kind = r.cstrings === true || TEXT_SECTION.test(section) ? 1n : state.test(section) ? 2n : 0n;
    if (kind && out.length < 64) out.push(kind, lo, lo + size);
  }
  return BigUint64Array.from(out);
}

/** Whether the image has shared state at all. Costs no read of the code. */
export function hasSharedState(regions) {
  const ranges = rangesOf(regions);
  for (let i = 0; i < ranges.length; i += 3) if (ranges[i] === 2n) return true;
  return false;
}

/** End of the smallest executable region that holds the text. */
function textEnd(regions, textVa) {
  let end = 0n;
  for (const r of regions || []) {
    const lo = big(r?.vmAddr ?? r?.address), size = big(r?.size);
    if (r?.exec !== true || lo == null || size == null || textVa < lo || textVa >= lo + size) continue;
    if (!end || lo + size < end) end = lo + size;
  }
  return end;
}

/** Function extents inside the code window, as ascending [start, end) words. */
function extentsOf(symbols, textVa, bytes) {
  const starts = [], end = textVa + BigInt(bytes);
  let previous = -1n;
  for (const raw of symbols?.funcs || []) {
    const va = big(raw);
    if (va == null || va < textVa || va >= end || (va & 3n) || va === previous) continue;
    if (va < previous) return null;
    starts.push(Number(va - textVa));
    previous = va;
  }
  return starts;
}

export class StateKeyScan {
  constructor({ codeBytes, textVa, regions, symbols, strings, signal = null, automatic = false }) {
    this.code = codeBytes instanceof Uint8Array ? codeBytes : null;
    this.textVa = big(textVa);
    this.size = Math.min(this.code?.length ?? 0, MAX_CODE_BYTES) & ~3;
    this.ranges = rangesOf(regions);
    this.shared = hasSharedState(regions);
    this.symbols = symbols;
    this.strings = strings;
    this.signal = signal;
    this.batch = automatic ? requireAutoBatch : runAutoBatch;
    this.starts = this.textVa == null || (this.textVa & 3n) ? null : extentsOf(symbols, this.textVa, this.size);
    this.summaries = [];
    this.complete = (this.code?.length ?? 0) <= MAX_CODE_BYTES;
    // REG-STATE-KEY-CUT (tests/state-key-scan.test.mjs): the input builder
    // already cuts the code at 32 MiB, so its length alone looks complete.
    if (this.starts && this.complete) {
      const from = this.textVa + BigInt(this.size), to = textEnd(regions, this.textVa);
      const beyond = raw => { const va = big(raw); return va != null && va >= from && va < to; };
      if (from < to && Array.prototype.some.call(symbols.funcs, beyond)) this.complete = false;
    }
  }
  get usable() { return !!(this.starts?.length && this.shared); }
  address(offset) { return this.textVa + BigInt(offset); }
  end(i) { return this.starts[i + 1] ?? this.size; }

  // Sites and functions in the callback are text byte offsets / start indexes.
  async pass(op, cells, visit) {
    const { starts, size } = this;
    for (let first = 0; first < starts.length;) {
      if (first) await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: cooperative yield for cancellation
      this.signal?.throwIfAborted();
      if (this.end(first) - starts[first] > MAX_FUNCTION) { this.complete = false; ++first; continue; }
      let last = first + 1;
      while (last < starts.length && last - first < MAX_FUNCTIONS && this.end(last) - starts[first] <= WINDOW &&
        this.end(last) - starts[last] <= MAX_FUNCTION) ++last;
      const next = this.run(op, cells, first, last, visit);
      if (next == null) return false;
      first = next;
    }
    return true;
  }
  run(op, cells, first, last, visit) {
    const { starts, summaries, ranges } = this;
    const base = starts[first], words = (this.end(last - 1) - base) >>> 2, n = last - first;
    const capacity = CAPACITY[op] || n;
    const codeBytes = (words * 4 + 7) & ~7;
    const head = HEADER + ranges.byteLength + n * 8, tail = head + summaries.length * 24 + cells.length * 24;
    const bytes = tail + codeBytes + capacity * RECORD[op] + STATE_KEY_WORKSPACE;
    const code = this.code.subarray(base, base + words * 4);
    const result = this.batch('state_key_scan', 'hex_state_key_scan', bytes, (scan, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, HEADER / 4), view = new DataView(buffer, ptr, tail);
      data.fill(0);
      view.setBigUint64(0, this.address(base), true);
      data.set([words, ranges.length / 3, n, summaries.length, cells.length, capacity], 2);
      new BigUint64Array(buffer, ptr + HEADER, ranges.length).set(ranges);
      const extents = new Uint32Array(buffer, ptr + HEADER + ranges.byteLength, n * 2);
      for (let i = 0; i < n; ++i) {
        extents[2 * i] = (starts[first + i] - base) >>> 2;
        extents[2 * i + 1] = (this.end(first + i) - base) >>> 2;
      }
      let at = head;
      for (const row of summaries) {
        view.setBigUint64(at, row.addr, true);
        view.setBigUint64(at + 8, row.value, true);
        view.setUint32(at + 16, row.flags, true);
        view.setUint32(at + 20, 0, true);
        at += 24;
      }
      for (const cell of cells) {
        view.setBigUint64(at, cell.base, true);
        view.setInt32(at + 8, cell.off, true);
        view.setUint32(at + 12, cell.span, true);
        view.setUint32(at + 16, cell.kind, true);
        view.setUint32(at + 20, 0, true);
        at += 24;
      }
      const raw = new Uint8Array(buffer, ptr + tail, codeBytes);
      raw.fill(0, code.length);
      raw.set(code);
      const count = scan(ptr, bytes, op);
      if (count < 0 || count > capacity || data[8] !== count || !data[10] || data[10] > n) return null;
      const from = ptr + tail + codeBytes;
      return { rows:new DataView(buffer.slice(from, from + count * RECORD[op])), count, next:first + data[10], skipped:data[9] + data[11] };
    });
    if (!result) return null;
    if (result.skipped) this.complete = false;
    for (let i = 0; i < result.count; ++i) visit(result.rows, i * RECORD[op], first, base);
    return result.next;
  }

  // An accessor may only forward to another accessor, so scan twice.
  async summarize() {
    for (let round = 0; round < 2; ++round) {
      const rows = [];
      const done = await this.pass(0, [], (view, at, first) => rows.push({
        addr:this.address(this.starts[first + view.getUint32(at, true)]),
        flags:view.getUint32(at + 4, true), value:view.getBigUint64(at + 8, true),
      }));
      if (!done) return false;
      if (rows.length > MAX_SUMMARIES) this.complete = false;
      this.summaries = rows.slice(0, MAX_SUMMARIES);
    }
    return true;
  }

  async binds() {
    const encoder = new TextEncoder(), literals = new Map(), rows = [];
    for (const s of this.strings || []) {
      const addr = big(s?.addr);
      if (addr != null && typeof s.text === 'string' && s.text.length >= 2 && s.text.length <= MAX_KEY) literals.set(addr, s.text);
    }
    const done = await this.pass(1, [], (view, at, first) => {
      const length = view.getUint32(at + 28, true), raw = new Uint8Array(view.buffer, at + 40, 24);
      const text = length ? raw.slice(0, length) : encoder.encode(literals.get(view.getBigUint64(at + 32, true)) ?? '');
      if (!text.length || text.length > MAX_KEY) return;
      if (rows.length >= MAX_BINDS) { this.complete = false; return; }
      rows.push({
        function:first + view.getUint32(at, true), base:view.getBigUint64(at + 8, true), off:view.getInt32(at + 16, true),
        span:view.getUint32(at + 20, true), kind:view.getUint32(at + 24, true), text,
      });
    });
    return done ? rows : null;
  }

  select(rows) {
    if (!rows.length) return { items:[], cells:[] };
    const n = rows.length, decoder = new TextDecoder();
    const picked = this.batch('state_key_rank', 'hex_state_key_rank', n * 80, (rank, buffer, ptr) => {
      const view = new DataView(buffer, ptr, n * 80);
      new Uint8Array(buffer, ptr, n * 80).fill(0);
      rows.forEach((row, i) => {
        const at = i * 72;
        view.setBigUint64(at, row.base, true);
        view.setInt32(at + 8, row.off, true);
        view.setUint32(at + 12, row.span, true);
        view.setUint32(at + 16, row.kind, true);
        view.setUint32(at + 20, row.function, true);
        view.setUint32(at + 24, row.text.length, true);
        new Uint8Array(buffer, ptr + at + 32, MAX_KEY).set(row.text);
      });
      const count = rank(ptr, n * 80, 0, n, 0);
      if (count < 0 || count > n) return null;
      const out = [];
      for (let i = 0; i < count; ++i) {
        const row = view.getUint32(n * 72 + i * 8, true), cell = view.getUint32(n * 72 + i * 8 + 4, true);
        if (row >= n || cell > i) return null;
        out.push({ row, cell, span:view.getUint32(row * 72 + 12, true) });
      }
      const kept = rows.map((_, i) => view.getUint32(i * 72 + 28, true));
      return { out, bound:rows.filter((_, i) => kept[i]).map(row => row.function), dropped:kept.includes(0xffffffff) };
    });
    if (!picked) return null;
    if (picked.dropped) this.complete = false;
    const cells = [], items = [];
    for (const { row, cell, span } of picked.out) {
      const { base, off, kind, text } = rows[row];
      const known = cells[cell] ??= { base, off, kind, span:0 };
      known.span = Math.max(known.span, span, 1);
      items.push({ key:decoder.decode(text), cell });
    }
    return { items, cells, serializers:new Set(picked.bound) };
  }

  // One batch: writer counts need every access of a cell at once.
  weigh(rows, cells) {
    if (!rows.length) return true;
    const bytes = rows.length * 32 + cells * 8;
    return this.batch('state_key_rank', 'hex_state_key_rank', bytes, (rank, buffer, ptr) => {
      const view = new DataView(buffer, ptr, bytes);
      rows.forEach((row, i) => {
        view.setUint32(i * 32, row.function, true);
        view.setUint32(i * 32 + 4, row.site, true);
        view.setUint32(i * 32 + 8, row.cell, true);
        view.setUint32(i * 32 + 12, row.flags, true);
      });
      if (rank(ptr, bytes, 1, rows.length, cells) !== rows.length) return null;
      rows.forEach((row, i) => {
        row.points = view.getFloat64(i * 32 + 16, true);
        row.named = view.getUint32(i * 32 + 24, true);
        row.writers = view.getUint32(i * 32 + 28, true);
      });
      return true;
    });
  }
}

/**
 * Keys paired with fields of shared state, and the functions touching them.
 * Goal independent: build once per binary and match `items[].key` per goal.
 *
 * @returns {Promise<{items:Array<{key:string, uses:Array<{addr:bigint, site:bigint, points:number,
 *   at:number, width:number|null, writers:number, writes:boolean, updates:boolean, serializer:boolean, named:number}>,
 *   place:{base:bigint, offset:number, size:number, indirect:boolean}}>, complete:boolean}|null>}
 *   null when the input has no code to scan or the (manual) engine is unavailable.
 */
export async function collectStateKeys(input) {
  const scan = new StateKeyScan(input);
  if (!scan.usable) return null;
  if (!await scan.summarize()) return null;
  const rows = await scan.binds();
  const picked = rows && scan.select(rows);
  if (!picked) return null;
  const { items, cells, serializers } = picked;
  if (!items.length) return { items:[], complete:scan.complete };
  const uses = [];
  const done = await scan.pass(2, cells, (view, at, first, base) => {
    const fn = first + view.getUint32(at, true);
    if (uses.length >= MAX_BINDS) { scan.complete = false; return; }
    uses.push({ function:fn, site:base + view.getUint32(at + 4, true) * 4, cell:view.getUint32(at + 8, true),
      at:view.getUint32(at + 16, true), width:view.getUint32(at + 20, true),
      flags:view.getUint32(at + 12, true) | (serializers.has(fn) ? 32 : 0) });
  });
  if (!done || !scan.weigh(uses, cells.length)) return null;
  const byCell = cells.map(() => /** @type {any[]} */ ([]));
  for (const use of uses) if (use.points > 0) byCell[use.cell].push(Object.freeze({
    addr:scan.address(scan.starts[use.function]), site:scan.address(use.site), points:use.points,
    writes:!!(use.flags & 2), updates:!!(use.flags & 16), serializer:!!(use.flags & 32), named:use.named, writers:use.writers,
    at:use.at, width:use.width || null,
  }));
  return { items:items.map(({ key, cell }) => ({ key, uses:byCell[cell], place:Object.freeze({
    base:cells[cell].base, offset:cells[cell].off, size:cells[cell].span, indirect:cells[cell].kind === POINTEE }) })).filter(item => item.uses.length), complete:scan.complete };
}

/**
 * Functions that subtract an elapsed time from a stored value, store it back
 * and compare it with zero. `shared` rows act on program-wide state; the rest
 * on the receiver's own field. Ordered by address, without any purpose claim.
 */
export async function collectCountdowns(input) {
  const scan = new StateKeyScan(input);
  if (!scan.usable || !await scan.summarize()) return null;
  const rows = [], seen = new Set();
  const done = await scan.pass(3, [], (view, at, first, base) => {
    const fn = first + view.getUint32(at, true), shared = view.getUint32(at + 20, true) !== 4;
    if (seen.has(fn * 2 + +shared)) return;
    seen.add(fn * 2 + +shared);
    rows.push({ addr:scan.address(scan.starts[fn]), site:scan.address(base + view.getUint32(at + 4, true) * 4), shared,
      writes:!!(view.getUint32(at + 24, true) & 1), place:Object.freeze({
        base:view.getBigUint64(at + 8, true), offset:view.getInt32(at + 16, true), size:view.getUint32(at + 28, true) || null, indirect:view.getUint32(at + 20, true) === POINTEE }) });
  });
  return done ? { rows, complete:scan.complete } : null;
}
