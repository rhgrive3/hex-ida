// @ts-check
import { countUtf8Bytes } from '../core/utf8.js';
import { placeReferencesWasm, poolLengthsWasm, textsAtWasm, wordsWasm } from './evidence-strings-wasm.js';

/*
 * The texts that the program uses, for ranking and evidence.
 *
 * REG-EVIDENCE-STRINGS (tests/evidence-strings.test.mjs). Sections without a
 * string type (__TEXT,__const, .rodata) hold numbers and tables next to text,
 * and the string index can cut them at unprintable bytes only. A question then
 * cited rows that the code never uses:
 *   "?通信エラー"     the last byte of a float stands before the text
 *   "maxCountdelay"  two cells of a table of short Swift strings
 *   "䀀È䈀䀀È䈀"       a table of numbers that reads as UTF-16
 *   "333?35Waza…"    code that loads the float 0.7, before an unrelated name
 *   "appNamedomain"  two Rust strings, which have lengths and no end marks
 * Expected: "通信エラー"; "maxCount", "delay"; nothing; the name at its own
 * start, where that code does not point; "appName", "domain". The index keeps
 * its rows, because the bytes are there. Evidence starts where the code points.
 *
 * The engine decides (cpp/src/analysis/evidence_strings.cpp). The functions
 * here hold the same rules for the explicit JavaScript mode.
 */

/** @typedef {{ address:bigint, length:number, first:number, loaded:number, last:number, odd:boolean, unit:number, code:number, window:Uint8Array }} Place */
/** @typedef {{ kind:'keep'|'drop'|'utf-8'|'utf-16le'|'utf-16be', start:number } | { kind:'table', start:number, cells:Uint8Array[] }} Decision */

const MAX_CELLS = 256;
const TABLE = MAX_CELLS * 16;                          // both halves of the largest table
const READ = 1 << 20;                                  // limit of one readAt
const CODE = 48;                                       // the instructions around the use of an address
const JOIN = 16384;                                    // gap that is cheaper to read than to skip
const PACKET = 4 << 20;                                // bytes for one call of the engine
const ITEM = 80;                                       // of these for each row
const USES = 65536;                                    // uses of one row
// The linker cuts these sections at each NUL: every row is a string there.
const LITERALS = /^__(?:cstring|objc_methname|objc_classname|objc_methtype|swift5_reflstr|oslogstring|ustring)$/;
const ESCAPES = { '\t':'\\t', '\r':'\\r', '\n':'\\n' };

const u64 = value => (typeof value === 'bigint' && value >= 0n && value <= 0xffffffffffffffffn
  ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null);

/** Characters of printable UTF-8, 0 if the bytes are something else. */
function characters(bytes) {
  if (bytes.some(c => c === 0x7f || (c < 0x20 && c !== 9 && c !== 10 && c !== 13))) return 0;
  try { return [...new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes)].length; } catch { return 0; } // not UTF-8
}

/** How many of the ascending rows start before the address, or at it. */
function startsUpTo(rows, address) {
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].address <= address) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Index of the row that holds the address, -1 if none does. */
function rowOf(rows, address) {
  const lo = startsUpTo(rows, address);
  return lo && address - rows[lo - 1].address < BigInt(rows[lo - 1].length) ? lo - 1 : -1;
}

/**
 * @param {{ address:bigint, length:number }[]} rows ascending
 * @param {BigUint64Array} targets
 * @param {Uint8Array} kinds 0: address taken
 * @param {BigUint64Array} sites
 */
export function placeReferences(rows, targets, kinds, sites) {
  const out = rows.map(() => ({ first:-1, loaded:-1, last:-1, odd:false, most:-1, site:0n }));
  for (let i = 0; i < targets.length; ++i) {
    const row = rowOf(rows, targets[i]);
    if (row < 0) continue;
    const offset = Number(targets[i] - rows[row].address), hit = out[row];
    if (!kinds[i]) {
      if (hit.first < 0 || offset < hit.first) hit.first = offset;
      if (offset > hit.most) hit.most = offset;
      if (offset % 2) hit.odd = true;
      continue;
    }
    if (hit.loaded < 0 || offset < hit.loaded) { hit.loaded = offset; hit.site = sites[i]; }
    if (offset > hit.last) hit.last = offset;
  }
  return out;
}

/** One Swift string of at most 15 bytes, or null. */
function smallString(window, low, high) {
  const top = window[high + 7] >> 4, length = window[high + 7] & 15;
  if (top !== 0xe && top !== 0xa) return null;
  const bytes = new Uint8Array(15);
  bytes.set(window.subarray(low, low + 8));
  bytes.set(window.subarray(high, high + 7), 8);
  if (bytes.some((c, i) => (i < length) !== (c !== 0))) return null;
  const text = bytes.slice(0, length);
  if ((length && !characters(text)) || text.every(c => c < 0x80) !== (top === 0xe)) return null;
  return text;
}

/** All first words, then all second words. */
function swiftTable(window, start) {
  for (let n = 2; n <= MAX_CELLS; ++n) {
    const cells = [];
    if (start + n * 16 > window.length) return null;
    for (let i = 0; i < n; ++i) {
      const text = smallString(window, start + i * 8, start + (n + i) * 8);
      if (!text) break;
      cells.push(text);
    }
    if (cells.length === n && cells.filter(c => c.length).length >= 2) return cells;
  }
  return null;
}

/** The length passed with the address that `code[4]` completes, 0 if there is none. */
function passedLength(code) {
  const address = word => (word & 0xffc00000) >>> 0 === 0x91000000 || (word & 0x1f000000) === 0x10000000; // ADD (immediate), ADR, ADRP
  if (!address(code[4])) return 0;
  const next = (code[4] & 31) + 1;
  const stop = word => (word & 0x7c000000) === 0x14000000 || (word & 0xfe000000) >>> 0 === 0xd6000000
    || (address(word) && (word & 31) === next);
  const length = word => ((word & 0x7fe0001f) === (0x52800000 | next) ? (word >>> 5) & 0xffff : 0);
  for (let i = 5; i < 12 && !stop(code[i]); ++i) if (length(code[i])) return length(code[i]);
  for (let i = 3; i >= 0 && !stop(code[i]); --i) if (length(code[i])) return length(code[i]);
  return 0;
}

/**
 * The strings of rows without end marks. See `pools` in evidence_strings.cpp.
 * @param {{ address:bigint, length:number }[]} rows ascending
 * @param {{ target:bigint, code:Uint32Array }[]} uses ascending
 * @returns {number[]} a length for each use, 0 outside a pool and where none is passed
 */
export function poolLengths(rows, uses) {
  const out = uses.map(() => 0);
  let next = 0;
  for (const { address, length } of rows) {
    const end = address + BigInt(length), own = [];
    while (next < uses.length && uses[next].target < end) own.push(next++);
    const starts = new Set(own.map(i => uses[i].target)), links = new Set();
    let inner = false;
    for (const i of own) {
      const { target, code } = uses[i], passed = passedLength(code), stop = target + BigInt(passed);
      if (!passed || stop > end) continue;
      out[i] = passed;
      if (!starts.has(stop) && stop !== end) continue;
      links.add(target);
      inner ||= starts.has(stop);
    }
    if (!inner || links.size < 2) for (const i of own) out[i] = 0;
    // One address with several lengths: all of its users have the shortest text.
    const least = new Map();
    for (const i of own) if (out[i]) least.set(uses[i].target, Math.min(out[i], least.get(uses[i].target) ?? out[i]));
    for (const i of own) if (out[i]) out[i] = least.get(uses[i].target);
  }
  return out;
}

/** Bytes read by an ARM64 load of one number, 0 for the loads that copy text (X, Q and pairs). */
function numberSize(code) {
  const vector = (code >>> 26) & 1, size = code >>> 30, form = (code >>> 27) & 7;
  if (form === 7) return vector ? ((code >>> 23) & 1 ? 0 : 1 << size) : size < 3 ? 1 << size : 0;
  if (form === 3) return size === 0 ? 4 : vector && size === 1 ? 8 : !vector && size === 2 ? 4 : 0; // LDR (literal)
  return 0;
}

/** @param {Place} place @returns {Decision} */
function textAt({ address, length, first, loaded, last, odd, unit, code, window }) {
  const bytes = window.subarray(0, length);
  let start = first >= 0 ? first : loaded;
  if (start < 0) return { kind:'keep', start:0 };
  if (!characters(bytes)) {
    if (odd || start % 2) return { kind:'drop', start:0 };
    if (!start) return { kind:'keep', start:0 };
    if (length - start < 4) return { kind:'drop', start:0 };
    const little = i => bytes[i] | bytes[i + 1] << 8, big = i => bytes[i + 1] | bytes[i] << 8;
    if (unit !== little(0) && unit !== big(0)) return { kind:'keep', start:0 };
    const isBig = unit !== little(0);
    return ((isBig ? big : little)(start) & 0xfc00) === 0xdc00 ? { kind:'drop', start } : { kind:isBig ? 'utf-16be' : 'utf-16le', start };
  }
  if (first < 0 && last === start) {
    const size = numberSize(code);
    if (size && size < length - start) start += size;
  }
  // A text of up to seven bytes fills no cell of the first array: it is whole.
  if (first >= 0 && (address + BigInt(start)) % 8n === 0n && length - start >= 8) {
    const cells = swiftTable(window, start);
    if (cells) return { kind:'table', start, cells };
  }
  if (!start) return { kind:'keep', start:0 };
  return { kind:characters(bytes.subarray(start)) >= 2 ? 'utf-8' : 'drop', start };
}

/** @param {Place[]} places */
export const textsAt = places => places.map(textAt);

/** Which of these bytes are a text of at least two characters. @param {Uint8Array[]} texts */
export const words = texts => texts.map(text => characters(text) >= 2);

const show = (encoding, bytes) => new TextDecoder(encoding, { ignoreBOM:true }).decode(bytes).replace(/[\t\r\n]/g, c => ESCAPES[c]);

// What a caller reads from the index besides its rows.
const STATE = ['complete', 'canContinue', 'truncated', 'truncationReason', 'scannedBytes', 'scannedRegions', 'totalRegions', 'cursor',
  'estimatedHeapBytes', 'epochReset', 'unscannedRegions', 'budgetProfile', 'queryCoverage', '__hexAutoWasm', '__hexEpoch'];

function copyState(from, to) {
  for (const key of STATE) {
    const property = Object.getOwnPropertyDescriptor(from, key);
    if (property) Object.defineProperty(to, key, property);
  }
}

// A row of the engine's text packets carries its length in 16 bits.
const ROW_UNITS = 65535;
/** @type {WeakMap<object, { count:number, value:readonly any[] }>} */
const fitting = new WeakMap();
/**
 * The rows that fit in one row of an engine packet, for the automatic analysis.
 *
 * REG-LONG-TEXT (tests/evidence-strings.test.mjs): a program linked from Rust
 * keeps its texts in one run without end marks, 84,082 characters in ripgrep.
 * That one row stopped the whole analysis with AUTO_WASM_REQUIRED
 * (auto_rank_text:invalid_result). The texts that the code uses are rows of
 * their own by now (REG-EVIDENCE-STRINGS); the rest of the run is not a label.
 * `leftOut` says how many rows are missing, for the report. The list is made
 * once: the state indices are kept by its identity.
 *
 * @template {readonly any[]} Rows
 * @param {Rows} rows
 * @returns {Rows & { leftOut?:number }}
 */
export function packetRows(rows) {
  if (!Array.isArray(rows)) return rows;
  const before = fitting.get(rows);
  if (before?.count === rows.length) return /** @type {any} */ (before.value);
  /** @type {any} */
  let value = rows.filter(row => !(typeof row?.text === 'string' && row.text.length > ROW_UNITS));
  if (value.length === rows.length) value = rows;
  else {
    copyState(rows, value);
    Object.defineProperty(value, 'leftOut', { value:rows.length - value.length });
  }
  fitting.set(rows, { count:rows.length, value });
  return value;
}

/** @type {WeakMap<object, { rows:readonly any[], count:number, value:readonly any[] }>} */
const known = new WeakMap();

/**
 * The bytes at each place, null where the file has less. One read serves neighbours.
 * @param {(address:bigint, length:number) => Promise<{ bytes?:Uint8Array }|null>} read
 * @param {() => void} check
 * @param {{ address:bigint, size:number }[]} places
 * @returns {Promise<(Uint8Array|null)[]>}
 */
async function bytesAt(read, check, places) {
  const out = places.map(() => /** @type {Uint8Array|null} */ (null));
  const order = places.map((_, i) => i).sort((a, b) => (places[a].address < places[b].address ? -1 : places[a].address > places[b].address ? 1 : 0));
  const get = async (address, size) => {
    const bytes = (await read(address, size))?.bytes;
    check();
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
  };
  for (let i = 0; i < order.length;) {
    const from = places[order[i]].address;
    let size = places[order[i]].size, end = i + 1;
    for (; end < order.length; ++end) {
      const next = places[order[end]], start = Number(next.address - from);
      if (start - size > JOIN || start + next.size > READ) break;
      size = Math.max(size, start + next.size);
    }
    const bytes = await get(from, size);
    for (; i < end; ++i) {
      const { address, size:want } = places[order[i]], start = Number(address - from);
      // A read stops at the end of a section. The next place can be behind it.
      out[order[i]] = start < bytes.length ? bytes.subarray(start, start + want) : await get(address, want);
    }
  }
  return out;
}

/** @type {WeakMap<object, { rows:readonly any[], count:number, automatic:boolean, value:Promise<any> }>} */
const running = new WeakMap();

/**
 * evidenceStrings() for callers that can come at the same time.
 *
 * REG-EVIDENCE-STRINGS-ONCE (tests/question-reuse.test.mjs): the overview and a
 * question asked during it both made this list. The next question got the other
 * copy, so the state indices keyed by it were built again (4.1 + 2.6 s on a game
 * with 156,220 strings). Callers at the same time share one list. If the first one
 * is cancelled or fails, the next one makes the list itself. The explicit
 * JavaScript mode never makes it for an automatic caller.
 * @type {typeof evidenceStrings}
 */
export async function sharedEvidenceStrings(input) {
  const { rows, program, automatic = false, check = () => {} } = input;
  if (!program || !Array.isArray(rows)) return evidenceStrings(input);
  for (let other; (other = running.get(program))?.rows === rows && other.count === rows.length && (other.automatic || !automatic);) {
    await other.value.catch(() => {});
    check();
    if (running.get(program) === other) running.delete(program);
  }
  const value = evidenceStrings(input), entry = { rows, count:rows.length, automatic, value };
  running.set(program, entry);
  try {
    return await value;
  } finally {
    if (running.get(program) === entry) running.delete(program);
  }
}

/** Whether the bytes of a row can be UTF-8. The engine decides that they are. */
function narrow({ row, length }) {
  return countUtf8Bytes(row.text.replace(/\\[trn]/g, ' ')) === length || countUtf8Bytes(row.text) === length;
}

/**
 * The rows of the index, with the text that the program uses at each referenced
 * place. Rows of string sections, and rows without a reference, stay as they are.
 *
 * @template {readonly any[]} Rows
 * @param {{ rows:Rows, program:any, read:((address:bigint, length:number) => Promise<{ bytes?:Uint8Array }|null>)|null,
 *   automatic?:boolean, arm64?:boolean, check?:() => void }} input
 * @returns {Promise<Rows>}
 */
export async function evidenceStrings({ rows, program, read, automatic = false, arm64 = automatic, check = () => {} }) {
  const targets = program?.refTo, kinds = program?.refKind, sites = program?.refFrom;
  if (!Array.isArray(rows) || !rows.length || !read || !(targets instanceof BigUint64Array) || !(kinds instanceof Uint8Array)
    || !(sites instanceof BigUint64Array) || !targets.length || kinds.length < targets.length || sites.length < targets.length) return rows;
  // REG-EVIDENCE-STRINGS-READ (tests/evidence-strings.test.mjs): the lists that a
  // question needs are complete before this step. One read that fails here must not
  // take the whole answer away: the rows it was for stay as the index has them. The
  // list is not kept then, so that the next question reads again.
  let missed = false;
  const readOrNone = async (address, length) => {
    try { return await read(address, length); } catch (error) {
      check();
      if (error?.stale || error?.name === 'AbortError') throw error;
      missed = true;
      return null;
    }
  };
  const before = known.get(program);
  if (before?.rows === rows && before.count === rows.length) return /** @type {any} */ (before.value);

  const loose = [], count = rows.length;
  rows.forEach((row, index) => {
    const region = row?.region, address = u64(row?.addr), length = row?.byteLength;
    if (!region || region.cstrings || LITERALS.test(region.section || '') || address == null
      || typeof row.text !== 'string' || !row.text || !Number.isSafeInteger(length) || length < 2 || length > READ / 2) return;
    loose.push({ index, address, length, row });
  });
  loose.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  if (!loose.length) return rows;
  const hits = (automatic ? placeReferencesWasm : placeReferences)(loose, targets, kinds, sites);
  const used = loose.map((entry, i) => ({ ...entry, ...hits[i], unit:entry.row.text.charCodeAt(0), code:0 }))
    .filter(entry => entry.first >= 0 || entry.loaded >= 0);
  const out = new Map(), tables = new Map();
  /** @type {(entry:any, start:number, bytes:Uint8Array, encoding?:string) => object} */
  const part = ({ row, address }, start, bytes, encoding = 'utf-8') =>
    ({ ...row, addr:address + BigInt(start), byteLength:bytes.length, text:show(encoding, bytes) });

  // The instructions tell a number from a text where the code only loads, and
  // the length of a text without an end mark.
  if (arm64) {
    const loads = used.filter(entry => entry.first < 0 && entry.last === entry.loaded && narrow(entry));
    (await bytesAt(readOrNone, check, loads.map(entry => ({ address:entry.site, size:4 })))).forEach((bytes, i) => {
      if (bytes?.length === 4) loads[i].code = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    });
    const runs = used.filter(entry => entry.most > entry.first && entry.first >= 0 && narrow(entry));
    let uses = [];
    if (runs.length) for (let i = 0; i < targets.length; ++i) {
      const run = kinds[i] ? null : runs[rowOf(runs, targets[i])];
      if (run) uses.push({ run, target:targets[i], address:sites[i] >= 16n ? sites[i] - 16n : 0n, size:CODE });
    }
    // More uses than one call of the engine takes: the row stays whole.
    const total = new Map();
    for (const { run } of uses) total.set(run, (total.get(run) ?? 0) + 1);
    uses = uses.filter(({ run }) => total.get(run) <= USES);
    uses.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
    const code = await bytesAt(readOrNone, check, uses);
    const calls = uses.map((use, i) => {
      const bytes = new Uint8Array(CODE);
      bytes.set(code[i] ?? []);
      return { target:use.target, code:new Uint32Array(bytes.buffer) };
    });
    const lengths = (automatic ? poolLengthsWasm : poolLengths)(runs, calls);
    const pools = new Map();                             // run: its texts as start, length
    uses.forEach(({ run, target }, i) => {
      if (!lengths[i]) return;
      if (!pools.has(run)) pools.set(run, new Map());
      const start = Number(target - run.address);
      pools.get(run).set(start + ':' + lengths[i], [start, lengths[i]]);
    });
    const texts = await bytesAt(readOrNone, check, [...pools.keys()].map(run => ({ address:run.address, size:run.length })));
    const own = [...pools].flatMap(([run, parts], k) => {
      const bytes = texts[k];
      if (bytes?.length !== run.length) return [];
      out.set(run.index, []);
      return [...parts.values()].map(([start, size]) => ({ run, start, bytes:bytes.subarray(start, start + size) }));
    });
    const good = (automatic ? wordsWasm : words)(own.map(text => text.bytes));
    own.forEach(({ run, start, bytes }, i) => { if (good[i]) out.get(run.index).push(part(run, start, bytes)); });
  }

  const single = used.filter(entry => !out.has(entry.index));
  const windows = await bytesAt(readOrNone, check, single.map(({ address, length, first }) => {
    // Only an address on a cell can be a table.
    const table = first >= 0 && (address + BigInt(first)) % 8n === 0n;
    return { address, size:table ? Math.max(length, first + TABLE) : length };
  }));
  // Without its bytes a row stays as the index has it.
  const some = single.map((entry, i) => ({ ...entry, window:windows[i] ?? new Uint8Array(0) })).filter(entry => entry.length <= entry.window.length);
  for (let a = 0; a < some.length;) {
    let b = a, size = 0;
    while (b < some.length && (b === a || size + ITEM + some[b].window.length <= PACKET)) size += ITEM + some[b++].window.length;
    const packet = some.slice(a, b);
    a = b;
    (automatic ? textsAtWasm : textsAt)(packet).forEach((decision, k) => {
      const entry = packet[k], { index, row, address, length, window } = entry, { kind, start } = decision;
      if (kind === 'keep') return;
      if (decision.kind === 'table') tables.set(address + BigInt(start), { index, row, cells:decision.cells });
      out.set(index, kind === 'drop' || kind === 'table' ? [] : [part(entry, start, window.subarray(start, length), kind)]);
    });
  }
  // The code takes the address of the first cell and picks one by number, so
  // each string of a table belongs to that address and to no other (`oneOf`):
  // code that points at the second cell does not use the first, although that
  // text is longer than the eight bytes between them. The index has cut
  // the same bytes at the borders of the cells: those rows are parts of these.
  for (const [start, { index, row, cells }] of tables) {
    const end = start + BigInt(cells.length * 16);
    let i = startsUpTo(loose, start - 1n);
    for (; i < loose.length && loose[i].address < end; ++i) out.set(loose[i].index, []);
    const texts = new Map(cells.filter(c => c.length).map(c => [show('utf-8', c), c.length]));
    out.set(index, [...texts].map(([text, byteLength]) => ({ ...row, addr:start, byteLength, text, oneOf:texts.size })));
  }
  /** @type {any} */
  let value = rows;
  if (out.size) {
    value = [];
    rows.forEach((row, i) => { const own = out.get(i); if (own) value.push(...own); else value.push(row); });
    copyState(rows, value);
  }
  if (!missed) known.set(program, { rows, count, value });
  return value;
}
