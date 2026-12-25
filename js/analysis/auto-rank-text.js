// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

// Dictionary records are (kind, column, attributes, UTF-16 length, units).
// Kinds, modes and the record layout are shared with auto_rank_text.cpp.
export function encodeLexicon(rows) {
  const data = [];
  for (const [kind, id, term, attributes = 0] of rows) {
    const source = term instanceof RegExp ? term.source : term;
    if (typeof source !== 'string' || source.length > 65535 || id > 65535 || attributes > 65535 ||
        (term instanceof RegExp && term.flags !== '' && term.flags !== 'i')) {
      throw Object.assign(new Error('自動解析で扱えない辞書形式です'), { code:'AUTO_WASM_REQUIRED' });
    }
    data.push(kind, id, attributes | Number(!!term.ignoreCase), source.length);
    for (let i = 0; i < source.length; ++i) data.push(source.charCodeAt(i));
  }
  return Uint16Array.from(data);
}

function decode(units, offset, size) {
  if (offset > units.length || size > units.length - offset) throw new RangeError('invalid WASM match span');
  let text = '';
  for (let i = 0; i < size; i += 4096) {
    text += String.fromCharCode.apply(null,units.subarray(offset + i, offset + Math.min(i + 4096, size)));
  }
  return text;
}

// Snapshot dictionary and text before borrowing the shared scratch block.
// The native side returns sparse hits, never views into a previous call.
export function scanLexicon(dictionary, texts, mode, column = 0) {
  const out = [];
  function batch(start, end) {
    const count = end - start;
    const bytes = 4 * 1024 * 1024;
    const result = requireAutoBatch('auto_rank_text', 'hex_auto_rank_text', bytes, (scan, buffer, ptr) => {
      const units = new Uint16Array(buffer, ptr, bytes / 2);
      units.set(dictionary);
      let at = dictionary.length;
      for (let i = start; i < end; ++i) {
        const s = texts[i];
        if (s.length > 65535) return null;
        units[at++] = s.length;
        for (let j = 0; j < s.length; ++j) units[at++] = s.charCodeAt(j);
      }
      const used = scan(ptr, bytes, dictionary.length, count, mode, column);
      if (used === -2 && count > 1) return false;
      if (used < 0 || used * 48 > bytes) return null;
      const view = new DataView(buffer, ptr, bytes);
      for (let i = 0; i < used; ++i) {
        const base = bytes - (i + 1) * 48;
        const row = view.getUint32(base, true);
        if (row >= count) return null;
        out.push({ index:start + row, id:view.getUint32(base + 4, true),
          flags:view.getUint32(base + 8, true), length:view.getUint32(base + 12, true),
          term:decode(units, view.getUint32(base + 16, true), view.getUint32(base + 20, true)),
          score:view.getFloat64(base + 24, true), diagFactor:view.getFloat64(base + 32, true),
          effectiveScore:view.getFloat64(base + 40, true) });
      }
      return true;
    });
    if (!result) {
      // Output capacity depends on the number of hits. Divide dense batches
      // without changing row order or falling back to a JS implementation.
      const mid = (start + end) >>> 1;
      batch(start, mid);
      batch(mid, end);
    }
  }
  for (let first = 0; first < texts.length;) {
    let end = first, chars = 0;
    while (end < texts.length && end - first < 8192 && chars < 250000) chars += texts[end++].length;
    batch(first, end);
    first = end;
  }
  return out;
}
