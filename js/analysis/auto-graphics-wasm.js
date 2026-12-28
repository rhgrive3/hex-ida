// @ts-check
// PR #10225. The native limit applies to one scratch lease, not the whole
// index. A full symbol page used to discard every following string. See
// tests/analysis/auto-depth-state-wasm.test.mjs for the 131072-symbol case.
import { getHexEngineExports } from '../core/hex-engine-wasm.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { runSteps } from '../core/steps.js';

const encoder = new TextEncoder();
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE = 8192;
const align = n => (n + 3) & ~3;

function* symbolRows(symbols) {
  if (!symbols) return;
  if (symbols.addrs && Array.isArray(symbols.names)) {
    const count = Math.min(symbols.addrs.length, symbols.names.length);
    for (let i = 0; i < count; ++i) yield { name:symbols.names[i], addr:symbols.addrs[i] };
  } else if (typeof symbols.all === 'function') yield* symbols.all() || [];
  else if (Array.isArray(symbols)) yield* symbols;
  else if (symbols instanceof Map) {
    for (const [addr, name] of symbols) yield { addr, name };
  } else if (Array.isArray(symbols.entries)) yield* symbols.entries;
  else if (typeof symbols.functions === 'function') yield* symbols.functions() || [];
}

function* rows(symbols, strings) {
  for (const row of symbolRows(symbols)) {
    const name = typeof row === 'string' ? row : row?.name ?? row?.demangled;
    if (typeof name === 'string' && name) yield { name, source:'symbol', addr:row?.addr ?? null };
  }
  for (const row of strings || []) {
    const name = typeof row === 'string' ? row : row?.text;
    if (typeof name === 'string' && name) yield { name, source:'string', addr:row?.addr ?? null, row };
  }
}

function* pages(symbols, strings, maxItems) {
  let items = [], used = 0, count = 0;
  for (const item of rows(symbols, strings)) {
    if (count++ >= maxItems) break;
    if (item.name.length > MAX_BYTES - 16) autoWasmRequired('auto_graphics', 'name_too_long');
    item.bytes = encoder.encode(item.name);
    if (align(item.bytes.length) + 16 > MAX_BYTES) autoWasmRequired('auto_graphics', 'name_too_long');
    if (items.length === PAGE || align(used + item.bytes.length) + (items.length + 1) * 16 > MAX_BYTES) {
      yield { items, size:align(used) };
      items = [];
      used = 0;
    }
    items.push(item);
    used += item.bytes.length;
  }
  if (items.length) yield { items, size:align(used) };
}

function lookup(item, symbols, program, spanOf) {
  const empty = { callers:[], complete:false };
  if (item.addr == null || !program) return empty;
  try {
    let found;
    if (item.source === 'string') {
      // A data reference is not a call to the string's address (#5698).
      const span = spanOf?.(item.row);
      if (!span || typeof program.functionsReferencing !== 'function') return empty;
      found = program.functionsReferencing(item.addr, BigInt(Math.min(span, 256)), 8);
    } else {
      if (typeof program.callersOf !== 'function') return empty;
      found = program.callersOf(item.addr);
    }
    const callers = (found || []).slice(0, 8).map(c => {
      const addr = typeof c === 'object' ? c?.addr : c;
      const name = addr != null && typeof symbols?.nameAt === 'function' ? symbols.nameAt(addr) : null;
      return c?.site == null ? {addr, name} : {addr, name, site:c.site};
    });
    return { callers, complete:found != null && found.complete !== false && found.length <= 8 };
  } catch (error) {
    if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
    return empty;
  }
}

function classify(spec, { items, size }) {
  const n = items.length, out = size + n * 8, bytes = out + n * 8;
  return requireAutoBatch(spec.domain, spec.operation, bytes, (run, buffer, ptr) => {
    const data = new Uint8Array(buffer, ptr, size);
    const table = new Uint32Array(buffer, ptr + size, n * 2);
    let offset = 0;
    for (let i = 0; i < n; ++i) {
      const row = items[i].bytes;
      data.set(row, offset);
      table[i * 2] = offset;
      table[i * 2 + 1] = row.length;
      offset += row.length;
    }
    if (run(ptr, bytes, size, out, n) !== 0) return null;
    return new Uint32Array(buffer, ptr + out, n * 2).slice();
  });
}

const counts = values => Object.fromEntries(values.slice(1).map(v => [v, 0]));

export function* graphicsSteps(specs, symbols, program, strings, options = {}) {
  const maxItems = Number.isSafeInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : Infinity;
  const limit = Number.isSafeInteger(options.maxMatches) && options.maxMatches > 0 ? options.maxMatches : 64;
  const groups = specs.map(spec => ({
    spec, seen:new Set(), result:{total:0, [spec.countKey]:counts(spec.names), byKind:counts(spec.kinds), matches:[]},
  }));
  for (const page of pages(symbols, strings, maxItems)) {
    for (const {spec, seen, result} of groups) {
      if (result.total === limit) continue;
      const pairs = classify(spec, page);
      for (let i = 0; i < page.items.length && result.total < limit; ++i) {
        const family = spec.names[pairs[2*i]], kind = spec.kinds[pairs[2*i+1]];
        if (!family || !kind) continue;
        const item = page.items[i];
        const {name, source, addr} = item;
        const key = JSON.stringify([source, family, kind, name, addr?.toString()]);
        if (seen.has(key)) continue;
        seen.add(key);
        const {callers, complete} = lookup(item, symbols, program, options.spanOf);
        result[spec.countKey][family]++;
        result.byKind[kind]++;
        result.matches.push({[spec.label]:family, kind, name, source, addr, callers, xrefsComplete:complete});
        result.total++;
      }
      yield;
    }
    if (groups.every(g => g.result.total === limit)) break;
  }
  return groups.map(group => group.result);
}

export function graphicsClassifier(domain, names, kinds, label = 'engine') {
  const operation = 'hex_' + domain;
  const spec = {domain, operation, names, kinds, label, countKey:label === 'api' ? 'byApi' : 'byEngine'};
  function has() {
    if (getEngineMode() === 'js') return false;
    const ex = getHexEngineExports();
    if (!ex) return false;
    return typeof ex[operation] === 'function';
  }
  function scan(symbols, program = null, strings = [], options = {}) {
    return runSteps(graphicsSteps([spec], symbols, program, strings, options))[0];
  }
  return {spec, has, scan};
}
