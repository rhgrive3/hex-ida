// @ts-check
// Compact the displayed body after type rendering and user names. Only the
// viewer has the final spellings, row links and indentation. Never feed this
// projection to analysis, the compiler or an engine retry.
import { mergeSourceObjects } from '../decompiler/ida-style-lines.js';
import { matchParen, stripOuterParens } from '../decompiler/ida-style-lex.js';

/** @param {any} row @param {any} hidden */
function link(row, hidden) {
  const indices = [row, hidden].flatMap(l => [...(l._origIdxs ?? []), l._origIdx])
    .filter(i => Number.isInteger(i) && i >= 0);
  return { ...mergeSourceObjects(row, [hidden]), _origIdxs: [...new Set(indices)] };
}

const codeOf = (/** @type {string} */ text) => text.split('//', 1)[0].trimEnd();
const copy = /^(unsigned int|int) ((a\d+)_[ui]32) = \3;$/;

// REG-C-DISPLAY-COPY (tests/ui/pseudocode-quiet.test.mjs). switch_fallthrough
// shows two spellings of the same unsigned parameter. op_mod's signed a2,
// on the other hand, needs its unsigned view. Only fold a leading copy in
// a sequence of complete value expressions. A write, &address, local binding
// or unfamiliar use of either spelling keeps the declaration and every use.
/** @param {any[]} body @param {string[]} params */
function foldCopies(body, params) {
  while (body[0]?.indent === 1 && !body[0].note) {
    const m = copy.exec(body[0].text);
    if (!m || !params.includes(m[1] + ' ' + m[3])) return;
    const [, , alias, arg] = m;
    if (alias !== arg + (m[1] === 'int' ? '_i32' : '_u32')) return;
    const uses = new RegExp('\\b(?:' + alias + '|' + arg + ')\\b');
    const token = new RegExp('\\b' + alias + '\\b', 'g');
    const replacements = new Map();
    for (let i = 1; i < body.length; i++) {
      const { text } = body[i];
      const code = codeOf(text);
      if (!uses.test(code)) continue;
      const value = /^(?:return |if \( |(?:unsigned int|int) a\d+_[iu]32 = |void \*v\d+ = |__hex_jumpout\()(.+?)(?:;| \))$/.exec(code);
      if (!value || /\+\+|--|[.;{}]|->|(?<![=!<>])=(?!=)|[<>]{2}=/.test(value[1])) return;
      // REG-C-DISPLAY-NAMES (#10286): the selector in [obj a1_u32:a1_u32]
      // and the tag in sizeof(struct a1_u32) are not the local. Admit only
      // simple subscripts. Keep address-taking and GNU label addresses too.
      const expr = value[1];
      if (/@|::|\b(?:struct|union|enum)\b/.test(expr)
          || /[\[\]]/.test(expr.replace(/\[\w+\]/g, ''))
          || expr.replace(/\w\s+&&\s+| & (?=\d)/g, '').includes('&')) return;
      const next = code.replace(token, arg);
      if (next !== code) replacements.set(i, next + text.slice(code.length));
    }
    if (!replacements.size) return;
    // REG-C-DISPLAY-SOURCES (#10286): each original row belongs to one
    // displayed row. Sharing the copy's index between the comparison and
    // the later return also shared the comparison's patch and selection.
    let firstUse = true;
    for (const [i, text] of replacements) {
      const use = { ...body[i], text };
      body[i] = firstUse ? link(use, body[0]) : use;
      firstUse = false;
    }
    body.shift();
    if (body[0]?.kind === 'blank' && !body[0].note) body.shift();
  }
}

const isReturn = (/** @type {string} */ text) => /^return(?: [^;{}]+)?;$/.test(codeOf(text));
const isBoundary = (/** @type {any[]} */ body, /** @type {number} */ i) =>
  i === 0 || /[;}]$/.test(codeOf(body[i - 1].text).trim()) && body[i - 1].indent === 1;

// REG-C-DISPLAY-EXIT: computed_goto's entire switch sat under else after
// return. Only lift a complete final statement. In particular an inner
// "if (v1) return 1;" does not terminate the surrounding block.
/** @param {any[]} body */
function liftTail(body) {
  let e = body.length - 1;
  while (e >= 0 && (body[e].indent !== 1 || body[e].text !== 'else')) e--;
  if (e < 2 || body[e].note || body[e + 1]?.indent !== 2) return;
  let start = e - 2;
  if (body[e - 1].text === '}') {
    if (body[e - 1].indent !== 1 || !isReturn(body[start].text)) return;
    while (start >= 0 && body[start].indent === 2 && /^[^{};]+;$/.test(codeOf(body[start].text))) start--;
    if (start < 1 || body[start].text !== '{' || body[start].indent !== 1) return;
    start--;
  } else if (body[e - 1].indent !== 2 || !isReturn(body[e - 1].text)) return;
  // REG-C-DISPLAY-OWNER (#10286): in "if ( a1 ) if ( a2 )" the else
  // belongs to the second if. Only accept one complete outer condition.
  const header = body[start].text;
  if (body[start].indent !== 1 || !header.startsWith('if ( ') || matchParen(header, 3) !== header.length - 1) return;
  let prev = start;
  while (prev && !body[prev - 1].text) prev--;
  if (!isBoundary(body, prev)) return;
  const tail = body.slice(e + 1);
  if (tail.length === 1 ? !isReturn(tail[0].text)
    : !/^switch \( .+ \)$/.test(tail[0].text) || tail[1].text !== '{'
      || tail.at(-1).text !== '}' || tail.some(l => l.indent < 2)) return;
  tail[0] = link(tail[0], body[e]);
  body.splice(e, tail.length + 1, ...tail.map(l => ({ ...l, indent: l.indent - 1 })));
}

// REG-C-DISPLAY-WRAP: split only whitespace in emitted C. "x ? a : y ? b : c"
// gets aligned alternatives. A nested true arm gets its own deeper indent.
// A short choice or call stays on one line. Keep one clickable source row.
/** @param {string} code @param {number} indent */
function wrap(code, indent) {
  const width = code.length + indent * 4;
  if (width <= 80 && (width < 56 || code.indexOf('?') === code.lastIndexOf('?'))) return code;
  const call = /\(\*\)\([^()]*\)\)\w+\)\(/.exec(code);
  if (call) {
    const at = call.index + call[0].length;
    return code.slice(0, at) + '\n' + '    '.repeat(indent + 1) + code.slice(at);
  }
  const choices = [], logical = [], args = [], sums = [];
  let depth = 0, pending = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (depth < 0) return code;
    if (code[i - 1] !== ' ') continue;
    if (c === '?' && code[i + 1] === ' ') {
      choices.push({ i, depth, level: pending++ });
    } else if (c === ':' && code[i + 1] === ' ' && pending) {
      choices.push({ i, depth, level: --pending });
    } else if (code.startsWith('&& ', i) || code.startsWith('|| ', i)) logical.push({ i, depth });
    else if (c === '+' && code[i + 1] === ' ') sums.push({ i, depth });
    else if (code[i - 2] === ',' && depth === 1) args.push(i);
  }
  if (depth || pending || choices.length > 12) return code;
  const cuts = new Map();
  if (choices.length && choices.length % 2 === 0) {
    const outer = Math.min(...choices.map(t => t.depth));
    if (width <= 80 && choices.filter(t => t.depth === outer).length < 4) return code;
    const nestedTrue = choices.some(t => t.level && t.depth === outer);
    let start = 0;
    for (const t of choices) {
      if (t.depth === outer && (nestedTrue || code[t.i] === ':' || t.i - start > 72)) {
        cuts.set(t.i, t.level);
        start = t.i;
      }
    }
  } else if (logical.length) {
    const outer = Math.min(...logical.map(t => t.depth));
    for (const t of logical) if (t.depth === outer) cuts.set(t.i, 0);
  } else if (args.length && (code.startsWith('return ') || code.includes(' = ') || /\([^()]*\(/.test(code))) {
    // #10201 (pseudocode-first-view.browser.mjs): ordinary argument lists
    // such as consume(a, b, ...) follow the reader's horizontal Wrap setting.
    const mid = code.length / 2;
    cuts.set(args.reduce((a, b) => Math.abs(a - mid) <= Math.abs(b - mid) ? a : b), 0);
  } else if (sums.length) {
    const outer = Math.min(...sums.map(t => t.depth));
    const middle = sums.filter(t => t.depth === outer && t.i > 16 && t.i < code.length - 16);
    if (middle.length) cuts.set(middle[Math.floor(middle.length / 2)].i, 0);
  }
  let result = '', pos = 0;
  for (const [i, level] of cuts) {
    result += code.slice(pos, i - 1) + '\n' + '    '.repeat(indent + 1 + level);
    pos = i;
  }
  return result + code.slice(pos);
}

/** @param {any[]} rows @param {number} sig */
export function compactPseudoC(rows, sig, { wrapExpressions = true } = {}) {
  if (sig < 0 || rows[sig + 1]?.text !== '{' || rows.length - sig > 512) return rows;
  let end = rows.length - 1;
  while (end > sig && rows[end]?.kind === 'blank') end--;
  if (rows[end]?.text !== '}' || rows[end].indent !== 0) return rows;
  const body = rows.slice(sig + 2, end);
  // REG-C-DISPLAY-COPY: even "return a1_u32;" can be part of a multi-line
  // comment or directive. Leave these bodies and quoted literals intact.
  if (body.some(l => typeof l?.text !== 'string' || l.text.length > 2048
      || !Number.isInteger(l.indent) || l.indent < 0 || l.indent > 32
      || /[\\#\r\n]|\/\*|\*\//.test(l.text))) return rows;
  // A braceless for can shadow an argument too. JS word boundaries also
  // split 金額a1_u32 before a1_u32. Keep non-ASCII user spellings intact.
  const flat = !body.some(l => /[{]|\bfor\b|[^\x00-\x7f]|\$/.test(codeOf(l.text)));
  const params = /^[^(]+\(([^()]*)\)$/.exec(rows[sig].text)?.[1].split(/, */) ?? [];
  if (!body.some(l => /["']/.test(l.text))) {
    if (flat) foldCopies(body, params);
    liftTail(body);
  }
  for (let i = 0; i < body.length; i++) {
    const row = body[i];
    if (/["']/.test(row.text)) continue;
    const code = codeOf(row.text);
    // REG-C-DISPLAY-FALLTHROUGH: deleting a guarded jump would make the
    // label's statement conditional. Keep the label for other incoming edges.
    const jump = /^goto (loc_[\da-fA-F]+);$/.exec(row.text);
    if (jump && row.indent === 1 && !row.note && isBoundary(body, i)
        && body[i + 1]?.text === jump[1] + ':') {
      body.splice(i, 2, link(body[i + 1], row));
      continue;
    }
    let next = code;
    if (code.startsWith('if ( (') && code.endsWith(') )') && !code.includes(',')) {
      next = 'if ( ' + stripOuterParens(code.slice(5, -2)) + ' )';
    } else if (isReturn(code) && code.startsWith('return (') && !code.includes(',')) {
      let expr = stripOuterParens(code.slice(7, -1));
      const cast = /^\((unsigned int|int)\)(a\d+)$/.exec(expr);
      if (cast && flat && params.includes(cast[1] + ' ' + cast[2])) expr = cast[2];
      next = 'return ' + expr + ';';
    }
    // REG-C-WRAP-NOTES (#10286): notes and goal matching need the complete
    // statement. Keep visual line breaks separate from the logical text.
    const wrapped = wrapExpressions ? wrap(next, row.indent) : next;
    if (next !== code || wrapped !== next) {
      const suffix = row.text.slice(code.length);
      body[i] = { ...row, text: next + suffix };
      if (wrapped !== next) body[i].wrappedText = wrapped + suffix;
    }
  }
  return [...rows.slice(0, sig + 2), ...body, ...rows.slice(end)];
}
