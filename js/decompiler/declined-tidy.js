// @ts-check
import { maskLinesWasm } from './ida-batch-wasm.js';
import { tidyExpressionsWasm } from './ida-expr-wasm-bridge.js';
import { lineText } from './ida-style-lines.js';

/*
 * REG-DECLINED-CASTS (tests/ui/pseudocode-quiet.test.mjs). A large function
 * exceeds the work budget of the whole-body style pass and is shown as emitted:
 * bainary-test 0x100461554 reads `v37 = (uint32_t)((uint32_t)(uint8_t)v190[19]
 * != 0);` with 83 casts per 100 lines. That pass is superlinear, but its typed
 * cast rules look at one statement and the declared types only. Run just those,
 * in bounded batches of the same engine routine every smaller function uses.
 *
 * The engine decides every rewrite (tools/validation/uac-cast-drop-proof.py and
 * the ida-expr regressions). This module only finds the declared types and packs
 * the rows. Nothing is retyped: declarations are passed as known types, not as
 * locals to narrow. Without the engine the rows stay as they are; there is no
 * second JavaScript attempt. Copy keeps the engine's own text.
 */
const BATCH_ROWS = 256;
const BATCH_CHARS = 48 * 1024;
// 130 KB (supertux2 0x1002f06d8) takes under 130 ms. A much longer body stays as emitted.
const MAX_CHARS = 256 * 1024;
const TYPE = String.raw`(?:(?:const|unsigned|signed|struct) )*[A-Za-z_]\w*(?: (?:__int(?:8|16|32|64|128)|int|long|char|short))*`;
const DECL = new RegExp(`^(${TYPE})( ?\\*[ *]*| )(\\*?[A-Za-z_]\\w*(?:, \\*{0,3}[A-Za-z_]\\w*)*)( = .+)?;`);
const PARAM = new RegExp(`^(${TYPE})( ?\\*[ *]*| )([A-Za-z_]\\w*)$`);
const squeeze = (/** @type {string} */ text) => text.replace(/\s+/g, '');
const NOT_A_TYPE = /^(?:return|goto|else|case|typedef|extern|static|delete|throw)\b/;

/** Names declared once, or always with one type. Anything else stays unknown. */
function declaredTypes(texts, signature) {
  const types = new Map();
  const declarations = new Set();
  const add = (name, type) => types.set(name, types.has(name) && types.get(name) !== type ? '' : type);
  const header = texts[signature];
  const params = header.slice(header.indexOf('(') + 1, header.lastIndexOf(')'));
  for (const raw of params.includes('(') ? [] : params.split(',')) {
    const m = PARAM.exec(raw.trim());
    if (m) add(m[3], `${m[1]} ${m[2]}`.replace(/\s+/g, ' ').trim());
  }
  for (let i = signature + 1; i < texts.length; i++) {
    const m = NOT_A_TYPE.test(texts[i]) ? null : DECL.exec(texts[i]);
    if (!m) continue;
    declarations.add(i);
    for (const part of m[3].split(',')) {
      const name = part.trim().replace(/^\*+/, '');
      add(name, `${m[1]} ${m[2]}${part.trim().slice(0, -name.length)}`.replace(/\s+/g, ' ').trim());
    }
  }
  for (const [name, type] of types) if (!type) types.delete(name);
  return { types, declarations };
}

/**
 * Remove casts that change nothing from the statements after `signature`.
 * One row in, one row out; a row the engine cannot parse is returned as is.
 * @param {any[]} lines @param {number} signature @returns {any[]}
 */
export function tidyDeclinedLines(lines, signature) {
  if (!Array.isArray(lines) || signature < 0 || signature >= lines.length) return lines;
  const texts = lines.map(line => lineText(line).trim());
  if (texts.reduce((n, text) => n + text.length, 0) > MAX_CHARS) return lines;
  const { types, declarations } = declaredTypes(texts, signature);
  const rows = [];
  // A block comment that spans rows can hold complete C statements.
  for (let i = signature + 1; i < texts.length; i++) {
    const text = texts[i];
    if (text.lastIndexOf('/*') > text.lastIndexOf('*/')) return lines;
    if (text.includes('(') && !declarations.has(i) && !text.includes('__hexlit')) rows.push(i);
  }
  const masked = maskLinesWasm(rows.map(i => texts[i]), undefined);
  if (!masked) return lines;
  const out = lines.slice();
  for (let from = 0; from < rows.length;) {
    let to = from, chars = 0;
    while (to < rows.length && to - from < BATCH_ROWS && (to === from || chars + texts[rows[to]].length <= BATCH_CHARS)) {
      chars += texts[rows[to++]].length;
    }
    const recs = [];
    for (let k = from; k < to; k++) recs.push({ code:masked[k].code, lits:masked[k].lits, cmt:masked[k].cmt, indent:0 });
    if (tidyExpressionsWasm({ recs, declRecs:[], params:new Map(), ret:'void', sigRec:{ code:'' }, globalTypes:types }) === null) return lines;
    for (let k = from; k < to; k++) {
      const { code: before, lits, cmt } = masked[k];
      // The engine spells `(void *)`; the rows around this one say `(void*)`.
      const code = before.includes(' *)') ? recs[k - from].code : recs[k - from].code.replace(/ (\*[ *]*)\)/g, (_, stars) => stars.replaceAll(' ', '') + ')');
      // Keep every literal and every loss note such as `unresolved SIMD argument`,
      // and a row where only the spacing would differ.
      if (squeeze(code) === squeeze(before) || lits.some((_, n) => !code.includes(`__hexlit${n}__`))) continue;
      const text = code.replace(/__hexlit(\d+)__/g, (_, n) => lits[Number(n)]) + (cmt ? ' ' + cmt : '');
      const line = lines[rows[k]];
      out[rows[k]] = typeof line === 'string' ? /^\s*/.exec(line)[0] + text : { ...line, text };
    }
    from = to;
  }
  return out;
}
