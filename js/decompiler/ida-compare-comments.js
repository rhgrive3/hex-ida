// @ts-check

import { matchParen } from './ida-style-lex.js';
import { lineText, mergeSourceObjects } from './ida-style-lines.js';

// This text-only filter runs before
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

// #10216 (ida-call-conservation.test.mjs): the legacy printer spells W8
// as (int32)x8. At 0x100000000 it tests zero while X8 does not. Keep the
// cast as part of the operand unless it preserves the register's width.
function cmpOperand(text) {
  const casts = text.match(CAST_RE);
  if (!casts) return normalized(text);
  if (casts.length !== 1) return null;
  const cast = casts[0];
  const bits = /^\((?:(?:unsigned|signed)\s+)?(?:u?int|__int)(8|16|32|64)(?:_t)?\)$/.exec(cast)?.[1];
  if (!bits) return null;
  // #10216 (ida-call-conservation.test.mjs): in (int32)(x8 == 0)
  // the cast closes beyond the split at ==. It converts the result,
  // so it cannot justify hiding a 32-bit CMP of (int32)x8.
  const target = text.slice(text.indexOf(cast) + cast.length).trimStart();
  if (target.startsWith('(') && matchParen(target, 0) < 0) return null;
  const value = normalized(text);
  if (!/^(?:[A-Za-z_]\w*|\d+)$/.test(value)) return null;
  const registerBits = /^x\d+$/.test(value) ? '64' : /^w\d+$/.test(value) ? '32' : null;
  if (bits === registerBits) return value;
  // The printer also casts small positive immediates on both operands.
  if (/^\d+$/.test(value) && BigInt(value) < (1n << (BigInt(bits) - 1n))) return value;
  return cast + value;
}

/** Where the statement tests its condition: `if (C) ...`, `while (C) ...`, `v = C ? a : b;`. */
function testedCondition(text) {
  const head = /^(?:if|(?:\}\s*)?while)\s*(?=\()/.exec(text);
  if (head) {
    const close = matchParen(text, head[0].length);
    return close < 0 ? null : text.slice(head[0].length + 1, close);
  }
  // A nonempty initializer could change an operand before the first test.
  const loop = /^for\s*\(\s*;([^;]+);/.exec(text);
  if (loop && matchParen(text, text.indexOf('(')) >= 0) return loop[1];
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
function restates(m, cond, adjacent, copies) {
  let test = cond.trim();
  // REG-IDA-CMP-CONSUMER (ida-call-conservation.test.mjs): a structured
  // loop may invert the entire test, but !x8 == x9 negates just the input.
  const neg = /^!\s*(?=\()/.exec(test);
  if (neg && matchParen(test, neg[0].length) === test.length - 1) test = test.slice(neg[0].length + 1, -1);
  // Parentheses in a call are significant. In particular, a test of
  // x8() does not test the register x8, even if whitespace is removed.
  if (/\b\w+\s*\(/.test(test) || /\b\w+\s*\(/.test(m[2] ?? m[4]) || /\b\w+\s*\(/.test(m[3] ?? m[5])) return false;
  const integer = m[1] === 'cmp';
  const operand = integer ? cmpOperand : normalized;
  const a = operand(m[2] ?? m[4]);
  const b = m[1] ? operand(m[3]) : `~${normalized(m[5])}`;
  if (a === null || b === null) return false;
  let c;
  const comparison = integer && /^([^<>=!]+)(==|!=|<=|>=|<|>)([^<>=!]+)$/.exec(test);
  if (comparison) {
    const lhs = cmpOperand(comparison[1]), rhs = cmpOperand(comparison[3]);
    if (lhs === null || rhs === null) return false;
    c = lhs + comparison[2] + rhs;
  } else {
    if (integer && test.match(CAST_RE)) return false;
    c = normalized(test);
  }
  if (copies) c = c.replace(/\b[wx]\d+\b/g, reg => copies.get(reg) ?? reg);
  const rel = ['==', '!=', '<=', '>=', '<', '>'];
  if (m[1] === 'cmp' || m[1] === 'fcmp' || m[1] === 'fcmpe') {
    // #10170: CMP x8,0 followed by CBZ x9 (or renamed v1) uses
    // independent inputs. Keep CMP visible. ida-call-conservation.test.mjs
    // also covers the pre-existing v1 == 1 nonzero rename case.
    if (rel.some(op => c === a + op + b)) return true;
    if (/^[A-Za-z_]\w*$/.test(normalized(m[2])) && /^(?:[A-Za-z_]\w*|\d+)$/.test(normalized(m[3]))) {
      if (rel.some(op => c === b + op + a)) return true;
      if (m[1] === 'cmp' && b === '0' && /^!?\s*[A-Za-z_]\w*$/.test(test)
          && m[2] === a && (c === a || c === '!' + a)) return true;
    }
    return adjacent && !neg && m[1] === 'cmp' && /^[wx]\d+$/.test(a) && /^[1-9]\d*$/.test(b)
      && rel.some(op => /^v\d+$/.test(c.slice(0, -(op + b).length)) && c.endsWith(op + b));
  }
  const joined = m[1] === 'cmn' ? `${a}+${b}` : `${a}&${b}`;
  return rel.some((op) => c === `${joined}${op}0`);
}

/**
 * Hides `/* cmp A, B — 次の分岐のための比較 *\/` when the next consuming statement is the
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
  let prev = null;
  let copies = null;
  let referenced = null;
  /** @type {Set<number>} */ const hidden = new Set();
  /** @type {Map<number, any>} */ const merged = new Map();
  for (let i = 0; i < lines.length; i++) {
    const text = lineText(lines[i]).trim();
    if (!text) continue;
    if (match && comment !== null) {
      // A referenced label can join paths with different flags. Collect
      // references lazily, only if a compare actually crosses a label.
      const label = /^(loc_\w+|L\d+):$/.exec(text);
      if (label && !lines[i]?.indirectEntry) {
        if (!referenced) {
          referenced = new Set();
          for (const line of lines) {
            for (const ref of lineText(line).matchAll(/\b(?:loc_\w+|L\d+)\b(?!:)/g)) referenced.add(ref[0]);
          }
        }
        if (!referenced.has(label[1])) continue;
      }
      const adjacent = isNextInstruction(prev, lines[i]);
      // REG-IDA-CMP-CONSUMER: a missing instruction can write NZCV. Only
      // cross visible same-width register copies, never writes to either
      // operand (including the W/X alias) or a guessed temporary rename.
      const contiguous = !lines[i]?.indirectEntry && (adjacent || (prev?.addr == null && lines[i]?.addr == null));
      const copy = contiguous && match[1] === 'cmp' && /^([wx])(\d+)\s*=\s*(\1\d+);$/.exec(text);
      if (copy) {
        const a = match[2], b = match[3];
        if (/^[wx]\d+$/.test(a) && /^(?:[wx]\d+|0[xX][\dA-Fa-f]+|\d+)$/.test(b)
            && a.slice(1) !== copy[2] && !(/^[wx]/.test(b) && b.slice(1) === copy[2])) {
          copies ??= new Map();
          const source = copies.get(copy[3]) ?? copy[3];
          copies.delete('w' + copy[2]);
          copies.delete('x' + copy[2]);
          if (source === a || source === b) copies.set(copy[1] + copy[2], source);
          prev = lines[i];
          continue;
        }
      }
      const cond = contiguous ? testedCondition(text) : null;
      if (cond !== null && restates(match, cond, adjacent && comment === i - 1, copies)) {
        hidden.add(comment);
        const item = lines[i];
        if (item && typeof item === 'object') merged.set(i, mergeSourceObjects(item, [lines[comment]]));
      }
    }
    match = text.startsWith('/* ') ? COMPARE_COMMENT_RE.exec(text) : null;
    comment = match ? i : null;
    prev = lines[i];
    copies = null;
  }
  if (hidden.size) out = lines.map((l, i) => merged.get(i) ?? l).filter((_, i) => !hidden.has(i));
  return out ?? lines;
}
