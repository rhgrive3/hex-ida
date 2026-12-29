// @ts-check
// PR #10225. The native limit applies to one scratch lease, not the whole
// index. A full symbol page used to discard every following string. See
// tests/analysis/auto-depth-state-wasm.test.mjs for the 131072-symbol case.
import { getHexEngineExports } from '../core/hex-engine-wasm.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { runSteps } from '../core/steps.js';
import { prioritizeFindings, scanSummaryText, summaryAddress } from './auto-summary-wasm.js';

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

function lookup(item, symbols, program, span) {
  const empty = { callers:[], complete:false };
  if (item.addr == null || !program) return empty;
  try {
    let found;
    if (item.source === 'string') {
      // A data reference is not a call to the string's address (#5698).
      const address = summaryAddress(item.addr);
      if (address == null || !span || typeof program.functionsReferencing !== 'function') return empty;
      found = program.functionsReferencing(address, BigInt(span), 8);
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
  const groups = specs.map(spec => ({spec, kept:new Map(), limited:false}));
  for (const page of pages(symbols, strings, maxItems)) {
    for (const group of groups) {
      const {spec} = group;
      const pairs = classify(spec, page);
      const pending = new Map();
      // PR #10225: discovery order is not rank. A referenced string can
      // follow 64 unused imports, even on another page. Let the native
      // summary order both the current batch and the bounded prior winners.
      function flush() {
        if (!pending.size) return;
        const rows = Array.from(pending.values());
        const spans = new Uint32Array(rows.length);
        if (rows.some(r => r.item.source === 'string')) {
          scanSummaryText(rows.map(r => r.item.row), 3, (i, out, pos) => { spans[i] = out[pos + 5]; });
        }
        let i = 0;
        for (const [key, {item, family, kind}] of pending) {
          const {name, source, addr} = item;
          const {callers, complete} = lookup(item, symbols, program, spans[i++]);
          const hit = {[spec.label]:family, kind, name, source, addr, callers, xrefsComplete:complete};
          group.kept.set(key, {key, hit, actionable:callers.length > 0, level:'normal'});
        }
        pending.clear();
        const ranked = prioritizeFindings(Array.from(group.kept.values()));
        // REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): 70 uses of
        // glDepthMask read as "64 found". Record that the limit dropped some.
        if (ranked.length > limit) group.limited = true;
        group.kept = new Map(ranked.slice(0, limit).map(row => [row.key, row]));
      }
      for (let i = 0; i < page.items.length; ++i) {
        const family = spec.names[pairs[2*i]], kind = spec.kinds[pairs[2*i+1]];
        if (!family || !kind) continue;
        const item = page.items[i];
        const key = JSON.stringify([item.source, family, kind, item.name, item.addr?.toString()]);
        if (group.kept.has(key) || pending.has(key)) continue;
        pending.set(key, {item, family, kind});
        if (pending.size === 256) {
          flush();
          yield;
        }
      }
      flush();
      yield;
    }
  }
  return groups.map(({spec, kept, limited}) => {
    const matches = Array.from(kept.values(), row => row.hit);
    const byFamily = counts(spec.names), byKind = counts(spec.kinds);
    for (const match of matches) {
      byFamily[match[spec.label]]++;
      byKind[match.kind]++;
    }
    return {total:matches.length, [spec.countKey]:byFamily, byKind, matches, ...(limited && {limited})};
  });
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
