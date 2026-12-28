// @ts-check
import { recordWasmCall } from '../core/wasm-telemetry.js';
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

// Mode 19 searches selectors. Mode 20 keeps the raw spelling and
// kind-7 regular expressions of mode 18. Both return zero for a miss.
export function selectorMaskBatch(dictionary, texts, rawPatterns = false) {
  const masks = new Uint32Array(texts.length);
  scanBatches(dictionary, texts, rawPatterns ? 20 : 19, 0, [], masks);
  return masks;
}

export function scanLexicon(dictionary, texts, mode, column = 0) {
  const out = [];
  scanBatches(dictionary, texts, mode, column, out, null);
  return out;
}

// REG-OVERVIEW-PACE. One short native window per step, with the scratch block
// released in between. Rows keep the indices and order of scanLexicon().
export function* scanLexiconSteps(dictionary, texts, mode, column = 0) {
  const out = [];
  for (let first = 0; first < texts.length;) {
    const page = [];
    for (let chars = 0; first + page.length < texts.length && page.length < PACED_ROWS && chars < WINDOW_CHARS;) {
      const text = texts[first + page.length];
      page.push(text);
      chars += text?.length ?? 0;
    }
    const known = out.length;
    scanBatches(dictionary, page, mode, column, out, null);
    for (let i = known; i < out.length; ++i) out[i].index += first;
    first += page.length;
    yield;
  }
  return out;
}

const WINDOW_ROWS = 8192, PACED_ROWS = 2048, WINDOW_CHARS = 250000;

/**
 * @param {Uint16Array} dictionary
 * @param {string[]} texts
 */
function scanBatches(dictionary, texts, mode, column, out, masks) {
  if (!texts.length) return;
  // Read host properties before borrowing scratch. The dictionary prefix
  // remains intact across bounded native calls, including dense retries.
  // REG-LEXICON-COLUMNS: an array with "coin" at index 0 can have an
  // empty custom iterator. Preserve numeric row positions and read once.
  const input = new Array(texts.length);
  for (let i = 0; i < input.length; ++i) input[i] = texts[i];
  const dict = ArrayBuffer.isView(dictionary) ? dictionary : Uint16Array.from(dictionary);
  const dictLength = dict.length;
  const bytes = 4 * 1024 * 1024;
  const calls = requireAutoBatch('auto_rank_text', 'hex_auto_rank_text', bytes, (scan, buffer, ptr) => {
    if ((mode === 19 || mode === 20) !== !!masks) return null;
    const units = new Uint16Array(buffer, ptr, bytes / 2);
    units.set(dict);
    const view = new DataView(buffer, ptr, bytes);
    let windows = 0;
    function batch(start, end) {
      const count = end - start;
      let at = dictLength;
      for (let i = start; i < end; ++i) {
        const s = input[i];
        if (s.length >= units.length - at) return null;
        units[at++] = s.length;
        for (let j = 0; j < s.length; ++j) units[at++] = s.charCodeAt(j);
      }
      const used = scan(ptr, bytes, dictLength, count, mode, column);
      ++windows;
      if (used === -2 && count > 1) {
        const mid = start + Math.floor(count / 2);
        return batch(start, mid) && batch(mid, end);
      }
      if (masks) {
        if (used !== count) return null;
        masks.set(new Uint32Array(buffer, ptr + bytes - count * 4, count), start);
        return true;
      }
      if (used < 0 || used * 48 > bytes) return null;
      for (let i = 0; i < used; ++i) {
        const base = bytes - (i + 1) * 48;
        const row = view.getUint32(base, true), flags = view.getUint32(base + 8, true);
        // REG-LEXICON-COLUMNS: an older mode 2 returned zero flags even
        // for "coin". Reject it before an empty mask can drop a class.
        if (row >= count || (mode === 2 && !flags)) return null;
        out.push({ index:start + row, id:view.getUint32(base + 4, true),
          flags, length:view.getUint32(base + 12, true),
          term:decode(units, view.getUint32(base + 16, true), view.getUint32(base + 20, true)),
          score:view.getFloat64(base + 24, true), diagFactor:view.getFloat64(base + 32, true),
          effectiveScore:view.getFloat64(base + 40, true) });
      }
      return true;
    }
    for (let first = 0; first < input.length;) {
      let end = first, chars = 0;
      while (end < input.length && end - first < WINDOW_ROWS && chars < WINDOW_CHARS) {
        const s = input[end++];
        if (typeof s !== 'string' || s.length > 65535) return null;
        chars += s.length;
      }
      if (!batch(first, end)) return null;
      first = end;
    }
    return windows;
  });
  // The bridge counts the first call on release. Preserve per-window
  // telemetry even though the dictionary and scratch are shared.
  for (let i = 1; i < calls; ++i) recordWasmCall('auto_rank_text');
}
