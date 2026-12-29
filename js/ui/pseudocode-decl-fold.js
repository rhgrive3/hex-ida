// @ts-check
import { stackFrameEnd } from '../decompiler/reading-view.js';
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

// Exact built-in and conventional fixed-width/spelled decompiler types.
// A spelling family (NS*, dispatch_*, hex_s_*, ...) is not type evidence.
const KNOWN_LOCAL_TYPE_RE = /^(?:void|bool|_Bool|BOOL|char|short|int|long|float|double|_Float16|id|SEL|Class|IMP|size_t|ssize_t|ptrdiff_t|uintptr_t|intptr_t|u?int(?:8|16|32|64|128)_t|__int(?:8|16|32|64|128)|vector128|hex_vec128_t|_(?:BYTE|WORD|DWORD|QWORD|OWORD))$/;
const IDENT_RE = /^[A-Za-z_]\w*/;
const IDENT_TOKEN_RE = /^[A-Za-z_]\w*$/;
const STATIC_ARRAY_BOUND_RE = /^(?:0[xX][0-9a-fA-F]+|\d+)(?:[uU](?:[lL]{1,2})?|[lL]{1,2}[uU]?)?$/;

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
  let sawTypeForming = false;
  let sawTag = false;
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
      if (TYPE_FORMING_SPECIFIERS.has(tok)) sawTypeForming = true;
      if (tok === 'struct' || tok === 'union' || tok === 'enum') sawTag = true;
      continue;
    }
    if (!IDENT_TOKEN_RE.test(tok) || NON_DECL_KEYWORDS.has(tok)) return false;
    if (sawTypeIdent) return false;
    sawBase = true;
    sawTypeIdent = true;
    if (KNOWN_LOCAL_TYPE_RE.test(tok)) sawKnownType = true;
  }
  return sawBase && (sawKnownType || sawTypeForming || (sawTag && sawTypeIdent));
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

// Ignore punctuation and apparent calls only inside quoted C literals.
const QUOTED_LITERAL_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const CLEANUP_ATTR_RE = /\b(?:cleanup|__cleanup__)\s*\(/;

// A call can follow a parenthesized designator, not just an identifier:
// (f)(), ((f))(), or (cond ? a : b)(x). Retain genuine cast expressions
// like (uint64_t)(v) by requiring a known/unambiguous cast type at ')('.
/** @param {string} expression */
function hasParenthesizedCall(expression) {
  /** @type {number[]} */
  const open = [];
  let quote = '';
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') open.push(i);
    else if (ch === ')') {
      const start = open.pop();
      let next = i + 1;
      while (next < expression.length && /\s/.test(expression[next])) next++;
      if (expression[next] !== '(') continue;
      if (start === undefined || !isUnambiguousCastType(expression.slice(start + 1, i))) return true;
      // A cast needs a value, not an empty argument list.
      let value = next + 1;
      while (value < expression.length && /\s/.test(expression[value])) value++;
      if (value === expression.length || expression[value] === ')') return true;
    }
  }
  return false;
}

/** @param {string} initText */
function isSafeFoldInitializer(initText) {
  const rhs = initText.trim();
  if (!rhs) return false;
  if (/^\{\s*0\s*\}$/.test(rhs)) return true;
  if (isSafeStackAddressInit(rhs)) return true;
  const code = rhs.replace(QUOTED_LITERAL_RE, '0');
  if (code.includes('{') || code.includes('}')) return false;
  // Never fold executable calls, ObjC message sends, memory subscripts/loads,
  // pointer dereferences (including cast-prefixed dereferences such as
  // `(uint32_t)*a3`), or mutations.
  if (/\b[A-Za-z_]\w*\s*\(/.test(code) || hasParenthesizedCall(code)) return false;
  if (code.includes('[') || code.includes('@')) return false;
  if (/(?:^|[(,?:=+~!&|^<>/%-])\s*\*/.test(code) || CAST_DEREF_RE.test(code) || /\*\s*\*\s*[A-Za-z_(]/.test(code) || code.includes('->')) return false;
  if (/(\+\+|--|=(?!=)|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=)/.test(code)) return false;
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

// Array declarators can evaluate expressions too (VLA bounds). Without
// resolving their identifiers, only literal bounds are demonstrably safe.
// Check only the declarator, not array indexing in a whitelisted initializer.
/** @param {string} declarator */
function declBoundsAreStatic(declarator) {
  for (const bound of declarator.matchAll(/\[([^\[\]]*)\]/g)) {
    // An empty bound itself has no expression to evaluate (e.g. char s[]).
    const expression = bound[1].trim();
    if (expression && !STATIC_ARRAY_BOUND_RE.test(expression)) return false;
  }
  // Residual brackets indicate nested indexing or unpaired delimiters.
  return !/[\[\]]/.test(declarator.replace(/\[[^\[\]]*\]/g, ''));
}

/** @param {string} rawText */
function taggedLocalDeclIsSafe(rawText) {
  const stripped = stripSingleLineComments(rawText);
  if (!stripped?.endsWith(';') || stripped.startsWith('#')) return false;
  const body = stripped.slice(0, -1).trim();
  return splitTopLevel(body, ',').every(rawDecl => {
    const part = rawDecl.trim();
    const eqIdx = findTopLevelEquals(part);
    const lhs = eqIdx < 0 ? part : part.slice(0, eqIdx).trimEnd();
    return lhs.length > 0 && declBoundsAreStatic(lhs) && !CLEANUP_ATTR_RE.test(lhs.replace(QUOTED_LITERAL_RE, '0')) &&
      (eqIdx < 0 || isSafeFoldInitializer(part.slice(eqIdx + 1)));
  });
}

/** @param {string} rawText */
function looksLikeLocalDeclLine(rawText) {
  const stripped = stripSingleLineComments(rawText);
  if (!stripped || !stripped.endsWith(';') || stripped.startsWith('#')) return false;
  // A cleanup attribute schedules a callback even without an initializer.
  if (CLEANUP_ATTR_RE.test(stripped.replace(QUOTED_LITERAL_RE, '0'))) return false;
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
  // An unknown leading identifier followed by '*' may be multiplication
  // at any whitespace (including a * *p). Only a type or declaration
  // specifier makes the pointer interpretation safe without a 'decl' tag.
  if (typeName && !sawSpecifier && !hadDeclPrefix && /^\s*\*/.test(rest) && !KNOWN_LOCAL_TYPE_RE.test(typeName)) {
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
    if (!declMatch || NON_DECL_KEYWORDS.has(declMatch[1]) || !declBoundsAreStatic(lhs)) return false;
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

// REG-OBJC-FRAME-FOLD (pseudocode-light-view.test.mjs): the generated
// stack_frame follows the local declarations. Keep its fields and entry
// saves in the same expandable group. Stop at any actual load or call.
// Require the native helper declaration and a static layout, never a VLA.
//
// REG-FRAME-SETUP-ORDER (same test file): the engine also prints the setup as
//   t2 = frame.local_e0;                         sub_1009CBEC4
//   uint32_t t_3194;  v158 = frame.local_d0;     0x100461554, more locals behind the frame
//   v10 = frame.saved_regs + 10;                 supertux2 0x1000df984
//   hex_s_3e4c1e4c *s_t3 = t3;                   supertux2 0x1001fdebc
//   uint64_t in_x19 = __hex_entry_register(19);  openttd 0x3ffbe0
// in any order around the save. None of them reads memory or calls code.
const FRAME_SETUP = /^(?:[vt]\d+ = &?frame\.(?:local_[a-fA-F0-9]+|saved_regs(?: \+ \d+)?);|hex_s_[0-9a-f]+ \*s_[vta]\d+ = [vta]\d+;|(?:uint64_t|unsigned __int64) in_x\d+ = __hex_entry_register\(\d+\);)$/
const FRAME_SAVE = /^__hex_save_entry_registers\(frame\.saved_regs, "[xd]\d+(?: [xd]\d+)*"\);$/;
function frameSetupEnd(lines, start, signature) {
  const at = i => lines[i]?.text?.trim() ?? '';
  const declared = stackFrameEnd(at, start, true);
  if (declared === start) return start;
  // REG-FRAME-SAVE-DECLARATION (same test file): bainary-test 0x101a9ac6c also
  // copies vectors. The formatter replaces the engine helpers there, this
  // declaration included, with one note that names `__hex_a64_load_q`.
  const known = lines.slice(0, signature).some(line => line.text?.startsWith('extern void __hex_save_entry_registers(uint64_t *slots, const char *registers);')
    || /^\/\/ helper functions shown on their own pages: (?:\w+, )*__hex_a64_/.test(line.text ?? ''));
  let saved = false;
  let end = declared;
  let locals = declared;
  let onlyLocals = true;
  for (let i = declared; i < lines.length; i++) {
    const text = at(i);
    if (!text) continue;
    if (lines[i].kind === 'decl' ? taggedLocalDeclIsSafe(text) : looksLikeLocalDeclLine(text)) {
      if (onlyLocals) locals = i + 1;
    } else {
      onlyLocals = false;
      if (known && FRAME_SAVE.test(text) && !saved) saved = true;
      else if (!FRAME_SETUP.test(text) &&
          !(saved && /^frame\.local_[a-fA-F0-9]+ = (?:self|_cmd|a[1-8]);$/.test(text))) break;
    }
    end = i + 1;
  }
  return saved ? end : locals;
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
  // Keep leading comments and their line numbers outside the fold. Once
  // declarations begin, keep the existing treatment of internal separators.
  while (isBlankOrCommentLine(lines[start])) start++;
  let lastDeclEnd = start;
  let declCount = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line) break;
    if (declCount > 0 && isBlankOrCommentLine(line)) continue;
    const text = typeof line.text === 'string' ? line.text : '';
    if (text.trim() === 'struct stack_frame {') {
      const end = frameSetupEnd(lines, i, signature);
      // Count the visible rows of the whole leading block, including
      // separators between declarations and a verified frame.
      if (end > i && end - start >= 10) return { start, end, frame: true };
      break;
    }
    const safe = line.kind === 'decl'
      ? taggedLocalDeclIsSafe(text)
      : line.kind === 'stmt' && looksLikeLocalDeclLine(text);
    if (!safe) break;
    declCount++;
    lastDeclEnd = i + 1;
  }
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
      const ja = run.frame ? 'ローカル変数とスタック準備' : 'ローカル変数宣言';
      const en = run.frame ? 'locals and stack setup' : 'local declarations';
      toggle.setAttribute('aria-label', open
        ? text(`▾ ${ja}（${count} 行）をたたむ`, `▾ Hide ${en} (${count} lines)`)
        : text(`▸ ${ja}（${count} 行）を表示`, `▸ Show ${en} (${count} lines)`));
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
