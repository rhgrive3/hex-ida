// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

const encoder = new TextEncoder();
export function referenceSpans(rows, constants = false, flags = 128) {
  if (!rows.length) return [];
  const items = new Float64Array(rows.length * 2);
  // Reuse encoding storage across the packet. The engine still owns
  // validation, byte-length selection and the reference window limit.
  let utf8=constants ? null : new Uint8Array(512);
  for (let i = 0; i < rows.length; ++i) {
    const length = constants ? rows[i]?.length : rows[i]?.byteLength;
    items[2*i] = typeof length === 'number' ? length : NaN;
    if (!constants) {
      const text=String(rows[i].text || '');
      if (utf8.length<text.length*3) utf8=new Uint8Array(text.length*3);
      items[2*i+1]=encoder.encodeInto(text,utf8).written;
    }
  }
  return requireAutoBatch('auto_rank_spans','hex_auto_rank_spans',items.byteLength,(run,buffer,ptr) => {
    const view = new Float64Array(buffer,ptr,items.length);
    view.set(items);
    const used = run(ptr,items.byteLength,rows.length,+constants,flags);
    if (used < 0 || used > rows.length) return null;
    return view.slice(0,used);
  });
}

function u64(value) {
  return typeof value === 'bigint' && value >= 0n && value <= 0xffffffffffffffffn;
}
function overlaps(symbols) {
  const starts = symbols.funcs;
  if (!starts || !Number.isSafeInteger(starts.length)) return null;
  const topology = symbols.functionTopologyEnds;
  const result = new Set();
  if (!symbols.funcEnds?.length && !topology?.size) return result;
  if (starts.length > 1_000_000) return null;
  let prefix = 0n;
  for (let first = 0; first < starts.length; first += 131072) {
    const n = Math.min(131072, starts.length-first);
    const input = new BigUint64Array(1+3*n);
    input[0] = prefix;
    for (let i = 0; i < n; ++i) {
      const start = starts[first+i];
      if (!u64(start)) return null;
      const declared = symbols.funcEnds?.[first+i], refined = topology?.get(start.toString());
      input[1+i*3] = start;
      input[2+i*3] = u64(declared) ? declared : 0n;
      input[3+i*3] = u64(refined) ? refined : 0n;
    }
    const bytes = 8 + 28*n;
    const ids = requireAutoBatch('auto_rank_overlaps','hex_auto_rank_overlaps',bytes,(run,buffer,ptr) => {
      const data = new BigUint64Array(buffer, ptr, input.length);
      data.set(input);
      const count = run(ptr,bytes,n);
      if (count < 0 || count > n) return null;
      prefix = data[0];
      return new Uint32Array(buffer,ptr+input.byteLength,count).slice();
    });
    for (const i of ids) result.add(input[1+i*3]);
  }
  return result;
}

// Lookup only the index facts for ties requested by the native ranker.
// With `exact`, a declared end within `maxBytes` bounds the window as well.
export function automaticWindows(program, symbols, { maxBytes = 1024, exact = false } = {}) {
  const gen = symbols?.gen;
  let blocked;
  return entries => {
    const regions = program?.regions, exec = program?.symbols?.functionRegions;
    if (!entries.length || !Array.isArray(regions) || !Array.isArray(exec) ||
        regions.length > 64 || exec.length > 64 || !symbols || program.symbols !== symbols ||
        typeof symbols.nextFunctionStart !== 'function' || typeof symbols.isFunctionStart !== 'function' ||
        symbols.gen !== gen) return [];
    if (blocked === undefined) blocked = overlaps(symbols);
    if (!blocked) return [];
    const input = new BigUint64Array(entries.length*4 + regions.length*3 + exec.length*2);
    let cursor=0;
    for (const {addr,range} of entries) {
      const following = u64(addr) ? symbols.nextFunctionStart(addr) : null;
      const declared = exact && u64(range?.end), next = declared ? range.end : following;
      const bounded = declared ? following == null || following >= next : u64(next) && symbols.isFunctionStart(next);
      const flags = +!!symbols.isFunctionStart(addr) | +!!bounded << 1 |
        +blocked.has(addr) << 2 | +((range?.end != null && !declared) || !u64(range?.start) || !u64(addr)) << 3;
      input.set([u64(addr)?addr:0n, u64(next)?next:0n, u64(range?.start)?range.start:0n,
        BigInt(maxBytes) << 32n | BigInt(flags)],cursor);
      cursor+=4;
    }
    for (const r of regions) {
      if (u64(r?.vmAddr) && u64(r.size)) input.set([r.vmAddr,r.size,r.exec === false ? 1n : 0n],cursor);
      cursor+=3;
    }
    for (const r of exec) {
      if (u64(r?.start) && u64(r.end)) input.set([r.start,r.end],cursor);
      cursor+=2;
    }
    return requireAutoBatch('auto_rank_windows','hex_auto_rank_windows',input.byteLength,(run,buffer,ptr) => {
      const view = new BigUint64Array(buffer,ptr,input.length);
      view.set(input);
      if (run(ptr,input.byteLength,entries.length,regions.length,exec.length)) return null;
      return entries.map((_,i) => view[i*4+3] ? view[i*4+1] : null);
    });
  };
}
