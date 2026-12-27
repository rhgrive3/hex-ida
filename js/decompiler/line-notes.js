/**
 * Plain-language notes for one line of decompiled pseudo-C.
 *
 * Pure and deterministic. A note only restates what the line itself says
 * (no guessing about intent), so it is safe to show next to every line of
 * the faithful line-by-line view. Lines that need no explanation (`{`, `}`)
 * and lines the patterns do not understand get no note.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

const SIZE_OF = new Map([
  ['uint8', 1], ['uint8_t', 1], ['int8', 1], ['int8_t', 1], ['_BYTE', 1], ['char', 1], ['__int8', 1], ['unsigned __int8', 1], ['bool', 1],
  ['uint16', 2], ['uint16_t', 2], ['int16', 2], ['int16_t', 2], ['_WORD', 2], ['short', 2], ['__int16', 2], ['unsigned __int16', 2],
  ['uint32', 4], ['uint32_t', 4], ['int32', 4], ['int32_t', 4], ['_DWORD', 4], ['int', 4], ['unsigned int', 4], ['float', 4],
  ['uint64', 8], ['uint64_t', 8], ['int64', 8], ['int64_t', 8], ['_QWORD', 8], ['__int64', 8], ['unsigned __int64', 8], ['double', 8], ['uintptr_t', 8],
  ['uint128', 16], ['int128', 16], ['_OWORD', 16], ['__int128', 16], ['unsigned __int128', 16],
]);
const NOT_CALLS = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof', '__hex_u32_to_f32', '__hex_u64_to_f64', '__hex_f32_to_u32', '__hex_f64_to_u64']);
const MAX_EXPR = 36;
const CALLEE_SAVED = /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/;

// Hoisted module-level regexes (zero per-line RegExp compilation)
const PLAIN_CAST_RE = /\(\s*(?:(?:unsigned|signed|const|volatile)\s+)*(?:u?int(?:8|16|32|64|128)(?:_t)?|u?intptr_t|size_t|__int(?:8|16|32|64|128)|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|char|short|long|double|float|bool|void)(?:\s*\*+)?\s*\)\s*/g;
const PLAIN_SUFFIX_RE = /\b(0[xX][0-9A-Fa-f]+|\d+)(?:ULL|ull|uLL|LL|ll|UL|ul|U|u)\b/g;
const PLAIN_PAREN_ATOM_RE = /\(\s*([A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+|\d+)\s*\)/g;
const MULTI_WS_RE = /\s+/g;
const TRAILING_PTR_RE = /\s*\*+\s*$/;
const MEM_ACCESS_RE = /^\*\s*\(\s*([A-Za-z_][\w ]*?)\s*\*\s*\)\s*(.+)$/;
const CALLEE_RE = /([A-Za-z_][A-Za-z0-9_:.$]*)\s*\(/g;
const CAST_PREFIX_TYPE_RE = /^(?:unsigned|signed|u?int|_|double|float|char|short|long|void|bool)/;
const TRAILING_CLOSE_PAREN_RE = /\)\s*$/;
const TYPE_NAME_RE = /^(?:u?int(?:8|16|32|64|128)(?:_t)?|uintptr_t|size_t|_[A-Z]+|double|float|char|short|long|void|bool|unsigned|signed)$/;
const NEGATED_PAREN_RE = /^!\(.*\)$/;
const LOGIC_OR_TERNARY_RE = /&&|\|\||\?/;
const IDENT_ONLY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NEG_IDENT_RE = /^![A-Za-z_][A-Za-z0-9_]*$/;
const HEX_VIEW_RE = /^__hex_|^\(double\)__hex_/;
const VEC_CALL_RE = /^v[a-z]+q?_[us]\d+\(/;
const VEC_VAR_RE = /__vr|__acc/;
const SELF_OP_TAIL_RE = /^\s*([-+*&|^]|<<|>>)\s*(.+)$/;
const TERNARY_CHARS_RE = /[?:]/;
const NUM_LITERAL_RE = /^(?:0[xX][0-9A-Fa-f]+|-?\d+)$/;
const LOCAL_SP_RE = /^local_sp_[0-9A-Fa-f]+$/;
const NARROW_32_RE = /\(\s*(?:u?int32(?:_t)?|uint32|unsigned int|int)\s*\)/;
const LEADING_NARROW_32_RE = /^\(\s*(?:u?int32(?:_t)?|uint32|unsigned int|int)\s*\)/;
const STRING_ADDR_RE = /\b(0[xX][0-9A-Fa-f]{3,}[uUlL]*|(?:global|unk)_[0-9A-Fa-f]{3,})\b/g;

const PRELUDE_SKIP_RE = /^#|^typedef\b|^static\s+inline\b/;
const ASM_RE = /^__asm\b/;
const VEC_BLOCK_RE = /^\{\s*(?:uint128|u?int\d+_t)\s+__(?:vr|acc)\b/;
const LABEL_ONLY_RE = /^[A-Za-z_][A-Za-z0-9_]*:$/;
const CASE_RE = /^case\b.*:$/;
const CASE_STRIP_RE = /^case\s+|:$/g;
const DEFAULT_RE = /^default\s*:$/;
const BREAK_RE = /^break\s*;$/;
const CONTINUE_RE = /^continue\s*;$/;
const GOTO_RE = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/;
const DO_OPEN_RE = /^do\s*\{$/;
const DO_WHILE_RE = /^\}\s*while\s*\((.*)\)\s*;$/;
const RETURN_RE = /^return\b\s*(.*?)\s*;$/;
const CTRL_HEAD_RE = /^(\}\s*)?(else\s+if|if|while|for|switch)\s*\(/;
const REST_RETURN_RE = /^(?:\{\s*)?(?:[^{};]*;)*\s*return\b/;
const REST_RETURN_VAL_RE = /return\b\s*([^;]*);/;
const ELSE_RE = /^(?:\}\s*)?else\b/;
const DECL_RE = /^((?:(?:const|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*(?:\s*\*+)?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([^,;]+))?(,[^;]*)?;$/;
const DECL_NOT_TYPE_RE = /^(?:return|goto|else|case)$/;
const ARG_INIT_RE = /^a(\d+)$/;
const ZERO_INIT_RE = /^0(?:\.0)?$/;
const STORE_RE = /^(\*\s*\(\s*[A-Za-z_][\w ]*?\s*\*\s*\)\s*.+?)\s*=(?!=)\s*(.+);$/;
const INC_RE = /^(?:(\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(\+\+|--))\s*;$/;
const COMP_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(<<|>>|[-+*&|^])=\s*(.+);$/;
const ASG_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/;
const CALL_START_RE = /^\(*[A-Za-z_(]/;
const TOKI_END_RE = /とき$/;
const WHEN_START_RE = /^when/;

function note(ja, en) { return { ja, en }; }

function matchParen(s, open) {
  let depth = 0;
  let quote = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (quote) {
      if (ch === 92 /* '\\' */) { i++; continue; }
      if (ch === quote) quote = 0;
      continue;
    }
    if (ch === 34 /* '"' */ || ch === 39 /* "'" */) { quote = ch; continue; }
    if (ch === 40 /* '(' */) depth++;
    else if (ch === 41 /* ')' */ && --depth === 0) return i;
  }
  return -1;
}

function stripComment(text) {
  const slashIdx = text.indexOf('//');
  const blockIdx = text.indexOf('/*');
  if (slashIdx === -1 && blockIdx === -1) return text.trim();
  if (blockIdx === -1) {
    const dq = text.indexOf('"');
    const sq = text.indexOf("'");
    if ((dq === -1 || dq > slashIdx) && (sq === -1 || sq > slashIdx)) {
      return text.slice(0, slashIdx).trim();
    }
  }
  const len = text.length;
  let out = '';
  for (let i = 0; i < len; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < len && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      j = Math.min(len, j + 1);
      out += text.slice(i, j);
      i = j - 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') break;
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 1;
      continue;
    }
    out += c;
  }
  return out.trim();
}

/** Drops casts and address plumbing so the note shows the values, not the C typing. */
function plain(expr) {
  let s = String(expr).trim();
  if (!s) return s;
  if (s.includes('(')) {
    s = s.replace(PLAIN_CAST_RE, '');
  }
  s = s.replace(PLAIN_SUFFIX_RE, '$1');
  if (s.includes('(')) {
    for (let guard = 0; guard < 8; guard++) {
      const next = s.replace(PLAIN_PAREN_ATOM_RE, (m, atom, off, str) => {
        if (off > 0 && /[A-Za-z0-9_$.]/.test(str[off - 1])) return m;
        return atom;
      });
      if (next === s) break;
      s = next;
    }
  }
  return unwrapGrouping(s.replace(MULTI_WS_RE, ' ').trim());
}

// REG-NOTE-CAST (tests/decompiler/line-notes.test.mjs): for x = 256,
// (uint8_t)x == 0 is true even though x == 0 is false. Only remove
// enclosing parentheses when describing a branch, keeping typed operands.
function unwrapGrouping(s) {
  while (s.charCodeAt(0) === 40 /* '(' */ && matchParen(s, 0) === s.length - 1) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function short(expr) {
  const s = plain(expr);
  return s.length > MAX_EXPR ? null : s;
}

function sizeOfType(t) {
  const str = String(t);
  const direct = SIZE_OF.get(str);
  if (direct !== undefined) return direct;
  return SIZE_OF.get(str.replace(TRAILING_PTR_RE, '').replace(MULTI_WS_RE, ' ').trim()) ?? null;
}

/** `*(T *)addr` when the whole expression is one memory access. */
function memAccess(expr) {
  const s = String(expr).trim();
  if (s.charCodeAt(0) !== 42 /* '*' */) return null;
  const m = MEM_ACCESS_RE.exec(s);
  if (!m) return null;
  const size = sizeOfType(m[1]);
  if (size == null || hasTopLevelBinaryOp(m[2])) return null;
  return { size, addr: m[2] };
}

function stripStringLiterals(s) {
  if (!s.includes('"') && !s.includes("'")) return s;
  return s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function calleeOf(expr) {
  if (!expr.includes('(')) return null;
  const clean = stripStringLiterals(expr);
  if (!clean.includes('(')) return null;
  CALLEE_RE.lastIndex = 0;
  let m;
  while ((m = CALLEE_RE.exec(clean)) !== null) {
    const name = m[1];
    if (NOT_CALLS.has(name)) continue;
    // a cast like `(uint32_t)(x)` is `)(`, not `name(`
    const before = clean.slice(0, m.index).trimEnd();
    if (before.endsWith('(') && CAST_PREFIX_TYPE_RE.test(name) && clean[m.index + m[0].length - 1] === '(' && TRAILING_CLOSE_PAREN_RE.test(clean.slice(m.index, m.index + m[0].length - 1))) continue;
    if (TYPE_NAME_RE.test(name)) continue;
    return name;
  }
  return null;
}

function bytes(n) {
  return { ja: `${n} バイト`, en: `${n} byte${n === 1 ? '' : 's'}` };
}

const CMP_WORDS = [
  ['<=', 'が', '以下の', 'is at most'],
  ['>=', 'が', '以上の', 'is at least'],
  ['==', 'が', 'と等しい', 'equals'],
  ['!=', 'が', 'と等しくない', 'differs from'],
  ['<', 'が', 'より小さい', 'is less than'],
  ['>', 'が', 'より大きい', 'is greater than'],
];
const CMP_BY_OP = Object.fromEntries(CMP_WORDS.map((entry) => [entry[0], entry]));

/** `x0 == 0` -> "x0 が 0 のとき". Only simple single comparisons are put in words. */
const INVERSE = { '==': '!=', '!=': '==' };

function conditionWords(cond) {
  // REG-READER-FLOW: only verbalise a pair of atomic tests. Splitting
  // a || b && c as (a || b) && c would describe the wrong branch.
  const pair = /^([\w !<>=]+?)(&&|\|\|)([\w !<>=]+)$/.exec(cond.trim());
  if (pair) {
    const a = conditionWords(pair[1]);
    const b = conditionWords(pair[3]);
    if (!a || !b) return null;
    const both = pair[2] === '&&';
    return note(
      a.ja.replace(TOKI_END_RE, '') + (both ? '、かつ ' : '、または ') + b.ja,
      a.en + (both ? ' and ' : ' or ') + b.en.replace(/^when /, ''),
    );
  }
  let c = unwrapGrouping(cond.trim());
  let negate = false;
  if (NEGATED_PAREN_RE.test(c) && matchParen(c, 1) === c.length - 1) { negate = true; c = unwrapGrouping(c.slice(2, -1).trim()); }
  if (LOGIC_OR_TERNARY_RE.test(c)) return null;
  for (let i = 0; i < CMP_WORDS.length; i++) {
    const op0 = CMP_WORDS[i][0];
    if (!c.includes(op0)) continue;
    const parts = splitOnce(c, op0);
    if (!parts) continue;
    const [lhs, rhs] = parts.map(unwrapGrouping);
    if (lhs.length > MAX_EXPR || rhs.length > MAX_EXPR) return null;
    // Negating an ordered comparison includes unordered (NaN) values.
    // Operand types may be unknown, so preserve the original predicate.
    if (negate && !INVERSE[op0]) {
      // Retain grouping, but not arbitrary padding around the operator.
      if (parts.some(part => part.length > MAX_EXPR)) return null;
      const predicate = parts.join(` ${op0} `);
      return note(`「${predicate}」が成り立たないとき`, `when (${predicate}) is false`);
    }
    const op = negate ? INVERSE[op0] : op0;
    const [, , ja, en] = CMP_BY_OP[op];
    if (op === '==' && rhs === '0') return note(`${lhs} が 0 のとき`, `when ${lhs} is 0`);
    if (op === '!=' && rhs === '0') return note(`${lhs} が 0 でないとき`, `when ${lhs} is not 0`);
    return note(`${lhs} が ${rhs} ${ja}とき`, `when ${lhs} ${en} ${rhs}`);
  }
  if (NEG_IDENT_RE.test(c) || /^!\s*\(/.test(c)) {
    negate = !negate;
    c = unwrapGrouping(c.slice(1).trim());
  }
  // Recognize a cast of a single name, but quote the original operand.
  if (IDENT_ONLY_RE.test(c) || (c.length <= MAX_EXPR && c.startsWith('(') &&
      IDENT_ONLY_RE.test(unwrapGrouping(c.replace(PLAIN_CAST_RE, ''))))) {
    return negate ? note(`${c} が 0 のとき`, `when ${c} is 0`)
      : note(`${c} が 0 でないとき`, `when ${c} is not 0`);
  }
  return null;
}

// Only the middle clause tests for exit. Skip quoted semicolons and
// nested expressions, e.g. for (i = init("x;"); ; ++i).
function missingForTest(header) {
  let first = -1;
  for (let i = 0; i < header.length; ++i) {
    const ch = header[i];
    if (ch === '"' || ch === "'") {
      while (++i < header.length && header[i] !== ch) if (header[i] === '\\') ++i;
    } else if (ch === '(') {
      i = matchParen(header, i);
      if (i < 0) return false;
    } else if (ch === ';') {
      if (first >= 0) return !header.slice(first + 1, i).trim();
      first = i;
    }
  }
  return false;
}

function splitOnce(s, op) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0 && s.startsWith(op, i)) {
      const prev = s[i - 1];
      const next = s[i + op.length];
      if ((op === '<' || op === '>') && (next === '=' || next === op || prev === op || prev === '-')) continue;
      if ((op === '<=' || op === '>=') && (prev === '<' || prev === '>')) continue;
      const lhs = s.slice(0, i).trim();
      const rhs = s.slice(i + op.length).trim();
      if (!lhs || !rhs) return null;
      return [lhs, rhs];
    }
  }
  return null;
}

function whenPrefix(cond) {
  const w = conditionWords(cond);
  return w ?? note('条件が成り立つとき', 'when the condition holds');
}

function returnNote(value) {
  if (value == null || value === '') return note('関数を終える', 'leave the function');
  const direct = /^\*\s*([A-Za-z_]\w*)$/.exec(value);
  if (direct) return note(`${direct[1]} が指す場所から値を読んで返す`, `read the value at ${direct[1]} and return it`);
  const load = memAccess(value);
  if (load) {
    const n = bytes(load.size);
    return note(`メモリから ${n.ja}読んで返す`, `read ${n.en} from memory and return the value`);
  }
  const choice = /^([\w !<>=]+)\?\s*(\w+)\s*:\s*(\w+)$/.exec(value);
  if (choice) {
    const test = conditionWords(choice[1]);
    if (test) return note(`${test.ja}は ${choice[2]}、それ以外は ${choice[3]} を返す`,
      `${test.en}, return ${choice[2]}, otherwise ${choice[3]}`);
  }
  // A narrowing return (uint32_t)x need not return x.
  const v = value.length <= MAX_EXPR ? value : null;
  return v
    ? note(`${v} を返して関数を終える`, `return ${v} and leave`)
    : note('計算した値を返して関数を終了します。', 'return the computed value and leave');
}

function hasTopLevelBinaryOp(exprText) {
  let depth = 0;
  let quote = 0;
  for (let i = 0; i < exprText.length; i++) {
    const ch = exprText[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch.charCodeAt(0) === quote) quote = 0;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch.charCodeAt(0); continue; }
    if (ch === '(' || ch === '[') { depth++; continue; }
    if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    if (ch === '?' || ch === ':' || ch === ',' || ch === '=' || ch === '/' || ch === '%'
      || ch === '*' || ch === '&' || ch === '|' || ch === '^' || ch === '<' || ch === '>') {
      return true;
    }
    if (ch === '+' || ch === '-') {
      // Allow a leading unary sign (e.g. `-1`), reject binary `+`/`-`.
      if (i > 0) return true;
    }
  }
  return false;
}

function selfOpNote(lhs, op, kJa, kEn = kJa) {
  switch (op) {
    case '+': return note(`${lhs} に ${kJa} を足す`, `add ${kEn} to ${lhs}`);
    case '-': return note(`${lhs} から ${kJa} を引く`, `subtract ${kEn} from ${lhs}`);
    case '*': return note(`${lhs} に ${kJa} を掛ける`, `multiply ${lhs} by ${kEn}`);
    case '&': return note(`${lhs} を ${kJa} でマスクします（必要なビットを残します）。`, `mask ${lhs} with ${kEn}`);
    case '|': return note(`${lhs} に ${kJa} のビットを立てる`, `set the bits of ${kEn} in ${lhs}`);
    case '^': return note(`${lhs} と ${kJa} の排他的論理和をとる`, `xor ${lhs} with ${kEn}`);
    case '<<': return note(`${lhs} を ${kJa} ビット左へずらす`, `shift ${lhs} left by ${kEn}`);
    case '>>': return note(`${lhs} を ${kJa} ビット右へずらす`, `shift ${lhs} right by ${kEn}`);
    default: return null;
  }
}

function assignNote(lhs, rhs) {
  const r = rhs.trim();
  const direct = /^\*\s*([A-Za-z_]\w*)$/.exec(r);
  if (direct) return note(`${direct[1]} が指す場所から値を読み込み、${lhs} に格納します。`, `read the value at ${direct[1]} into ${lhs}`);
  const mem = memAccess(r);
  if (mem) {
    const a = short(mem.addr);
    const b = bytes(mem.size);
    return a
      ? note(`${a} の場所から ${b.ja}読み、${lhs} に入れる`, `read ${b.en} at ${a} into ${lhs}`)
      : note(`メモリから ${b.ja}読み、${lhs} に入れる`, `read ${b.en} from memory into ${lhs}`);
  }
  if (HEX_VIEW_RE.test(r)) return note(`${lhs} は同じレジスタの別表現（浮動小数点）です。`, `${lhs} is another view of the same register`);
  if (VEC_CALL_RE.test(r) || VEC_VAR_RE.test(r)) return note(`ベクトル演算（複数の値をまとめて計算）の結果を ${lhs} に格納します。`, `vector (multi-lane) result into ${lhs}`);
  const callee = calleeOf(r);
  if (callee) return note(`${callee} を呼び、戻り値を ${lhs} に入れる`, `call ${callee}; keep its result in ${lhs}`);
  const p = plain(r);
  if (p.startsWith(lhs) && (p.length === lhs.length || !/[A-Za-z0-9_]/.test(p[lhs.length]))) {
    const self = SELF_OP_TAIL_RE.exec(p.slice(lhs.length));
    if (self && !TERNARY_CHARS_RE.test(self[2]) && !hasTopLevelBinaryOp(self[2].trim())) {
      const rhsTerm = self[2].trim();
      const kJa = rhsTerm.length <= MAX_EXPR ? rhsTerm : '値';
      const kEn = rhsTerm.length <= MAX_EXPR ? rhsTerm : 'a value';
      return selfOpNote(lhs, self[1], kJa, kEn);
    }
  }
  if (NUM_LITERAL_RE.test(p)) return note(`${lhs} に ${p} を入れる`, `set ${lhs} to ${p}`);
  if (LOCAL_SP_RE.test(lhs) && CALLEE_SAVED.test(p)) return note(`${p} を退避します（関数の終了時に復元します）。`, `save ${p} (restored before returning)`);
  if (CALLEE_SAVED.test(lhs) && LOCAL_SP_RE.test(p)) return note(`退避しておいた ${lhs} を元に戻す`, `restore the saved ${lhs}`);
  if (IDENT_ONLY_RE.test(p)) {
    const narrow = NARROW_32_RE.test(r);
    return narrow
      ? note(`${p} の下位 32 ビットを ${lhs} に入れる`, `copy the low 32 bits of ${p} into ${lhs}`)
      : note(`${p} の値を ${lhs} に写す`, `copy ${p} into ${lhs}`);
  }
  if (p.includes('?') && p.includes(':')) return note(`条件で値を選び、${lhs} に入れる`, `choose a value by condition into ${lhs}`);
  const s = p.length <= MAX_EXPR ? p : null;
  const w32 = LEADING_NARROW_32_RE.test(r);
  if (s && w32) return note(`${s} を計算し、下位 32 ビットを ${lhs} に格納します。`, `compute ${s}; keep the low 32 bits in ${lhs}`);
  return s
    ? note(`${s} を計算して ${lhs} に入れる`, `compute ${s} into ${lhs}`)
    : note(`計算した値を ${lhs} に入れる`, `store the computed value in ${lhs}`);
}

/**
 * @param {string} text one line of pseudo-C
 * @param {{ stringAt?: ((literal: string) => string | null) & {addressEvidenceOnly?: boolean} }} [options]
 * @returns {{ ja: string, en: string } | null}
 */
export function explainDecompiledLine(text, options = {}) {
  const stripped = stripComment(String(text ?? ''));
  const base = explainLineStripped(stripped);
  if (typeof options?.stringAt !== 'function') return base;
  // REG-ELF-DISPLAY-STRINGS: native and legacy spellings share the
  // same verified address map. Leave unrelated lookup callbacks alone.
  const includeUnk = options.stringAt.addressEvidenceOnly === true;
  if (!stripped.includes('0x') && !stripped.includes('0X') && !stripped.includes('global_') &&
      !(includeUnk && stripped.includes('unk_'))) return base;
  let scanText = stripped;
  if (stripped.includes('"') || stripped.includes("'")) {
    let buf = '';
    for (let i = 0; i < stripped.length; i++) {
      const c = stripped[i];
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < stripped.length && stripped[j] !== c) j += stripped[j] === '\\' ? 2 : 1;
        buf += ' ';
        i = Math.min(stripped.length - 1, j);
        continue;
      }
      buf += c;
    }
    scanText = buf;
  }
  let hitLit = null;
  let str = null;
  STRING_ADDR_RE.lastIndex = 0;
  let m;
  while ((m = STRING_ADDR_RE.exec(scanText)) !== null) {
    if (!includeUnk && m[1].startsWith('unk_')) continue;
    const found = options.stringAt(m[1]);
    if (found != null) { hitLit = m[1]; str = found; break; }
  }
  if (str == null) return base;
  const shown = str.length > 40 ? str.slice(0, 40) + '…' : str;
  const lit = JSON.stringify(shown);
  if (!base) return note(`${hitLit} は文字列 ${lit} の場所`, `${hitLit} is the string ${lit}`);
  return note(`${base.ja}（${hitLit} は文字列 ${lit}）`, `${base.en} (${hitLit} is the string ${lit})`);
}

function explainLineStripped(t) {
  if (!t || t === '{' || t === '}' || t === ';' || t === '};') return null;
  const c0 = t.charCodeAt(0);
  if (c0 === 35 /* '#' */ || PRELUDE_SKIP_RE.test(t)) return null;

  if (c0 === 95 /* '_' */ && ASM_RE.test(t)) return note('C 言語へ変換できなかった命令です（そのまま残しています）。', 'an instruction that could not be written as C');
  if (c0 === 123 /* '{' */ && VEC_BLOCK_RE.test(t)) return note('ベクトル命令（複数の値をまとめて計算します）。', 'a vector instruction (several lanes at once)');

  const lastCh = t.charCodeAt(t.length - 1);
  if (lastCh === 58 /* ':' */) {
    if (c0 === 100 /* 'd' */ && DEFAULT_RE.test(t)) return note('どの case にも一致しない場合の分岐先です。', 'when no case matches');
    if (LABEL_ONLY_RE.test(t)) return note(`飛び先ラベル ${t.slice(0, -1)}（goto のジャンプ先です）。`, `jump target ${t.slice(0, -1)}`);
    if (c0 === 99 /* 'c' */ && CASE_RE.test(t)) {
      const val = plain(t.replace(CASE_STRIP_RE, ''));
      return note(`値が ${val} のとき`, `when the value is ${val}`);
    }
  }

  if (lastCh === 59 /* ';' */) {
    if (c0 === 98 /* 'b' */ && BREAK_RE.test(t)) return note('ここで抜ける', 'leave the switch or loop');
    if (c0 === 99 /* 'c' */ && CONTINUE_RE.test(t)) return note('次の繰り返しへ進む', 'go to the next iteration');
    if (c0 === 103 /* 'g' */) {
      const gm = GOTO_RE.exec(t);
      if (gm) return note(`${gm[1]} へ飛ぶ`, `jump to ${gm[1]}`);
    }
    if (c0 === 125 /* '}' */) {
      const dw = DO_WHILE_RE.exec(t);
      if (dw) {
        const w = conditionWords(dw[1]);
        return w ? note(`${w.ja.replace(TOKI_END_RE, '間')}、do へ戻って繰り返す`, `repeat from do ${w.en.replace(WHEN_START_RE, 'while')}`) : note('条件が成り立つ間、do へ戻って繰り返します。', 'repeat from do while the condition holds');
      }
    }
    if (c0 === 114 /* 'r' */) {
      const rm = RETURN_RE.exec(t);
      if (rm) return returnNote(rm[1]);
    }
  } else if (c0 === 100 /* 'd' */ && DO_OPEN_RE.test(t)) {
    return note('ここから繰り返しを開始します（最低 1 回実行されます）。', 'start of a loop (runs at least once)');
  }

  if (c0 === 105 /* 'i' */ || c0 === 101 /* 'e' */ || c0 === 119 /* 'w' */ || c0 === 102 /* 'f' */ || c0 === 115 /* 's' */ || c0 === 125 /* '}' */) {
    const head = CTRL_HEAD_RE.exec(t);
    if (head) {
      const open = head[0].length - 1;
      const close = matchParen(t, open);
      if (close < 0) return null;
      const cond = t.slice(open + 1, close);
      const rest = t.slice(close + 1).trim();
      const kw = head[2];
      if (kw === 'switch') {
        const value = unwrapGrouping(cond.trim());
        const v = value.length <= MAX_EXPR ? value : null;
        return note(`${v ?? '値'} によって行き先を分ける`, `branch on ${v ?? 'a value'}`);
      }
      if ((kw === 'for' && missingForTest(cond)) || (kw === 'while' && cond.trim() === '1')) {
        return note('終了条件がないため、内部の分岐で抜けるまで繰り返します。', 'no exit test here, repeat until control leaves the loop');
      }
      if (kw === 'for') return note('括弧内は順に、初期化・継続条件・更新処理です。', 'the three parts are setup, the test to continue, and the update');
      const w = whenPrefix(cond);
      if (kw === 'while') return note(`${w.ja.replace(TOKI_END_RE, '間')}、繰り返す`, `repeat ${w.en.replace(WHEN_START_RE, 'while')}`);
      const pre = kw === 'else if' ? note('そうでなく、', 'otherwise, ') : note('', '');
      if (!rest || rest === '{') return note(`${pre.ja}${w.ja}だけ、次の { } を実行する`, `${pre.en}${w.en}: run the next block`);
      if (REST_RETURN_RE.test(rest)) {
        const rv = REST_RETURN_VAL_RE.exec(rest);
        const r = returnNote(rv ? rv[1] : '');
        return note(`${pre.ja}${w.ja}、${r.ja}`, `${pre.en}${w.en}: ${r.en}`);
      }
      const g = GOTO_RE.exec(rest);
      if (g) return note(`${pre.ja}${w.ja}、${g[1]} へ飛ぶ`, `${pre.en}${w.en}: jump to ${g[1]}`);
      return note(`${pre.ja}${w.ja}だけ実行する`, `${pre.en}${w.en}: run it`);
    }
    if ((c0 === 101 /* 'e' */ || c0 === 125 /* '}' */) && ELSE_RE.test(t)) {
      return note('上の条件が成り立たないとき', 'when the condition above does not hold');
    }
  }

  if (lastCh !== 59 /* ';' */) return null;

  // declarations: `T a = a1;`, `T a = 0, b = 0;`, `T a;`
  if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95) {
    const decl = DECL_RE.exec(t);
    if (decl && !DECL_NOT_TYPE_RE.test(decl[1].trim())) {
      const [, , name, init, more] = decl;
      if (!more && init && init.trim().startsWith('*')) return assignNote(name, init);
      const arg = init && ARG_INIT_RE.exec(init.trim());
      if (arg && !more) return note(`${arg[1]} 番目の引数を ${name} に置く`, `argument ${arg[1]} goes into ${name}`);
      if (more || init == null) return note('作業用の変数を用意する', 'declare working variables');
      if (ZERO_INIT_RE.test(plain(init))) return note(`作業用変数 ${name} を用意します（初期値 0）。`, `declare ${name} (starts at 0)`);
      return note(`${name} を用意して最初の値を入れる`, `declare ${name} with a first value`);
    }
  }

  // memory store
  if (c0 === 42 /* '*' */) {
    const direct = /^\*\s*([A-Za-z_]\w*)\s*=\s*(\w+);$/.exec(t);
    if (direct) return note(`${direct[1]} が指す場所に ${direct[2]} を書き込む`, `write ${direct[2]} to the address in ${direct[1]}`);
    const store = STORE_RE.exec(t);
    if (store) {
      const mem = memAccess(store[1]);
      if (mem) {
        const a = short(mem.addr);
        const b = bytes(mem.size);
        const v = short(store[2]);
        if (a && v) return note(`${a} の場所へ ${v} を ${b.ja}書き込む`, `write ${v} (${b.en}) to ${a}`);
        if (a) return note(`${a} の場所へ ${b.ja}書き込む`, `write ${b.en} to ${a}`);
        return note(`メモリへ ${b.ja}書き込む`, `write ${b.en} to memory`);
      }
    }
  }
  const inc = INC_RE.exec(t);
  if (inc) {
    const name = inc[2] || inc[3];
    return (inc[1] || inc[4]) === '++' ? note(`${name} を 1 増やす`, `add 1 to ${name}`) : note(`${name} を 1 減らす`, `subtract 1 from ${name}`);
  }
  if (t.includes('=')) {
    const comp = COMP_RE.exec(t);
    if (comp) return assignNote(comp[1], `${comp[1]} ${comp[2]} ${comp[3]}`);
    const asg = ASG_RE.exec(t);
    if (asg) return assignNote(asg[1], asg[2]);
  }
  const call = calleeOf(t);
  if (call && CALL_START_RE.test(t)) return note(`${call} を呼ぶ`, `call ${call}`);
  return null;
}

/** Adds a `note` to line objects that have none. Never overwrites an existing note. */
export function withLineNotes(lines, lang = 'ja', options = {}) {
  if (!Array.isArray(lines)) return [];
  const isEn = lang === 'en';
  const len = lines.length;
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const line = lines[i];
    if (!line || typeof line !== 'object' || line.note || line.kind === 'blank' || line.kind === 'sig') {
      out[i] = line;
      continue;
    }
    const n = explainDecompiledLine(line.text, options);
    out[i] = n ? { ...line, note: isEn ? n.en : n.ja } : line;
  }
  return out;
}
