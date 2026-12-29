// @ts-check
// PR #10225. The native limit applies to one scratch lease, not the whole
// index. A full symbol page used to discard every following string. See
// tests/analysis/auto-depth-state-wasm.test.mjs for the 131072-symbol case.
import { getHexEngineExports } from '../core/hex-engine-wasm.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { runSteps } from '../core/steps.js';
import { scanSummaryText, summaryAddress } from './auto-summary-wasm.js';

const encoder = new TextEncoder();
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE = 8192;
const align = n => (n + 3) & ~3;

function* symbolRows(symbols) {
  if (!symbols) return;
  if (symbols.addrs && Array.isArray(symbols.names)) {
    const count = Math.min(symbols.addrs.length, symbols.names.length);
    for (let i = 0; i < count; ++i) yield { name:symbols.names[i], addr:symbols.addrs[i], kind:symbols.kinds?.[i] };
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
    if (typeof name === 'string' && name) yield { name, source:'symbol', addr:row?.addr ?? null, symbolKind:row?.kind };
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

const CALLERS = 8;
const known = (callers, addr) => addr != null && callers.some(c => c.addr === addr);

function lookup(item, symbols, program, span) {
  const empty = { callers:[], complete:false };
  if (item.addr == null || !program) return empty;
  try {
    const found = [];
    if (item.source === 'string') {
      // A data reference is not a call to the string's address (#5698).
      const address = summaryAddress(item.addr);
      if (address == null || !span || typeof program.functionsReferencing !== 'function') return empty;
      found.push(program.functionsReferencing(address, BigInt(span), CALLERS));
    } else {
      if (typeof program.callersOf !== 'function') return empty;
      found.push(program.callersOf(item.addr));
      // REG-3D-ONE-API: code without a stub loads the API from its pointer slot.
      const address = summaryAddress(item.addr);
      if (item.symbolKind === SYMBOL_POINTER && address != null && typeof program.functionsReferencing === 'function') {
        found.push(program.functionsReferencing(address, 1n, CALLERS + 1));
      }
    }
    const callers = [];
    let complete = true;
    for (const [reads, rows] of found.entries()) {
      complete &&= rows != null && rows.complete !== false;
      for (const c of rows || []) {
        const addr = typeof c === 'object' ? c?.addr : c;
        const name = addr != null && typeof symbols?.nameAt === 'function' ? symbols.nameAt(addr) : null;
        // The stub of the same API reads the slot to jump there; it is no user.
        // An ELF .plt entry is in no function, so ask for the name at the read.
        const reader = addr == null ? symbols?.nearest?.(c?.site)?.name : name;
        if (reads && reader === item.name || known(callers, addr)) continue;
        callers.push({addr, name, ...(c?.site != null && {site:c.site}), ...(reads && {via:'pointer'})});
      }
    }
    return { callers:callers.slice(0, CALLERS), complete:complete && callers.length <= CALLERS };
  } catch (error) {
    if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
    return empty;
  }
}

/** One batch of texts: `width` input and `outWidth` output words per row. */
function batch(domain, operation, items, size, width, outWidth, mode, row = null) {
  const n = items.length, out = size + n * width * 4, bytes = out + n * outWidth * 4;
  return requireAutoBatch(domain, operation, bytes, (run, buffer, ptr) => {
    const data = new Uint8Array(buffer, ptr, size);
    const table = new Uint32Array(buffer, ptr + size, n * width);
    let offset = 0;
    for (let i = 0; i < n; ++i) {
      const text = items[i].bytes;
      data.set(text, offset);
      table[i * width] = offset;
      table[i * width + 1] = text.length;
      row?.(table, i * width, i);
      offset += text.length;
    }
    if (run(ptr, bytes, size, out, n, mode) !== 0) return null;
    return new Uint32Array(buffer, ptr + out, n * outWidth).slice();
  });
}
const sizeOf = items => align(items.reduce((sum, item) => sum + item.bytes.length, 0));
const LEADS = /** @type {const} */ (['auto_graphics_leads', 'hex_auto_graphics_leads']);

// The kinds of a symbol in SymbolIndex: 1 is a stub, 2 a pointer slot.
const SYMBOL_POINTER = 2;
const FLAG = { text:1, import:2, function:4, shader:8, joined:16, used:32 };
/** What a lead is, from the engine: a place in the code, or a text. */
const ROLES = Object.freeze([null, 'function', 'import', 'symbol', 'shader', 'text']);
const NO_NAME = new Uint8Array(0), MAX_NAME = 4096;

/**
 * REG-3D-ONE-API (tests/analysis/auto-graphics-lead-order.test.mjs). The engine
 * says which rows are one lead and in which order the leads come; this only
 * moves the evidence of the joined rows to their lead.
 * @param {any[]} rows
 */
function joinLeads(rows) {
  if (!rows.length) return rows;
  // A row without a name is never joined. Shader source and other long texts are
  // no names, and 320 of them would not fit in one batch, so they are sent empty.
  const names = rows.map(row => ({ bytes:row.flags & FLAG.shader || row.bytes.length > MAX_NAME ? NO_NAME : row.bytes }));
  const result = batch(...LEADS, names, sizeOf(names), 4, 3, 1, (table, at, i) => {
    table[at + 2] = rows[i].flags | (rows[i].hit.callers.length ? FLAG.used : 0);
    table[at + 3] = 0;
  });
  for (let i = 0; i < rows.length; ++i) {
    const lead = rows[result[i * 3]], { hit, flags } = rows[i];
    if (lead === rows[i]) continue;
    // A method that logs its own name is no user of itself.
    const users = hit.callers.filter(c => !known(lead.hit.callers, c.addr) && (hit.source !== 'string' || c.addr !== lead.hit.addr))
      .map(c => hit.source === 'string' ? {...c, via:'text'} : c);
    const callers = [...lead.hit.callers, ...users];
    lead.hit = { ...lead.hit, callers:callers.slice(0, CALLERS),
      xrefsComplete:lead.hit.xrefsComplete && hit.xrefsComplete && callers.length <= CALLERS,
      also:[...(lead.hit.also ?? []), { addr:hit.addr, source:hit.source }, ...(hit.also ?? [])] };
    if (!(lead.flags & (FLAG.function | FLAG.import)) && flags & FLAG.import) lead.flags |= FLAG.import | FLAG.joined;
  }
  const ordered = [];
  for (let i = 0; i < rows.length && result[i * 3 + 2] !== 0xffffffff; ++i) {
    const at = result[i * 3 + 2];
    rows[at].hit.role = ROLES[result[at * 3 + 1]];
    ordered.push(rows[at]);
  }
  return ordered;
}

const counts = values => Object.fromEntries(values.slice(1).map(v => [v, 0]));

export function* graphicsSteps(specs, symbols, program, strings, options = {}) {
  const maxItems = Number.isSafeInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : Infinity;
  const limit = Number.isSafeInteger(options.maxMatches) && options.maxMatches > 0 ? Math.min(options.maxMatches, 512) : 64;
  const groups = specs.map(spec => ({spec, kept:[], seen:new Set(), limited:false}));
  for (const page of pages(symbols, strings, maxItems)) {
    for (const group of groups) {
      const {spec} = group;
      const pairs = batch(spec.domain, spec.operation, page.items, page.size, 2, 2, 0);
      const pending = [];
      // PR #10225: discovery order is not rank. A referenced string can
      // follow 64 unused imports, even on another page. Let the engine
      // order both the current batch and the bounded prior winners.
      function flush() {
        if (!pending.length) return;
        const items = pending.map(row => row.item);
        const spans = new Uint32Array(items.length);
        const texts = items.filter(item => item.source === 'string');
        let shader = null;
        if (texts.length) {
          scanSummaryText(items.map(item => item.row), 3, (i, out, pos) => { spans[i] = out[pos + 5]; });
          shader = batch(...LEADS, texts, sizeOf(texts), 2, 2, 0);
        }
        let text = 0;
        const rows = pending.map(({item, family, kind}, i) => {
          const {name, source, addr, symbolKind, bytes} = item;
          const {callers, complete} = lookup(item, symbols, program, spans[i]);
          const flags = source === 'string' ? FLAG.text | (shader[2 * text++] ? FLAG.shader : 0)
            : symbolKind === 1 || symbolKind === SYMBOL_POINTER ? FLAG.import : 0;
          const code = source === 'symbol' && addr != null && typeof symbols?.isFunctionStart === 'function' && symbols.isFunctionStart(addr);
          return { bytes, flags:flags | (code ? FLAG.function : 0),
            hit:{[spec.label]:family, kind, name, source, addr, callers, xrefsComplete:complete} };
        });
        pending.length = 0;
        const ranked = joinLeads([...group.kept, ...rows]);
        // REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): 70 uses of
        // glDepthMask read as "64 found". Record that the limit dropped some.
        if (ranked.length > limit) group.limited = true;
        group.kept = ranked.slice(0, limit);
      }
      for (let i = 0; i < page.items.length; ++i) {
        const family = spec.names[pairs[2*i]], kind = spec.kinds[pairs[2*i+1]];
        if (!family || !kind) continue;
        const item = page.items[i];
        const key = JSON.stringify([item.source, item.name, item.addr?.toString()]);
        if (group.seen.has(key)) continue;
        group.seen.add(key);
        pending.push({item, family, kind});
        if (pending.length === 256) {
          flush();
          yield;
        }
      }
      flush();
      yield;
    }
  }
  return groups.map(({spec, kept, limited}) => {
    const matches = kept.map(row => row.hit);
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
