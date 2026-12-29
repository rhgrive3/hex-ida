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

export function matchParenBackward(s, close) {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (s[i] === ')') depth++;
    else if (s[i] === '(' && --depth === 0) return i;
  }
  return -1;
}

/** Index after a quoted literal. A backslash consumes the following character. */
export function skipQuoted(s, open) {
  const quote = s[open];
  let pos = open + 1;
  while (pos < s.length) {
    if (s[pos] === '\\') { pos += 2; continue; }
    if (s[pos] === quote) { pos++; break; }
    pos++;
  }
  return pos;
}

/** Like matchParen, but for unmasked text that may contain literal parentheses. */
export function matchParenQuoted(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") { i = skipQuoted(s, i) - 1; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

export function stripOuterParens(s, match = matchParen) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')') && match(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

/** Last index to skip in a forward scan, or -1 at an ordinary code character. */
export function literalOrCommentEnd(s, pos) {
  const ch = s[pos];
  if (ch === '"' || ch === "'") return skipQuoted(s, pos) - 1;
  if (ch !== '/') return -1;
  if (s[pos + 1] === '/') return s.length - 1;
  if (s[pos + 1] !== '*') return -1;
  const close = s.indexOf('*/', pos + 2);
  return close < 0 ? s.length - 1 : close + 1;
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

/**
 * End index of the Objective-C message send opening at `[` (`[recv sel]`,
 * `[recv sel:arg]`), or -1. A `[` right after an operand is a subscript.
 */
function messageSendEnd(s, open) {
  let p = open - 1;
  while (p >= 0 && /\s/.test(s[p])) p--;
  if (p >= 0) {
    if (s[p] === ')') {
      // `(id)[recv sel]` is a cast; `(p)[i]` a subscript. The inside decides.
    } else if (s[p] === ']') return -1;
    else if (isIdentCharCode(s.charCodeAt(p))) {
      let w = p;
      while (w > 0 && isIdentCharCode(s.charCodeAt(w - 1))) w--;
      if (s.slice(w, p + 1) !== 'return') return -1;
    }
  }
  let depth = 0;
  let quote = '';
  let selector = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[' || c === '(' || c === '{') depth++;
    else if (c === ']' || c === ')' || c === '}') {
      depth--;
      if (depth === 0) return selector ? i : -1;
    } else if (depth === 1 && !selector && /\s/.test(s[i - 1]) && (/[A-Za-z_]/.test(c) || c === ':')) {
      // the selector: a word after the receiver that ends the send or takes an argument
      let e = i;
      while (e < s.length && isIdentCharCode(s.charCodeAt(e))) e++;
      while (e < s.length && /\s/.test(s[e])) e++;
      if (s[e] === ']' || s[e] === ':') {
        let r = i - 1;
        while (r > open && /\s/.test(s[r])) r--;
        // an operand must come before it: `[c ? a : b]` and `[i + n]` are subscripts
        if (r > open && (/[A-Za-z0-9_)\]"']/.test(s[r])) && !hasTopTernary(s, open + 1, i)) selector = true;
      }
    }
  }
  return -1;
}

function hasTopTernary(s, from, to) {
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (s[i] === '(' || s[i] === '[') depth++;
    else if (s[i] === ')' || s[i] === ']') depth--;
    else if (s[i] === '?' && depth === 0) return true;
  }
  return false;
}

/**
 * True when `code` holds an Objective-C message send.
 *
 * REG-IDA-MESSAGE-SEND-IS-CALL: `[x setSdkPackage:v]` has no `name(`, so the
 * call tests read it as a side-effect-free value. For
 *   `x0_8 = [x20 setSdkPackage:x19];`  with `x0_8` never read
 * the write-only pass then removed the whole statement (0x1016f94f0 of
 * bainary-test). It must stay as `[x20 setSdkPackage:x19];`.
 * Mirror: cpp/src/decompiler/ida_message_send.hpp.
 * Test: tests/decompiler/ida-call-conservation.test.mjs.
 */
export function hasMessageSend(code) {
  let quote = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[' && messageSendEnd(code, i) >= 0) return true;
  }
  return false;
}

/** True when `code` is one whole message send. */
export function isWholeMessageSend(code) {
  return code[0] === '[' && messageSendEnd(code, 0) === code.length - 1;
}

export function isIdentCharCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

export function containsIdentToken(code, token) {
  if (!token) return false;
  const len = token.length;
  let pos = code.indexOf(token);
  while (pos !== -1) {
    const leftOk = pos === 0 || !isIdentCharCode(code.charCodeAt(pos - 1));
    const rightPos = pos + len;
    const rightOk = rightPos === code.length || !isIdentCharCode(code.charCodeAt(rightPos));
    if (leftOk && rightOk) return true;
    pos = code.indexOf(token, pos + 1);
  }
  return false;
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
