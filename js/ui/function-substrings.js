// @ts-check
// REG-FUNCTION-SUBSTRINGS (tests/ui-explorer-demangled-search.test.mjs):
// a miss on bainary-test checked 42,619 labels across 153,492 UI rows.
// Search their already lowercased display strings in bulk. Keep ranking,
// filters and all non-text matches in the explorer. No analysis is performed.
// Budgets cover at most 16 MiB of UTF-16 and 2 MiB of row offsets in total.
export const MAX_SUBSTRING_ROWS = 524288;
export const MAX_SUBSTRING_UNITS = 8 * 1024 * 1024;
export const MAX_SUBSTRING_PARTS = 256;
export const MAX_CANDIDATES = 4096;

/** @typedef {{ length:number, text:string, ends:Uint32Array }} LabelPart */

/**
 * Build one snapshot. Null tells the caller to use the full scan.
 * @param {(string | null | undefined)[]} names
 * @param {(string | null | undefined)[] | null} [demangled]
 * @returns {LabelPart | null}
 */
export function buildFunctionSubstrings(names, demangled = null) {
  if (!Array.isArray(names) || names.length > MAX_SUBSTRING_ROWS ||
      (demangled != null && (!Array.isArray(demangled) || demangled.length !== names.length))) return null;
  const ends = new Uint32Array(names.length);
  const labels = [];
  let units = 0;
  for (let i = 0; i < names.length; i++) {
    const name = names[i], alias = demangled?.[i];
    if (name != null && typeof name !== 'string') return null;
    if (alias != null && typeof alias !== 'string') return null;
    if (name) {
      units += name.length + 1;
      labels.push(name);
    }
    if (alias && alias !== name) {
      units += alias.length + 1;
      labels.push(alias);
    }
    if (units > MAX_SUBSTRING_UNITS) return null;
    ends[i] = units;
  }
  // A separator after every label keeps "abc" and "def" from matching
  // "cde", even when they are different spellings of the same symbol.
  labels.push('');
  return { length:names.length, text:labels.join('\0'), ends };
}

/**
 * Reuse unchanged chunks without copying their text or offset arrays.
 * @param {(LabelPart | null)[]} parts
 */
export function mergeFunctionSubstrings(parts) {
  if (!Array.isArray(parts) || parts.length > MAX_SUBSTRING_PARTS) return null;
  let length = 0, units = 0;
  for (const part of parts) {
    if (!part || !(part.ends instanceof Uint32Array) || part.ends.length !== part.length || typeof part.text !== 'string') return null;
    length += part.length;
    units += part.text.length;
    if (length > MAX_SUBSTRING_ROWS || units > MAX_SUBSTRING_UNITS) return null;
  }
  return { length, parts:parts.slice() };
}

/**
 * Exact substring positions for one lowercased word, in original row order.
 * @param {LabelPart | { length:number, parts:LabelPart[] } | null} index
 * @param {string} q
 */
export function functionSubstringCandidates(index, q) {
  if (!index || typeof q !== 'string' || !q || q.length > 256 || /[\0\s]/.test(q)) return null;
  const hits = [];
  let base = 0;
  for (const { text, ends, length } of 'parts' in index ? index.parts : [index]) {
    if (ends.length !== length) return null; // transferred offsets
    let row = 0, pos = text.indexOf(q);
    while (pos !== -1) {
      if (hits.length === MAX_CANDIDATES) return null;
      // Empty names repeat the previous end. Find the first end strictly
      // beyond the match and skip both labels, including repeated matches.
      let hi = length;
      while (row < hi) {
        const mid = (row + hi) >>> 1;
        if (ends[mid] <= pos) row = mid + 1;
        else hi = mid;
      }
      if (row === length) return null;
      hits.push(base + row);
      pos = text.indexOf(q, ends[row++]);
    }
    base += length;
  }
  return Uint32Array.from(hits);
}
