// @ts-check

// Shared text scans for IDA presentation and re-executable C cleanup.
// Keep these independent of the decompiler pipeline and the engine bridge.
/** Index of the `)` matching the `(` at `open`, or -1. */
export function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Splits on `sep` at paren/bracket/brace depth 0. */
export function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === sep && depth === 0) { out.push(s.slice(last, i)); last = i + 1; }
  }
  out.push(s.slice(last));
  return out;
}

export function isIdentCharCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

export function countIdent(code, name) {
  let pos = code.indexOf(name);
  if (pos < 0) return 0;
  const len = name.length;
  const clen = code.length;
  let n = 0;
  while (pos >= 0) {
    const beforeOk = pos === 0 || !isIdentCharCode(code.charCodeAt(pos - 1));
    const afterOk = pos + len >= clen || !isIdentCharCode(code.charCodeAt(pos + len));
    if (beforeOk && afterOk) n++;
    pos = code.indexOf(name, pos + len);
  }
  return n;
}

export function countCodeBraces(text, state) {
  let open = 0;
  let close = 0;
  let leadingCloses = 0;
  let sawNonClose = false;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = i + 1 < s.length ? s[i + 1] : '';
    if (state.inBlockComment) {
      if (ch === '*' && next === '/') { state.inBlockComment = false; i++; }
      continue;
    }
    if (state.inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === state.inString) state.inString = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { state.inBlockComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { state.inString = ch; sawNonClose = true; continue; }
    if (ch === '}') {
      close++;
      if (!sawNonClose) leadingCloses++;
    } else if (ch === '{') {
      open++;
      sawNonClose = true;
    } else if (ch !== ' ' && ch !== '\t') {
      sawNonClose = true;
    }
  }
  return { open, close, leadingCloses };
}
