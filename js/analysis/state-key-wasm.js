// @ts-check
import { requireAutoBatch, runAutoBatch } from '../core/wasm-auto-batch.js';
import { callEngineBlock } from '../core/worker-scans-wasm.js';
import { getEngineMode, recordFallback } from '../core/hex-engine-bridge.js';
import { MAX_CODE_BYTES } from './wasm-input-builder.js';
import { ScanGaps } from './scan-gaps.js';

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
// AccessFlag.Part in state_key_scan.cpp.
const PART = 64;
const RECORD = [16, 64, 24, 32], CAPACITY = [0, 8192, 16384, 4096];
// REG-STATE-KEY-BATCH (tests/state-key-scan.test.mjs): 2 MiB of four-byte
// thunks need 4 MiB of extents. Every table together must fit the 8 MiB scratch.
const MAX_FUNCTIONS = 65536;
// REG-STATE-KEY-ACCESSORS (tests/state-key-scan.test.mjs): one game has 175,834
// small accessors. At 120,000 the later ones were unknown, so a field reached
// through them had no key. Every batch carries the whole table, so a large one
// leaves less room for code; `pass` makes the batches smaller then. Beside
// 65,536 fields and 16,384 results, 240,000 rows still leave room for one
// function of the largest size.
const SCRATCH = 8 << 20, MAX_SUMMARIES = 240000, MAX_BINDS = 65536, MAX_KEY = 40;
const STATE_SECTION = /^(?:__data|__bss|__common|\.data|\.bss)$/;
const TEXT_SECTION = /^(?:__cstring|\.rodata)$/;
// Below this much code, starting workers costs more than they save.
const REMOTE_BYTES = 8 << 20;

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
  constructor({ codeBytes, codeTail = null, textVa, regions, symbols, strings, signal = null, automatic = false, remote = null }) {
    this.code = codeBytes instanceof Uint8Array ? codeBytes : null;
    this.textVa = big(textVa);
    this.gaps = new ScanGaps();
    this.head = Math.min(this.code?.length ?? 0, MAX_CODE_BYTES) & ~3;
    // REG-STATE-KEY-TAIL (tests/state-key-scan.test.mjs): one game has 39,959,492
    // bytes of code, so the shared 32 MiB projection hid the last 6.4 MB from
    // this evidence. The tail continues exactly where that projection stops.
    this.tail = this.head === MAX_CODE_BYTES && codeTail instanceof Uint8Array ? codeTail : null;
    this.size = this.head + ((this.tail?.length ?? 0) & ~3);
    this.ranges = rangesOf(regions);
    this.shared = hasSharedState(regions);
    this.symbols = symbols;
    this.strings = strings;
    this.signal = signal;
    this.batch = automatic ? requireAutoBatch : runAutoBatch;
    this.starts = this.textVa == null || (this.textVa & 3n) ? null : extentsOf(symbols, this.textVa, this.size);
    this.remote = getEngineMode() !== 'js' && remote?.blocks ? remote : null;
    this.summaries = [];
    this.complete = this.tail !== null || (this.code?.length ?? 0) <= MAX_CODE_BYTES;
    if (!this.complete) this.gaps.bytes = (this.code?.length ?? 0) - this.head;
    // REG-STATE-KEY-CUT (tests/state-key-scan.test.mjs): the input builder
    // already cuts the code at 32 MiB, so its length alone looks complete.
    if (this.starts && this.complete) {
      const from = this.textVa + BigInt(this.size), to = textEnd(regions, this.textVa);
      const beyond = raw => { const va = big(raw); return va != null && va >= from && va < to; };
      // A tail stops at 64 MiB. The rest is a gap even if no known function
      // starts there; up to three bytes behind the last whole word are not.
      if (from < to && (this.tail && to - from > 3n || Array.prototype.some.call(symbols.funcs, beyond))) { this.complete = false; this.gaps.bytes = Number(to - from); }
    }
  }
  get usable() { return !!(this.starts?.length && this.shared); }
  address(offset) { return this.textVa + BigInt(offset); }
  end(i) { return this.starts[i + 1] ?? this.size; }
  bytes(start, length) {
    const { code, tail, head } = this, end = start + length;
    if (!tail || end <= head) return code.subarray(start, end);
    if (start >= head) return tail.subarray(start - head, end - head);
    const joined = new Uint8Array(length);
    joined.set(code.subarray(start, head));
    joined.set(tail.subarray(0, end - head), head - start);
    return joined;
  }
  tooLarge(fn) { this.complete = false; this.gaps.large.add(this.address(this.starts[fn])); }
  coverage() { return this.complete ? { complete:true } : { complete:false, gaps:this.gaps }; }
  dropRow() { this.complete = false; ++this.gaps.rows; }

  /**
   * Run blocks of whole functions and visit their results in program order.
   * REG-STATE-SCAN-WORKERS (tests/state-scan-workers.test.mjs): the first
   * question about YWP (79 MB of code) held the main thread for about six
   * seconds in these blocks. Each needs only its own bytes, so workers can run
   * several while the results are still read in the order of the program.
   *
   * `plan(from)` returns the block that starts at a position, or null at the
   * end: `to` is the position behind it, `next(n)` the one after its first n
   * functions. `accept` reads the rows and returns the functions cut short.
   */
  async blocks(plan, bytes, signal = this.signal) {
    const queue = [], waiting = new Set();
    let from = 0, partial = 0, stopped;
    // Also the block whose answer is awaited: the pool is needed for the next question.
    const stop = () => { for (const job of waiting) job.cancel(); };
    const start = block => {
      const job = { block, result:/** @type {any} */ (null), cancel:() => {}, settled:true };
      if (bytes < REMOTE_BYTES || !this.remote) return job;
      const data = new ArrayBuffer(block.spec.outAt);
      block.fill(data, 0);
      const task = this.remote.run({ ...block.spec, block:data });
      if (!task) { this.remote = null; return job; }
      const settle = () => { job.settled = true; waiting.delete(job); };
      job.settled = false;
      job.cancel = () => task.cancel?.();
      waiting.add(job);
      job.result = Promise.resolve(task).then(value => { settle(); return value; }, error => {
        settle();
        // REG-STATE-SCAN-WORKERS (tests/state-scan-workers.test.mjs): losing a
        // worker allows local retry. Losing the file or backend ends the scan.
        // Observe even queued rejections here, then throw in the consumer.
        if (error?.stale || error?.code === 'BACKEND_DISPOSED' || error?.name === 'AbortError') {
          stopped ??= error;
          return null;
        }
        if (!signal?.aborted) { this.remote = null; recordFallback(block.spec.domain + ':worker'); }
        return null;
      });
      return job;
    };
    const watched = this.remote && bytes >= REMOTE_BYTES ? signal : null;
    watched?.addEventListener('abort', stop);
    try {
      for (let first = true;; first = false) {
        for (const room = this.remote && bytes >= REMOTE_BYTES ? this.remote.blocks : 1; queue.length < room;) {
          const block = plan(from);
          if (!block) break;
          from = block.to;
          queue.push(start(block));
        }
        const job = queue.shift();
        if (!job) break;
        if (!first && job.settled) await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: cooperative yield for cancellation
        signal?.throwIfAborted();
        const { block } = job, { spec } = block;
        let result = await job.result;
        signal?.throwIfAborted();
        if (stopped) throw stopped;
        result ??= this.batch(spec.domain, spec.name, spec.bytes, (run, buffer, ptr) => {
          block.fill(buffer, ptr);
          return callEngineBlock(run, buffer, ptr, spec);
        });
        if (!result) return false;
        const data = new Uint32Array(result.head);
        partial += block.accept(result, data);
        // A full result table ends a block early. The rest comes before the blocks behind it.
        const next = block.next(data[10]);
        if (next === block.to) continue;
        if (!queue.length) from = next;
        else { const rest = plan(next, block.to); if (rest) queue.unshift(start(rest)); }
      }
    } finally { watched?.removeEventListener('abort', stop); stop(); }
    this.gaps.partial = Math.max(this.gaps.partial, partial);
    return true;
  }

  // Sites and functions in the callback are text byte offsets / start indexes.
  pass(op, cells, visit) {
    const { starts, summaries, ranges } = this;
    // The same for every block of this pass: known accessors, then the wanted cells.
    const table = new Uint8Array((summaries.length + cells.length) * 24), view = new DataView(table.buffer);
    let at = 0;
    for (const row of summaries) {
      view.setBigUint64(at, row.addr, true);
      view.setBigUint64(at + 8, row.value, true);
      view.setUint32(at + 16, row.flags, true);
      at += 24;
    }
    for (const cell of cells) {
      view.setBigUint64(at, cell.base, true);
      view.setInt32(at + 8, cell.off, true);
      view.setUint32(at + 12, cell.span, true);
      view.setUint32(at + 16, cell.kind, true);
      at += 24;
    }
    const fixed = HEADER + ranges.byteLength + table.length + CAPACITY[op] * RECORD[op] + STATE_KEY_WORKSPACE + 8;
    const room = SCRATCH - fixed, each = 8 + (CAPACITY[op] ? 0 : RECORD[op]);
    return this.blocks((from, limit = starts.length) => {
      let first = from;
      while (first < limit && this.end(first) - starts[first] > MAX_FUNCTION) this.tooLarge(first++);
      if (first >= limit) return null;
      let last = first + 1;
      while (last < limit && last - first < MAX_FUNCTIONS && this.end(last) - starts[first] <= WINDOW &&
        this.end(last) - starts[first] + (last - first + 1) * each <= room &&
        this.end(last) - starts[last] <= MAX_FUNCTION) ++last;
      return this.block(op, table, cells.length, first, last, visit);
    }, starts.length ? this.end(starts.length - 1) - starts[0] : 0);
  }
  block(op, table, cells, first, last, visit) {
    const { starts, summaries, ranges } = this;
    const base = starts[first], words = (this.end(last - 1) - base) >>> 2, n = last - first;
    const capacity = CAPACITY[op] || n;
    const head = HEADER + ranges.byteLength + n * 8, tail = head + table.length;
    const outAt = tail + ((words * 4 + 7) & ~7);
    return {
      to:last, next:done => first + done,
      spec:{ functions:n, domain:'state_key_scan', name:'hex_state_key_scan', op, bytes:outAt + capacity * RECORD[op] + STATE_KEY_WORKSPACE, outAt, record:RECORD[op], capacity },
      fill:(buffer, ptr) => {
        const data = new Uint32Array(buffer, ptr, HEADER / 4);
        data.fill(0);
        new DataView(buffer, ptr, HEADER).setBigUint64(0, this.address(base), true);
        data.set([words, ranges.length / 3, n, summaries.length, cells, capacity], 2);
        new BigUint64Array(buffer, ptr + HEADER, ranges.length).set(ranges);
        const extents = new Uint32Array(buffer, ptr + HEADER + ranges.byteLength, n * 2);
        for (let i = 0; i < n; ++i) {
          extents[2 * i] = (starts[first + i] - base) >>> 2;
          extents[2 * i + 1] = (this.end(first + i) - base) >>> 2;
        }
        new Uint8Array(buffer, ptr + head, table.length).set(table);
        const raw = new Uint8Array(buffer, ptr + tail, outAt - tail);
        raw.fill(0, words * 4);
        raw.set(this.bytes(base, words * 4));
      },
      accept:({ rows, count }, data) => {
        const partial = data[9] + data[11], view = new DataView(rows);
        if (partial) this.complete = false;
        for (let i = 0; i < count; ++i) visit(view, i * RECORD[op], first, base);
        return partial;
      },
    };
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
      if (rows.length > MAX_SUMMARIES) { this.complete = false; if (round) this.gaps.rows += rows.length - MAX_SUMMARIES; }
      this.summaries = rows.slice(0, MAX_SUMMARIES);
    }
    return true;
  }

  async binds() {
    const encoder = new TextEncoder(), literals = new Map(), rows = [];
    for (const s of this.strings || []) {
      const addr = big(s?.addr);
      if (addr != null && !s.oneOf && typeof s.text === 'string' && s.text.length >= 2 && s.text.length <= MAX_KEY) literals.set(addr, s.text);
    }
    const done = await this.pass(1, [], (view, at, first) => {
      const length = view.getUint32(at + 28, true), raw = new Uint8Array(view.buffer, at + 40, 24);
      const text = length ? raw.slice(0, length) : encoder.encode(literals.get(view.getBigUint64(at + 32, true)) ?? '');
      if (!text.length || text.length > MAX_KEY) return;
      if (rows.length >= MAX_BINDS) { this.dropRow(); return; }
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
      return { out, bound:rows.filter((_, i) => kept[i]).map(row => row.function), dropped:kept.filter(v => v === 0xffffffff).length };
    });
    if (!picked) return null;
    if (picked.dropped) { this.complete = false; this.gaps.rows += picked.dropped; }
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
 *   at:number, width:number|null, parts:ReadonlyArray<{site:bigint, at:number, width:number|null}>, writers:number, writes:boolean, updates:boolean, serializer:boolean, named:number}>,
 *   place:{base:bigint, offset:number, size:number, indirect:boolean}}>, complete:boolean, gaps?:ScanGaps}|null>}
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
  if (!items.length) return { items:[], ...scan.coverage() };
  const uses = [];
  let owner = -1, listed = new Map();
  const done = await scan.pass(2, cells, (view, at, first, base) => {
    const fn = first + view.getUint32(at, true), cell = view.getUint32(at + 8, true), flags = view.getUint32(at + 12, true);
    const row = { site:base + view.getUint32(at + 4, true) * 4, at:view.getUint32(at + 16, true), width:view.getUint32(at + 20, true) };
    if (fn !== owner) { owner = fn; listed = new Map(); }
    // Another write by a listed function: no access of its own, so it is not weighed.
    if (flags & PART) { listed.get(cell)?.parts.push(row); return; }
    if (uses.length >= MAX_BINDS) { scan.dropRow(); return; }
    const use = { ...row, function:fn, cell, parts:[], flags:flags | (serializers.has(fn) ? 32 : 0) };
    listed.set(cell, use);
    uses.push(use);
  });
  if (!done || !scan.weigh(uses, cells.length)) return null;
  const byCell = cells.map(() => /** @type {any[]} */ ([]));
  for (const use of uses) if (use.points > 0) byCell[use.cell].push(Object.freeze({
    addr:scan.address(scan.starts[use.function]), site:scan.address(use.site), points:use.points,
    writes:!!(use.flags & 2), updates:!!(use.flags & 16), serializer:!!(use.flags & 32), named:use.named, writers:use.writers,
    at:use.at, width:use.width || null,
    parts:Object.freeze(use.parts.map(part => Object.freeze({ site:scan.address(part.site), at:part.at, width:part.width || null }))),
  }));
  return { items:items.map(({ key, cell }) => ({ key, uses:byCell[cell], place:Object.freeze({
    base:cells[cell].base, offset:cells[cell].off, size:cells[cell].span, indirect:cells[cell].kind === POINTEE }) })).filter(item => item.uses.length), ...scan.coverage() };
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
  return done ? { rows, ...scan.coverage() } : null;
}
