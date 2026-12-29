// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { SHAPE } from '../shapes.js';

// Host side of auto_operation.cpp: which bodies to read, in which order. The
// engine decides what they show. All rows stay hints for the ranking.
const mode = Object.freeze({ virtualUpdate:0, anchor:1, checks:2, compare:3, increases:4 });
const CHECK_ROWS = 16, COMPARE_WORK = 10776; // StackBytes and two Footprints
function run(size, command, n, extra, fill, read) {
  const bytes = Math.ceil(size / 8) * 8;
  return requireAutoBatch('auto_operation', 'hex_auto_operation', bytes, (call, buffer, ptr) => {
    fill(new Uint32Array(buffer, ptr, bytes / 4), new BigUint64Array(buffer, ptr, bytes / 8));
    const result = call(ptr, bytes, command, n, extra);
    return result === -1 ? null : read(result, new DataView(buffer, ptr, bytes));
  });
}

/**
 * Words of [start, end) as an owned copy, or null outside the code.
 * @param {{ bytes: Uint8Array, textVa: bigint }} code
 * @param {bigint} start
 * @param {bigint} end
 */
function wordsOf({ bytes, textVa }, start, end) {
  const from = start - textVa, size = end - start;
  if (from < 0n || size <= 0n || from % 4n || size % 4n || end - textVa > BigInt(bytes.length)) return null;
  const at = Number(from), view = new DataView(bytes.buffer, bytes.byteOffset + at, Number(size));
  return Uint32Array.from({ length:view.byteLength / 4 }, (_, i) => view.getUint32(i * 4, true));
}

// [offset, count] of each body, then the bodies.
function packBodies(bodies) {
  const out = new Uint32Array(bodies.reduce((n, words) => n + words.length, 2 * bodies.length));
  let at = 2 * bodies.length;
  for (const [i, words] of bodies.entries()) {
    out.set([at, words.length], 2 * i);
    out.set(words, at);
    at += words.length;
  }
  return out;
}

export function virtualUpdates(code, windows) {
  if (!windows.length) return [];
  const packed = packBodies(windows.map(({ start, end }) => wordsOf(code, start, end) ?? new Uint32Array()));
  return run(packed.byteLength, mode.virtualUpdate, windows.length, 0, data => data.set(packed),
    (n, view) => windows.map((_, i) => view.getUint32(i * 8 + 4, true) !== 0));
}

const INCREASE_ROWS = 88;
export const INCREASE_LIMIT = Object.freeze({ fields:8, sitesPerField:8 });
/**
 * A bounded supplement for a request about a growing value, only from events
 * that read, add and write one address. `limited` describes this sample. It
 * never makes the scan of names and texts incomplete.
 */
export function increaseLeads(shapes, program) {
  const rows = [];
  let capped = false;
  for (const shape of shapes.values()) {
    const dedicated = Array.isArray(shape.increaseSites);
    const sites = (dedicated ? shape.increaseSites : shape.sites || []).slice(0, INCREASE_LIMIT.sitesPerField)
      .filter(site => typeof site?.addr === 'bigint' &&
        (dedicated || (site.flags & (SHAPE.INCREASE | SHAPE.CROSS)) === SHAPE.INCREASE));
    if (shape.increases && sites.length) rows.push({ shape, sites });
    capped ||= !!shape.increases && [1, 2, 4, 8].includes(shape.size) && shape.increaseSitesCapped === true;
  }
  const candidates = new Map();
  if (rows.length) {
    const { order, eligible } = run(rows.length * INCREASE_ROWS, mode.increases, rows.length, 0, (data, wide) => {
      for (const [i, { shape, sites }] of rows.entries()) {
        for (let j = 0; j < 8; ++j) wide[i * 11 + j] = sites[j]?.addr ?? 0n;
        data.set([+!!shape.identityKnown, shape.size, shape.increases, sites.length, 0, i], i * 22 + 16);
      }
    }, (n, view) => ({ eligible:view.getUint32(0, true), order:Array.from({ length:n }, (_, i) => view.getUint32(4 + i * 4, true)) }));
    capped ||= eligible > INCREASE_LIMIT.fields;
    for (const i of order) for (const { addr:site } of rows[i].sites) {
      const addr = program.functionStartOf?.(site), { shape } = rows[i];
      if (typeof addr !== 'bigint' || addr > site || candidates.has(addr)) continue;
      const range = program.functionRange(addr);
      if (range?.start !== addr || (range.end != null && site >= range.end) ||
          !program.regions.some(r => addr >= BigInt(r.vmAddr) && site < BigInt(r.vmAddr) + BigInt(r.size))) continue;
      candidates.set(addr, { addr, site, offset:shape.offset, identityKnown:shape.identityKnown === true,
        rangeKnown:range.end != null, complete:shapes.complete === true });
    }
  }
  return { candidates:[...candidates.values()], limited:capped, limit:INCREASE_LIMIT };
}

// A one-word label in the code, not a sentence: `player_level`, not "Level up!".
const LABELS = encodeLexicon([[7, 0, /^[A-Za-z]\w{2,100}$/]]);

/**
 * Callers which test the state that a labelled setter writes, on the same
 * object and index. Reads at most 16,384 instructions and never crosses a
 * function start.
 */
export function conditionedStateChecks({ code, program, windows, candidates }) {
  const cache = new Map(), out = [], seen = new Set(), visited = new Set();
  let budget = 16384, pairs = 32;
  function body(start, limit) {
    if (cache.has(start)) return cache.get(start)?.length <= limit ? cache.get(start) : null;
    const [end] = windows([{ addr:start, range:program.functionRange(start) }]);
    if (!end || end - start > BigInt(limit) * 4n || end - start > BigInt(budget) * 4n) return null;
    const words = wordsOf(code, start, end);
    cache.set(start, words);
    budget -= words?.length ?? 0;
    return words;
  }
  const at = (start, index) => start + BigInt(index * 4);
  const seeds = candidates.slice(0, 12).map(seed => ({ seed,
    refs:(seed.reasons ?? []).filter(r => r.code === 'string-ref' && r.points >= 8 && typeof r.detail?.text === 'string') }));
  for (const { seed, refs } of seeds) {
    const labels = new Set(scanLexicon(LABELS, refs.map(r => r.detail.text), 18).map(hit => hit.index));
    const anchors = refs.filter((_, i) => labels.has(i)).slice(0, 3);
    const words = anchors.length ? body(seed.addr, 8192) : null;
    if (!words) continue;
    for (const { detail } of anchors) {
      if (typeof detail.addr !== 'bigint' || typeof detail.site !== 'bigint') continue;
      const index = Number(detail.site - seed.addr) / 4;
      if (!Number.isInteger(index) || index < 0 || index >= words.length) continue;
      const setter = run(16 + words.byteLength, mode.anchor, words.length, index, (data, wide) => {
        wide.set([seed.addr, detail.addr]);
        data.set(words, 4);
      }, (hit, view) => hit !== 0 && { target:view.getInt32(0, true), tag:view.getBigUint64(8, true) });
      if (!setter) continue;
      const target = at(seed.addr, setter.target), writer = body(target, 64);
      if (!writer || compare([writer]) < 0) continue;
      for (const edge of program.callersOf(target, { include:['direct'], limit:32 })) {
        if (edge.kind !== 'direct' || edge.addr === seed.addr || seen.has(edge.addr)) continue;
        const caller = body(edge.addr, 2048), site = Number(edge.site - edge.addr) / 4;
        if (!caller || !Number.isInteger(site) || site < 0 || site >= caller.length ||
            caller[site] >>> 26 !== 0x25 || at(edge.addr, site + (caller[site] << 6 >> 6)) !== target) continue;
        const identity = `${edge.addr}:${site}:${setter.tag}`;
        if (visited.has(identity)) continue;
        visited.add(identity);
        if (pairs-- <= 0) return out;
        const checks = stateChecks(caller, site, setter.tag)
          .map(check => ({ ...check, words:body(at(edge.addr, check.target), 64) })).filter(check => check.words);
        const hit = checks.length ? compare([writer, ...checks.map(check => check.words)]) : 0;
        if (hit <= 0) continue;
        seen.add(edge.addr);
        out.push({ addr:edge.addr, site:at(edge.addr, checks[hit - 1].branch), anchor:seed.addr, purposeVerified:false, complete:false });
        if (out.length >= 3) return out;
      }
    }
  }
  return out;
}

function stateChecks(words, setter, tag) {
  const n = words.length;
  return run(8 + CHECK_ROWS * 8 + 4 * n + n + 16 + 4 * (3 * n + 1), mode.checks, n, setter, (data, wide) => {
    wide[0] = tag;
    data.set(words, 2 + CHECK_ROWS * 2);
  }, (count, view) => Array.from({ length:count }, (_, i) => ({ target:view.getInt32(8 + i * 8, true), branch:view.getUint32(12 + i * 8, true) })));
}

// The setter first. -2: it writes no indexed state. 0: no accessor reads it.
function compare(bodies) {
  const packed = packBodies(bodies);
  return run(packed.byteLength + COMPARE_WORK, mode.compare, bodies.length, 0, data => data.set(packed), hit => hit);
}
