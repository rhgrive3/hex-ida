// @ts-check
// Binary transport for automatic 3D visibility / occlusion / frustum-culling discovery.
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_visibility`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { getHexEngineExports } from '../core/hex-engine-wasm.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

const ENGINE_NAMES = Object.freeze([
  null,
  'unity',
  'unreal',
  'gl',
  'metal',
  'd3d',
  'vulkan',
  'raylib',
  'generic',
]);
const KIND_NAMES = Object.freeze([
  null,
  'occlusionQuery',
  'frustumCull',
  'lineOfSight',
  'visibilityState',
]);
const MAX_ITEMS = 131072;
const MAX_BYTES = 8 * 1024 * 1024;
const ENCODER = new TextEncoder();

export function hasVisibilityWasm() {
  if (getEngineMode() === 'js') return false;
  try {
    const ex = getHexEngineExports();
    return Boolean(ex && typeof ex.hex_auto_visibility === 'function');
  } catch {
    return false;
  }
}

function align4(n) {
  return (n + 3) & ~3;
}

function collectSymbolEntries(symbols) {
  if (!symbols) return [];
  const entries = [];
  // Authoritative SymbolIndex layout (js/symbols.js): parallel `addrs` and `names`.
  if (symbols.addrs && Array.isArray(symbols.names)) {
    const count = Math.min(symbols.addrs.length, symbols.names.length);
    for (let i = 0; i < count; i += 1) {
      const name = symbols.names[i];
      if (typeof name === 'string' && name.length > 0) {
        entries.push({ addr: symbols.addrs[i], name });
      }
    }
    return entries;
  }
  if (typeof symbols.all === 'function') {
    for (const item of symbols.all() || []) entries.push(item);
  } else if (Array.isArray(symbols)) {
    for (const item of symbols) entries.push(item);
  } else if (symbols instanceof Map) {
    for (const [addr, name] of symbols.entries()) entries.push({ addr, name });
  } else if (Array.isArray(symbols.entries)) {
    for (const item of symbols.entries) entries.push(item);
  } else if (typeof symbols.functions === 'function') {
    for (const item of symbols.functions() || []) entries.push(item);
  }
  return entries;
}

function collectCandidates(symbols, strings, maxItems) {
  const candidates = [];
  for (const sym of collectSymbolEntries(symbols)) {
    if (candidates.length >= maxItems) break;
    const name = typeof sym === 'string' ? sym : (sym?.name ?? sym?.demangled ?? '');
    if (typeof name !== 'string' || name.length === 0) continue;
    candidates.push({
      name,
      source: 'symbol',
      addr: typeof sym === 'object' ? (sym?.addr ?? null) : null,
    });
  }
  for (const s of strings || []) {
    if (candidates.length >= maxItems) break;
    const text = typeof s === 'string' ? s : s?.text;
    if (typeof text !== 'string' || text.length === 0) continue;
    candidates.push({
      name: text,
      source: 'string',
      addr: typeof s === 'object' ? (s?.addr ?? null) : null,
    });
  }
  return candidates;
}

/**
 * Classifies symbols/imports/strings for 3D visibility, occlusion, frustum-culling,
 * and line-of-sight APIs in WASM.
 * Throws `AUTO_WASM_REQUIRED` if `hex_auto_visibility` is unavailable.
 */
export function scanVisibilityWasm(symbols, program = null, strings = [], options = {}) {
  const maxMatches = Number.isInteger(options.maxMatches) && options.maxMatches > 0
    ? options.maxMatches
    : 64;
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0
    ? Math.min(options.maxItems, MAX_ITEMS)
    : MAX_ITEMS;

  const candidates = collectCandidates(symbols, strings, maxItems);
  const byEngine = {
    unity: 0,
    unreal: 0,
    gl: 0,
    metal: 0,
    d3d: 0,
    vulkan: 0,
    raylib: 0,
    generic: 0,
  };
  const byKind = {
    occlusionQuery: 0,
    frustumCull: 0,
    lineOfSight: 0,
    visibilityState: 0,
  };

  if (candidates.length === 0) {
    return { total: 0, byEngine, byKind, matches: [] };
  }

  const encoded = [];
  const kept = [];
  let nameBytes = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    const bytes = ENCODER.encode(c.name);
    const projectedEntries = align4(nameBytes + bytes.byteLength);
    const projectedTotal = projectedEntries + (kept.length + 1) * 16;
    if (projectedTotal > MAX_BYTES) break;
    encoded.push(bytes);
    kept.push(c);
    nameBytes += bytes.byteLength;
  }

  const itemCount = kept.length;
  if (itemCount === 0) {
    return { total: 0, byEngine, byKind, matches: [] };
  }

  const entriesOffset = align4(nameBytes);
  const outOffset = entriesOffset + itemCount * 8;
  const totalBytes = outOffset + itemCount * 8;

  const pairs = requireAutoBatch('auto_visibility', 'hex_auto_visibility', totalBytes, (run, buffer, ptr) => {
    const u8 = new Uint8Array(buffer, ptr, totalBytes);
    u8.fill(0);
    let cursor = 0;
    const entries = new Uint32Array(buffer, ptr + entriesOffset, itemCount * 2);
    for (let i = 0; i < itemCount; i += 1) {
      const b = encoded[i];
      u8.set(b, cursor);
      entries[i * 2] = cursor;
      entries[i * 2 + 1] = b.byteLength;
      cursor += b.byteLength;
    }
    const status = run(ptr, totalBytes, entriesOffset, outOffset, itemCount);
    if (status !== 0) return null;
    return new Uint32Array(buffer, ptr + outOffset, itemCount * 2).slice();
  });

  const matches = [];
  const seen = new Set();
  for (let i = 0; i < itemCount && matches.length < maxMatches; i += 1) {
    const engine = ENGINE_NAMES[pairs[i * 2]];
    const kind = KIND_NAMES[pairs[i * 2 + 1]];
    if (!engine || !kind) continue;
    const item = kept[i];
    const key = `${item.source}:${engine}:${kind}:${item.name}:${item.addr ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let callers = [];
    if (program && item.addr != null && typeof program.callersOf === 'function') {
      try {
        callers = (program.callersOf(item.addr) || []).slice(0, 8).map((c) => {
          const callerAddr = c?.addr ?? c;
          return {
            addr: callerAddr,
            name: (callerAddr != null && symbols && typeof symbols.nameAt === 'function')
              ? symbols.nameAt(callerAddr)
              : null,
          };
        });
      } catch (error) {
        if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
        callers = [];
      }
    }

    byEngine[engine] += 1;
    byKind[kind] += 1;
    matches.push({
      engine,
      kind,
      name: item.name,
      source: item.source,
      addr: item.addr,
      callers,
    });
  }

  return {
    total: matches.length,
    byEngine,
    byKind,
    matches,
  };
}
