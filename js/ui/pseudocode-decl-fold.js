// @ts-check
import { h } from './primitives.js';

const NON_DECL_KEYWORDS = new Set([
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
  'break', 'continue', 'goto', 'typedef', 'sizeof', 'typeof', 'delete',
  'throw', 'co_return', 'co_await', 'co_yield', 'asm', '__asm__',
]);

const DECL_SPECIFIERS = new Set([
  'const', 'volatile', 'restrict', '__restrict', '__restrict__',
  'register', 'auto', 'static', '_Atomic',
  'unsigned', 'signed', 'long', 'short',
  'struct', 'union', 'enum',
]);

const TYPE_FORMING_SPECIFIERS = new Set([
  'unsigned', 'signed', 'long', 'short',
]);

const KNOWN_LOCAL_TYPE_RE = /^(?:void|bool|_Bool|BOOL|char|short|int|long|float|double|_Float16|id|SEL|Class|IMP|size_t|ssize_t|ptrdiff_t|uintptr_t|intptr_t|u?int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|vector128|hex_vec128_t|hex_s_[0-9a-fA-F]+|_(?:BYTE|WORD|DWORD|QWORD|OWORD)|(?:NS|UI|CF|CG)[A-Z]\w*|dispatch_\w+|objc_\w+)$/;
const IDENT_RE = /^[A-Za-z_]\w*/;
const BINARY_MUL_STMT_RE = /^[A-Za-z_]\w*\s+\*\s+[A-Za-z_]\w*\s*;$/;

/** @param {string} raw */
function stripSingleLineComments(raw) {
  let out = '';
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = i + 1 < raw.length ? raw[i + 1] : '';
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) out += raw[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const close = raw.indexOf('*/', i + 2);
      if (close < 0) return null; // unclosed multi-line block comment
      out += ' ';
      i = close + 1;
      continue;
    }
    out += ch;
  }
  return out.trim();
}

/** @param {string} s @param {number} openIdx */
function skipBalancedParen(s, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** @param {string} s @param {string} sep */
function splitTopLevel(s, sep) {
  /** @type {string[]} */
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === sep && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

const CAST_DEREF_RE = /\(\s*(?:(?:const|volatile|restrict|__restrict|__restrict__|unsigned|signed|long|short|struct|union|enum)\s+)*[A-Za-z_]\w*(?:\s+(?:const|volatile|restrict|__restrict|__restrict__|int|long|short|char|double))*\s*(?:\*\s*(?:(?:const|volatile|restrict|__restrict|__restrict__)\s*)*)*\)\s*\*/;
const PTR_QUALIFIERS = new Set(['const', 'volatile', 'restrict', '__restrict', '__restrict__']);

/** @param {string} inside */
function isUnambiguousCastType(inside) {
  const tokens = inside.replace(/\*/g, ' * ').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  let sawBase = false;
  let sawSpecifier = false;
  let sawKnownType = false;
  let sawTypeIdent = false;
  let sawPtr = false;
  for (const tok of tokens) {
    if (tok === '*') {
      if (!sawBase) return false;
      sawPtr = true;
      continue;
    }
    if (sawPtr) {
      if (!PTR_QUALIFIERS.has(tok)) return false;
      continue;
    }
    if (DECL_SPECIFIERS.has(tok)) {
      sawBase = true;
      sawSpecifier = true;
      continue;
    }
    if (!IDENT_RE.test(tok) || NON_DECL_KEYWORDS.has(tok)) return false;
    if (sawTypeIdent) return false;
    sawBase = true;
    sawTypeIdent = true;
    if (KNOWN_LOCAL_TYPE_RE.test(tok)) sawKnownType = true;
  }
  return sawBase && (sawPtr || sawSpecifier || sawKnownType);
}

/** @param {string} rhs */
function isSafeStackAddressInit(rhs) {
  let rest = rhs;
  for (let guard = 0; guard < 6; guard++) {
    if (!rest.startsWith('(')) break;
    const end = skipBalancedParen(rest, 0);
    if (end < 0) return false;
    if (!isUnambiguousCastType(rest.slice(1, end - 1))) return false;
    rest = rest.slice(end).trimStart();
  }
  return /^&\s*[A-Za-z_]\w*\[\s*(?:0x[0-9a-fA-F]+|\d+)\s*\](?:\s*[+-]\s*(?:0x[0-9a-fA-F]+|\d+))?$/.test(rest);
}

/** @param {string} initText */
function isSafeFoldInitializer(initText) {
  const rhs = initText.trim();
  if (!rhs) return false;
  if (/^\{\s*0\s*\}$/.test(rhs)) return true;
  if (isSafeStackAddressInit(rhs)) return true;
  if (rhs.includes('{') || rhs.includes('}')) return false;
  // Never fold executable calls, ObjC message sends, memory subscripts/loads,
  // pointer dereferences (including cast-prefixed dereferences such as
  // `(uint32_t)*a3`), or mutations.
  if (/\b[A-Za-z_]\w*\s*\(/.test(rhs)) return false;
  if (rhs.includes('[')) return false;
  if (/(?:^|[(,?:=+~!&|^<>/%-])\s*\*/.test(rhs) || CAST_DEREF_RE.test(rhs) || /\*\s+\*\s*[A-Za-z_(]/.test(rhs) || rhs.includes('->')) return false;
  if (/(\+\+|--|=(?!=)|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=)/.test(rhs)) return false;
  return true;
}

/** @param {string} part */
function findTopLevelEquals(part) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
    if (quote) {
      if (ch === '\\' && i + 1 < part.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '=' && depth === 0 && part[i + 1] !== '=' && !/[!<>+\-*/%&|^]/.test(part[i - 1] || '')) return i;
  }
  return -1;
}

/** @param {string} rawText */
function declInitializersAreSafe(rawText) {
  const stripped = stripSingleLineComments(rawText);
  if (!stripped) return false;
  const body = stripped.endsWith(';') ? stripped.slice(0, -1).trim() : stripped;
  for (const rawDecl of splitTopLevel(body, ',')) {
    const part = rawDecl.trim();
    const eqIdx = findTopLevelEquals(part);
    if (eqIdx >= 0 && !isSafeFoldInitializer(part.slice(eqIdx + 1))) return false;
  }
  return true;
}

/** @param {string} rawText */
function looksLikeLocalDeclLine(rawText) {
  const stripped = stripSingleLineComments(rawText);
  if (!stripped || !stripped.endsWith(';') || stripped.startsWith('#')) return false;
  let rest = stripped;
  let hadDeclPrefix = false;
  for (let guard = 0; guard < 6; guard++) {
    const ext = /^__extension__\b\s*/.exec(rest);
    if (ext) { rest = rest.slice(ext[0].length); continue; }
    const pref = /^(?:_Alignas|__attribute__?)\s*\(/.exec(rest);
    if (pref) {
      const end = skipBalancedParen(rest, pref[0].length - 1);
      if (end < 0) return false;
      hadDeclPrefix = true;
      rest = rest.slice(end).trimStart();
      continue;
    }
    break;
  }

  let sawSpecifier = false;
  let sawTypeForming = false;
  let typeName = '';
  for (let guard = 0; guard < 8; guard++) {
    const m = IDENT_RE.exec(rest);
    if (!m) break;
    const word = m[0];
    if (NON_DECL_KEYWORDS.has(word)) return false;
    if (DECL_SPECIFIERS.has(word)) {
      sawSpecifier = true;
      if (TYPE_FORMING_SPECIFIERS.has(word)) sawTypeForming = true;
      rest = rest.slice(word.length).trimStart();
      continue;
    }
    const afterWord = rest.slice(word.length);
    if (sawTypeForming && /^\s*(?:;|,|=|\[)/.test(afterWord)) break;
    typeName = word;
    rest = afterWord;
    break;
  }
  if (!typeName && !sawTypeForming) return false;
  if (typeName && !sawSpecifier && !hadDeclPrefix && BINARY_MUL_STMT_RE.test(stripped) && !KNOWN_LOCAL_TYPE_RE.test(typeName)) {
    return false;
  }
  if (typeName && (!/^(?:\s|\*)/.test(rest) || /^\s*=/.test(rest))) return false;
  rest = rest.replace(/^\s+(?:(?:const|volatile|restrict|__restrict|__restrict__)\b\s*)+(?=[*\w])/, ' ');
  const body = rest.slice(0, -1).trim(); // drop trailing ';'
  if (!body) return false;
  const declarators = splitTopLevel(body, ',');
  for (const rawDecl of declarators) {
    let part = rawDecl.trim();
    if (!part) return false;
    const eqIdx = findTopLevelEquals(part);
    const lhs = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).trim();
    const rhs = eqIdx >= 0 ? part.slice(eqIdx + 1) : null;
    if (rhs !== null && !isSafeFoldInitializer(rhs)) return false;
    const declMatch = /^(?:\*\s*(?:(?:const|volatile|restrict|__restrict|__restrict__)\b\s*)*)*([A-Za-z_]\w*)(?:\s*\[[^\]]*\])*$/.exec(lhs);
    if (!declMatch || NON_DECL_KEYWORDS.has(declMatch[1])) return false;
  }
  return true;
}

/** @param {any} line */
function isBlankOrCommentLine(line) {
  if (!line) return false;
  if (line.kind === 'blank' || line.kind === 'comment') return true;
  const text = typeof line.text === 'string' ? line.text : '';
  return stripSingleLineComments(text) === '';
}

// #10201 (openURL:options:) & REG-MULTI-BLOCK-DECL-FOLD
// (didFinishLaunchingWithOptions:, tests/ui/pseudocode-light-view.test.mjs):
// Fold the complete leading top-of-body declaration section before the first
// executable statement. Upstream display plans can leave declarations like
// `void* v86;`, `bool v87;`, `uint8_t __hex_stack_frame[N] = {0};`, or
// commented declarations tagged as `stmt`, or separate declaration runs with a
// blank/comment line; bridge those until real code begins without absorbing a
// trailing blank line, executable extended-block initializers, or later in-body
// declarations.
function localDeclarationRun(lines, signature) {
  if (signature < 0) return null;
  let start = signature + 1;
  if (!lines[signature].text.trimEnd().endsWith('{')) {
    if (lines[start]?.text?.trim() !== '{') return null;
    start++;
  }
  while (lines[start]?.kind === 'blank') start++;
  let legacyCount = 0;
  let legacyEnd = start;
  let inLegacy = true;
  let sawUnsafeLegacy = false;
  let lastDeclEnd = start;
  let declCount = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line) break;
    const text = typeof line.text === 'string' ? line.text : '';
    if (line.kind === 'decl') {
      const safe = declInitializersAreSafe(text);
      if (inLegacy) {
        legacyCount++;
        legacyEnd = i + 1;
        if (!safe) sawUnsafeLegacy = true;
      }
      if (!safe || sawUnsafeLegacy) {
        if (!inLegacy) break;
        continue;
      }
      declCount++;
      lastDeclEnd = i + 1;
      continue;
    }
    inLegacy = false;
    if (sawUnsafeLegacy) break;
    if (declCount > 0 && isBlankOrCommentLine(line)) continue;
    if (looksLikeLocalDeclLine(text)) {
      declCount++;
      lastDeclEnd = i + 1;
      continue;
    }
    break;
  }
  if (sawUnsafeLegacy) return legacyCount >= 10 ? { start, end: legacyEnd } : null;
  return declCount >= 10 ? { start, end: lastDeclEnd } : null;
}

// One state per open view. Redraws (reading mode, late string names) replace
// the rows, but keep the reader's choice. Never filter the display model.
export function createDeclarationFold(codeId, text) {
  let expanded = false;
  /** @type {{ group: HTMLSpanElement, observer: MutationObserver | null, setExpanded: (open: boolean) => void } | null} */
  let current = null;

  function prepare(lines, signature) {
    current?.observer?.disconnect();
    current = null;
    const run = localDeclarationRun(lines, signature);
    if (!run) return null;

    const count = run.end - run.start;
    const toggle = h('button', 'ui-decl-fold');
    toggle.type = 'button';
    const group = h('span', 'ui-local-decls');
    group.id = codeId + '-locals';
    toggle.setAttribute('aria-controls', group.id);

    // Find in function marks and scrolls its active row synchronously.
    // Hidden rows have no scroll box. Observe only this collapsed group
    // and repeat the scroll when the active match or token lands here.
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(records => {
      if (!group.isConnected) return;
      for (const { target } of records) {
        if (!(target instanceof Element) || !target.matches('.ui-find-active, .tok-hit-current, .selected')) continue;
        setExpanded(true);
        target.scrollIntoView({ block: 'nearest' });
        break;
      }
    });
    function setExpanded(open) {
      expanded = open;
      group.hidden = !open;
      toggle.style.counterIncrement = open ? '' : `hex-line ${count}`;
      toggle.setAttribute('aria-expanded', String(open));
      // Display the accessible name through CSS to keep pre.textContent
      // byte-identical for consumers that read the C directly.
      toggle.setAttribute('aria-label', open
        ? text(`▾ ローカル変数宣言（${count} 行）をたたむ`, `▾ Hide local declarations (${count} lines)`)
        : text(`▸ ローカル変数宣言（${count} 行）を表示`, `▸ Show local declarations (${count} lines)`));
      if (open) observer?.disconnect();
      else observer?.observe(group, { subtree: true, attributeFilter: ['class'] });
    }
    toggle.addEventListener('click', event => {
      event.stopPropagation(); // Keep the current token and its navigation controls.
      setExpanded(!expanded);
    });
    setExpanded(expanded);
    current = { group, observer, setExpanded };
    return (container, index, row) => {
      if (index === run.start) container.append(toggle, group);
      (index >= run.start && index < run.end ? group : container).append(row);
    };
  }

  function reveal(row) {
    if (!expanded && current?.group.contains(row)) current.setExpanded(true);
  }
  return { prepare, reveal };
}
