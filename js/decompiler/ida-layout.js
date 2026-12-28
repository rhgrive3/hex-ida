/**
 * IDA-style view: declaration hygiene, grouping, and layout polish (Lane L8).
 *
 * Operates on a single function's structured record list `recs`
 * (`sigRec`, `{`, body..., `}`) and returns a new record list only when a
 * safe, semantics-preserving layout improvement was made; otherwise `null`.
 *
 * Responsibilities:
 *  1. Remove unused local declarations (uninitialized or pure literal-constant
 *     initialized scalars/pointers; never arrays, side-effecting initializers,
 *     static/extern/volatile, or function pointers) in O(N) time.
 *  2. Hoist uninitialized top-level declarations to the function header and
 *     (when enabled) safely fold leading single-variable assignments
 *     (`type v; ... v = expr;` -> `type v = expr;`) in exact execution order,
 *     including splitting from multi-declarator lines when safe.
 *  3. Group homogeneous simple uninitialized and zero-initialized scalar/pointer
 *     declarations of the same type (merging simple register comments or
 *     stack-slot comments within their own class, up to `maxVarsPerLine` for
 *     uninitialized and up to 4 per line / <= 72 chars for zero-initialized,
 *     and optionally grouping adjacent short initialized scalars), strictly
 *     preserving C pointer declarator syntax (`int *p, *q;`, `_DWORD *v1 = 0, *v2 = 0;`),
 *     and cleanly ordering non-dependent declarations (pointers -> scalars
 *     ordered by width -> arrays/buffers) without reordering dependent initializers.
 *  4. Safely elide single-statement braces (including safe nested single
 *     control statements while strictly preventing dangling `else`), drop
 *     redundant empty `else {}` blocks, fold `else` + `if` into `else if`,
 *     place exactly one blank line between declarations and executable body,
 *     normalize blank lines, vertically align trailing comments in the
 *     declaration block, and remove redundant standalone empty `;` statements.
 */

import { hasMessageSend } from './ida-style-lex.js';
import { polishLayoutWasm } from './ida-layout-wasm-bridge.js';
import { foldedDeclSource } from './ida-style-lines.js';

const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return',
  'break', 'continue', 'goto', 'sizeof', 'typeof', 'typedef', 'asm', '__asm',
  '__asm__',
]);

const KNOWN_TYPES = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'bool', '_Bool',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t',
  'uint8', 'uint16', 'uint32', 'uint64', 'uint128', 'int8', 'int16', 'int32', 'int64', 'int128',
  '__int8', '__int16', '__int32', '__int64', '__int128',
  '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD', '_UNKNOWN',
  'BOOL', 'BYTE', 'WORD', 'DWORD', 'QWORD', 'PVOID', 'LPVOID', 'HANDLE',
  'FILE', 'va_list', 'id', 'SEL', 'IMP', 'Class',
]);

const TYPE_SPEC_MODIFIERS = new Set([
  'const', 'volatile', 'restrict', '__restrict', '__restrict__',
  'static', 'extern', 'register', 'auto',
  'unsigned', 'signed', 'short', 'long',
]);

const PROTECTED_STORAGE = /\b(?:static|extern|volatile|register|typedef)\b/;
const PREPROC_RE = /^#\s*(?:if|ifdef|ifndef|elif|else|endif|define|undef|pragma|include)\b/;
const INLINE_ASM_RE = /\b(?:__asm__|__asm|asm)\b/;
const LABEL_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|case\b[^:]*|default)\s*:$/;
const BRACELESS_CTRL_RE = /^(?:(?:\}\s*)?(?:else\s+if|if|while|for|switch)\s*\(.*\)|(?:\}\s*)?else|do)$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORD_RE = /[0-9A-Za-z_]+/g;
const DECL_TOKEN_RE = /struct\s+[A-Za-z_][A-Za-z0-9_]*|union\s+[A-Za-z_][A-Za-z0-9_]*|enum\s+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|\*+|[^A-Za-z0-9_\s*]+/g;
const PURE_LITERAL_RE = /^(?:[+-]?\s*(?:0[xX][0-9A-Fa-f]+|0[bB][01]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?:[uUlLfF]{0,3})?|NULL|nullptr|true|false)$/;
const DECL_MAX_LINE_LEN = 80;
const SIMPLE_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=].*);\s*$/;
const LHS_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/;
const ADDR_OF_RE = /(?:^|[^0-9A-Za-z_)\]&])&(?!&)[\s(]*([A-Za-z_][A-Za-z0-9_]*)/g;
const GOTO_RE = /\bgoto\b/;
const CALL_RE = /[A-Za-z_][A-Za-z0-9_]*\s*\(/;
/** `name(` or an Objective-C message send (REG-IDA-MESSAGE-SEND-IS-CALL). */
const hasCallText = (s) => CALL_RE.test(s) || hasMessageSend(s);
const CAST_PREFIX_RE = /\(\s*(?:(?:const|volatile|unsigned|signed|short|long|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+)?\s*\)/g;
const SIDE_EFFECT_OR_DEREF_RE = /\+\+|--|->|\[|\*/;
const MUTATING_OP_RE = /\+\+|--/;
const MUT_IDENT_RE = /(?:\+\+|--)\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*\)?\s*(?:\+\+|--)/g;
const CONTROL_FLOW_START_RE = /^(?:if|else|for|while|do|switch|case|default|goto|return|break|continue)\b/;
const REG_CMT_RE = /^\/\/\s*(?:[wxqsdhbv]\d+|sp|lr|fp|pc|xzr|wzr)(?:\s*,\s*(?:[wxqsdhbv]\d+|sp|lr|fp|pc|xzr|wzr))*$/i;
const STACK_CMT_RE = /^\/\/\s*\[sp(?:[+-]0x[0-9a-f]+|[+-]\d+)?\](?:\s*,\s*\[sp(?:[+-]0x[0-9a-f]+|[+-]\d+)?\])*$/i;
const FLOAT_TYPE_RE = /\b(?:float|double)\b/;
const UNMASK_RE = /__hexlit(\d+)__/g;
const WS_RUN_RE = /\s+/g;
const DECL_LEAD_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+([A-Za-z_*])|(\*))/;
const BRACE_CHAR_RE = /[{}]/;
const BRACE_INIT_END_RE = /=\s*\{[^;]*\};$/;
const TAG_TOK_RE = /^(?:struct|union|enum)\s+/;
const FN_PTR_REST_RE = /^\*?\s*\(\s*\*/;
const DECL_LHS_RE = /^(\*(?:\s*\*)*)?\s*([A-Za-z_][A-Za-z0-9_]*)(\s*\[[^\]]*\](?:\s*\[[^\]]*\])*)?$/;
const PTR_INIT_CAST_RE = /^\(\s*([^()]+?)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*|0|NULL|nullptr)$/;
const TERM_STMT_RE = /^(?:return\b|goto\b|break\s*;|continue\s*;)/;
const POST_STAR_QUAL_RE = /\b(?:const|volatile|restrict)\b/;
const SIG_END_PAREN_RE = /\)\s*$/;
const BAD_SHORT_INIT_RE = /[{}]/;
const FN_PTR_CALL_INIT_RE = /\(\*[^)]*\)\s*\(/;
const WIDTH_16_RE = /\b(?:__int128|_OWORD)\b/;
const WIDTH_8_RE = /\b(?:__int64|_QWORD|QWORD|int64_t|uint64_t|int64|uint64|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|double|long)\b/;
const WIDTH_2_RE = /\b(?:__int16|_WORD|WORD|int16_t|uint16_t|int16|uint16|short)\b/;
const WIDTH_1_RE = /\b(?:__int8|_BYTE|BYTE|int8_t|uint8_t|int8|uint8|char|bool|_Bool)\b/;
const WIDTH_4_RE = /\b(?:__int32|_DWORD|DWORD|int32_t|uint32_t|int32|uint32|int|BOOL|float|unsigned|signed)\b/;
const PARAM_ARR_SUFFIX_RE = /\s*\[[^\]]*\]\s*$/;
const PARAM_TAIL_RE = /([A-Za-z_][A-Za-z0-9_]*)$/;
const ELSE_LEAD_RE = /^else\b/;
const ELSE_KR_RE = /^else\s*\{$/;
const DO_KR_RE = /^do\s*\{$/;
const DO_CLOSE_WHILE_RE = /^\}\s*while\s*\(.*\)\s*;$/;
const CASE_OR_DEFAULT_RE = /^(?:case\b|default\s*:)/;
const BAD_FOLD_RHS_RE = /[;{}]/;
const EMPTY_LITS = Object.freeze([]);

const isRegComment = (cmt) => REG_CMT_RE.test((cmt || '').trim());
const isStackComment = (cmt) => STACK_CMT_RE.test((cmt || '').trim());
const isAutoLocComment = (cmt) => {
  const s = (cmt || '').trim();
  return !s || REG_CMT_RE.test(s) || STACK_CMT_RE.test(s);
};

function mergeAutoComments(cmts) {
  const seen = new Set();
  const parts = [];
  for (const raw of cmts) {
    const s = (raw || '').trim();
    if (!s) continue;
    const body = s.startsWith('//') ? s.slice(2).trim() : s;
    for (const piece of body.split(',')) {
      const p = piece.trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        parts.push(p);
      }
    }
  }
  return parts.length ? `// ${parts.join(', ')}` : '';
}

const cloneRec = (r) => ({
  ...r,
  lits: Array.isArray(r.lits) && r.lits.length ? r.lits.slice() : EMPTY_LITS,
  code: typeof r.code === 'string' ? r.code : '',
  cmt: typeof r.cmt === 'string' ? r.cmt : '',
  indent: Number.isInteger(r.indent) ? r.indent : 0,
  blank: Boolean(r.blank) || ((typeof r.code !== 'string' || r.code.trim() === '') && (!r.cmt || r.cmt.trim() === '')),
});

const unmask = (code, lits) => (Array.isArray(lits) && lits.length
  ? code.replace(UNMASK_RE, (_, i) => lits[Number(i)] ?? '')
  : code);

function splitTop(str, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function normSpaces(s) {
  return s.trim().replace(WS_RUN_RE, ' ');
}

function codeContainsIdent(code, name) {
  if (!name || code.indexOf(name) === -1) return false;
  WORD_RE.lastIndex = 0;
  let m;
  while ((m = WORD_RE.exec(code)) !== null) {
    if (m[0] === name) return true;
  }
  return false;
}

function stripCommentsForDeclCheck(text) {
  let out = '';
  let inQuote = '';
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inQuote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) { out += text[++i]; continue; }
      if (ch === inQuote) inQuote = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { inBlock = true; i++; continue; }
    if (ch === '"' || ch === "'") inQuote = ch;
    out += ch;
  }
  return out.trim();
}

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

const DECL_ONLY_LEAD_RE = /^(?:(?:typedef|static|extern|register|auto|_Thread_local|__thread|const|volatile|restrict|__restrict|__restrict__|_Atomic|unsigned|signed|struct|union|enum|__auto_type)\b|(?:_Static_assert|static_assert|typeof|__typeof__|__typeof|typeof_unqual)\s*\()/;
const CUSTOM_DECL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:\[|=|;|,)/;
const CUSTOM_DECL_PTR_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+\s*(?:(?:const|volatile|restrict|__restrict|__restrict__)\b\s*)*)+[A-Za-z_][A-Za-z0-9_]*\s*(?:\[|=|;|,)/;
const CUSTOM_DECL_FNPTR_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*[\s*]+\(\s*\*+\s*[A-Za-z_][A-Za-z0-9_]*\s*\)\s*\(/;
const BINARY_MUL_STMT_RE = /^[A-Za-z_][A-Za-z0-9_]*\s+\*\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/;

/**
 * Recognizes C11/GNU declaration-shaped statements (including `_Alignas(...)`,
 * `__attribute__((...))`, `_Thread_local`, `_Atomic`, `typedef`, `static`,
 * `const`, `volatile`, `register`, `struct`/`union`/`enum`, `_Static_assert`,
 * `typeof(...)`, and custom-typedef declarators) that are invalid directly
 * under a braceless `if`/`else`/`while`/`for` and must not have their block
 * scope unwrapped.
 *
 * Regression: REG-IDA-NESTED-DECL-KIND / A-NEW-7 — `if (a1) { _Alignas(16) uint8_t buf[16]; }`
 * previously had its braces elided into invalid C because `demoteNestedDeclKinds`
 * demoted the depth-2 decl to `kind: 'stmt'` and `parseLocalDecl` did not parse
 * `_Alignas(...)`.
 */
export function looksLikeDeclarationStmt(rawText) {
  let code = stripCommentsForDeclCheck(String(rawText ?? ''));
  if (!code || !code.endsWith(';')) return false;
  let sawDeclOnlyPrefix = false;
  for (let guard = 0; guard < 16; guard++) {
    const ext = /^__extension__\b\s*/.exec(code);
    if (ext) {
      code = code.slice(ext[0].length);
      continue;
    }
    const align = /^_Alignas\s*\(/.exec(code);
    if (align) {
      const end = skipBalancedParen(code, align[0].length - 1);
      if (end < 0) return true;
      sawDeclOnlyPrefix = true;
      code = code.slice(end).trimStart();
      continue;
    }
    const attr = /^__attribute__?\s*\(/.exec(code);
    if (attr) {
      const end = skipBalancedParen(code, attr[0].length - 1);
      if (end < 0) return false;
      code = code.slice(end).trimStart();
      continue;
    }
    break;
  }
  if (sawDeclOnlyPrefix) return true;
  if (!code || code === ';') return false;
  if (CONTROL_FLOW_START_RE.test(code) || INLINE_ASM_RE.test(code) && /^(?:__asm__|__asm|asm)\b/.test(code)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(code)) return false;
  if (DECL_ONLY_LEAD_RE.test(code)) return true;
  const leadWord = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code)?.[1];
  if (leadWord && KNOWN_TYPES.has(leadWord)) {
    const rest = code.slice(leadWord.length).trimStart();
    if (rest && (rest[0] === '*' || rest[0] === '(' || /^[A-Za-z_]/.test(rest))) return true;
  }
  if (CUSTOM_DECL_IDENT_RE.test(code)) return true;
  if (CUSTOM_DECL_PTR_RE.test(code) && !BINARY_MUL_STMT_RE.test(code)) return true;
  if (CUSTOM_DECL_FNPTR_RE.test(code)) return true;
  return false;
}

/**
 * Parses a top-level local variable declaration statement.
 * Returns null if the line is not a recognized local declaration.
 */
let activeDeclCache = null;

function parseLocalDecl(rec) {
  if (!rec || rec.blank) return null;
  if (activeDeclCache !== null) {
    const cached = activeDeclCache.get(rec);
    if (cached !== undefined) return cached;
  }
  const res = parseLocalDeclUncached(rec);
  if (activeDeclCache !== null) activeDeclCache.set(rec, res);
  return res;
}

function parseLocalDeclUncached(rec) {
  const code = rec.code.trim();
  if (code.length < 3 || code.charCodeAt(code.length - 1) !== 59) return null;
  const lead = DECL_LEAD_RE.exec(code);
  if (!lead) return null;
  const firstWord = lead[1];
  if (KEYWORDS.has(firstWord)) return null;
  if (
    !KNOWN_TYPES.has(firstWord) &&
    !TYPE_SPEC_MODIFIERS.has(firstWord) &&
    firstWord !== 'struct' && firstWord !== 'union' && firstWord !== 'enum'
  ) {
    const nextCh = lead[2] || lead[3];
    if (nextCh === '*' && rec.kind !== 'decl') return null;
  }
  if (BRACE_CHAR_RE.test(code) && !BRACE_INIT_END_RE.test(code)) return null;

  const withoutSemi = code.slice(0, -1).trim();

  // Tokenize leading type-specifier sequence while tracking exact character end offsets
  const tokens = [];
  const ends = [];
  DECL_TOKEN_RE.lastIndex = 0;
  let tm;
  while ((tm = DECL_TOKEN_RE.exec(withoutSemi)) !== null) {
    tokens.push(tm[0]);
    ends.push(tm.index + tm[0].length);
  }
  if (tokens.length < 2) return null;

  let idx = 0;
  const specTokens = [];
  let hasKnownOrTag = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (TYPE_SPEC_MODIFIERS.has(tok)) {
      specTokens.push(tok);
      idx++;
      continue;
    }
    if (TAG_TOK_RE.test(tok)) {
      specTokens.push(normSpaces(tok));
      hasKnownOrTag = true;
      idx++;
      continue;
    }
    if (KNOWN_TYPES.has(tok)) {
      specTokens.push(tok);
      hasKnownOrTag = true;
      idx++;
      continue;
    }
    // Custom typedef name (only if no base type seen yet and followed by declarator)
    if (!hasKnownOrTag && IDENT_RE.test(tok) && !KEYWORDS.has(tok) && idx + 1 < tokens.length) {
      const next = tokens[idx + 1];
      if (IDENT_RE.test(next) || (next.startsWith('*') && rec.kind === 'decl')) {
        specTokens.push(tok);
        hasKnownOrTag = true;
        idx++;
        continue;
      }
    }
    break;
  }

  if (!specTokens.length) return null;
  // Reject `unsigned` / `const` alone without a declarator
  if (idx >= tokens.length) return null;
  // Require a known type, tag type, or explicit decl kind if next token is `*`
  if (!hasKnownOrTag && !specTokens.some((t) => t === 'unsigned' || t === 'signed' || t === 'short' || t === 'long')) {
    return null;
  }

  const pos = ends[idx - 1];
  const rest = withoutSemi.slice(pos).trim();
  if (!rest) return null;

  const baseType = normSpaces(specTokens.join(' '));
  const isProtected = PROTECTED_STORAGE.test(baseType);

  // Function pointer declaration like `void (*fn)(int)` -> keep as opaque decl
  if (FN_PTR_REST_RE.test(rest)) {
    return {
      baseType,
      isProtected: true,
      isOpaque: true,
      hasInit: rest.indexOf('=') !== -1,
      declarators: [],
    };
  }

  const rawParts = splitTop(rest, ',').map((p) => p.trim());
  if (!rawParts.length || rawParts.some((p) => !p)) return null;

  const declarators = [];
  for (const part of rawParts) {
    // Split optional `= init` at top level
    const eqParts = splitTop(part, '=');
    if (eqParts.length > 2) return null;
    const lhs = eqParts[0].trim();
    const init = eqParts.length === 2 ? eqParts[1].trim() : null;
    if (eqParts.length === 2 && !init) return null;

    // Parse leading pointer stars (reject post-star qualifiers like `* const p` from merging)
    const dm = DECL_LHS_RE.exec(lhs);
    if (!dm) {
      // Could be `* const p` or complex declarator: treat entire declaration as opaque
      if (lhs.charCodeAt(0) === 42 && POST_STAR_QUAL_RE.test(lhs)) {
        return {
          baseType,
          isProtected: true,
          isOpaque: true,
          hasInit: init !== null || rawParts.some((p) => splitTop(p, '=').length > 1),
          declarators: [],
        };
      }
      return null;
    }

    const stars = dm[1] ? dm[1].replace(WS_RUN_RE, '') : '';
    const name = dm[2];
    const arraySuffix = dm[3] ? dm[3].replace(WS_RUN_RE, '') : '';
    if (KEYWORDS.has(name)) return null;

    declarators.push({
      stars,
      name,
      arraySuffix,
      init,
    });
  }

  return {
    baseType,
    isProtected,
    isOpaque: false,
    hasInit: declarators.some((d) => d.init !== null),
    declarators,
  };
}

function formatDecl(baseType, declarators) {
  const items = declarators.map((d) => {
    const core = `${d.stars}${d.name}${d.arraySuffix}`;
    return d.init !== null ? `${core} = ${d.init}` : core;
  });
  return `${baseType} ${items.join(', ')};`;
}

function countBraces(code) {
  if (code.indexOf('{') === -1 && code.indexOf('}') === -1) return 0;
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 123 /* { */) delta++;
    else if (c === 125 /* } */) delta--;
  }
  return delta;
}

function findFunctionBounds(recs) {
  if (!Array.isArray(recs) || recs.length < 3) return null;

  let sigIdx = -1;
  for (let i = 0; i < recs.length; i++) {
    if (!recs[i].blank) { sigIdx = i; break; }
  }
  if (sigIdx < 0) return null;
  const sig = recs[sigIdx];
  if (sig.code === '{' || sig.code === '}' || PREPROC_RE.test(sig.code)) return null;
  if (sig.kind !== 'sig' && !SIG_END_PAREN_RE.test(sig.code.trim())) return null;

  let openIdx = -1;
  for (let i = sigIdx + 1; i < recs.length; i++) {
    if (!recs[i].blank) { openIdx = i; break; }
  }
  if (openIdx < 0 || recs[openIdx].code.trim() !== '{') return null;

  let closeIdx = -1;
  for (let i = recs.length - 1; i > openIdx; i--) {
    if (!recs[i].blank) { closeIdx = i; break; }
  }
  if (closeIdx <= openIdx || recs[closeIdx].code.trim() !== '}') return null;
  if (recs[closeIdx].indent !== recs[openIdx].indent) return null;

  // Verify brace balance inside (openIdx, closeIdx)
  let depth = 1;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const r = recs[i];
    if (r.blank) continue;
    if (PREPROC_RE.test(r.code.trim()) || INLINE_ASM_RE.test(r.code)) return null;
    depth += countBraces(r.code);
    if (depth <= 0) return null; // premature closing brace -> multi-function or malformed
  }
  if (depth !== 1) return null;

  return { sigIdx, openIdx, closeIdx };
}

const SIMPLE_SCALAR_BASE_TYPES = new Set([
  'uint64', 'int64', 'uint64_t', 'int64_t', 'unsigned __int64', '__int64',
  'uint32', 'int32', 'uint32_t', 'int32_t', 'unsigned __int32', '__int32',
  'uint16', 'int16', 'uint16_t', 'int16_t', 'unsigned __int16', '__int16',
  'uint8', 'int8', 'uint8_t', 'int8_t', 'unsigned __int8', '__int8',
  'int', 'unsigned int', 'signed int', 'unsigned', 'signed',
  'short', 'unsigned short', 'signed short',
  'char', 'unsigned char', 'signed char',
  'long', 'unsigned long', 'signed long',
  'long long', 'unsigned long long', 'signed long long',
  'size_t', 'ssize_t', 'uintptr_t', 'intptr_t', 'ptrdiff_t',
  '_BYTE', '_WORD', '_DWORD', '_QWORD',
  'bool', '_Bool',
]);

function isSimpleScalarBaseType(t) {
  return typeof t === 'string' && SIMPLE_SCALAR_BASE_TYPES.has(t.trim());
}

function stripBalancedOuterParens(s) {
  let t = typeof s === 'string' ? s.trim() : '';
  while (t.length >= 2 && t.charCodeAt(0) === 40 && t.charCodeAt(t.length - 1) === 41) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c === 40) depth++;
      else if (c === 41) {
        depth--;
        if (depth === 0 && i + 1 < t.length) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

function isSimpleScalarConstInit(init) {
  const t = stripBalancedOuterParens(init);
  if (!t) return false;
  if (PURE_LITERAL_RE.test(t)) return true;
  if (t.charCodeAt(0) !== 40) return false;
  let closePos = -1;
  for (let i = 1; i < t.length; i++) {
    const ch = t[i];
    if (ch === '(' || ch === '*') return false;
    if (ch === ')') {
      closePos = i;
      break;
    }
  }
  if (closePos <= 1 || closePos + 1 >= t.length) return false;
  const castType = t.slice(1, closePos).trim().replace(/\s+/g, ' ');
  if (!SIMPLE_SCALAR_BASE_TYPES.has(castType)) return false;
  const rest = stripBalancedOuterParens(t.slice(closePos + 1));
  return Boolean(rest) && PURE_LITERAL_RE.test(rest);
}

function isPureLiteralInit(init) {
  return typeof init === 'string' && PURE_LITERAL_RE.test(init.trim());
}

function canRemoveDeclarator(declInfo, d) {
  if (declInfo.isProtected || declInfo.isOpaque) return false;
  if (d.arraySuffix) return false;
  if (d.init !== null && !isPureLiteralInit(d.init)) return false;
  return true;
}

function isSimpleGroupableDecl(declInfo) {
  if (!declInfo || declInfo.isProtected || declInfo.isOpaque || declInfo.hasInit) return false;
  if (!declInfo.declarators.length) return false;
  if (declInfo.declarators.some((d) => d.arraySuffix || d.init !== null)) return false;
  const firstStars = declInfo.declarators[0].stars;
  if (declInfo.declarators.some((d) => d.stars !== firstStars)) return false;
  return true;
}

function isSimpleConstInitDecl(rec, declInfo) {
  if (!declInfo || declInfo.isProtected || declInfo.isOpaque || !declInfo.hasInit) return false;
  if (!declInfo.declarators.length) return false;
  if (rec && rec.lits && rec.lits.length > 0) return false;
  const firstStars = declInfo.declarators[0].stars;
  const isSimpleScalar = !firstStars && isSimpleScalarBaseType(declInfo.baseType);
  for (const d of declInfo.declarators) {
    if (d.arraySuffix || d.init === null) return false;
    if (d.stars !== firstStars) return false;
    if (!isPureLiteralInit(d.init) &&
        !(isSimpleScalar && isSimpleScalarConstInit(d.init))) {
      return false;
    }
  }
  return true;
}

function isSimpleShortInitDecl(rec, declInfo) {
  if (!declInfo || declInfo.isProtected || declInfo.isOpaque || !declInfo.hasInit) return false;
  if (!declInfo.declarators.length) return false;
  if (rec.lits && rec.lits.length > 0) return false;
  if (!isAutoLocComment(rec.cmt)) return false;
  const firstStars = declInfo.declarators[0].stars;
  for (const d of declInfo.declarators) {
    if (d.arraySuffix || d.init === null) return false;
    if (d.stars !== firstStars) return false;
    if (d.init.length > 36) return false;
    if (BAD_SHORT_INIT_RE.test(d.init)) return false;
    if (MUTATING_OP_RE.test(d.init)) return false;
    if (hasCallText(d.init) || FN_PTR_CALL_INIT_RE.test(d.init)) return false;
  }
  return true;
}

function declCategory(info) {
  if (!info || info.isOpaque || !info.declarators.length) return 4;
  if (info.declarators.some((d) => d.arraySuffix)) return 3; // arrays / buffers
  if (info.declarators.some((d) => d.stars.length > 0)) return 0; // pointers first
  if (FLOAT_TYPE_RE.test(info.baseType)) return 2; // floating-point scalars
  return 1; // integer / other scalars
}

function scalarWidthRank(baseType) {
  if (!baseType) return 0;
  if (WIDTH_16_RE.test(baseType)) return 16;
  if (WIDTH_8_RE.test(baseType)) return 8;
  if (WIDTH_2_RE.test(baseType)) return 2;
  if (WIDTH_1_RE.test(baseType)) return 1;
  if (WIDTH_4_RE.test(baseType)) return 4;
  return 0;
}

function recordsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (Boolean(x.blank) !== Boolean(y.blank)) return false;
    if ((x.indent ?? 0) !== (y.indent ?? 0)) return false;
    if ((x.code ?? '') !== (y.code ?? '')) return false;
    if ((x.cmt ?? '') !== (y.cmt ?? '')) return false;
  }
  return true;
}

// REG-IMPOSSIBLE-BLOCK (#10223): "if (1 == 0) { A } else { B }" is B. Returns the
// end index and the kept rows, or null when a jump could enter A, a comment,
// directive or declaration would move, or the lines do not stand alone.
function impossibleBlock(src, at) {
  const r = src[at], codeOf = (row) => row?.code?.trim() ?? '';
  const prev = src[at - 1], prevCode = codeOf(prev);
  if (!prevCode.endsWith('{') && !(prev?.indent === r.indent && (prevCode === '}' || isSimpleSingleStmt(prev)))) return null;
  const skipBlank = (k) => { while (k < src.length && (src[k].blank || !codeOf(src[k]))) ++k; return k; };
  // Index of the closing brace of the block that starts on or after row k.
  const closeOf = (k) => {
    if (!codeOf(src[k]).endsWith('{')) {
      k += 1;
      if (codeOf(src[k]) !== '{' || src[k].indent !== r.indent) return -1;
    }
    for (k += 1; k < src.length; ++k) {
      if (src[k].blank || !codeOf(src[k])) continue;
      if (src[k].indent <= r.indent) return src[k].indent === r.indent && codeOf(src[k]).startsWith('}') ? k : -1;
    }
    return -1;
  };
  const close = closeOf(at);
  if (close < 0) return null;
  // A label, case or default can be reached from outside the block.
  for (let k = at + 1; k < close; ++k) {
    if (src[k].cmt?.trim() || /^[#/]/.test(codeOf(src[k])) || /^(?:[A-Za-z_]\w*|case\b.*|default)\s*:(?!:)/.test(codeOf(src[k]))) return null;
  }
  const joined = codeOf(src[close]) !== '}';
  const other = joined ? close : skipBlank(close + 1);
  const head = codeOf(src[other]).replace(/^\}\s*/, '');
  if (!/^else\b/.test(head)) return joined ? null : { end: close + 1, kept: [] };
  if (!/^else(?:\s*\{)?$/.test(head) || src[other].indent !== r.indent || src[other].cmt?.trim()) return null;
  const leaf = src[other + 1];
  if (head === 'else' && codeOf(leaf) !== '{') {
    return leaf?.indent === r.indent + 1 && isSimpleSingleStmt(leaf) ? { end: other + 2, kept: [{ ...leaf, indent: r.indent }] } : null;
  }
  const end = closeOf(other);
  if (end < 0 || codeOf(src[end]) !== '}') return null;
  const kept = src.slice(other + (head === 'else' ? 2 : 1), end);
  if (kept.some((row) => /^\s*#/.test(row.code ?? '') || (row.indent === r.indent + 1 && looksLikeDeclarationStmt(row.code ?? '')))) return null;
  return { end: end + 1, kept: kept.map((row) => ({ ...row, indent: Math.max(0, row.indent - 1) })) };
}

// The layout engines can both elide an empty compound into "if (c);".
// Normalize only closed leaf statements, after either engine, without
// deleting a label, changing evaluation count, or stealing an outer else.
function cleanLeafConditionals(rows, result, elide) {
  if (!elide) return result;
  const src = result ?? rows;
  let dst = null, from = 0;
  const replace = (lo, hi, replacement) => {
    dst ??= [];
    for (let j = from; j < lo; ++j) dst.push(src[j]);
    if (replacement) dst.push(replacement);
    from = hi;
  };
  for (let i = 0; i < src.length; ++i) {
    const r = src[i], code = r?.code?.trim() ?? '';
    if (!code.startsWith('if') || r.cmt?.trim()) continue;
    const first = src[i + 1];
    const nextCode = first?.code?.trim() ?? '';
    const empty = /^if\s*(\([^;{}]*\))\s*;$/.exec(code);
    if (empty && nextCode === 'else' && !first.cmt?.trim() && first.indent === r.indent) {
      const leaf = src[i + 2];
      if (!leaf || leaf.indent !== r.indent + 1 || !isSimpleSingleStmt(leaf) || /^\s*[#/]/.test(leaf.code)) continue;
      // An unmatched if could otherwise capture the else of an outer if.
      let next = i + 3;
      while (next < src.length && (src[next].blank || !src[next].code?.trim())) ++next;
      if (/^(?:else\b|#|\/\*|\/\/)/.test(src[next]?.code?.trim() ?? '')) continue;
      const eqZero = /^\(\s*([A-Za-z_]\w*)\s*==\s*0\s*\)$/.exec(empty[1]);
      replace(i, i + 2, { ...r, code: eqZero ? `if (${eqZero[1]} != 0)` : `if (!${empty[1]})` });
      ++i;
    } else if (/^if\s*\(\s*1\s*==\s*0\s*\)$/.test(code) && first &&
               first.indent === r.indent + 1 && !first.cmt?.trim() && isSimpleSingleStmt(first) && !/^\s*[#/]/.test(first.code)) {
      // Keep block ownership and incoming jump targets intact. Only elide a
      // stand-alone impossible arm after an opening brace or a sibling leaf.
      const prev = src[i - 1];
      if (prev?.code?.trim() !== '{' && !(prev?.indent === r.indent && isSimpleSingleStmt(prev))) continue;
      let next = i + 2;
      while (next < src.length && (src[next].blank || !src[next].code?.trim())) ++next;
      if (/^(?:else\b|#|\/\*|\/\/)/.test(src[next]?.code?.trim() ?? '')) continue;
      replace(i, i + 2, null);
      ++i;
    } else if (/^if\s*\(\s*1\s*==\s*0\s*\)\s*\{?$/.test(code)) {
      const block = impossibleBlock(src, i);
      if (!block) continue;
      replace(i, block.end, null);
      dst.push(...block.kept);
      i = block.end - 1;
    }
  }
  if (!dst) return result;
  for (let j = from; j < src.length; ++j) dst.push(src[j]);
  return dst;
}

/**
 * Polishes declarations, blank lines, empty statements, and declaration comment
 * alignment for a single function's record array.
 *
 * @param {Array<object>} recs - Function record sequence (`sigRec`, `{`, body..., `}`).
 * @param {object} [options]
 * @param {number} [options.maxVarsPerLine=4] - Maximum variables grouped per declaration line.
 * @param {number} [options.bodyIndent] - Expected indentation level of top-level body lines.
 * @param {boolean} [options.elideBraces=false] - Whether to elide safe single-statement braces.
 * @param {boolean} [options.foldDeclInit] - Whether to fold leading `type v; ... v = expr;` into `type v = expr;` (defaults to `Boolean(options.elideBraces)`).
 * @param {boolean} [options.sortDecls] - Whether to order non-dependent declarations by category: pointers -> scalars ordered by width -> arrays/buffers (defaults to `Boolean(options.elideBraces)`).
 * @param {boolean} [options.groupInitDecls] - Whether to group adjacent short same-type initialized scalar declarations (defaults to `Boolean(options.elideBraces)`).
 * @returns {Array<object>|null} New record list if modified, or `null` if unchanged / unsupported.
 */
export function polishLayout(recs, options = {}) {
  if (!Array.isArray(recs) || recs.length < 3) return null;
  for (let i = 0; i < recs.length; i++) {
    if (!recs[i] || typeof recs[i] !== 'object') return null;
  }

  // REG-IDA-NESTED-DECL-KIND / A-NEW-7: pre-built WASM hex_layout_polish only
  // checks `kind === 'decl' || parseLocalDecl(r)` during brace elision and
  // redundant-else unwrapping. When a demoted/stmt-kind declaration uses C11
  // or GNU specifiers (`_Alignas(...)`, `__attribute__((...))`, `typedef`,
  // `_Thread_local`, `_Atomic`, `_Static_assert`, `struct`/`union`/`enum`,
  // custom typedef pointers, etc.) not recognized by WASM's `parseLocalDecl`,
  // fall back to JS layout so enclosing braces are never elided into invalid C.
  const hasWasmOpaqueDecl = Boolean(options?.elideBraces) && recs.some((rec) => {
    const r = /** @type {{ blank?: boolean, removed?: boolean, kind?: string, code?: string }} */ (rec);
    return r && !r.blank && !r.removed && r.kind !== 'decl'
      && looksLikeDeclarationStmt(r.code) && !parseLocalDecl(r);
  });
  const wasmRes = hasWasmOpaqueDecl ? undefined : polishLayoutWasm(recs, options);
  if (wasmRes !== undefined) return cleanLeafConditionals(recs, wasmRes, options?.elideBraces);

  const prevCache = activeDeclCache;
  activeDeclCache = new Map();
  try {
    return cleanLeafConditionals(recs, polishLayoutInner(recs, options), options?.elideBraces);
  } finally {
    activeDeclCache = prevCache;
  }
}

function polishLayoutInner(recs, options) {
  const cloned = [];
  for (let i = 0; i < recs.length; i++) {
    if (!recs[i].removed) cloned.push(cloneRec(recs[i]));
  }
  const bounds = findFunctionBounds(cloned);
  if (!bounds) return null;

  const { sigIdx, openIdx, closeIdx } = bounds;
  const bodyIndent = Number.isInteger(options.bodyIndent)
    ? options.bodyIndent
    : cloned[openIdx].indent + 1;
  const maxVarsPerLine = Number.isInteger(options.maxVarsPerLine) && options.maxVarsPerLine >= 1
    ? options.maxVarsPerLine
    : 4;
  const doFoldDeclInit = options?.foldDeclInit !== undefined
    ? Boolean(options.foldDeclInit)
    : Boolean(options?.elideBraces);
  const doSortDecls = options?.sortDecls !== undefined
    ? Boolean(options.sortDecls)
    : Boolean(options?.elideBraces);
  const doGroupInitDecls = options?.groupInitDecls !== undefined
    ? Boolean(options.groupInitDecls)
    : Boolean(options?.elideBraces);

  let body = cloned.slice(openIdx + 1, closeIdx);

  // 1. Remove redundant standalone empty `;` statements in body
  body = removeRedundantEmptyStatements(body);

  // 2. Parse top-level declarations and remove unused simple local declarations (O(N))
  body = removeUnusedDeclarations(body, bodyIndent);

  // 3. Hoist uninitialized top-level declarations to the top declaration block
  //    and split body into [topDecls, execBody]
  let { topDecls, execBody } = partitionAndHoistDecls(body, bodyIndent);

  // 3b. Safely fold leading single-variable assignments into their declarations
  //     BEFORE grouping (and supporting splitting from pre-grouped multi-declarator
  //     lines) so folding and uninitialized grouping minimize total lines cleanly.
  if (doFoldDeclInit && topDecls.length && execBody.length) {
    ({ topDecls, execBody } = foldLeadingDeclInits(topDecls, execBody, bodyIndent, cloned[sigIdx], maxVarsPerLine));
  }
  if (doFoldDeclInit && topDecls.length) {
    topDecls = stripRedundantDeclInitCasts(topDecls, cloned[sigIdx]);
  }

  // 4. Safely group homogeneous declarations (same type, pointer depth, and
  //    compatible comment class), optionally merge adjacent short initialized
  //    scalars, and cleanly order uninitialized declarations by type category.
  let groupedDecls = groupDeclarations(topDecls, maxVarsPerLine, { groupInitDecls: doGroupInitDecls });
  if (doSortDecls && groupedDecls.length > 1) {
    groupedDecls = sortDeclBlock(groupedDecls, cloned[sigIdx]);
  }
  if (doGroupInitDecls && groupedDecls.length > 1) {
    groupedDecls = mergeCompatibleDecls(groupedDecls, maxVarsPerLine, cloned[sigIdx]);
  }

  // 5. Vertically align trailing comments within the declaration block
  alignDeclComments(groupedDecls, options);

  // 6. Normalize blank lines inside execBody and assemble with exact 1 blank line
  //    between declaration block and executable body
  const polishedExec = options?.elideBraces
    ? dropRedundantElseAfterTerminator(foldElseIfChains(elideSingleStmtBraces(removeEmptyElseBlocks(execBody))))
    : execBody;
  const cleanExec = normalizeBlankLines(polishedExec);
  const finalBody = [];
  if (groupedDecls.length) {
    finalBody.push(...groupedDecls);
    if (cleanExec.length) {
      finalBody.push({
        src: null,
        indent: bodyIndent,
        code: '',
        lits: [],
        cmt: '',
        kind: 'blank',
        blank: true,
      });
    }
  }
  finalBody.push(...cleanExec);

  const result = [
    ...cloned.slice(0, sigIdx),
    cloned[sigIdx],
    cloned[openIdx],
    ...finalBody,
    cloned[closeIdx],
    ...cloned.slice(closeIdx + 1),
  ];

  if (recordsEqual(recs, result)) return null;
  return result;
}

function removeRedundantEmptyStatements(body) {
  let hasStandaloneSemi = false;
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && r.code.trim() === ';' && !r.cmt.trim()) {
      hasStandaloneSemi = true;
      break;
    }
  }
  if (!hasStandaloneSemi) return body;
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && r.code.trim() === ';' && !r.cmt.trim()) {
      // Find previous non-blank record
      let prev = null;
      for (let p = out.length - 1; p >= 0; p--) {
        if (!out[p].blank) { prev = out[p]; break; }
      }
      // Find next non-blank record
      let next = null;
      for (let n = i + 1; n < body.length; n++) {
        if (!body[n].blank) { next = body[n]; break; }
      }
      const prevCode = prev ? prev.code.trim() : '';
      const nextCode = next ? next.code.trim() : '';

      // Keep `;` if it is the empty body of a braceless control statement
      if (prev && BRACELESS_CTRL_RE.test(prevCode)) {
        out.push(r);
        continue;
      }
      // Keep `;` if it follows a label/case/default right before `}` (or end of block)
      if (prev && LABEL_RE.test(prevCode) && (!next || nextCode.startsWith('}'))) {
        out.push(r);
        continue;
      }
      // Otherwise redundant standalone `;` -> drop
      continue;
    }
    out.push(r);
  }
  return out;
}

function removeUnusedDeclarations(body, bodyIndent) {
  const current = body;
  // Single O(N) pass: removing uninit or pure-literal decls can never make
  // another variable newly unused because pure literals reference no identifiers.
  {
    const firstLine = new Map();
    const multiLine = new Set();

    for (let j = 0; j < current.length; j++) {
      if (current[j].blank) continue;
      const code = current[j].code;
      WORD_RE.lastIndex = 0;
      let m;
      while ((m = WORD_RE.exec(code)) !== null) {
        const tok = m[0];
        if (tok.charCodeAt(0) < 65) continue; // skip numeric tokens starting with 0-9
        const prev = firstLine.get(tok);
        if (prev === undefined) firstLine.set(tok, j);
        else if (prev !== j) multiLine.add(tok);
      }
    }

    const nextBody = [];
    for (let i = 0; i < current.length; i++) {
      const r = current[i];
      if (r.blank || r.indent !== bodyIndent) {
        nextBody.push(r);
        continue;
      }
      const info = parseLocalDecl(r);
      if (!info || info.isProtected || info.isOpaque || !info.declarators.length) {
        nextBody.push(r);
        continue;
      }

      const kept = [];
      for (const d of info.declarators) {
        if (!canRemoveDeclarator(info, d)) {
          kept.push(d);
          continue;
        }
        // Check if referenced in any other non-blank record in the function body
        let used = multiLine.has(d.name);
        if (!used) {
          const fl = firstLine.get(d.name);
          if (fl !== undefined && fl !== i) used = true;
        }
        // Also check if referenced by another declarator on the SAME line
        if (!used && info.declarators.length > 1) {
          for (const other of info.declarators) {
            if (other === d) continue;
            if (other.init && codeContainsIdent(other.init, d.name)) {
              used = true;
              break;
            }
          }
        }
        if (used) kept.push(d);
      }

      if (kept.length === info.declarators.length) {
        nextBody.push(r);
      } else if (kept.length > 0) {
        nextBody.push({ ...r, code: formatDecl(info.baseType, kept) });
      }
      // If kept.length === 0, the entire declaration line is dropped
    }
    return nextBody;
  }
}

function partitionAndHoistDecls(body, bodyIndent) {
  // First, identify the contiguous leading declaration block (ignoring blank lines)
  const topDecls = [];
  const declaredNames = new Set();
  let execStart = 0;

  while (execStart < body.length) {
    const r = body[execStart];
    if (r.blank) {
      execStart++;
      continue;
    }
    if (r.indent === bodyIndent) {
      const info = parseLocalDecl(r);
      if (info) {
        topDecls.push(r);
        for (const d of info.declarators) declaredNames.add(d.name);
        execStart++;
        continue;
      }
    }
    break;
  }

  // Scan the remaining executable body for safe hoistable uninitialized top-level decls
  const execBody = [];
  for (let i = execStart; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && r.indent === bodyIndent) {
      const info = parseLocalDecl(r);
      if (
        info &&
        !info.isProtected &&
        !info.isOpaque &&
        !info.hasInit &&
        info.declarators.length > 0 &&
        info.declarators.every((d) => !d.arraySuffix && !declaredNames.has(d.name))
      ) {
        topDecls.push(r);
        for (const d of info.declarators) declaredNames.add(d.name);
        continue;
      }
    }
    execBody.push(r);
  }

  return { topDecls, execBody };
}

function extractParamNames(sigRec) {
  const params = new Set();
  const code = sigRec?.code ?? '';
  const open = code.indexOf('(');
  const close = code.lastIndexOf(')');
  if (open < 0 || close <= open) return params;
  const inner = code.slice(open + 1, close).trim();
  if (!inner || inner === 'void') return params;
  for (const part of splitTop(inner, ',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '...') continue;
    // Strip array suffix if any, then take trailing identifier
    const base = trimmed.replace(PARAM_ARR_SUFFIX_RE, '').trim();
    const m = PARAM_TAIL_RE.exec(base);
    if (m && !KEYWORDS.has(m[1]) && !KNOWN_TYPES.has(m[1]) && !TYPE_SPEC_MODIFIERS.has(m[1])) {
      params.add(m[1]);
    }
  }
  return params;
}

function parseTypeSpecAndStars(typeStr) {
  const s = normSpaces(typeStr);
  const m = /^(.*?)(\*(?:\s*\*)*)$/.exec(s);
  if (!m) return { baseType: s, stars: '', isConst: false };
  const baseType = normSpaces(m[1]);
  const stars = m[2].replace(WS_RUN_RE, '');
  return { baseType, stars, isConst: /^const\b|\bconst$/.test(baseType) };
}

function extractParamTypes(sigRec) {
  const map = new Map();
  const code = sigRec?.code ?? '';
  const open = code.indexOf('(');
  const close = code.lastIndexOf(')');
  if (open < 0 || close <= open) return map;
  const inner = code.slice(open + 1, close).trim();
  if (!inner || inner === 'void') return map;
  for (const part of splitTop(inner, ',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '...') continue;
    const base = trimmed.replace(PARAM_ARR_SUFFIX_RE, '').trim();
    const m = PARAM_TAIL_RE.exec(base);
    if (!m) continue;
    const name = m[1];
    if (KEYWORDS.has(name) || KNOWN_TYPES.has(name) || TYPE_SPEC_MODIFIERS.has(name)) continue;
    const rawType = base.slice(0, m.index).trim();
    if (!rawType) continue;
    map.set(name, parseTypeSpecAndStars(rawType));
  }
  return map;
}

/**
 * Strips semantically redundant `(T *)` casts from pointer declaration initializers
 * when initializing from `0`/`NULL`/`nullptr`, an identical-type `T *` parameter,
 * or a `void *` parameter (implicit conversion in C).
 */
function stripRedundantDeclInitCasts(decls, sigRec) {
  if (!decls.length) return decls;
  const paramTypes = extractParamTypes(sigRec);
  let changed = false;
  const out = decls.map((r) => {
    if (r.blank || !r.code.includes('(')) return r;
    const info = parseLocalDecl(r);
    if (!info || info.isProtected || info.isOpaque || !info.hasInit) return r;
    let recChanged = false;
    const nextDecls = info.declarators.map((d) => {
      if (!d.stars || d.arraySuffix || d.init === null) return d;
      const cm = PTR_INIT_CAST_RE.exec(d.init.trim());
      if (!cm) return d;
      const castSpec = parseTypeSpecAndStars(cm[1]);
      if (castSpec.baseType !== info.baseType || castSpec.stars !== d.stars) return d;
      const rhs = cm[2];
      let canStrip = rhs === '0' || rhs === 'NULL' || rhs === 'nullptr';
      if (!canStrip) {
        const pt = paramTypes.get(rhs);
        if (pt) {
          if (pt.baseType === info.baseType && pt.stars === d.stars) {
            canStrip = true;
          } else if (pt.stars === '*' && pt.baseType === 'void') {
            canStrip = true;
          } else if (pt.stars === '*' && pt.baseType === 'const void' && info.baseType.startsWith('const ')) {
            canStrip = true;
          }
        }
      }
      if (!canStrip) return d;
      recChanged = true;
      return { ...d, init: rhs };
    });
    if (!recChanged) return r;
    changed = true;
    return { ...r, code: formatDecl(info.baseType, nextDecls) };
  });
  return changed ? out : decls;
}

function isPureConstOrParamExpr(rhs, allowedIdents, forbiddenIdents = null) {
  if (PURE_LITERAL_RE.test(rhs)) return true;
  if (hasCallText(rhs)) return false;
  const stripped = rhs.replace(CAST_PREFIX_RE, ' ');
  if (SIDE_EFFECT_OR_DEREF_RE.test(stripped)) return false;
  if (splitTop(rhs, '=').length > 1) return false;
  WORD_RE.lastIndex = 0;
  let m;
  while ((m = WORD_RE.exec(stripped)) !== null) {
    const tok = m[0];
    if (tok.charCodeAt(0) < 65) continue;
    if (forbiddenIdents && forbiddenIdents.has(tok)) return false;
    if (
      !allowedIdents.has(tok) &&
      !KNOWN_TYPES.has(tok) &&
      !TYPE_SPEC_MODIFIERS.has(tok) &&
      tok !== 'NULL' && tok !== 'nullptr' && tok !== 'true' && tok !== 'false'
    ) {
      return false;
    }
  }
  return true;
}

function uninitBucketKey(info, cmt) {
  const cmtNorm = (cmt || '').trim();
  const cmtClass = (!cmtNorm || isRegComment(cmtNorm))
    ? '__reg__'
    : (isStackComment(cmtNorm) ? '__stack__' : cmtNorm);
  const stars = info.declarators.length ? info.declarators[0].stars : '';
  return `${info.baseType}\0${stars}\0${cmtClass}`;
}

function constInitBucketKey(baseType, stars, cmt) {
  const cmtNorm = (cmt || '').trim();
  const cmtClass = isAutoLocComment(cmtNorm) ? '__auto__' : cmtNorm;
  return `${baseType}\0${stars}\0${cmtClass}`;
}

function resolveFoldedComment(entry, assignRec) {
  const rawDeclCmt = entry.rec.cmt.trim();
  const declCmt = entry.isMulti && rawDeclCmt.includes(',') ? '' : rawDeclCmt;
  const assignCmt = assignRec.cmt.trim();
  if (!declCmt) return assignCmt;
  if (!assignCmt || declCmt === assignCmt) return declCmt;
  if (isAutoLocComment(declCmt)) return assignCmt;
  return null;
}

function foldLeadingDeclInits(topDecls, execBody, bodyIndent, sigRec, maxVarsPerLine = 4) {
  // Detect any goto or label in the executable body
  let hasGotoOrLabel = false;
  const addrTaken = new Set();

  const scanAddrOf = (code) => {
    if (!code.includes('&')) return;
    ADDR_OF_RE.lastIndex = 0;
    let m;
    while ((m = ADDR_OF_RE.exec(code)) !== null) {
      addrTaken.add(m[1]);
    }
  };

  for (let i = 0; i < topDecls.length; i++) {
    if (!topDecls[i].blank) scanAddrOf(topDecls[i].code);
  }
  for (let i = 0; i < execBody.length; i++) {
    const r = execBody[i];
    if (r.blank) continue;
    const c = r.code.trim();
    if (!hasGotoOrLabel && ((c.endsWith(':') && LABEL_RE.test(c)) || (c.includes('goto') && GOTO_RE.test(c)))) {
      hasGotoOrLabel = true;
    }
    scanAddrOf(c);
  }

  const paramNames = extractParamNames(sigRec);

  // Analyze topDecls: track all uninitialized locals, already-initialized
  // non-address-taken locals, identifiers referenced in existing initializers,
  // and foldable uninitialized scalar/pointer candidates.
  const uninitLocals = new Set();
  const initLocals = new Set();
  const declInitUsed = new Set();
  const foldableByName = new Map();

  for (let i = 0; i < topDecls.length; i++) {
    const r = topDecls[i];
    if (r.blank) continue;
    const info = parseLocalDecl(r);
    if (!info) continue;

    if (info.isOpaque) {
      // Collect identifiers from opaque decls conservatively
      WORD_RE.lastIndex = 0;
      let m;
      while ((m = WORD_RE.exec(r.code)) !== null) {
        if (m[0].charCodeAt(0) >= 65) {
          if (info.hasInit) declInitUsed.add(m[0]);
          else uninitLocals.add(m[0]);
        }
      }
      continue;
    }

    for (const d of info.declarators) {
      if (d.arraySuffix && !info.isProtected) {
        // An array identifier decays to a constant address; pure pointer arithmetic
        // without deref (`stack_buf + 8`) is invariant across the function.
        initLocals.add(d.name);
      }
      if (d.init !== null) {
        if (!d.arraySuffix && !info.isProtected && !addrTaken.has(d.name)) {
          initLocals.add(d.name);
        }
        WORD_RE.lastIndex = 0;
        let m;
        while ((m = WORD_RE.exec(d.init)) !== null) {
          if (m[0].charCodeAt(0) >= 65) declInitUsed.add(m[0]);
        }
      } else {
        uninitLocals.add(d.name);
      }
    }

    if (
      !info.isProtected &&
      !info.hasInit &&
      info.declarators.length > 0 &&
      r.lits.length === 0
    ) {
      const isMulti = info.declarators.length > 1;
      for (const d of info.declarators) {
        if (!d.arraySuffix && !addrTaken.has(d.name)) {
          foldableByName.set(d.name, { idx: i, rec: r, info, decl: d, isMulti });
        }
      }
    }
  }

  // Exclude any candidate referenced by an existing declaration initializer
  for (const name of declInitUsed) {
    foldableByName.delete(name);
  }

  if (!foldableByName.size) return { topDecls, execBody };

  const pureAllowed = new Set([...paramNames, ...initLocals]);

  // Phase A: Scan strictly contiguous leading simple assignments at top level
  const foldedNamesByIdx = new Map();
  const foldedDecls = [];
  let consumedExecEnd = 0;

  for (let i = 0; i < execBody.length; i++) {
    const r = execBody[i];
    if (r.blank) {
      if (foldedDecls.length > 0) consumedExecEnd = i + 1;
      continue;
    }
    if (r.indent !== bodyIndent) break;

    const code = r.code.trim();
    const am = SIMPLE_ASSIGN_RE.exec(code);
    if (!am) break;

    const lhs = am[1];
    const rhs = am[2].trim();
    if (!rhs || BAD_FOLD_RHS_RE.test(rhs)) break;
    // Never fold top-level comma expressions (`v = a, b;` would declare `b`)
    if (splitTop(rhs, ',').length !== 1) break;
    // Never fold function calls into the declaration block (keeps side effects in body)
    if (hasCallText(rhs) || FN_PTR_CALL_INIT_RE.test(rhs)) break;

    const entry = foldableByName.get(lhs);
    if (!entry) break;

    // Never fold if rhs depends on lhs itself or any still-uninitialized local
    let dependsOnUninit = false;
    WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = WORD_RE.exec(rhs)) !== null) {
      if (wm[0].charCodeAt(0) >= 65 && uninitLocals.has(wm[0])) {
        dependsOnUninit = true;
        break;
      }
    }
    if (dependsOnUninit) break;

    // If the function contains goto/labels, restrict to pure const/param/init-local expressions
    if (hasGotoOrLabel && !isPureConstOrParamExpr(rhs, pureAllowed, addrTaken)) break;

    const mergedCmt = resolveFoldedComment(entry, r);
    if (mergedCmt === null) break;

    let nameSet = foldedNamesByIdx.get(entry.idx);
    if (!nameSet) {
      nameSet = new Set();
      foldedNamesByIdx.set(entry.idx, nameSet);
    }
    nameSet.add(lhs);
    foldedDecls.push({
      ...entry.rec,
      src: foldedDeclSource(entry.rec.src, r.src),
      code: formatDecl(entry.info.baseType, [{ ...entry.decl, init: rhs }]),
      lits: [...r.lits],
      cmt: mergedCmt,
      kind: entry.rec.kind ?? 'decl',
    });

    uninitLocals.delete(lhs);
    foldableByName.delete(lhs);
    pureAllowed.add(lhs);
    consumedExecEnd = i + 1;
  }

  // Phase B: Safely fold first top-level pure assignments in the remaining
  // straight-line prefix (before any control flow, label, or branch) when
  // folding strictly reduces total line count.
  const removedExecIndices = new Set();
  if (foldableByName.size > 0 && consumedExecEnd < execBody.length) {
    // Compute remaining uninitialized and constant-initialized bucket sizes
    const uninitBucketCount = new Map();
    const constInitBucketCount = new Map();
    const maxConstPerLine = Math.min(4, maxVarsPerLine);

    for (let idx = 0; idx < topDecls.length; idx++) {
      const r = topDecls[idx];
      if (r.blank) continue;
      const info = parseLocalDecl(r);
      if (!info) continue;
      const removedHere = foldedNamesByIdx.get(idx);
      if (isSimpleGroupableDecl(info)) {
        const remaining = removedHere
          ? info.declarators.filter((d) => !removedHere.has(d.name)).length
          : info.declarators.length;
        if (remaining > 0) {
          const uKey = uninitBucketKey(info, r.cmt);
          uninitBucketCount.set(uKey, (uninitBucketCount.get(uKey) || 0) + remaining);
        }
      } else if (isSimpleConstInitDecl(r, info)) {
        const cKey = constInitBucketKey(info.baseType, info.declarators[0].stars, r.cmt);
        constInitBucketCount.set(cKey, (constInitBucketCount.get(cKey) || 0) + info.declarators.length);
      }
    }
    for (const fd of foldedDecls) {
      const finfo = parseLocalDecl(fd);
      if (finfo && isSimpleConstInitDecl(fd, finfo)) {
        const cKey = constInitBucketKey(finfo.baseType, finfo.declarators[0].stars, fd.cmt);
        constInitBucketCount.set(cKey, (constInitBucketCount.get(cKey) || 0) + finfo.declarators.length);
      }
    }

    const usedInPrefix = new Set();
    const modifiedInPrefix = new Set();
    const pendingByBucket = new Map();
    const pendingSeen = new Set();

    for (let i = consumedExecEnd; i < execBody.length; i++) {
      const r = execBody[i];
      if (r.blank) continue;
      if (r.indent !== bodyIndent) break;

      const c = r.code.trim();
      if (!c || c.includes('{') || c.includes('}')) break;
      if (CONTROL_FLOW_START_RE.test(c) || (c.endsWith(':') && LABEL_RE.test(c))) break;

      const am = SIMPLE_ASSIGN_RE.exec(c);
      let handledAsCandidate = false;
      if (am) {
        const lhs = am[1];
        const rhs = am[2].trim();
        const entry = foldableByName.get(lhs);
        if (
          entry &&
          !pendingSeen.has(lhs) &&
          !usedInPrefix.has(lhs) &&
          rhs &&
          !BAD_FOLD_RHS_RE.test(rhs) &&
          splitTop(rhs, ',').length === 1 &&
          !hasCallText(rhs) &&
          !FN_PTR_CALL_INIT_RE.test(rhs)
        ) {
          let dependsOnUninit = false;
          WORD_RE.lastIndex = 0;
          let wm;
          while ((wm = WORD_RE.exec(rhs)) !== null) {
            if (wm[0].charCodeAt(0) >= 65 && uninitLocals.has(wm[0])) {
              dependsOnUninit = true;
              break;
            }
          }

          const isConstRhs = isPureLiteralInit(rhs) && r.lits.length === 0;
          const isPureInvariant = !dependsOnUninit && (
            isConstRhs ||
            (r.lits.length === 0 && isPureConstOrParamExpr(rhs, pureAllowed, new Set([...addrTaken, ...modifiedInPrefix])))
          );

          if (isPureInvariant) {
            const mergedCmt = resolveFoldedComment(entry, r);
            if (mergedCmt !== null) {
              const uKey = uninitBucketKey(entry.info, entry.rec.cmt);
              const bKey = constInitBucketKey(entry.info.baseType, entry.decl.stars, mergedCmt);
              const cand = {
                execIdx: i,
                rec: r,
                lhs,
                rhs,
                entry,
                mergedCmt,
                uKey,
                bKey,
                isConstRhs,
              };
              let list = pendingByBucket.get(bKey);
              if (!list) {
                list = [];
                pendingByBucket.set(bKey, list);
              }
              list.push(cand);
              pendingSeen.add(lhs);
              handledAsCandidate = true;
            }
          }
        }
      }

      if (!handledAsCandidate) {
        // Record all identifiers referenced in this intervening statement
        WORD_RE.lastIndex = 0;
        let wm;
        while ((wm = WORD_RE.exec(c)) !== null) {
          if (wm[0].charCodeAt(0) >= 65) usedInPrefix.add(wm[0]);
        }
        // Record any modified identifier (LHS of assignment or ++/--)
        const lm = LHS_ASSIGN_RE.exec(c);
        if (lm) modifiedInPrefix.add(lm[1]);
        if (MUTATING_OP_RE.test(c)) {
          MUT_IDENT_RE.lastIndex = 0;
          let mm;
          while ((mm = MUT_IDENT_RE.exec(c)) !== null) {
            modifiedInPrefix.add(mm[1] || mm[2]);
          }
        }
      }
    }

    // Commit each candidate bucket whose net line delta is strictly negative,
    // preserving exact original execution order across all committed folds.
    const committed = [];
    for (const [bKey, list] of pendingByBucket) {
      // Count uninit line savings across the uninit buckets touched by `list`
      const uRemovals = new Map();
      for (let j = 0; j < list.length; j++) {
        const ukKey = list[j].uKey;
        uRemovals.set(ukKey, (uRemovals.get(ukKey) || 0) + 1);
      }
      let deltaUninit = 0;
      for (const [ukKey, rem] of uRemovals) {
        const before = uninitBucketCount.get(ukKey) || rem;
        const after = Math.max(0, before - rem);
        const linesBefore = before > 0 ? Math.ceil(before / maxVarsPerLine) : 0;
        const linesAfter = after > 0 ? Math.ceil(after / maxVarsPerLine) : 0;
        deltaUninit += (linesAfter - linesBefore);
      }

      // Estimate new init lines required (accounting for existing const-init bucket capacity and 80-char wrap)
      const existingConst = constInitBucketCount.get(bKey) || 0;
      const allConst = list.every((x) => x.isConstRhs);
      let deltaInit = 0;
      if (allConst && existingConst > 0) {
        const beforeLines = Math.ceil(existingConst / maxConstPerLine);
        const afterLines = Math.ceil((existingConst + list.length) / maxConstPerLine);
        deltaInit = afterLines - beforeLines;
      } else {
        // Pack candidates into <= maxConstPerLine / <= DECL_MAX_LINE_LEN lines
        const basePrefixLen = list[0].entry.info.baseType.length + 2;
        let lineCount = 0;
        let curCount = 0;
        let curLen = 0;
        for (let j = 0; j < list.length; j++) {
          const item = list[j];
          const itemLen = item.entry.decl.stars.length + item.lhs.length + 3 + item.rhs.length;
          if (curCount === 0 || curCount >= maxConstPerLine || curLen + 2 + itemLen > DECL_MAX_LINE_LEN) {
            lineCount++;
            curCount = 1;
            curLen = basePrefixLen + itemLen;
          } else {
            curCount++;
            curLen += 2 + itemLen;
          }
        }
        deltaInit = lineCount;
      }

      // Account for post-sort merging: if a single folded auto-commented short/const
      // init can share the remaining uninit line of the exact same (baseType, stars)
      // within maxVarsPerLine and DECL_MAX_LINE_LEN, it does not add a new decl line.
      let mergeCredit = 0;
      if (deltaInit === 1 && deltaUninit === 0 && list.length === 1) {
        const only = list[0];
        const ukBefore = uninitBucketCount.get(only.uKey) || 0;
        const ukAfter = Math.max(0, ukBefore - 1);
        const remOnLastLine = ukAfter > 0 ? ((ukAfter - 1) % maxVarsPerLine) + 1 : 0;
        if (
          remOnLastLine > 0 &&
          remOnLastLine + 1 <= maxVarsPerLine &&
          isAutoLocComment(only.mergedCmt) &&
          only.rhs.length <= 36 &&
          !BAD_SHORT_INIT_RE.test(only.rhs)
        ) {
          // Conservative length estimate: baseType + space + remaining vars (avg 6 chars) + this decl
          const estLen = only.entry.info.baseType.length + 2 +
            remOnLastLine * (only.entry.decl.stars.length + 6) +
            only.entry.decl.stars.length + only.lhs.length + 3 + only.rhs.length;
          if (estLen <= DECL_MAX_LINE_LEN) {
            mergeCredit = -1;
          }
        } else if (
          existingConst > 0 &&
          existingConst < maxVarsPerLine &&
          isAutoLocComment(only.mergedCmt) &&
          only.rhs.length <= 36 &&
          !BAD_SHORT_INIT_RE.test(only.rhs)
        ) {
          mergeCredit = -1;
        }
      }

      const netDelta = -list.length + deltaUninit + deltaInit + mergeCredit;
      if (netDelta < 0) {
        for (let j = 0; j < list.length; j++) committed.push(list[j]);
      }
    }

    committed.sort((a, b) => a.execIdx - b.execIdx);
    for (let j = 0; j < committed.length; j++) {
      const { execIdx, rec: r, lhs, rhs, entry, mergedCmt } = committed[j];
      let nameSet = foldedNamesByIdx.get(entry.idx);
      if (!nameSet) {
        nameSet = new Set();
        foldedNamesByIdx.set(entry.idx, nameSet);
      }
      nameSet.add(lhs);
      foldedDecls.push({
        ...entry.rec,
        src: foldedDeclSource(entry.rec.src, r.src),
        code: formatDecl(entry.info.baseType, [{ ...entry.decl, init: rhs }]),
        lits: [...r.lits],
        cmt: mergedCmt,
        kind: entry.rec.kind ?? 'decl',
      });
      uninitLocals.delete(lhs);
      foldableByName.delete(lhs);
      pureAllowed.add(lhs);
      removedExecIndices.add(execIdx);
    }
  }

  if (!foldedDecls.length) return { topDecls, execBody };

  // Place folded declarations after remaining topDecls in exact assignment order
  // so every pre-existing initializer and every folded initializer executes in
  // the exact same order and scope as the original code.
  const newTopDecls = [];
  for (let idx = 0; idx < topDecls.length; idx++) {
    const removedNames = foldedNamesByIdx.get(idx);
    if (!removedNames) {
      newTopDecls.push(topDecls[idx]);
      continue;
    }
    const info = parseLocalDecl(topDecls[idx]);
    const kept = info ? info.declarators.filter((d) => !removedNames.has(d.name)) : [];
    if (kept.length > 0) {
      newTopDecls.push({ ...topDecls[idx], code: formatDecl(info.baseType, kept) });
    }
  }
  newTopDecls.push(...foldedDecls);
  const newExecBody = [];
  for (let i = consumedExecEnd; i < execBody.length; i++) {
    if (!removedExecIndices.has(i)) newExecBody.push(execBody[i]);
  }
  return { topDecls: newTopDecls, execBody: newExecBody };
}

function groupDeclarations(topDecls, maxVarsPerLine, options = {}) {
  if (topDecls.length < 2) return topDecls;
  const doGroupInit = Boolean(options?.groupInitDecls);

  // Assign each groupable uninitialized declaration to a bucket keyed by
  // (baseType, stars, commentClass) anchored at the FIRST appearance of that
  // bucket so no declaration ever moves later.
  // Simple register comments (`// w8`, `// x10`) group with each other and
  // uncommented decls; stack-slot comments (`// [sp+0x10]`) group within their
  // own stack class; semantic comments stay in exact-match buckets.
  const buckets = new Map();
  const slots = [];

  for (let i = 0; i < topDecls.length; i++) {
    const r = topDecls[i];
    const info = parseLocalDecl(r);
    const isUninit = isSimpleGroupableDecl(info);
    const isConstInit = !isUninit && isSimpleConstInitDecl(r, info);
    if (!isUninit && !isConstInit) {
      slots.push({ type: 'single', rec: r, info });
      continue;
    }
    const stars = info.declarators[0].stars;
    const cmtNorm = r.cmt.trim();
    const cmtClass = isConstInit
      ? (isAutoLocComment(cmtNorm) ? '__auto__' : cmtNorm)
      : ((!cmtNorm || isRegComment(cmtNorm))
        ? '__reg__'
        : (isStackComment(cmtNorm) ? '__stack__' : cmtNorm));
    const kindTag = isConstInit ? 'const' : 'uninit';
    const key = `${kindTag}\0${info.baseType}\0${stars}\0${cmtClass}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        baseType: info.baseType,
        stars,
        cmtClass,
        isConstInit,
        templateRec: r,
        entries: [],
      };
      buckets.set(key, bucket);
      slots.push({ type: 'bucket', bucket });
    }
    for (const d of info.declarators) {
      bucket.entries.push({ decl: d, cmt: cmtNorm });
    }
  }

  const out = [];
  const emitBucketChunk = (baseType, cmtClass, templateRec, chunk) => {
    const decls = chunk.map((e) => e.decl);
    const cmt = (cmtClass === '__reg__' || cmtClass === '__stack__' || cmtClass === '__auto__')
      ? mergeAutoComments(chunk.map((e) => e.cmt))
      : cmtClass;
    out.push({
      ...templateRec,
      code: formatDecl(baseType, decls),
      cmt,
      kind: templateRec.kind ?? 'decl',
    });
  };
  for (const slot of slots) {
    if (slot.type === 'single') {
      out.push(slot.rec);
      continue;
    }
    const { baseType, cmtClass, isConstInit, templateRec, entries } = slot.bucket;
    const allowFullConstScalar = doGroupInit && isConstInit && !slot.bucket.stars && isSimpleScalarBaseType(baseType);
    const maxPerLine = (isConstInit && !allowFullConstScalar) ? Math.min(4, maxVarsPerLine) : maxVarsPerLine;
    let chunk = [];
    let chunkLen = 0;
    const basePrefixLen = baseType.length + 2; // `${baseType} ` + `;`
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const d = entry.decl;
      const itemLen = d.stars.length + d.name.length + d.arraySuffix.length + (d.init !== null ? 3 + d.init.length : 0);
      if (chunk.length > 0) {
        const nextLen = chunkLen + 2 + itemLen; // `, ` + item
        if (chunk.length >= maxPerLine || nextLen > DECL_MAX_LINE_LEN) {
          emitBucketChunk(baseType, cmtClass, templateRec, chunk);
          chunk = [];
          chunkLen = 0;
        }
      }
      chunk.push(entry);
      chunkLen = chunk.length === 1 ? basePrefixLen + itemLen : chunkLen + 2 + itemLen;
    }
    if (chunk.length > 0) {
      emitBucketChunk(baseType, cmtClass, templateRec, chunk);
    }
  }

  if (!doGroupInit || out.length < 2) return out;

  // Merge strictly adjacent short non-dependent initialized scalar/pointer
  // declarations of the exact same (baseType, stars) without changing order.
  const maxInitPerLine = Math.min(4, maxVarsPerLine);
  const merged = [];
  let idx = 0;
  while (idx < out.length) {
    const r = out[idx];
    const info = parseLocalDecl(r);
    if (!isSimpleShortInitDecl(r, info) || isSimpleConstInitDecl(r, info)) {
      merged.push(r);
      idx++;
      continue;
    }
    const stars = info.declarators[0].stars;
    const runDecls = [...info.declarators];
    const runNames = new Set(runDecls.map((d) => d.name));
    const runCmts = [r.cmt.trim()];
    let curCode = formatDecl(info.baseType, runDecls);
    let j = idx + 1;
    while (j < out.length && runDecls.length < maxInitPerLine) {
      const nr = out[j];
      const ninfo = parseLocalDecl(nr);
      if (!isSimpleShortInitDecl(nr, ninfo) || isSimpleConstInitDecl(nr, ninfo)) break;
      if (ninfo.baseType !== info.baseType || ninfo.declarators[0].stars !== stars) break;
      if (runDecls.length + ninfo.declarators.length > maxInitPerLine) break;
      // Never merge dependent initializers onto the same line
      let hasDep = false;
      for (const nd of ninfo.declarators) {
        if (nd.init) {
          for (const prevName of runNames) {
            if (codeContainsIdent(nd.init, prevName)) {
              hasDep = true;
              break;
            }
          }
        }
        if (hasDep) break;
      }
      if (hasDep) break;
      const candDecls = [...runDecls, ...ninfo.declarators];
      const candCode = formatDecl(info.baseType, candDecls);
      if (candCode.length > DECL_MAX_LINE_LEN) break;
      runDecls.push(...ninfo.declarators);
      for (const nd of ninfo.declarators) runNames.add(nd.name);
      runCmts.push(nr.cmt.trim());
      curCode = candCode;
      j++;
    }
    if (j === idx + 1) {
      merged.push(r);
    } else {
      merged.push({
        ...r,
        code: curCode,
        cmt: mergeAutoComments(runCmts),
        kind: r.kind ?? 'decl',
      });
    }
    idx = j;
  }
  return merged;
}

function collectDeclForbiddenParams(decls) {
  const forbidden = new Set();
  for (let i = 0; i < decls.length; i++) {
    const c = decls[i].code;
    if (c.indexOf('&') !== -1) {
      ADDR_OF_RE.lastIndex = 0;
      let m;
      while ((m = ADDR_OF_RE.exec(c)) !== null) forbidden.add(m[1]);
    }
    if (MUTATING_OP_RE.test(c)) {
      MUT_IDENT_RE.lastIndex = 0;
      let m;
      while ((m = MUT_IDENT_RE.exec(c)) !== null) forbidden.add(m[1] || m[2]);
    }
  }
  return forbidden;
}

function isSimpleMergeableDecl(rec, info) {
  if (!info || info.isProtected || info.isOpaque || !info.declarators.length) return false;
  if (rec.lits && rec.lits.length > 0) return false;
  if (!isAutoLocComment(rec.cmt)) return false;
  const firstStars = info.declarators[0].stars;
  for (let i = 0; i < info.declarators.length; i++) {
    const d = info.declarators[i];
    if (d.arraySuffix || d.stars !== firstStars) return false;
    if (d.init !== null) {
      if (d.init.length > 36) return false;
      if (BAD_SHORT_INIT_RE.test(d.init)) return false;
      if (MUTATING_OP_RE.test(d.init)) return false;
      if (hasCallText(d.init) || FN_PTR_CALL_INIT_RE.test(d.init)) return false;
    }
  }
  return true;
}

function isPureParamInitLine(rec, info, paramNames, forbiddenParams) {
  if (!info || info.isProtected || info.isOpaque || !info.hasInit || !info.declarators.length) return false;
  if (rec.lits && rec.lits.length > 0) return false;
  const firstStars = info.declarators[0].stars;
  for (let i = 0; i < info.declarators.length; i++) {
    const d = info.declarators[i];
    if (d.arraySuffix || d.stars !== firstStars || d.init === null) return false;
    if (!isPureConstOrParamExpr(d.init, paramNames, forbiddenParams)) return false;
  }
  return true;
}

function sortDeclBlock(decls, sigRec = null) {
  const parsed = decls.map((r) => ({ rec: r, info: parseLocalDecl(r) }));
  // Never reorder around protected/opaque/unparsed declarations
  if (parsed.some((p) => !p.info || p.info.isProtected || p.info.isOpaque)) {
    return decls;
  }

  const paramNames = sigRec ? extractParamNames(sigRec) : null;
  const forbiddenParams = paramNames && paramNames.size > 0 ? collectDeclForbiddenParams(decls) : null;
  const sortable = [];
  const inits = [];

  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    const isZeroArray = p.info.hasInit &&
      p.info.declarators.length > 0 &&
      p.info.declarators.every((d) => d.arraySuffix && (d.init === '{0}' || d.init === '{ 0 }'));
    const isConstScalar = isSimpleConstInitDecl(p.rec, p.info);
    const isPureParam = !isConstScalar && Boolean(paramNames && isPureParamInitLine(p.rec, p.info, paramNames, forbiddenParams));
    // Keep mixed lines containing uninit/const + pure-param declarators sortable for idempotency.
    const isMixedPureSortable = !isConstScalar && !isPureParam && p.info.hasInit && p.rec.lits.length === 0 &&
      p.info.declarators.length > 1 &&
      p.info.declarators.some((d) => !d.arraySuffix && (d.init === null || isPureLiteralInit(d.init))) &&
      p.info.declarators.every((d) => !d.arraySuffix && (
        d.init === null || isPureLiteralInit(d.init) ||
        (paramNames && isPureConstOrParamExpr(d.init, paramNames, forbiddenParams))
      ));
    if (!p.info.hasInit || isConstScalar || isPureParam || isZeroArray || isMixedPureSortable) {
      const cat = declCategory(p.info);
      const width = (cat === 1 || cat === 2) ? scalarWidthRank(p.info.baseType) : 0;
      sortable.push({
        rec: p.rec,
        cat,
        width,
        initRank: p.info.hasInit ? 1 : 0,
        origIdx: i,
      });
    } else {
      // Dependent / non-zero initializers keep exact original evaluation order
      inits.push(p.rec);
    }
  }

  sortable.sort((a, b) => (
    (a.cat - b.cat) ||
    (b.width - a.width) ||
    (a.initRank - b.initRank) ||
    (a.origIdx - b.origIdx)
  ));
  return [...sortable.map((u) => u.rec), ...inits];
}

function mergeCompatibleDecls(decls, maxVarsPerLine, sigRec = null) {
  if (decls.length < 2) return decls;
  const maxInitPerLine = Math.min(4, maxVarsPerLine);
  const paramNames = sigRec ? extractParamNames(sigRec) : new Set();
  const forbiddenParams = paramNames.size > 0 ? collectDeclForbiddenParams(decls) : new Set();

  // Phase 1: Fold pure-param short-initialized scalar/pointer decls onto an
  // existing earlier same-(baseType, stars) simple decl line when it fits cleanly.
  const items = decls.map((rec) => {
    const info = parseLocalDecl(rec);
    return {
      rec,
      info,
      decls: info && !info.isOpaque ? info.declarators.slice() : null,
      cmts: [rec.cmt.trim()],
      modified: false,
      removed: false,
    };
  });

  const countInits = (arr) => {
    let n = 0;
    for (let i = 0; i < arr.length; i++) if (arr[i].init !== null) n++;
    return n;
  };

  const isPureConstOrParamLine = (it) => (
    isSimpleConstInitDecl(it.rec, it.info) ||
    isPureParamInitLine(it.rec, it.info, paramNames, forbiddenParams)
  );

  // Phase 1A: Fold const-init or pure-param-init lines upward onto an earlier
  // same-(baseType, stars) simple decl line when safe and within line limits.
  for (let i = 1; i < items.length; i++) {
    const cur = items[i];
    if (cur.removed || !cur.info || !isSimpleMergeableDecl(cur.rec, cur.info)) continue;
    if (!cur.info.hasInit || !isPureConstOrParamLine(cur)) continue;

    const baseType = cur.info.baseType;
    const stars = cur.decls[0].stars;
    const curInits = countInits(cur.decls);

    for (let t = i - 1; t >= 0; t--) {
      const cand = items[t];
      if (cand.removed || !cand.info || !isSimpleMergeableDecl(cand.rec, cand.info)) continue;
      if (cand.info.baseType !== baseType || cand.decls[0].stars !== stars) continue;
      const totVars = cand.decls.length + cur.decls.length;
      const totInits = countInits(cand.decls) + curInits;
      const bothPureConst = isSimpleConstInitDecl(cand.rec, cand.info) && isSimpleConstInitDecl(cur.rec, cur.info);
      const simpleScalarConst = bothPureConst && !stars && isSimpleScalarBaseType(baseType);
      const initCap = (bothPureConst && !simpleScalarConst) ? maxInitPerLine : maxVarsPerLine;
      if (totVars > maxVarsPerLine || totInits > initCap) continue;
      const candDecls = [...cand.decls, ...cur.decls];
      const candCode = formatDecl(baseType, candDecls);
      if (candCode.length > DECL_MAX_LINE_LEN) continue;

      // Verify no intervening decl in [t+1..i-1] references any name declared in cur
      let blocked = false;
      for (let k = t + 1; k < i && !blocked; k++) {
        if (items[k].removed) continue;
        const kc = items[k].modified ? formatDecl(items[k].info.baseType, items[k].decls) : items[k].rec.code;
        for (let d = 0; d < cur.decls.length; d++) {
          if (codeContainsIdent(kc, cur.decls[d].name)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) break;

      cand.decls = candDecls;
      cand.cmts.push(...cur.cmts);
      cand.modified = true;
      cur.removed = true;
      break;
    }
  }

  // Phase 1B: Fold an earlier uninit or const-init line downward onto a later
  // same-(baseType, stars) short-init line when nothing in [t+1..i] references
  // any variable from the earlier line (e.g. `int v1 = 0; ... int v2 = v3;`
  // -> `... int v1 = 0, v2 = v3;`).
  for (let i = 1; i < items.length; i++) {
    const cur = items[i];
    if (cur.removed || !cur.info || !isSimpleMergeableDecl(cur.rec, cur.info)) continue;
    let curInits = countInits(cur.decls);
    if (curInits === 0) continue;

    const baseType = cur.info.baseType;
    const stars = cur.decls[0].stars;

    for (let t = i - 1; t >= 0; t--) {
      const cand = items[t];
      if (cand.removed || !cand.info || !isSimpleMergeableDecl(cand.rec, cand.info)) continue;
      if (cand.info.baseType !== baseType || cand.decls[0].stars !== stars) continue;
      // Only move purely uninit or pure const-init downward
      const candInits = countInits(cand.decls);
      const candSimpleScalar = !stars && isSimpleScalarBaseType(cand.info.baseType);
      if (candInits > 0 && !cand.decls.every((d) => d.init === null || isPureLiteralInit(d.init) || (candSimpleScalar && isSimpleScalarConstInit(d.init)))) continue;
      const totVars = cand.decls.length + cur.decls.length;
      const totInits = candInits + curInits;
      if (totVars > maxVarsPerLine || totInits > maxInitPerLine) continue;
      const candDecls = [...cand.decls, ...cur.decls];
      const candCode = formatDecl(baseType, candDecls);
      if (candCode.length > DECL_MAX_LINE_LEN) continue;

      // Verify nothing in [t+1..i] (including cur itself) references any name in cand
      let blocked = false;
      for (let k = t + 1; k <= i && !blocked; k++) {
        if (items[k].removed) continue;
        const kc = items[k].modified ? formatDecl(items[k].info.baseType, items[k].decls) : items[k].rec.code;
        for (let d = 0; d < cand.decls.length; d++) {
          if (codeContainsIdent(kc, cand.decls[d].name)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) continue;

      cur.decls = candDecls;
      cur.cmts = [...cand.cmts, ...cur.cmts];
      cur.modified = true;
      cand.removed = true;
      curInits += candInits;
      if (cur.decls.length >= maxVarsPerLine || curInits >= maxInitPerLine) break;
    }
  }

  const afterFold = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.removed) continue;
    if (it.modified) {
      afterFold.push({
        ...it.rec,
        code: formatDecl(it.info.baseType, it.decls),
        cmt: mergeAutoComments(it.cmts),
        kind: it.rec.kind ?? 'decl',
      });
    } else {
      afterFold.push(it.rec);
    }
  }

  if (afterFold.length < 2) return afterFold;

  // Phase 2: Merge strictly adjacent same-(baseType, stars) decls when at least
  // one side has an initializer (keeping uninit reg vs stack separation intact).
  const out = [];
  let idx = 0;
  while (idx < afterFold.length) {
    const r = afterFold[idx];
    const info = parseLocalDecl(r);
    if (!isSimpleMergeableDecl(r, info)) {
      out.push(r);
      idx++;
      continue;
    }
    const baseType = info.baseType;
    const stars = info.declarators[0].stars;
    const runDecls = info.declarators.slice();
    let runInits = countInits(runDecls);
    const runNames = new Set(runDecls.map((d) => d.name));
    const runCmts = [r.cmt.trim()];
    let curCode = formatDecl(baseType, runDecls);
    let j = idx + 1;

    while (j < afterFold.length && runDecls.length < maxVarsPerLine) {
      const nr = afterFold[j];
      const ninfo = parseLocalDecl(nr);
      if (!isSimpleMergeableDecl(nr, ninfo)) break;
      if (ninfo.baseType !== baseType || ninfo.declarators[0].stars !== stars) break;
      const nInits = countInits(ninfo.declarators);
      // Never merge two purely uninitialized lines here (preserves reg vs stack comment grouping)
      if (runInits === 0 && nInits === 0) break;
      if (runDecls.length + ninfo.declarators.length > maxVarsPerLine) break;
      const allConstRun = runDecls.every((d) => d.init !== null && isPureLiteralInit(d.init)) &&
        ninfo.declarators.every((d) => d.init !== null && isPureLiteralInit(d.init));
      if (runInits + nInits > (allConstRun ? maxInitPerLine : maxVarsPerLine)) break;

      let hasDep = false;
      for (const nd of ninfo.declarators) {
        if (nd.init) {
          for (const prevName of runNames) {
            if (codeContainsIdent(nd.init, prevName)) {
              hasDep = true;
              break;
            }
          }
        }
        if (hasDep) break;
      }
      if (hasDep) break;

      const candDecls = [...runDecls, ...ninfo.declarators];
      const candCode = formatDecl(baseType, candDecls);
      if (candCode.length > DECL_MAX_LINE_LEN) break;

      runDecls.push(...ninfo.declarators);
      runInits += nInits;
      for (const nd of ninfo.declarators) runNames.add(nd.name);
      runCmts.push(nr.cmt.trim());
      curCode = candCode;
      j++;
    }

    if (j === idx + 1) {
      out.push(r);
    } else {
      out.push({
        ...r,
        code: curCode,
        cmt: mergeAutoComments(runCmts),
        kind: r.kind ?? 'decl',
      });
    }
    idx = j;
  }
  return out;
}

function alignDeclComments(decls, options = {}) {
  if (options?.alignComments === false) return;
  const commented = decls.filter((r) => !r.blank && r.code.trim() && r.cmt.trim());
  if (commented.length < 2) return;

  let maxCodeLen = 0;
  for (const r of commented) {
    const len = unmask(r.code, r.lits).length;
    if (len > maxCodeLen) maxCodeLen = len;
  }

  const targetCol = maxCodeLen + 2;
  for (const r of commented) {
    const codeLen = unmask(r.code, r.lits).length;
    const gap = Math.max(2, targetCol - codeLen);
    // recToLine adds 1 space between code and cmt, so pad cmt with (gap - 1) leading spaces
    r.cmt = `${' '.repeat(gap - 1)}${r.cmt.trim()}`;
  }
}

const CTRL_HEADER_RE = /^(?:if\s*\(.*\)|else\s+if\s*\(.*\)|else|while\s*\(.*\)|for\s*\(.*\))$/;
const NESTED_OR_UNSAFE_STMT_RE = /^(?:if|else|while|for|do|switch|case|default)\b|^[A-Za-z_][A-Za-z0-9_]*\s*:/;
const IF_HDR_RE = /^if\s*\(.*\)$/;
const ELSE_IF_HDR_RE = /^else\s+if\s*\(.*\)$/;
const LOOP_HDR_RE = /^(?:while|for)\s*\(.*\)$/;
const SWITCH_HDR_RE = /^switch\s*\(.*\)$/;
const DO_WHILE_TAIL_RE = /^while\s*\(.*\)\s*;$/;

function isSimpleSingleStmt(r) {
  if (!r || r.blank || r.removed) return false;
  const c = r.code.trim();
  if (!c || c === '{' || c === '}' || c === ';') return false;
  if (c.includes('{') || c.includes('}')) return false;
  if (NESTED_OR_UNSAFE_STMT_RE.test(c)) return false;
  if (r.kind === 'decl' || parseLocalDecl(r) || looksLikeDeclarationStmt(c)) return false;
  return c.endsWith(';') && c.indexOf(';') === c.length - 1;
}

function findMatchingBrace(recs, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < recs.length; i++) {
    const r = recs[i];
    if (r.blank) continue;
    depth += countBraces(r.code);
    if (depth === 0) return i;
    if (depth < 0) return -1;
  }
  return -1;
}

/**
 * Parses a single complete C statement starting at `pos` in a non-blank record
 * list `stmts` at `indent`. Returns `{ endPos, endsWithOpenIf, kind }` or `null`.
 */
function consumeOneStmt(stmts, pos, indent) {
  if (pos >= stmts.length) return null;
  const r = stmts[pos];
  if (r.indent !== indent) return null;
  const c = r.code.trim();
  if (!c || c === '{' || c === '}') return null;
  if (LABEL_RE.test(c) || CASE_OR_DEFAULT_RE.test(c)) return null;
  if (r.kind === 'decl' || parseLocalDecl(r) || looksLikeDeclarationStmt(c)) return null;

  // Simple statement
  if (isSimpleSingleStmt(r)) {
    return { endPos: pos + 1, endsWithOpenIf: false, kind: 'simple' };
  }

  // Helper to consume a control body (Allman `{ ... }`, K&R `{` on header, or braceless single stmt)
  const consumeBody = (hdrIdx, isKR) => {
    if (isKR) {
      const closeIdx = findMatchingBrace(stmts, hdrIdx);
      if (closeIdx <= hdrIdx || stmts[closeIdx].indent !== indent) return null;
      return { endPos: closeIdx + 1, endsWithOpenIf: false };
    }
    if (hdrIdx + 1 < stmts.length && stmts[hdrIdx + 1].code.trim() === '{' && stmts[hdrIdx + 1].indent === indent) {
      const closeIdx = findMatchingBrace(stmts, hdrIdx + 1);
      if (closeIdx <= hdrIdx + 1 || stmts[closeIdx].indent !== indent) return null;
      return { endPos: closeIdx + 1, endsWithOpenIf: false };
    }
    const sub = consumeOneStmt(stmts, hdrIdx + 1, indent + 1);
    if (!sub) return null;
    return { endPos: sub.endPos, endsWithOpenIf: sub.endsWithOpenIf };
  };

  // `do { ... } while (...);`
  if (c === 'do' || DO_KR_RE.test(c)) {
    const isKR = c.endsWith('{');
    const openPos = isKR ? pos : pos + 1;
    if (openPos >= stmts.length) return null;
    if (!isKR && (stmts[openPos].code.trim() !== '{' || stmts[openPos].indent !== indent)) return null;
    const closeIdx = findMatchingBrace(stmts, openPos);
    if (closeIdx <= openPos || stmts[closeIdx].indent !== indent) return null;
    const closeCode = stmts[closeIdx].code.trim();
    if (DO_CLOSE_WHILE_RE.test(closeCode)) {
      return { endPos: closeIdx + 1, endsWithOpenIf: false, kind: 'do' };
    }
    if (closeCode === '}' && closeIdx + 1 < stmts.length && stmts[closeIdx + 1].indent === indent && DO_WHILE_TAIL_RE.test(stmts[closeIdx + 1].code.trim())) {
      return { endPos: closeIdx + 2, endsWithOpenIf: false, kind: 'do' };
    }
    return null;
  }

  // `switch (...) { ... }`
  const isKR = c.endsWith('{');
  const hdr = isKR ? c.slice(0, -1).trim() : c;
  if (SWITCH_HDR_RE.test(hdr)) {
    const openPos = isKR ? pos : pos + 1;
    if (openPos >= stmts.length) return null;
    if (!isKR && (stmts[openPos].code.trim() !== '{' || stmts[openPos].indent !== indent)) return null;
    const closeIdx = findMatchingBrace(stmts, openPos);
    if (closeIdx <= openPos || stmts[closeIdx].indent !== indent) return null;
    return { endPos: closeIdx + 1, endsWithOpenIf: false, kind: 'switch' };
  }

  // `while (...)` or `for (...)`
  if (LOOP_HDR_RE.test(hdr)) {
    const b = consumeBody(pos, isKR);
    if (!b) return null;
    return { endPos: b.endPos, endsWithOpenIf: b.endsWithOpenIf, kind: 'loop' };
  }

  // `if (...)` with optional `else if (...)` / `else` chain
  if (IF_HDR_RE.test(hdr)) {
    const first = consumeBody(pos, isKR);
    if (!first) return null;
    let curEnd = first.endPos;
    let openIf = true;

    while (curEnd < stmts.length && stmts[curEnd].indent === indent) {
      const nc = stmts[curEnd].code.trim();
      const nKR = nc.endsWith('{');
      const nHdr = nKR ? nc.slice(0, -1).trim() : nc;
      if (ELSE_IF_HDR_RE.test(nHdr)) {
        const b = consumeBody(curEnd, nKR);
        if (!b) return null;
        curEnd = b.endPos;
        openIf = true;
      } else if (nHdr === 'else') {
        const b = consumeBody(curEnd, nKR);
        if (!b) return null;
        curEnd = b.endPos;
        openIf = b.endsWithOpenIf;
        break;
      } else {
        break;
      }
    }
    return { endPos: curEnd, endsWithOpenIf: openIf, kind: 'if' };
  }

  return null;
}

function removeEmptyElseBlocks(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r || r.blank) { out.push(r); continue; }
    const c = r.code.trim();
    if (!r.cmt.trim() && (c === 'else' || ELSE_KR_RE.test(c))) {
      const isKR = c.endsWith('{');
      let openIdx = isKR ? i : -1;
      if (!isKR) {
        for (let k = i + 1; k < body.length; k++) {
          if (body[k].blank) continue;
          if (body[k].code.trim() === '{' && body[k].indent === r.indent && !body[k].cmt.trim()) {
            openIdx = k;
          }
          break;
        }
      }
      if (openIdx >= 0) {
        let closeIdx = -1;
        for (let k = openIdx + 1; k < body.length; k++) {
          if (body[k].blank) continue;
          if (body[k].code.trim() === '}' && body[k].indent === r.indent && !body[k].cmt.trim()) {
            closeIdx = k;
          }
          break;
        }
        if (closeIdx > openIdx) {
          // Ensure no following `else` at <= r.indent (dangling-else safety)
          let nextNonBlank = null;
          for (let n = closeIdx + 1; n < body.length; n++) {
            if (!body[n].blank) { nextNonBlank = body[n]; break; }
          }
          const followedByElse = Boolean(
            nextNonBlank &&
            nextNonBlank.indent <= r.indent &&
            ELSE_LEAD_RE.test(nextNonBlank.code.trim()),
          );
          if (!followedByElse) {
            i = closeIdx;
            continue;
          }
        }
      }
    }
    out.push(r);
  }
  return out;
}

function elideSingleStmtBraces(body) {
  let cur = body;
  for (let pass = 0; pass < 12; pass++) {
    const out = [];
    let changed = false;
    for (let i = 0; i < cur.length; i++) {
      const r = cur[i];
      if (!r || r.blank) { out.push(r); continue; }
      const c = r.code.trim();

      let hdr = null;
      let openIdx = -1;
      let isKR = false;

      if (i + 2 < cur.length && !cur[i + 1].blank && cur[i + 1].code.trim() === '{' && cur[i + 1].indent === r.indent && !cur[i + 1].cmt.trim() && CTRL_HEADER_RE.test(c)) {
        hdr = c;
        openIdx = i + 1;
      } else if (c.endsWith('{') && i + 1 < cur.length) {
        const candidate = c.slice(0, -1).trim();
        if (CTRL_HEADER_RE.test(candidate)) {
          hdr = candidate;
          openIdx = i;
          isKR = true;
        }
      }

      if (hdr !== null) {
        const closeIdx = findMatchingBrace(cur, openIdx);
        if (
          closeIdx > openIdx &&
          cur[closeIdx].code.trim() === '}' &&
          cur[closeIdx].indent === r.indent &&
          !cur[closeIdx].cmt.trim()
        ) {
          const innerNonBlank = [];
          for (let k = openIdx + 1; k < closeIdx; k++) {
            if (!cur[k].blank) innerNonBlank.push(cur[k]);
          }
          if (innerNonBlank.length === 0 && hdr !== 'else') {
            out.push({ ...r, code: `${hdr};` });
            i = closeIdx;
            changed = true;
            continue;
          }
          if (innerNonBlank.length > 0) {
            const parsed = consumeOneStmt(innerNonBlank, 0, r.indent + 1);
            if (parsed && parsed.endPos === innerNonBlank.length) {
              // Check next non-blank record after `}` for dangling-`else` hazards.
              // A closed `if (...) S1; else S2;` (endsWithOpenIf === false) has
              // no unmatched `if` and cannot hijack a following `else`.
              let nextNonBlank = null;
              for (let n = closeIdx + 1; n < cur.length; n++) {
                if (!cur[n].blank) { nextNonBlank = cur[n]; break; }
              }
              const followedByElse = Boolean(
                nextNonBlank &&
                nextNonBlank.indent <= r.indent &&
                ELSE_LEAD_RE.test(nextNonBlank.code.trim()),
              );

              const safe = !followedByElse || !parsed.endsWithOpenIf;
              if (safe) {
                out.push(isKR ? { ...r, code: hdr } : r);
                for (let k = openIdx + 1; k < closeIdx; k++) {
                  out.push(cur[k]);
                }
                i = closeIdx;
                changed = true;
                continue;
              }
            }
          }
        }
      }

      out.push(r);
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function foldElseIfChains(body) {
  let cur = body;
  for (let pass = 0; pass < 12; pass++) {
    // Build index map of non-blank records for O(N) statement parsing
    const nonBlank = [];
    const origIdx = [];
    for (let i = 0; i < cur.length; i++) {
      if (!cur[i].blank) {
        nonBlank.push(cur[i]);
        origIdx.push(i);
      }
    }

    const out = [];
    let changed = false;
    let nbPos = 0;

    for (let i = 0; i < cur.length; i++) {
      const r = cur[i];
      if (r.blank) {
        out.push(r);
        continue;
      }
      const myNb = nbPos++;
      if (
        r.code.trim() === 'else' &&
        !r.cmt.trim() &&
        myNb + 1 < nonBlank.length &&
        nonBlank[myNb + 1].indent === r.indent + 1 &&
        IF_HDR_RE.test(nonBlank[myNb + 1].code.trim().replace(/\{$/, '').trim())
      ) {
        const parsed = consumeOneStmt(nonBlank, myNb + 1, r.indent + 1);
        if (parsed && parsed.kind === 'if') {
          const ifStartOrig = origIdx[myNb + 1];
          const ifEndOrig = origIdx[parsed.endPos - 1];
          const ifRec = cur[ifStartOrig];
          out.push({
            ...ifRec,
            indent: r.indent,
            code: `else ${ifRec.code.trim()}`,
          });
          for (let k = ifStartOrig + 1; k <= ifEndOrig; k++) {
            const kr = cur[k];
            out.push(kr.blank ? kr : { ...kr, indent: Math.max(0, kr.indent - 1) });
          }
          i = ifEndOrig;
          nbPos = parsed.endPos;
          changed = true;
          continue;
        }
      }
      out.push(r);
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

/**
 * Drops a redundant `else { ... }` wrapper immediately following a braceless
 * terminating `if (...) return/goto/break/continue;` at the same indent when
 * the `else` block has no top-level local declarations and the `if` is not the
 * direct body of an unbraced enclosing control statement.
 */
function dropRedundantElseAfterTerminator(body) {
  let cur = body;
  for (let pass = 0; pass < 8; pass++) {
    const out = [];
    let changed = false;
    for (let i = 0; i < cur.length; i++) {
      const r = cur[i];
      if (!r || r.blank || r.code.trim() !== 'else' || r.cmt.trim()) {
        out.push(r);
        continue;
      }
      // Look back in `out` for: `if (...)` at r.indent followed by a terminating stmt at r.indent + 1
      let prev1Idx = -1;
      for (let p = out.length - 1; p >= 0; p--) {
        if (!out[p].blank) { prev1Idx = p; break; }
      }
      let prev2Idx = -1;
      for (let p = prev1Idx - 1; p >= 0; p--) {
        if (!out[p].blank) { prev2Idx = p; break; }
      }
      let prev3Idx = -1;
      for (let p = prev2Idx - 1; p >= 0; p--) {
        if (!out[p].blank) { prev3Idx = p; break; }
      }
      const prev1 = prev1Idx >= 0 ? out[prev1Idx] : null;
      const prev2 = prev2Idx >= 0 ? out[prev2Idx] : null;
      const prev3 = prev3Idx >= 0 ? out[prev3Idx] : null;
      const enclosedByBraceless = Boolean(
        prev3 && prev3.indent === r.indent - 1 && BRACELESS_CTRL_RE.test(prev3.code.trim()),
      );
      if (
        !enclosedByBraceless &&
        prev1 && prev1.indent === r.indent + 1 && TERM_STMT_RE.test(prev1.code.trim()) &&
        prev2 && prev2.indent === r.indent && IF_HDR_RE.test(prev2.code.trim())
      ) {
        // Find opening `{` of `else`
        let openIdx = -1;
        for (let k = i + 1; k < cur.length; k++) {
          if (cur[k].blank) continue;
          if (cur[k].code.trim() === '{' && cur[k].indent === r.indent && !cur[k].cmt.trim()) {
            openIdx = k;
          }
          break;
        }
        if (openIdx > i) {
          const closeIdx = findMatchingBrace(cur, openIdx);
          if (
            closeIdx > openIdx &&
            cur[closeIdx].code.trim() === '}' &&
            cur[closeIdx].indent === r.indent &&
            !cur[closeIdx].cmt.trim()
          ) {
            // Ensure no top-level local declaration inside the else block that could shadow outer scope
            let hasLocalDecl = false;
            for (let k = openIdx + 1; k < closeIdx; k++) {
              const rk = cur[k];
              if (!rk.blank && rk.indent === r.indent + 1 && (rk.kind === 'decl' || parseLocalDecl(rk) || looksLikeDeclarationStmt(rk.code))) {
                hasLocalDecl = true;
                break;
              }
            }
            if (!hasLocalDecl) {
              for (let k = openIdx + 1; k < closeIdx; k++) {
                const rk = cur[k];
                out.push(rk.blank ? rk : { ...rk, indent: Math.max(0, rk.indent - 1) });
              }
              i = closeIdx;
              changed = true;
              continue;
            }
          }
        }
      }
      out.push(r);
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function normalizeBlankLines(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.blank) {
      // Drop leading blank lines (immediately after function `{` or decl separator)
      if (!out.length) continue;
      // Collapse consecutive blank lines
      if (out[out.length - 1].blank) continue;
      // Drop blank line immediately after `{`
      if (out[out.length - 1].code.trim().endsWith('{')) continue;
      // Drop blank line immediately before `}` (or trailing blank lines before function `}`)
      let nextNonBlank = null;
      for (let n = i + 1; n < body.length; n++) {
        if (!body[n].blank) { nextNonBlank = body[n]; break; }
      }
      if (!nextNonBlank || nextNonBlank.code.trim().startsWith('}')) continue;
      out.push(r);
    } else {
      out.push(r);
    }
  }
  return out;
}
