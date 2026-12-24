// @ts-check

import { matchParen } from './ida-style-lex.js';
import { lineText, mergeSourceObjects } from './ida-style-lines.js';

// Text only, one pass over a handful of comment lines, and it has to run before
// either style core renames the operands; it stays in JS next to the other
// line filters of idaStyleLines (pruneDisplaySiblingBreaks) so that both
// engines receive the same input.

const COMPARE_COMMENT_RE = /^\/\* (?:(cmp|cmn|tst|fcmp|fcmpe) (.+), (.+?)|flags = (.+) & ~(.+)) — 次の分岐のための比較 \*\/$/;
const CAST_RE = /\((?:(?:u?int(?:8|16|32|64)(?:_t)?|unsigned|signed|int|char|short|long|float|double|__int(?:8|16|32|64))\s*)+\)/g;

/** Drops casts, grouping and spacing; writes integers in decimal. */
function normalized(text) {
  return text
    .replace(CAST_RE, '')
    .replace(/[()\s]/g, '')
    .replace(/(?<![\w.])(0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})(?![\w.])/g, (_, n) => BigInt(n).toString());
}

/** Where the statement tests its condition: `if (C) ...`, `while (C) ...`, `v = C ? a : b;`. */
function testedCondition(text) {
  const head = /^(?:if|(?:\}\s*)?while)\s*(?=\()/.exec(text);
  if (head) {
    const close = matchParen(text, head[0].length);
    return close < 0 ? null : text.slice(head[0].length + 1, close);
  }
  const select = /^(?:return\b|[A-Za-z_]\w*\s*=(?!=))\s*([^?]+)\?/.exec(text);
  return select ? select[1] : null;
}

/** True when `next` sits right after `prev` in the machine code (one ARM64 instruction on). */
function isNextInstruction(prev, next) {
  if (prev?.addr == null || next?.addr == null) return false;
  try { return BigInt(next.addr) === BigInt(prev.addr) + 4n; } catch { return false; }
}

/**
 * True when the condition is the comparison the comment states. The raw stage
 * may already have renamed one operand (`cmp x0, 1` / `if ( v1 == 1 )`); then
 * a renamed temporary can stand for a register only in the adjacent
 * nonzero immediate comparison. Adjacency alone does not imply flag use.
 */
function restates(m, cond, adjacent) {
  const c = normalized(cond);
  const [a, b] = m[1] ? [normalized(m[2]), normalized(m[3])] : [normalized(m[4]), `~${normalized(m[5])}`];
  const rel = ['==', '!=', '<=', '>=', '<', '>'];
  if (m[1] === 'cmp' || m[1] === 'fcmp' || m[1] === 'fcmpe') {
    // #10170: CMP x8,0 followed by CBZ x9 (or renamed v1) uses
    // independent inputs. Keep CMP visible. ida-call-conservation.test.mjs
    // also covers the pre-existing v1 == 1 nonzero rename case.
    if (rel.some(op => c === a + op + b)) return true;
    return adjacent && m[1] === 'cmp' && /^[wx]\d+$/.test(a) && /^[1-9]\d*$/.test(b)
      && rel.some(op => /^v\d+$/.test(c.slice(0, -(op + b).length)) && c.endsWith(op + b));
  }
  const joined = m[1] === 'cmn' ? `${a}+${b}` : `${a}&${b}`;
  return rel.some((op) => c === `${joined}${op}0`);
}

/**
 * Hides `/* cmp A, B — 次の分岐のための比較 *\/` when the very next statement is the
 * branch or select that tests A against B.
 *
 * REG-IDA-REPEATED-COMPARE-COMMENT: 0x1012c42e8 of bainary-test showed
 *   `/* cmp x8, 7 — 次の分岐のための比較 *\/`
 *   `if ( v5 > 7 )`
 * and the comment repeats the test in register names the view no longer uses.
 * It stays when anything else comes next or the test differs (a `ccmp` chain, a
 * `tbz` in between): there it is the only trace of the comparison. The hidden
 * line's address moves to the statement, so a click still reaches the `cmp`.
 * Test: tests/decompiler/ida-call-conservation.test.mjs.
 *
 * @param {any[]} lines
 */
export function hideRepeatedCompareComments(lines) {
  let out = null;
  let comment = null; // index in `lines`
  let match = null;
  /** @type {Set<number>} */ const hidden = new Set();
  /** @type {Map<number, any>} */ const merged = new Map();
  for (let i = 0; i < lines.length; i++) {
    const text = lineText(lines[i]).trim();
    if (!text) continue;
    if (match && comment !== null) {
      const cond = testedCondition(text);
      if (cond !== null && restates(match, cond, isNextInstruction(lines[comment], lines[i]))) {
        hidden.add(comment);
        const item = lines[i];
        if (item && typeof item === 'object') merged.set(i, mergeSourceObjects(item, [lines[comment]]));
      }
    }
    match = text.startsWith('/* ') ? COMPARE_COMMENT_RE.exec(text) : null;
    comment = match ? i : null;
  }
  if (hidden.size) out = lines.map((l, i) => merged.get(i) ?? l).filter((_, i) => !hidden.has(i));
  return out ?? lines;
}
