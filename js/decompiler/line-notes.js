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

function note(ja, en) { return { ja, en }; }

function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function stripComment(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') break;
    out += c;
  }
  return out.trim();
}

/** Drops casts and address plumbing so the note shows the values, not the C typing. */
function plain(expr) {
  let s = String(expr).trim();
  s = s.replace(/\(\s*(?:(?:unsigned|signed|const|volatile)\s+)*(?:u?int(?:8|16|32|64|128)(?:_t)?|u?intptr_t|size_t|__int(?:8|16|32|64|128)|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|char|short|long|double|float|bool|void)(?:\s*\*+)?\s*\)\s*/g, '');
  s = s.replace(/\b(0[xX][0-9A-Fa-f]+|\d+)(?:ULL|ull|uLL|LL|ll|UL|ul|U|u)\b/g, '$1');
  for (let guard = 0; guard < 8; guard++) {
    const next = s.replace(/\(\s*([A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+|\d+)\s*\)/g, '$1');
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\s+/g, ' ').trim();
  while (s.startsWith('(') && matchParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
  return s;
}

function short(expr) {
  const s = plain(expr);
  return s.length > MAX_EXPR ? null : s;
}

function sizeOfType(t) {
  return SIZE_OF.get(String(t).replace(/\s*\*+\s*$/, '').replace(/\s+/g, ' ').trim()) ?? null;
}

/** `*(T *)addr` when the whole expression is one memory access. */
function memAccess(expr) {
  const m = /^\*\s*\(\s*([A-Za-z_][\w ]*?)\s*\*\s*\)\s*(.+)$/.exec(String(expr).trim());
  if (!m) return null;
  const size = sizeOfType(m[1]);
  if (size == null) return null;
  return { size, addr: m[2] };
}

function calleeOf(expr) {
  const re = /([A-Za-z_][A-Za-z0-9_:.$]*)\s*\(/g;
  let m;
  while ((m = re.exec(expr)) !== null) {
    const name = m[1];
    if (NOT_CALLS.has(name)) continue;
    // a cast like `(uint32_t)(x)` is `)(`, not `name(`
    const before = expr.slice(0, m.index).trimEnd();
    if (before.endsWith('(') && /^(?:unsigned|signed|u?int|_|double|float|char|short|long|void|bool)/.test(name) && expr[m.index + m[0].length - 1] === '(' && /\)\s*$/.test(expr.slice(m.index, m.index + m[0].length - 1))) continue;
    if (/^(?:u?int(?:8|16|32|64|128)(?:_t)?|uintptr_t|size_t|_[A-Z]+|double|float|char|short|long|void|bool|unsigned|signed)$/.test(name)) continue;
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

/** `x0 == 0` -> "x0 が 0 のとき". Only simple single comparisons are put in words. */
const INVERSE = { '<=': '>', '>=': '<', '==': '!=', '!=': '==', '<': '>=', '>': '<=' };

function conditionWords(cond) {
  let c = plain(cond);
  let negate = false;
  if (/^!\(.*\)$/.test(c) && matchParen(c, 1) === c.length - 1) { negate = true; c = c.slice(2, -1).trim(); }
  if (/&&|\|\||\?/.test(c)) return null;
  for (const [op0] of CMP_WORDS) {
    const parts = splitOnce(c, op0);
    if (!parts) continue;
    const op = negate ? INVERSE[op0] : op0;
    const [, , ja, en] = CMP_WORDS.find((x) => x[0] === op);
    const [lhs, rhs] = parts;
    if (lhs.length > 24 || rhs.length > 24) return null;
    if (op === '==' && rhs === '0') return note(`${lhs} が 0 のとき`, `when ${lhs} is 0`);
    if (op === '!=' && rhs === '0') return note(`${lhs} が 0 でないとき`, `when ${lhs} is not 0`);
    return note(`${lhs} が ${rhs} ${ja}とき`, `when ${lhs} ${en} ${rhs}`);
  }
  if (negate) c = `!${c}`;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(c)) return note(`${c} が 0 でないとき`, `when ${c} is not 0`);
  if (/^![A-Za-z_][A-Za-z0-9_]*$/.test(c)) return note(`${c.slice(1)} が 0 のとき`, `when ${c.slice(1)} is 0`);
  return null;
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
  const v = short(value);
  return v
    ? note(`${v} を返して関数を終える`, `return ${v} and leave`)
    : note('計算した値を返して関数を終える', 'return the computed value and leave');
}

function assignNote(lhs, rhs) {
  const r = rhs.trim();
  const mem = memAccess(r);
  if (mem) {
    const a = short(mem.addr);
    const b = bytes(mem.size);
    return a
      ? note(`${a} の場所から ${b.ja}読み、${lhs} に入れる`, `read ${b.en} at ${a} into ${lhs}`)
      : note(`メモリから ${b.ja}読み、${lhs} に入れる`, `read ${b.en} from memory into ${lhs}`);
  }
  if (/^__hex_|^\(double\)__hex_/.test(r)) return note(`${lhs} は同じレジスタの別の見え方（浮動小数点）`, `${lhs} is another view of the same register`);
  if (/^v[a-z]+q?_[us]\d+\(/.test(r) || /__vr|__acc/.test(r)) return note(`ベクトル計算（複数の値をまとめて計算）の結果を ${lhs} に入れる`, `vector (multi-lane) result into ${lhs}`);
  const callee = calleeOf(r);
  if (callee) return note(`${callee} を呼び、戻り値を ${lhs} に入れる`, `call ${callee}; keep its result in ${lhs}`);
  const p = plain(r);
  const self = new RegExp(String.raw`^${lhs.replace(/[$]/g, '\\$')}\s*([-+*&|^]|<<|>>)\s*(.+)$`).exec(p);
  if (self && !/[?:]/.test(self[2])) {
    const k = self[2].length <= MAX_EXPR ? self[2] : '値';
    const ops = {
      '+': [`${lhs} に ${k} を足す`, `add ${k} to ${lhs}`],
      '-': [`${lhs} から ${k} を引く`, `subtract ${k} from ${lhs}`],
      '*': [`${lhs} に ${k} を掛ける`, `multiply ${lhs} by ${k}`],
      '&': [`${lhs} を ${k} でマスクする（ビットを残す）`, `mask ${lhs} with ${k}`],
      '|': [`${lhs} に ${k} のビットを立てる`, `set the bits of ${k} in ${lhs}`],
      '^': [`${lhs} と ${k} の排他的論理和をとる`, `xor ${lhs} with ${k}`],
      '<<': [`${lhs} を ${k} ビット左へずらす`, `shift ${lhs} left by ${k}`],
      '>>': [`${lhs} を ${k} ビット右へずらす`, `shift ${lhs} right by ${k}`],
    }[self[1]];
    return note(ops[0], ops[1]);
  }
  if (/^(?:0[xX][0-9A-Fa-f]+|-?\d+)$/.test(p)) return note(`${lhs} に ${p} を入れる`, `set ${lhs} to ${p}`);
  if (/^local_sp_[0-9A-Fa-f]+$/.test(lhs) && CALLEE_SAVED.test(p)) return note(`${p} を退避する（関数の終わりで元に戻す）`, `save ${p} (restored before returning)`);
  if (CALLEE_SAVED.test(lhs) && /^local_sp_[0-9A-Fa-f]+$/.test(p)) return note(`退避しておいた ${lhs} を元に戻す`, `restore the saved ${lhs}`);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) {
    const narrow = /\(\s*(?:u?int32(?:_t)?|uint32|unsigned int|int)\s*\)/.test(r);
    return narrow
      ? note(`${p} の下位 32 ビットを ${lhs} に入れる`, `copy the low 32 bits of ${p} into ${lhs}`)
      : note(`${p} の値を ${lhs} に写す`, `copy ${p} into ${lhs}`);
  }
  if (/\?/.test(p) && /:/.test(p)) return note(`条件で値を選び、${lhs} に入れる`, `choose a value by condition into ${lhs}`);
  const s = p.length <= MAX_EXPR ? p : null;
  const w32 = /^\(\s*(?:u?int32(?:_t)?|uint32|unsigned int|int)\s*\)/.test(r);
  if (s && w32) return note(`${s} を計算し、下位 32 ビットを ${lhs} に入れる`, `compute ${s}; keep the low 32 bits in ${lhs}`);
  return s
    ? note(`${s} を計算して ${lhs} に入れる`, `compute ${s} into ${lhs}`)
    : note(`計算した値を ${lhs} に入れる`, `store the computed value in ${lhs}`);
}

/**
 * @param {string} text one line of pseudo-C
 * @param {{ stringAt?: (literal: string) => string | null }} [options]
 * @returns {{ ja: string, en: string } | null}
 */
export function explainDecompiledLine(text, options = {}) {
  const base = explainLine(text);
  if (typeof options?.stringAt !== 'function') return base;
  let hitLit = null;
  let str = null;
  for (const m of stripComment(String(text ?? '')).matchAll(/\b(0[xX][0-9A-Fa-f]{3,}[uUlL]*|global_[0-9A-Fa-f]{3,})\b/g)) {
    const found = options.stringAt(m[1]);
    if (found != null) { hitLit = m[1]; str = found; break; }
  }
  if (str == null) return base;
  const shown = str.length > 40 ? str.slice(0, 40) + '…' : str;
  const lit = JSON.stringify(shown);
  if (!base) return note(`${hitLit} は文字列 ${lit} の場所`, `${hitLit} is the string ${lit}`);
  return note(`${base.ja}（${hitLit} は文字列 ${lit}）`, `${base.en} (${hitLit} is the string ${lit})`);
}

function explainLine(text) {
  const t = stripComment(String(text ?? '').trim());
  if (!t || t === '{' || t === '}' || t === ';' || t === '};') return null;
  if (/^#|^typedef\b|^static\s+inline\b/.test(t)) return null;

  if (/^__asm\b/.test(t)) return note('C に直せなかった命令（そのまま残しています）', 'an instruction that could not be written as C');
  if (/^\{\s*(?:uint128|u?int\d+_t)\s+__(?:vr|acc)\b/.test(t)) return note('ベクトル命令（複数の値をまとめて計算）', 'a vector instruction (several lanes at once)');
  if (/^[A-Za-z_][A-Za-z0-9_]*:$/.test(t)) return note(`飛び先 ${t.slice(0, -1)}（goto でここへ来る）`, `jump target ${t.slice(0, -1)}`);
  if (/^case\b.*:$/.test(t)) return note(`値が ${plain(t.replace(/^case\s+|:$/g, ''))} のとき`, `when the value is ${plain(t.replace(/^case\s+|:$/g, ''))}`);
  if (/^default\s*:$/.test(t)) return note('どの case にも当たらないとき', 'when no case matches');
  if (/^break\s*;$/.test(t)) return note('ここで抜ける', 'leave the switch or loop');
  if (/^continue\s*;$/.test(t)) return note('次の繰り返しへ進む', 'go to the next iteration');
  const gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(t);
  if (gm) return note(`${gm[1]} へ飛ぶ`, `jump to ${gm[1]}`);
  if (/^do\s*\{$/.test(t)) return note('ここから繰り返す（最低 1 回は実行）', 'start of a loop (runs at least once)');
  const dw = /^\}\s*while\s*\((.*)\)\s*;$/.exec(t);
  if (dw) {
    const w = conditionWords(dw[1]);
    return w ? note(`${w.ja.replace(/とき$/, '間')}、do へ戻って繰り返す`, `repeat from do ${w.en.replace(/^when/, 'while')}`) : note('条件が成り立つ間、do へ戻って繰り返す', 'repeat from do while the condition holds');
  }
  const rm = /^return\b\s*(.*?)\s*;$/.exec(t);
  if (rm) return returnNote(rm[1]);

  const head = /^(\}\s*)?(else\s+if|if|while|for|switch)\s*\(/.exec(t);
  if (head) {
    const open = head[0].length - 1;
    const close = matchParen(t, open);
    if (close < 0) return null;
    const cond = t.slice(open + 1, close);
    const rest = t.slice(close + 1).trim();
    const kw = head[2];
    if (kw === 'switch') {
      const v = short(cond);
      return note(`${v ?? '値'} によって行き先を分ける`, `branch on ${v ?? 'a value'}`);
    }
    if (kw === 'for') return note('決まった回数だけ繰り返す', 'a counted loop');
    const w = whenPrefix(cond);
    if (kw === 'while') return note(`${w.ja.replace(/とき$/, '間')}、繰り返す`, `repeat ${w.en.replace(/^when/, 'while')}`);
    const pre = kw === 'else if' ? note('そうでなく、', 'otherwise, ') : note('', '');
    if (!rest || rest === '{') return note(`${pre.ja}${w.ja}だけ、次の { } を実行する`, `${pre.en}${w.en}: run the next block`);
    if (/^(?:\{\s*)?(?:[^{};]*;)*\s*return\b/.test(rest)) {
      const rv = /return\b\s*([^;]*);/.exec(rest);
      const r = returnNote(rv ? rv[1] : '');
      return note(`${pre.ja}${w.ja}、${r.ja}`, `${pre.en}${w.en}: ${r.en}`);
    }
    const g = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(rest);
    if (g) return note(`${pre.ja}${w.ja}、${g[1]} へ飛ぶ`, `${pre.en}${w.en}: jump to ${g[1]}`);
    return note(`${pre.ja}${w.ja}だけ実行する`, `${pre.en}${w.en}: run it`);
  }
  if (/^(?:\}\s*)?else\b/.test(t)) return note('上の条件が成り立たないとき', 'when the condition above does not hold');

  // declarations: `T a = a1;`, `T a = 0, b = 0;`, `T a;`
  const decl = /^((?:(?:const|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*(?:\s*\*+)?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([^,;]+))?(,[^;]*)?;$/.exec(t);
  if (decl && !/^(?:return|goto|else|case)$/.test(decl[1].trim())) {
    const [, , name, init, more] = decl;
    const arg = init && /^a(\d+)$/.exec(init.trim());
    if (arg && !more) return note(`${arg[1]} 番目の引数を ${name} に置く`, `argument ${arg[1]} goes into ${name}`);
    if (more || init == null) return note('作業用の変数を用意する', 'declare working variables');
    if (/^0(?:\.0)?$/.test(plain(init))) return note(`作業用の変数 ${name} を用意する（最初は 0）`, `declare ${name} (starts at 0)`);
    return note(`${name} を用意して最初の値を入れる`, `declare ${name} with a first value`);
  }

  // memory store
  const store = /^(\*\s*\(\s*[A-Za-z_][\w ]*?\s*\*\s*\)\s*.+?)\s*=(?!=)\s*(.+);$/.exec(t);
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
  const inc = /^(?:(\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(\+\+|--))\s*;$/.exec(t);
  if (inc) {
    const name = inc[2] || inc[3];
    return (inc[1] || inc[4]) === '++' ? note(`${name} を 1 増やす`, `add 1 to ${name}`) : note(`${name} を 1 減らす`, `subtract 1 from ${name}`);
  }
  const comp = /^([A-Za-z_][A-Za-z0-9_]*)\s*(<<|>>|[-+*&|^])=\s*(.+);$/.exec(t);
  if (comp) return assignNote(comp[1], `${comp[1]} ${comp[2]} ${comp[3]}`);
  const asg = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(t);
  if (asg) return assignNote(asg[1], asg[2]);
  const call = /;$/.test(t) ? calleeOf(t) : null;
  if (call && /^\(*[A-Za-z_(]/.test(t)) return note(`${call} を呼ぶ`, `call ${call}`);
  return null;
}

/** Adds a `note` to line objects that have none. Never overwrites an existing note. */
export function withLineNotes(lines, lang = 'ja', options = {}) {
  if (!Array.isArray(lines)) return [];
  return lines.map((line) => {
    if (!line || typeof line !== 'object' || line.note || line.kind === 'blank' || line.kind === 'sig') return line;
    const n = explainDecompiledLine(line.text, options);
    return n ? { ...line, note: lang === 'en' ? n.en : n.ja } : line;
  });
}
