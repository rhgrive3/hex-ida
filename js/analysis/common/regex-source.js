// @ts-check
// Only prune a branch from the ASCII fast path when it requires non-ASCII input.
export const NON_ASCII_RE = /[^\x00-\x7f]/;
export const PURE_JA_LITERAL_RE = /^[ぁ-んァ-ヶ一-龥ー々Ａ-Ｚ]+$/;
const MANDATORY_JA_OPT_TAIL_RE = /^[ぁ-んァ-ヶ一-龥ー々]{2,}\?$/;
const MANDATORY_JA_GROUP_TAIL_RE = /^[ぁ-んァ-ヶ一-龥ー々]+(?:\(\?:[^()|]+(?:\|[^()|]+)*\)[?]?)+$/;

/** @param {string} source */
export function splitTopLevelAlternation(source) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (escaped) { escaped = false; continue; }
    if (c === 92) { escaped = true; continue; }
    if (inClass) {
      if (c === 93) inClass = false;
      continue;
    }
    if (c === 91) { inClass = true; continue; }
    if (c === 40) { depth++; continue; }
    if (c === 41) { if (depth > 0) depth--; continue; }
    if (c === 124 && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

/** @param {string} source @returns {boolean} */
export function hasMandatoryNonAscii(source) {
  if (!NON_ASCII_RE.test(source)) return false;
  if (PURE_JA_LITERAL_RE.test(source)) return true;
  if (MANDATORY_JA_OPT_TAIL_RE.test(source)) return true;
  if (MANDATORY_JA_GROUP_TAIL_RE.test(source)) return true;
  if (source.startsWith('(?:') && source.endsWith(')')) {
    const inner = source.slice(3, -1);
    const subs = splitTopLevelAlternation(inner);
    if (subs.length > 0 && subs.every((sub) => hasMandatoryNonAscii(sub))) {
      // The outer group must wrap the entire source.
      let depth = 0, inClass = false, escaped = false, wrapsAll = true;
      for (let i = 0; i < source.length - 1; i++) {
        const c = source.charCodeAt(i);
        if (escaped) { escaped = false; continue; }
        if (c === 92) { escaped = true; continue; }
        if (inClass) { if (c === 93) inClass = false; continue; }
        if (c === 91) { inClass = true; continue; }
        if (c === 40) depth++;
        else if (c === 41) { depth--; if (depth === 0) { wrapsAll = false; break; } }
      }
      if (wrapsAll) return true;
    }
  }
  return false;
}
