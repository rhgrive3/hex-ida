// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

/** Binary transport of evidence-strings.js. The engine decides (`hex_evidence_strings`). A packet has at most 8 MB. */

const NONE = 0xffffffff, ROW = 40, ITEM = 80, CELL = 16, USE = 64;
const CELLS = 8192;           // strings of tables in one packet; one table has at most 256
const REFS = 131072;          // references in one packet
const ROWS = 65536;           // rows in one packet
const USES = 16384;           // uses of pools in one packet
const WORDS = 4 << 20;        // bytes of texts in one packet; one row has at most 512 KB

/**
 * Where the program's references hit the rows.
 * @param {{ address:bigint, length:number }[]} rows ascending
 * @param {BigUint64Array} targets
 * @param {Uint8Array} kinds
 * @param {BigUint64Array} sites
 */
export function placeReferencesWasm(rows, targets, kinds, sites) {
  /** @type {ReturnType<typeof placePacket>} */
  let out = [];
  for (let from = 0; from < rows.length; from += ROWS) out = out.concat(placePacket(rows.slice(from, from + ROWS), targets, kinds, sites));
  return out;
}

function placePacket(rows, targets, kinds, sites) {
  const table = new Uint8Array(rows.length * ROW), view = new DataView(table.buffer);
  rows.forEach((row, i) => {
    view.setBigUint64(i * ROW, row.address, true);
    [row.length, NONE, NONE, NONE, 0, NONE].forEach((value, k) => view.setUint32(i * ROW + 16 + k * 4, value, true));
  });
  for (let from = 0; from < targets.length; from += REFS) {
    const some = targets.subarray(from, from + REFS), m = some.length;
    const size = table.length + m * 17;
    requireAutoBatch('evidence_strings', 'hex_evidence_strings', size, (run, buffer, ptr) => {
      const bytes = new Uint8Array(buffer, ptr, size);
      bytes.set(table);
      new BigUint64Array(buffer, ptr + table.length, m).set(some);
      new BigUint64Array(buffer, ptr + table.length + m * 8, m).set(sites.subarray(from, from + m));
      bytes.set(kinds.subarray(from, from + m), table.length + m * 16);
      if (run(ptr, size, 0, rows.length, m) !== rows.length) return null;
      table.set(bytes.subarray(0, table.length));
      return true;
    });
  }
  const offset = at => { const value = view.getUint32(at, true); return value === NONE ? -1 : value; };
  return rows.map((_, i) => ({ first:offset(i * ROW + 20), loaded:offset(i * ROW + 24), last:offset(i * ROW + 28),
    odd:view.getUint32(i * ROW + 32, true) !== 0, most:offset(i * ROW + 36), site:view.getBigUint64(i * ROW + 8, true) }));
}

const KINDS = /** @type {const} */ (['keep', 'drop', 'utf-8', 'utf-16le', 'utf-16be', 'table']);

/**
 * What the code uses at each referenced row.
 * @param {import('./evidence-strings.js').Place[]} places
 */
export function textsAtWasm(places) {
  /** @type {import('./evidence-strings.js').Decision[]} */
  const out = [];
  while (out.length < places.length) {
    const rest = places.slice(out.length), head = rest.length * ITEM + CELLS * CELL;
    const size = rest.reduce((sum, p) => sum + p.window.length, head);
    const done = requireAutoBatch('evidence_strings', 'hex_evidence_strings', size, (run, buffer, ptr) => {
      const view = new DataView(buffer, ptr, size), bytes = new Uint8Array(buffer, ptr, size);
      let used = 0;
      rest.forEach((p, i) => {
        const at = i * ITEM;
        view.setBigUint64(at, p.address, true);
        view.setBigUint64(at + 8, 0n, true);
        [p.length, ...[p.first, p.loaded, p.last].map(offset => offset < 0 ? NONE : offset), +p.odd, 0,
          used, p.window.length, p.unit, p.code, 0, 0, 0, 0, 0, 0].forEach((value, k) => view.setUint32(at + 16 + k * 4, value, true));
        bytes.set(p.window, head + used);
        used += p.window.length;
      });
      const count = run(ptr, size, 1, rest.length, CELLS);
      if (count <= 0 || count > rest.length) return null;
      const decisions = rest.slice(0, count).map((p, i) => {
        const at = i * ITEM, [kind, value, first, cells] = [56, 60, 64, 68].map(k => view.getUint32(at + k, true));
        const name = KINDS[kind];
        if (!name || value >= p.length) return null;
        if (name !== 'table') return { kind:name, start:value };
        if (first + cells > CELLS) return null;
        return { kind:name, start:value, cells:Array.from({ length:cells }, (_, k) => {
          const cell = rest.length * ITEM + (first + k) * CELL;
          return bytes.slice(cell + 1, cell + 1 + bytes[cell]);
        }) };
      });
      // null: an answer that cannot be right, which is an engine that cannot be used (AUTO_WASM_REQUIRED).
      return decisions.includes(null) ? null : decisions;
    });
    out.push(...done);
  }
  return out;
}

/**
 * Lengths of the strings that rows without end marks hold at each use, 0 where none is known.
 * @param {{ address:bigint, length:number }[]} rows ascending
 * @param {{ target:bigint, code:Uint32Array }[]} uses ascending
 * @returns {number[]}
 */
export function poolLengthsWasm(rows, uses) {
  /** @type {number[]} */
  const out = [];
  for (let row = 0, use = 0; row < rows.length;) {
    // A pool and all its uses are decided in one packet.
    const from = row, first = use;
    do {
      const end = rows[row].address + BigInt(rows[row].length);
      while (use < uses.length && uses[use].target < end) use += 1;
      row += 1;
    } while (row < rows.length && use - first < USES);
    if (use > first) out.push(...poolPacket(rows.slice(from, row), uses.slice(first, use)));
  }
  return out;
}

function poolPacket(rows, uses) {
  const head = rows.length * ROW, size = head + uses.length * USE;
  return requireAutoBatch('evidence_strings', 'hex_evidence_strings', size, (run, buffer, ptr) => {
    const view = new DataView(buffer, ptr, size);
    rows.forEach((row, i) => { view.setBigUint64(i * ROW, row.address, true); view.setUint32(i * ROW + 16, row.length, true); });
    uses.forEach((use, i) => {
      view.setBigUint64(head + i * USE, use.target, true);
      use.code.forEach((word, k) => view.setUint32(head + i * USE + 16 + k * 4, word, true));
    });
    if (run(ptr, size, 2, rows.length, uses.length) !== rows.length) return null;
    return uses.map((_, i) => view.getUint32(head + i * USE + 8, true));
  });
}

/**
 * Which of these bytes are a text of at least two characters.
 * @param {Uint8Array[]} texts
 * @returns {boolean[]}
 */
export function wordsWasm(texts) {
  /** @type {boolean[]} */
  const out = [];
  while (out.length < texts.length) {
    const from = out.length;
    let to = from, bytes = 0;
    while (to < texts.length && to - from < ROWS && (to === from || bytes + texts[to].length <= WORDS)) bytes += texts[to++].length;
    const some = texts.slice(from, to), head = (some.length * 4 + 7) & ~7, size = head + bytes;
    out.push(...requireAutoBatch('evidence_strings', 'hex_evidence_strings', size, (run, buffer, ptr) => {
      const lengths = new Uint32Array(buffer, ptr, some.length), data = new Uint8Array(buffer, ptr, size);
      let at = head;
      some.forEach((text, i) => { lengths[i] = text.length; data.set(text, at); at += text.length; });
      return run(ptr, size, 3, some.length, bytes) === some.length ? Array.from(lengths, Boolean) : null;
    }));
  }
  return out;
}
