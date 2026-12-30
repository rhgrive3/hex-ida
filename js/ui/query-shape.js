// @ts-check
import { namedCallOperand } from '../format.js';
/**
 * What a free-text query looks like, so a search box can send it to the
 * search that can answer it: spaced byte pairs go to the byte search,
 * instruction text goes to the instruction search. Used by the omnibox and
 * by the search sheet's 「すべて」 mode, which otherwise only look at names
 * and strings and report "not found" for `C0 03 5F D6` or `ret`.
 */

/** `C0 03 5F D6`, `c0 03 ?? d6`: at least two space-separated byte pairs. */
const HEX_BYTES_RE = /^[0-9a-f?]{2}(?:\s+[0-9a-f?]{2})+$/i;

/** A register, immediate, memory operand or shift: operands, not a name. */
const OPERAND_RE = /(?:^|[\s,[])(?:[xw](?:[12]?\d|3[01])|[xw]zr|sp|lr|fp|pc|[qdsbhv]\d{1,2}|r[a-ds][xi]|r(?:[sb]p|1[0-5]|[89])|e[a-ds][xi]|e[sb]p|#-?(?:0x)?[0-9a-f]+|0x[0-9a-f]+)\b|\[/i;

/** Common ARM64 and x86-64 mnemonics that are also plausible on their own. */
const MNEMONICS = new Set([
  // ARM64
  'ret', 'retaa', 'retab', 'nop', 'bl', 'blr', 'br', 'b', 'cbz', 'cbnz', 'tbz', 'tbnz', 'svc', 'brk', 'udf',
  'mov', 'movz', 'movk', 'movn', 'ldr', 'ldrb', 'ldrh', 'ldrsw', 'ldur', 'ldp', 'str', 'strb', 'strh', 'stur', 'stp',
  'adrp', 'adr', 'add', 'adds', 'sub', 'subs', 'cmp', 'cmn', 'tst', 'and', 'ands', 'orr', 'eor', 'lsl', 'lsr', 'asr',
  'mul', 'madd', 'msub', 'sdiv', 'udiv', 'csel', 'cset', 'csinc', 'ubfx', 'sbfx', 'bfi', 'paciasp', 'autiasp', 'bti',
  // x86-64
  'call', 'jmp', 'je', 'jne', 'jz', 'jnz', 'push', 'pop', 'lea', 'xor', 'test', 'syscall', 'int3', 'leave', 'endbr64',
]);

/**
 * @param {unknown} query
 * @returns {boolean}
 */
export function looksLikeHexBytes(query) {
  const q = String(query ?? '').trim();
  return q.length >= 5 && HEX_BYTES_RE.test(q);
}

/**
 * 'strong': mnemonic followed by operands (`mov x0, x1`, `ldr w8, [x0`) or
 * a conditional branch (`b.eq`). 'weak': a bare mnemonic (`ret`, `bl`) that
 * could also be part of a name. null: not instruction-like.
 * @param {unknown} query
 * @returns {'strong' | 'weak' | null}
 */
export function asmQueryShape(query) {
  const q = String(query ?? '').trim();
  if (namedCallOperand(q)) return 'strong';
  if (!q || q.length > 80 || /[^\x20-\x7e]/.test(q)) return null;
  const m = /^([a-z][a-z0-9]*)(\.[a-z]{2})?(?:\s+(.*))?$/i.exec(q);
  if (!m) return null;
  const mn = m[1].toLowerCase();
  const cond = m[2] || '';
  const ops = m[3] || '';
  // Arm FEAT_HBC defines BC.<cond> (#5575). Unlike B, bare BC is not a mnemonic.
  if (cond) {
    const branch = mn === 'b' || mn === 'bc';
    return (branch && /^\.(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/i.test(cond)) ? 'strong' : null;
  }
  if (!MNEMONICS.has(mn)) return null;
  if (!ops) return 'weak';
  return (OPERAND_RE.test(' ' + ops) || /,/.test(ops)) ? 'strong' : null;
}
