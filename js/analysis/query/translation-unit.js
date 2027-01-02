/*
 * Compile-oriented C translation-unit packaging.
 *
 * This is deliberately additive.  Function-scoped decompile() keeps returning
 * the same pseudocode presentation; callers that want a C translation unit opt
 * into this packager.  Evidence-backed declarations keep their evidence kind;
 * names with no usable evidence also get an explicit syntax-only fallback
 * (extern byte-array globals, unspecified-arity callee/pseudo-intrinsic
 * prototypes) so the packaged source parses.  Every fallback keeps its
 * unresolved entry: the unit stays `partial` and the missing evidence stays
 * named in `unresolved`.
 */

import {
  STANDARD_C_LIBRARY_HEADERS,
  isFixedWidthPreludeDeclaration,
  isSynthesizedStructPreludeDeclaration,
  parseSynthesizedStructPreludeDeclaration,
  isStandaloneGlobalPreludeComment,
  namedGlobalAddressPreludeText,
  bssCommonDeclaration,
  isStandaloneGlobalPreludeDeclaration,
  liveReferenceLines,
  overlappingLiveReferences,
  isStandalonePrototypePreludeComment,
  isStandalonePrototypePreludeDeclaration,
  isIdTypedefPreludeDeclaration,
  isFeatureMacroPreludeOpen,
  isFeatureMacroPreludeLine,
  isStandardHeaderInclude,
  parseStandardHeaderInclude,
  isHelperPreludeLine,
  extractHelperPreludeBlocks,
  isBitfieldHelperPreludeComment,
  isBitfieldHelperPreludeDeclaration,
  parseBitfieldHelperDefinition,
  standardHeaderForIdentifier,
} from '../../decompiler/c-output-closure.js';
import { wasmElfLocalBssSizes } from '../../core/hex-engine-bridge.js';
import { functionAddressDeclaration, isReservedGlobalSymbolName, mixedWidthStorageBytes } from '../../decompiler/rendered-globals.js';

// REG-TU-SETJMP-LOCAL (practical-faithful-tu.test.mjs): both the IR and
// an emitted body may name the libc entry behind the setjmp macro. Keep
// its POSIX spelling out of the shared ISO C map.
const TU_LIBRARY_HEADERS = new Map(STANDARD_C_LIBRARY_HEADERS);
TU_LIBRARY_HEADERS.set('_setjmp', '<setjmp.h>');

const FIXED_WIDTH_ALIASES = Object.freeze(new Map([
  ['int8', 'int8_t'], ['uint8', 'uint8_t'],
  ['int16', 'int16_t'], ['uint16', 'uint16_t'],
  ['int32', 'int32_t'], ['uint32', 'uint32_t'],
  ['int64', 'int64_t'], ['uint64', 'uint64_t'],
]));

const EXTENDED_128_TYPE_ALIASES = Object.freeze(new Map([
  ['uint128', 'unsigned __int128'],
  ['int128', '__int128'],
  ['vector128', 'unsigned __int128'],
]));

const STANDALONE_BINARY_GLOBALS_COMMENT = '/* hex: binary-backed global declarations (self-contained C output). */';
const FIXED_WIDTH_PRELUDE_COMMENT = '/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */';

const HEX_ANY_ARGS_GUARD = [
  '#ifndef __HEX_ANY_ARGS',
  '#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L',
  '#define __HEX_ANY_ARGS ...',
  '#else',
  '#define __HEX_ANY_ARGS',
  '#endif',
  '#endif',
].join('\n');

const SAFE_COMPILER_BUILTINS = new Set([
  '__builtin_bswap16', '__builtin_bswap32', '__builtin_bswap64',
  '__builtin_clz', '__builtin_clzll', '__builtin_ctz', '__builtin_ctzll',
  '__builtin_popcount', '__builtin_popcountll',
  '__builtin_llround', '__builtin_llroundf', '__builtin_trap',
  '__builtin_expect', '__builtin_unreachable', '__builtin_memmove',
]);

function isBinaryBackedGlobalPreludeComment(line) {
  return String(line ?? '').trim() === STANDALONE_BINARY_GLOBALS_COMMENT;
}

function isFixedWidthPreludeComment(line) {
  return String(line ?? '').trim() === FIXED_WIDTH_PRELUDE_COMMENT;
}

function isFixedWidth128Typedef(line) {
  const trimmed = String(line ?? '').trim();
  return trimmed === 'typedef unsigned __int128 uint128;'
    || trimmed === 'typedef __int128 int128;'
    || trimmed === 'typedef unsigned __int128 vector128;';
}

const C_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  // Language constructs that appear as `name(` in emitted text but are never
  // declarable identifiers; a fallback prototype for them would not parse.
  // REG-TU-ALIGNAS (stdlib-header-closure.test.mjs): _Alignas(16) on a
  // global buffer is a declaration specifier, never an unresolved callee.
  '_Alignas', '_Bool', '_Complex', '_Static_assert', '_Alignof', 'alignof', 'asm', '__asm', '__asm__',
  'true', 'false', 'NULL',
]);
const PSEUDO_INTRINSIC = /^(?:phi|bit_extract|bit_insert|sext|zext|trunc|__arm64_[A-Za-z0-9_]*|__a64_[A-Za-z0-9_]*)$/;
const MANGLED_EXTERNAL_SYMBOL = /^__(?:s|Z)[A-Za-z0-9_]+$/;
function isReservedCompilerSymbol(name) {
  return typeof name === 'string' && name.startsWith('__') && !MANGLED_EXTERNAL_SYMBOL.test(name);
}
const SIMPLE_C_TYPE = /^(?:(?:const|volatile|restrict)\s+)*(?:void|bool|id|float|double|u?int(?:8|16|32|64)_t|size_t|ptrdiff_t|uintptr_t|intptr_t|uint128|int128|vector128|__int128|unsigned\s+__int128|(?:(?:signed|unsigned)\s+)?(?:char|short|int|long|long\s+long))(?:\s*\*)*$/;
const ID_TYPE_USAGE = /(?:^|[\n;({,])\s*(?:(?:const|volatile|restrict|static|extern)\s+)*id(?:\s*\*)*\s+[A-Za-z_][A-Za-z0-9_]*|\(\s*(?:(?:const|volatile|restrict)\s+)*id\s*\*+\s*\)|(?:^|[=(,:?+\-*/%&|^<>!~;{]|\breturn\b)\s*\(\s*(?:(?:const|volatile|restrict)\s+)*id\s*\)\s*(?:[A-Za-z_0-9("'\[]|&(?!&)|\*(?!\*)|[~!](?!=))|typedef\s+void\s*\*\s*id\s*;/;

function addressKey(value) {
  if (value == null) return null;
  try { return BigInt(value).toString(); } catch { return null; }
}

function addressText(value) {
  const key = addressKey(value);
  return key == null ? null : `0x${BigInt(key).toString(16)}`;
}

function declarationBearingText(text) {
  const source = String(text ?? '');
  let out = '';
  let state = 'code';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { out += '  '; i++; state = 'line'; continue; }
      if (ch === '/' && next === '*') { out += '  '; i++; state = 'block'; continue; }
      if (ch === '"') { out += ' '; state = 'string'; continue; }
      if (ch === "'") { out += ' '; state = 'char'; continue; }
      out += ch;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') { out += '\n'; state = 'code'; } else out += ' ';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { out += '  '; i++; state = 'code'; }
      else out += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '\\') { out += '  '; i++; continue; }
    if ((state === 'string' && ch === '"') || (state === 'char' && ch === "'")) {
      out += ' '; state = 'code';
    } else out += ch === '\n' ? '\n' : ' ';
  }
  return out;
}

function normalizedType(raw, knownStructNames = null) {
  if (typeof raw !== 'string') return null;
  let type = raw.trim().replace(/\s+/g, ' ');
  for (const [alias, standard] of FIXED_WIDTH_ALIASES) {
    type = type.replace(new RegExp(`\\b${alias}\\b`, 'g'), () => standard);
  }
  for (const [alias, standard] of EXTENDED_128_TYPE_ALIASES) {
    type = type.replace(new RegExp(`\\b${alias}\\b`, 'g'), () => standard);
  }
  if (!type || /\b(?:unknown|auto|closure|function)\b/i.test(type)) return null;
  if (SIMPLE_C_TYPE.test(type)) return type;
  if (knownStructNames && knownStructNames.size > 0) {
    const sm = /^(?:(?:const|volatile|restrict)\s+)*(?:struct\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*\*)+$/.exec(type);
    if (sm && knownStructNames.has(sm[1])) return type;
  }
  return null;
}

function headersForText(text, headers) {
  const source = declarationBearingText(text);
  if (/\b(?:u?int(?:8|16|32|64)_t|uintptr_t|intptr_t)\b/.test(source)) headers.add('<stdint.h>');
  if (/\b(?:NULL|size_t|ptrdiff_t)\b/.test(source)) headers.add('<stddef.h>');
  if (/\b(?:bool|true|false)\b/.test(source)) headers.add('<stdbool.h>');
  if (/\b(?:NAN|INFINITY)\b/.test(source)) headers.add('<math.h>');
  if (/\bjmp_buf\b/.test(source)) headers.add('<setjmp.h>');
}

const MAY_ALIAS_TYPEDEFS = Object.freeze(new Map([
  ['__hex_alias_u16', 'typedef uint16_t __attribute__((aligned(1), may_alias)) __hex_alias_u16;'],
  ['__hex_alias_i16', 'typedef int16_t __attribute__((aligned(1), may_alias)) __hex_alias_i16;'],
  ['__hex_alias_u32', 'typedef uint32_t __attribute__((aligned(1), may_alias)) __hex_alias_u32;'],
  ['__hex_alias_i32', 'typedef int32_t __attribute__((aligned(1), may_alias)) __hex_alias_i32;'],
  ['__hex_alias_u128', 'typedef unsigned __int128 __attribute__((aligned(1), may_alias)) __hex_alias_u128;'],
  ['__hex_alias_u64', 'typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;'],
  ['__hex_alias_i64', 'typedef int64_t __attribute__((aligned(1), may_alias)) __hex_alias_i64;'],
  ['__hex_alias_f32', 'typedef float __attribute__((aligned(1), may_alias)) __hex_alias_f32;'],
  ['__hex_alias_f64', 'typedef double __attribute__((aligned(1), may_alias)) __hex_alias_f64;'],
]));

const fnDeclBearingIdentifierCache = new Map();
function fnDeclBearingIdentifiers(text) {
  const key = String(text ?? '');
  let hit = fnDeclBearingIdentifierCache.get(key);
  if (!hit) {
    hit = new Set(key.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []);
    if (fnDeclBearingIdentifierCache.size > 64) fnDeclBearingIdentifierCache.clear();
    fnDeclBearingIdentifierCache.set(key, hit);
  }
  return hit;
}

function widthOfAliasPtrType(ptrType) {
  return ({
    uint8: 1, uint8_t: 1, int8: 1, int8_t: 1,
    uint16: 2, uint16_t: 2, int16: 2, int16_t: 2, __hex_alias_u16: 2, __hex_alias_i16: 2,
    uint32: 4, uint32_t: 4, int32: 4, int32_t: 4, __hex_alias_u32: 4, __hex_alias_i32: 4, __hex_alias_f32: 4,
    uint64: 8, uint64_t: 8, int64: 8, int64_t: 8, __hex_alias_u64: 8, __hex_alias_i64: 8, __hex_alias_f64: 8,
  })[String(ptrType ?? '').trim()] ?? null;
}

function typeByteSizeForTu(rawType) {
  const t = String(rawType ?? '').trim().replace(/^(?:(?:const|volatile|restrict)\s+)+/, '').replace(/\s+/g, ' ');
  if (!t) return null;
  if (t.endsWith('*')) return 8;
  return ({
    uint8_t: 1, int8_t: 1, uint8: 1, int8: 1, char: 1, 'signed char': 1, 'unsigned char': 1, bool: 1, _Bool: 1,
    uint16_t: 2, int16_t: 2, uint16: 2, int16: 2, short: 2, 'signed short': 2, 'unsigned short': 2,
    uint32_t: 4, int32_t: 4, uint32: 4, int32: 4, int: 4, 'signed int': 4, 'unsigned int': 4, float: 4,
    uint64_t: 8, int64_t: 8, uint64: 8, int64: 8, long: 8, 'signed long': 8, 'unsigned long': 8,
    'long long': 8, 'signed long long': 8, 'unsigned long long': 8,
    size_t: 8, ssize_t: 8, ptrdiff_t: 8, uintptr_t: 8, intptr_t: 8, double: 8, id: 8,
    'unsigned __int128': 16, __int128: 16, uint128: 16, int128: 16, vector128: 16,
  })[t] ?? null;
}

function mayAliasSpecForCType(rawType) {
  const t = String(rawType ?? '').trim().replace(/^(?:(?:const|volatile|restrict)\s+)+/, '').replace(/\s+/g, ' ');
  if (!t || t.endsWith('*')) return null;
  const map = {
    uint8_t: { ptrType: 'uint8_t', width: 1 }, uint8: { ptrType: 'uint8_t', width: 1 }, 'unsigned char': { ptrType: 'uint8_t', width: 1 },
    int8_t: { ptrType: 'int8_t', width: 1 }, int8: { ptrType: 'int8_t', width: 1 }, 'signed char': { ptrType: 'int8_t', width: 1 }, char: { ptrType: 'int8_t', width: 1 },
    uint16_t: { ptrType: '__hex_alias_u16', width: 2 }, uint16: { ptrType: '__hex_alias_u16', width: 2 }, 'unsigned short': { ptrType: '__hex_alias_u16', width: 2 },
    int16_t: { ptrType: '__hex_alias_i16', width: 2 }, int16: { ptrType: '__hex_alias_i16', width: 2 }, short: { ptrType: '__hex_alias_i16', width: 2 }, 'signed short': { ptrType: '__hex_alias_i16', width: 2 },
    uint32_t: { ptrType: '__hex_alias_u32', width: 4 }, uint32: { ptrType: '__hex_alias_u32', width: 4 }, 'unsigned int': { ptrType: '__hex_alias_u32', width: 4 },
    int32_t: { ptrType: '__hex_alias_i32', width: 4 }, int32: { ptrType: '__hex_alias_i32', width: 4 }, int: { ptrType: '__hex_alias_i32', width: 4 }, 'signed int': { ptrType: '__hex_alias_i32', width: 4 },
    uint64_t: { ptrType: '__hex_alias_u64', width: 8 }, uint64: { ptrType: '__hex_alias_u64', width: 8 }, 'unsigned long': { ptrType: '__hex_alias_u64', width: 8 }, 'unsigned long long': { ptrType: '__hex_alias_u64', width: 8 }, uintptr_t: { ptrType: '__hex_alias_u64', width: 8 }, size_t: { ptrType: '__hex_alias_u64', width: 8 },
    int64_t: { ptrType: '__hex_alias_i64', width: 8 }, int64: { ptrType: '__hex_alias_i64', width: 8 }, long: { ptrType: '__hex_alias_i64', width: 8 }, 'signed long': { ptrType: '__hex_alias_i64', width: 8 }, 'long long': { ptrType: '__hex_alias_i64', width: 8 }, 'signed long long': { ptrType: '__hex_alias_i64', width: 8 }, intptr_t: { ptrType: '__hex_alias_i64', width: 8 }, ptrdiff_t: { ptrType: '__hex_alias_i64', width: 8 },
    float: { ptrType: '__hex_alias_f32', width: 4 },
    double: { ptrType: '__hex_alias_f64', width: 8 },
  };
  return map[t] ?? null;
}

function declaredGlobalByteExtent(decl) {
  const s = String(decl ?? '').trim();
  const arrM = /^(?:extern|static)\s+(.+?)\s+[A-Za-z_][A-Za-z0-9_]*\s*\[\s*(\d*)\s*\]\s*;$/.exec(s);
  if (arrM) {
    if (!arrM[2]) return null; // incomplete array `T x[]` has no declared byte bound
    const count = BigInt(arrM[2]);
    const elemSz = typeByteSizeForTu(arrM[1]);
    return (count > 0n && elemSz != null) ? count * BigInt(elemSz) : null;
  }
  const scalM = /^(?:extern|static)\s+(.+?)\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/.exec(s);
  if (scalM) {
    const sz = typeByteSizeForTu(scalM[1]);
    return sz != null ? BigInt(sz) : null;
  }
  return null;
}

function aliasContractsForText(text, headers, declarations, { ownTypedefsEmitted = true } = {}) {
  const source = declarationBearingText(text);
  for (const [alias, standard] of FIXED_WIDTH_ALIASES) {
    if (!new RegExp(`\\b${alias}\\b`).test(source)) continue;
    if (ownTypedefsEmitted && new RegExp(`typedef\\s+[^;]*\\b${alias}\\s*;`).test(source)) continue;
    headers.add('<stdint.h>');
    declarations.add(`typedef ${standard} ${alias};`);
  }
  for (const [alias, typedefLine] of MAY_ALIAS_TYPEDEFS) {
    if (!new RegExp(`\\b${alias}\\b`).test(source)) continue;
    headers.add('<stdint.h>');
    declarations.add(typedefLine);
  }
  if (ID_TYPE_USAGE.test(source)) {
    if (!(ownTypedefsEmitted && /typedef\s+void\s*\*\s*id\s*;/.test(source))) {
      declarations.add('typedef void * id;');
    }
  }
}

function functionAddress(fn) {
  return fn?.address ?? fn?.startAddress ?? fn?.startAddr ?? fn?.functionId ?? null;
}

function functionName(fn) {
  if (C_IDENTIFIER.test(String(fn?.name ?? ''))) return String(fn.name);
  const match = /^\s*[^();{}]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(String(fn?.signature ?? fn?.pseudocode ?? ''));
  return match?.[1] ?? null;
}

function signatureDeclaration(signature) {
  const text = String(signature ?? '').trim().replace(/\s*\{\s*$/, '');
  if (!text || !text.includes('(') || !text.endsWith(')')) return null;
  return `${text};`;
}

/*
 * A producer-supplied signature line, not a comment/typedef/prelude line.  The
 * final public text starts with the fixed-width prelude, so the first line of
 * the pseudocode is not the signature when the producer did not carry one.
 */
function looksLikeSignature(text) {
  const value = String(text ?? '').trim();
  if (!value || value === 'true' || value === 'false' || /[;{}]/.test(value)) return false;
  return /^[A-Za-z_][A-Za-z0-9_\s*]*\s+[^\s(]+\s*\([^;{}]*\)\s*$/.test(value);
}

function signatureFromText(text) {
  let sawFixedWidthPreludeMarker = false;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (isFixedWidthPreludeComment(line)) {
      sawFixedWidthPreludeMarker = true;
      continue;
    }
    if (!line || line.startsWith('/*') || line.startsWith('//') || line.startsWith('#')) continue;
    if (isAllowedBodyPrefixLine(line) || (sawFixedWidthPreludeMarker && isFixedWidth128Typedef(line))) continue;
    if (looksLikeSignature(line)) return line;
    // The signature, when present, precedes the function body.
    if (line === '{' || line.endsWith('{')) break;
  }
  return null;
}

/*
 * Sound faithful-body extraction.  The eligible body is exactly the producer
 * text with only the signature removed, accounting for every non-comment
 * token.  The previous `original.replace(/^[\s\S]*?\n\s*\{/, '{')` dropped
 * everything before the first line-leading `{`, silently hiding statements
 * (`goto`, `if (x)`, typedefs) from the eligibility gates.  Instead:
 *
 * 1. locate the signature line the same way signatureFromText does (plus the
 *    brace-on-signature-line form `ret name(params) {`, whose prefix before
 *    the brace must itself look like a signature).  Every line before it may
 *    only be blank/comment/`#`; anything else is `body-prefix-unaccounted`.
 * 2. the body starts at the `{` ending the signature line, or at the first
 *    non-blank (whitespace/comment) token after it.  Anything else between
 *    the signature and that brace is `body-start-unavailable`.
 * 3. that opening brace must close (string/comment-aware scan) exactly at the
 *    end of the text (only whitespace/comments after).  A truncated body or
 *    any trailing code is `body-extent-unaccounted`.
 */
/*
 * Text before the signature is accounted for only when it is blank, only
 * comments, or an exact line of the fixed-width prelude that the packager
 * re-emits itself.  Anything else (code after a comment, preprocessor lines)
 * would be dropped from the emitted body, so it is not accounted for.
 */
/* Standard names whose <stdint.h>/<stddef.h> definition the packager adds and
 * which the Hex prelude defines identically (same compiler builtin). */
const HEADER_PROVIDED_ALIASES = new Set(['int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t',
  'int64_t', 'uint64_t', 'intptr_t', 'uintptr_t', 'size_t', 'ptrdiff_t']);

const TYPE_LIKE_IDENTIFIERS = new Set([
  ...FIXED_WIDTH_ALIASES.keys(),
  ...FIXED_WIDTH_ALIASES.values(),
  ...HEADER_PROVIDED_ALIASES,
  'uint128', 'int128', 'vector128', '__int128', '__fp16',
  'id', 'bool', 'void', 'char', 'short', 'int', 'long', 'float', 'double',
  'signed', 'unsigned', 'const', 'volatile', 'restrict', 'static', 'extern', 'inline',
  'struct', 'union', 'enum', 'typedef', 'sizeof', 'offsetof', '_Alignof', '_Bool',
]);

function splitTopLevelCommas(text) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail || parts.length) parts.push(tail);
  return parts;
}

function parsePointerParameterIndices(declaration) {
  if (typeof declaration !== 'string') return null;
  const open = declaration.indexOf('(');
  const close = declaration.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const inner = declaration.slice(open + 1, close).trim();
  if (!inner || /^void$/i.test(inner)) return null;
  const params = splitTopLevelCommas(inner);
  const pointerIndices = new Set();
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (!param || param === '...') continue;
    if (param.includes('*') || /(?:^|\s)id(?:\s|$)/.test(param) || /\[[^\]]*\]\s*$/.test(param)) {
      pointerIndices.add(i);
    }
  }
  return pointerIndices.size ? pointerIndices : null;
}

function parseSignatureArity(declaration, name) {
  if (typeof declaration !== 'string' || typeof name !== 'string' || !name) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nameMatch = new RegExp(`\\b${escaped}\\s*\\(`).exec(declaration);
  if (!nameMatch) return null;
  const openIdx = nameMatch.index + nameMatch[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < declaration.length; i++) {
    const ch = declaration[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  if (closeIdx < 0) return null;
  const paramsText = declaration.slice(openIdx + 1, closeIdx).trim();
  if (!paramsText || paramsText === '__HEX_ANY_ARGS') return null;
  if (/^void$/i.test(paramsText)) return { min: 0, max: 0 };
  const parts = splitTopLevelCommas(paramsText);
  if (!parts.length) return null;
  if (parts[parts.length - 1] === '...') {
    return { min: parts.length - 1, max: Infinity };
  }
  return { min: parts.length, max: parts.length };
}

function hasNonCommentContent(rawText) {
  const s = String(rawText ?? '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      const end = s.indexOf('\n', i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    return true;
  }
  return false;
}

function extractCallArgCount(codeText, rawBodyText, openIdx) {
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < codeText.length; i++) {
    if (codeText[i] === '(') depth++;
    else if (codeText[i] === ')') {
      depth--;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  if (closeIdx < 0) return null;
  const codeInner = codeText.slice(openIdx + 1, closeIdx);
  const rawInner = rawBodyText.slice(openIdx + 1, closeIdx);
  if (codeInner.trim().length === 0) {
    if (ARGUMENTS_UNKNOWN.test(rawInner)) return { argCount: null, argumentsUnknown: true };
    if (hasNonCommentContent(rawInner)) return { argCount: 1, argumentsUnknown: false };
    return { argCount: 0, argumentsUnknown: false };
  }
  return { argCount: splitTopLevelCommas(codeInner).length, argumentsUnknown: false };
}

function extractCallArguments(codeText, openParenIdx) {
  let depth = 0;
  let closeIdx = -1;
  for (let i = openParenIdx; i < codeText.length; i++) {
    if (codeText[i] === '(') depth++;
    else if (codeText[i] === ')') {
      depth--;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  if (closeIdx < 0) return null;
  const inner = codeText.slice(openParenIdx + 1, closeIdx).trim();
  if (!inner) return [];
  return splitTopLevelCommas(inner);
}

function isPointerTypedArgExpr(argExpr, pointerLocals) {
  const s = String(argExpr ?? '').trim();
  // Empty after declarationBearingText means a string literal (e.g., "foo").
  if (!s) return true;
  if (/^(?:0(?:[uUlL]*)|NULL|nullptr)$/.test(s)) return true;
  if (/^&(?!&)/.test(s)) return true;
  if (/^\(\s*(?:[^()]*\*|id)\s*\)/.test(s)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return pointerLocals.has(s);
  const ptrArith = /^([A-Za-z_][A-Za-z0-9_]*)\s*[+-]\s*/.exec(s);
  if (ptrArith && pointerLocals.has(ptrArith[1])) return true;
  return false;
}

function isFunctionPointerCastOrDeclAfterParen(after) {
  return /^\s*\*+\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*\)\s*\(/.test(String(after ?? ''));
}

/* An exact prelude line is accounted for only when the packager re-emits an
 * identical definition of that alias; other prelude aliases stay unaccounted. */
function isReemittedPreludeDeclaration(text) {
  if (!isFixedWidthPreludeDeclaration(text)) return false;
  const alias = /([A-Za-z_][A-Za-z0-9_]*)\s*;\s*$/.exec(text)?.[1];
  return FIXED_WIDTH_ALIASES.has(alias) || HEADER_PROVIDED_ALIASES.has(alias);
}

function isAllowedBodyPrefixLine(trimmed) {
  return !trimmed
    || skipBodyTrivia(trimmed, 0) === trimmed.length
    || isReemittedPreludeDeclaration(trimmed)
    || isSynthesizedStructPreludeDeclaration(trimmed)
    || isStandaloneGlobalPreludeDeclaration(trimmed)
    || isStandalonePrototypePreludeDeclaration(trimmed)
    || isIdTypedefPreludeDeclaration(trimmed)
    || isStandardHeaderInclude(trimmed)
    || isHelperPreludeLine(trimmed)
    || isBitfieldHelperPreludeComment(trimmed)
    || isBitfieldHelperPreludeDeclaration(trimmed);
}

/* Strip standalone external global prelude blocks emitted by c-output-closure
 * before the signature so the translation unit packager keeps its own
 * evidence-backed / byte-array fallback global contract. */
function stripStandaloneGlobalPreludeLines(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let inStandaloneGlobals = false;
  let inStandalonePrototypes = false;
  let inBitfieldHelpers = false;
  let inBitfieldGuard = false;
  let sawSignature = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!sawSignature) {
      if (isStandaloneGlobalPreludeComment(trimmed) || isBinaryBackedGlobalPreludeComment(trimmed)) {
        inStandaloneGlobals = true;
        inStandalonePrototypes = false;
        inBitfieldHelpers = false;
        inBitfieldGuard = false;
        continue;
      }
      if (isStandalonePrototypePreludeComment(trimmed)) {
        inStandalonePrototypes = true;
        inStandaloneGlobals = false;
        inBitfieldHelpers = false;
        inBitfieldGuard = false;
        continue;
      }
      if (isBitfieldHelperPreludeComment(trimmed)) {
        inBitfieldHelpers = true;
        inBitfieldGuard = false;
        inStandaloneGlobals = false;
        inStandalonePrototypes = false;
        continue;
      }
      if (inStandaloneGlobals) {
        if (isStandaloneGlobalPreludeDeclaration(trimmed)) continue;
        inStandaloneGlobals = false;
      }
      if (inStandalonePrototypes) {
        if (isStandalonePrototypePreludeDeclaration(trimmed)) continue;
        inStandalonePrototypes = false;
      }
      if (isStandardHeaderInclude(trimmed)) continue;
      if (isHelperPreludeLine(trimmed) || isBitfieldHelperPreludeComment(trimmed) || isBitfieldHelperPreludeDeclaration(trimmed)) continue;
      if (looksLikeSignature(trimmed) || (trimmed.includes('{') && !isSynthesizedStructPreludeDeclaration(trimmed) && !isBitfieldHelperPreludeDeclaration(trimmed))) {
        sawSignature = true;
      }
    } else if (/^#undef\s+(?:global_[0-9A-F]+\s+\/\* hex: global window alias end|[A-Za-z_]\w* \/\* hex: live reference end) \*\/$/.test(trimmed)) {
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function extractBinaryBackedGlobalEvidenceFromPrelude(text) {
  const entries = [];
  let section = 'none';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isBinaryBackedGlobalPreludeComment(trimmed)) {
      section = 'binary';
      continue;
    }
    if (isStandaloneGlobalPreludeComment(trimmed)) {
      section = 'unresolved';
      continue;
    }
    if (section !== 'none' && isStandaloneGlobalPreludeDeclaration(trimmed)) {
      if (section === 'binary') {
        const defMatch = /^#define\s+(global_([0-9A-Fa-f]+))\s+\((.+)\)\s*$/.exec(trimmed);
        if (defMatch) {
          const type = /\*\s*\(\s*uint128\s*\*\s*\)/.test(defMatch[3]) ? 'unsigned __int128' : 'uint64_t';
          entries.push({
            name: defMatch[1],
            address: `0x${defMatch[2].toLowerCase()}`,
            type,
            provenance: 'closure-binary-data',
          });
          continue;
        }
        const u128Match = /^static\s+uint128\s+(global_([0-9A-Fa-f]+))\s*=/.exec(trimmed);
        if (u128Match) {
          entries.push({
            name: u128Match[1],
            address: `0x${u128Match[2].toLowerCase()}`,
            type: 'unsigned __int128',
            provenance: 'closure-binary-data',
          });
          continue;
        }
        const u64Match = /^static\s+uint64\s+(global_([0-9A-Fa-f]+))\s*=/.exec(trimmed);
        if (u64Match) {
          entries.push({
            name: u64Match[1],
            address: `0x${u64Match[2].toLowerCase()}`,
            type: 'uint64_t',
            provenance: 'closure-binary-data',
          });
          continue;
        }
      }
      continue;
    }
    section = 'none';
    if (looksLikeSignature(trimmed) || (trimmed.includes('{') && !isSynthesizedStructPreludeDeclaration(trimmed) && !isBitfieldHelperPreludeDeclaration(trimmed))) {
      break;
    }
  }
  return entries;
}

function extractUnresolvedArrayGlobalsFromPrelude(text) {
  const names = new Set();
  let section = 'none';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isBinaryBackedGlobalPreludeComment(trimmed)) {
      section = 'binary';
      continue;
    }
    if (isStandaloneGlobalPreludeComment(trimmed)) {
      section = 'unresolved';
      continue;
    }
    if (section !== 'none' && isStandaloneGlobalPreludeDeclaration(trimmed)) {
      if (section === 'unresolved') {
        const arrMatch = /^static\s+uint8_t\s+(global_[0-9A-Fa-f]+)\s*\[/.exec(trimmed);
        if (arrMatch) names.add(arrMatch[1]);
      }
      continue;
    }
    section = 'none';
    if (looksLikeSignature(trimmed) || (trimmed.includes('{') && !isSynthesizedStructPreludeDeclaration(trimmed) && !isBitfieldHelperPreludeDeclaration(trimmed))) {
      break;
    }
  }
  return names;
}

const TU_WINDOW_ALIAS_RE = /^#define\s+(global_([0-9A-F]+))\s+\(\*\(\s*(uint8|uint16|uint32|uint64|__hex_alias_u(?:16|32|64))\s*\*\s*\)\s*\(\s*\(\s*uint8_t\s*\*\s*\)\s*(&?[A-Za-z_][A-Za-z0-9_]*)\s*\+\s*0x([0-9A-F]+)\s*\)\s*\)\s*\/\* hex: global window alias of ([A-Za-z_][A-Za-z0-9_]*) \*\/$/;

/*
 * REG-GLOBAL-WINDOW-ALIAS / U06: extract global window alias macros emitted by
 * `closeFunctionOutput` before `stripStandaloneGlobalPreludeLines` removes them,
 * so `buildCTranslationUnit` preserves the base-symbol + offset + width alias
 * instead of fabricating separate storage for the constant-offset reference.
 */
function extractWindowAliasesFromPrelude(text) {
  const aliases = [];
  let inStandaloneGlobals = false;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isStandaloneGlobalPreludeComment(trimmed)) {
      inStandaloneGlobals = true;
      continue;
    }
    if (inStandaloneGlobals) {
      if (isStandaloneGlobalPreludeDeclaration(trimmed)) {
        const m = TU_WINDOW_ALIAS_RE.exec(trimmed);
        if (m) {
          aliases.push({
            aliasName: m[1],
            address: BigInt(`0x${m[2]}`),
            ptrType: m[3],
            offsetHex: m[5],
            label: m[6],
            independent: m[5] === '0' && m[4] === m[6] && m[6] === `__hex_live_access_${m[2].toLowerCase()}`,
          });
        }
        continue;
      }
      inStandaloneGlobals = false;
    }
    if (looksLikeSignature(trimmed) || (trimmed.includes('{') && !isSynthesizedStructPreludeDeclaration(trimmed) && !isBitfieldHelperPreludeDeclaration(trimmed))) {
      break;
    }
  }
  return aliases;
}

function normalizedArrayType(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^(.+?)\s*\[\s*(\d*)\s*\]\s*$/.exec(raw.trim());
  if (!m) return null;
  const elem = normalizedType(m[1]);
  if (!elem) return null;
  return { elem, bound: m[2] || '' };
}

function renderedStorageTypeForSize(size, mixedSize = false, maxSize = null) {
  const effectiveSize = mixedSize ? mixedWidthStorageBytes(maxSize) : size;
  return ({ 1: 'uint8_t', 2: 'uint16_t', 4: 'uint32_t', 8: 'uint64_t', 16: 'unsigned __int128' })[effectiveSize] ?? null;
}

/* Extract synthesized member-base struct typedefs emitted before the signature
 * so buildCTranslationUnit can hoist and deduplicate/merge them cleanly. */
function extractSynthesizedStructTypedefs(text) {
  const structs = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed = parseSynthesizedStructPreludeDeclaration(trimmed);
    if (!parsed) {
      const m = /^typedef\s+struct(?:\s+([A-Za-z_][A-Za-z0-9_]*))?\s*\{\s*([^}]+?)\s*\}\s*([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(trimmed);
      if (m && (!m[1] || m[1] === m[3]) && !KEYWORDS.has(m[3])) {
        const fields = [];
        let ok = true;
        for (const part of m[2].split(';')) {
          const item = part.trim();
          if (!item) continue;
          const fm = /^([A-Za-z_][A-Za-z0-9_]*(?:\s*\*+)?)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(item);
          if (!fm || KEYWORDS.has(fm[2])) { ok = false; break; }
          fields.push({ type: fm[1].trim(), name: fm[2] });
        }
        if (ok && fields.length > 0) parsed = { name: m[3], fields };
      }
    }
    if (parsed) {
      structs.push(parsed);
      continue;
    }
    if (isHelperPreludeLine(trimmed) || isBitfieldHelperPreludeComment(trimmed) || isBitfieldHelperPreludeDeclaration(trimmed)) continue;
    if (looksLikeSignature(trimmed) || trimmed === '{' || trimmed.endsWith('{')) break;
  }
  return structs;
}

function extractStandardHeaderIncludes(text) {
  const found = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const header = parseStandardHeaderInclude(trimmed);
    if (header) {
      found.push(header);
      continue;
    }
    if (isHelperPreludeLine(trimmed) || isBitfieldHelperPreludeComment(trimmed) || isBitfieldHelperPreludeDeclaration(trimmed)) continue;
    if (looksLikeSignature(trimmed) || (trimmed.includes('{') && !isSynthesizedStructPreludeDeclaration(trimmed) && !isStandaloneGlobalPreludeDeclaration(trimmed))) break;
  }
  return found;
}

/* The same rule over the whole prefix at once, so a comment cannot open on
 * one line and hide the lines after it. */
function isAccountedBodyPrefix(prefix) {
  let pos = 0;
  let sawFixedWidthPreludeMarker = false;
  let sawStandaloneGlobalsMarker = false;
  let sawStandalonePrototypesMarker = false;
  let sawBitfieldHelpersMarker = false;
  let sawFeatureMacroOpen = false;
  while (pos < prefix.length) {
    const triviaStart = pos;
    pos = skipBodyTrivia(prefix, pos);
    if (pos < 0) return false;
    if (pos > triviaStart) {
      const skipped = prefix.slice(triviaStart, pos);
      for (const rawLine of skipped.split(/\r?\n/)) {
        if (isFixedWidthPreludeComment(rawLine)) sawFixedWidthPreludeMarker = true;
        if (isStandaloneGlobalPreludeComment(rawLine) || isBinaryBackedGlobalPreludeComment(rawLine)) sawStandaloneGlobalsMarker = true;
        if (isStandalonePrototypePreludeComment(rawLine)) sawStandalonePrototypesMarker = true;
        if (isBitfieldHelperPreludeComment(rawLine)) sawBitfieldHelpersMarker = true;
      }
    }
    if (pos >= prefix.length) return true;
    const lineEnd = prefix.indexOf('\n', pos);
    const end = lineEnd < 0 ? prefix.length : lineEnd;
    const line = prefix.slice(pos, end);
    const trimmedLine = line.trim();
    // The `#ifndef _GNU_SOURCE` / `_DEFAULT_SOURCE` block a non-portable function address adds
    // ahead of every include (PR #10074, Devin 4959707786); `#endif` only
    // closes that block.
    if (isFeatureMacroPreludeOpen(trimmedLine)) sawFeatureMacroOpen = true;
    let ok = (sawFeatureMacroOpen && isFeatureMacroPreludeLine(trimmedLine))
      || isReemittedPreludeDeclaration(line)
      || (sawFixedWidthPreludeMarker && isFixedWidth128Typedef(trimmedLine))
      || isSynthesizedStructPreludeDeclaration(line)
      || (sawStandaloneGlobalsMarker && isStandaloneGlobalPreludeDeclaration(line))
      || (sawStandalonePrototypesMarker && isStandalonePrototypePreludeDeclaration(line))
      || parseBitfieldHelperDefinition(line) !== null
      || isIdTypedefPreludeDeclaration(line)
      || isStandardHeaderInclude(line)
      || isHelperPreludeLine(line)
      || isBitfieldHelperPreludeComment(line)
      || isBitfieldHelperPreludeDeclaration(line);
    if (!ok) return false;
    pos = end;
  }
  return true;
}

function skipBodyTrivia(text, pos) {
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f') { pos++; continue; }
    if (ch === '/' && text[pos + 1] === '/') {
      pos += 2;
      while (pos < text.length && text[pos] !== '\n') pos++;
      continue;
    }
    if (ch === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      // An unterminated comment swallows everything after it: not trivia.
      if (end < 0) return -1;
      pos = end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function findBodyCloseBrace(text, openIdx) {
  let depth = 0;
  let state = 'code';
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue; }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue; }
      if (ch === '"') { state = 'string'; continue; }
      if (ch === "'") { state = 'char'; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return i;
        if (depth < 0) return -1;
      }
      continue;
    }
    if (state === 'line') { if (ch === '\n') state = 'code'; continue; }
    if (state === 'block') { if (ch === '*' && next === '/') { state = 'code'; i++; } continue; }
    if (state === 'string') { if (ch === '\\') i++; else if (ch === '"') state = 'code'; continue; }
    if (state === 'char') { if (ch === '\\') i++; else if (ch === "'") state = 'code'; continue; }
  }
  return -1;
}

function extractFaithfulBodyText(original) {
  const text = String(original ?? '');
  // C ends a `//` comment at a lone carriage return; the scans here do not,
  // so such text could hide tokens from the gates.
  if (/\r(?!\n)/.test(text)) return { ok:false, reason:'body-line-ending-unsupported' };
  const rawLines = text.split(/\r?\n/);
  const starts = [];
  let cursor = 0;
  for (let i = 0; i < rawLines.length; i++) {
    starts.push(cursor);
    cursor += rawLines[i].length;
    if (cursor < text.length && text[cursor] === '\r') cursor++;
    if (cursor < text.length && text[cursor] === '\n') cursor++;
  }
  let sigIdx = -1;
  let sigBraceInLine = false;
  let sawFixedWidthPreludeMarker = false;
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (isFixedWidthPreludeComment(trimmed)) {
      sawFixedWidthPreludeMarker = true;
      continue;
    }
    if (isAllowedBodyPrefixLine(trimmed) || (sawFixedWidthPreludeMarker && isFixedWidth128Typedef(trimmed))) continue;
    if (looksLikeSignature(trimmed)) { sigIdx = i; sigBraceInLine = false; break; }
    if (trimmed.includes('{')) {
      const before = trimmed.slice(0, trimmed.indexOf('{')).trim();
      if (before && looksLikeSignature(before)) { sigIdx = i; sigBraceInLine = true; break; }
      break;
    }
  }
  if (sigIdx < 0) return { ok:false, reason:'body-start-unavailable' };
  if (!isAccountedBodyPrefix(text.slice(0, starts[sigIdx]))) return { ok:false, reason:'body-prefix-unaccounted' };
  const sigRaw = rawLines[sigIdx];
  const sigStart = starts[sigIdx];
  let openOffset = -1;
  if (sigBraceInLine) {
    const braceRel = sigRaw.indexOf('{');
    const closeParen = sigRaw.lastIndexOf(')', braceRel);
    if (braceRel < 0 || closeParen < 0) return { ok:false, reason:'body-start-unavailable' };
    if (!/^[\s]*$/.test(sigRaw.slice(closeParen + 1, braceRel))) return { ok:false, reason:'body-start-unavailable' };
    openOffset = sigStart + braceRel;
  } else {
    const closeParen = sigRaw.lastIndexOf(')');
    if (closeParen < 0) return { ok:false, reason:'body-start-unavailable' };
    if (sigRaw.slice(closeParen + 1).trim() !== '') return { ok:false, reason:'body-start-unavailable' };
    const pos = skipBodyTrivia(text, sigStart + sigRaw.length);
    if (pos >= text.length || text[pos] !== '{') return { ok:false, reason:'body-start-unavailable' };
    openOffset = pos;
  }
  const closeOffset = findBodyCloseBrace(text, openOffset);
  if (closeOffset < 0) return { ok:false, reason:'body-extent-unaccounted' };
  const trailing = text.slice(closeOffset + 1);
  const trailingCleaned = trailing.replace(/^\s*#undef\s+(?:global_[0-9A-F]+\s+\/\* hex: global window alias end|[A-Za-z_]\w* \/\* hex: live reference end) \*\/\s*$/gm, '');
  if (skipBodyTrivia(trailingCleaned, 0) !== trailingCleaned.length) return { ok:false, reason:'body-extent-unaccounted' };
  return { ok:true, bodyText:text.slice(openOffset, closeOffset + 1) };
}

function safeSignatureDeclaration(signature, knownStructNames = null) {
  const text = String(signature ?? '').trim().replace(/\s*\{\s*$/, '');
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 1 || close !== text.length - 1) return null;
  const prefix = text.slice(0, open).trim();
  const headMatch = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/.exec(prefix);
  if (!headMatch) return null;
  const returnType = headMatch[1].trim();
  const name = headMatch[2];
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !normalizedType(returnType, knownStructNames)) return null;
  for (const group of text.slice(open + 1, close).split(',')) {
    const value = group.trim();
    if (!value || /^void$/i.test(value)) continue;
    const parameter = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
    // REG-TU-JUMP-HEADER (stdlib-header-closure.test.mjs): recover(jmp_buf env)
    // is valid, but jmp_buf is an array type and cannot be a return type.
    if (!parameter) return null;
    const paramType = parameter[1].trim();
    if (paramType !== 'jmp_buf' && !normalizedType(paramType, knownStructNames)) return null;
  }
  return `${prefix}(${text.slice(open + 1, close)});`;
}

/*
 * Brace-balance scan over declaration-bearing text.  This is a syntax-only
 * shape check, never a semantic claim: it rejects bodies whose braces do not
 * balance, so a textually broken body falls back to the explicit placeholder
 * instead of being emitted as corrupt C.
 */
function hasBalancedBraces(text) {
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue; }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue; }
      if (ch === '"') { state = 'string'; continue; }
      if (ch === "'") { state = 'char'; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      if (depth < 0) return false;
      continue;
    }
    if (state === 'line') { if (ch === '\n') state = 'code'; continue; }
    if (state === 'block') { if (ch === '*' && next === '/') { state = 'code'; i++; } continue; }
    if (state === 'string') { if (ch === '\\') i++; else if (ch === '"') state = 'code'; continue; }
    if (state === 'char') { if (ch === '\\') i++; else if (ch === "'") state = 'code'; continue; }
  }
  return depth === 0 && state === 'code';
}

/*
 * A recovered body is eligible for faithful emission only when all of these
 * hold, each checked conservatively:
 *
 * 1. the producer's signature line yields a safe C declaration (safe C types,
 *    a C identifier name, and simple parameter spellings);
 * 2. the name is a legal C identifier (a `$x` placeholder name is not);
 * 3. no typedef, struct/union/enum, label, statement-macro call, bit-field,
 *    goto, or `?` placeholder spelling appears that the packager has no
 *    contract for;
 * 4. every identifier the body uses is covered by the packager's declared
 *    contracts: selected definitions, evidence prototypes, evidence globals,
 *    emitted local declarations, fixed-width aliases, fixed function-like
 *    operators (sizeof/casts), the asm statement spelling, and the explicit
 *    syntax fallbacks this unit emits for unresolved externals;
 * 5. every `/* arguments unknown *​/` call argument list belongs to a callee
 *    whose only declared arity is unspecified (an unprototyped `()`
 *    fallback), so the call cannot contradict a known arity;
 * 6. the body's braces balance; and
 * 7. the body is exactly the producer text with only the signature removed:
 *    lines before the signature line may only be blank/comment/`#`
 *    (`body-prefix-unaccounted` otherwise), the body starts at the `{`
 *    ending the signature line or at the first whitespace/comment-skipped
 *    token after it (`body-start-unavailable` otherwise), and that brace
 *    closes exactly at the end of the text (only whitespace/comments after;
 *    `body-extent-unaccounted` for truncated or trailing text).
 *
 * Anything else stays on the syntax-only placeholder with its explicit
 * unresolved entry: the unit keeps `partial` and no binary fact is invented.
 */
const NON_TYPE_KEYWORDS = new Set(['return', 'else', 'case', 'goto', 'do', 'sizeof', 'break', 'continue', 'default']);
const DECL_LEADING_MODIFIERS = new Set(['static', 'const', 'volatile', 'register', 'restrict']);
const DECL_COMPOUND_INT_MODIFIERS = new Set(['unsigned', 'signed', 'long', 'short']);
const DECL_EXCLUDED_BASE_TYPES = new Set([
  'sizeof', 'offsetof', '_Alignof',
  'struct', 'union', 'enum', 'typedef',
  'return', 'else', 'case', 'goto', 'do', 'break', 'continue', 'default',
  'static', 'const', 'volatile', 'register', 'restrict', 'extern', 'inline',
]);

function isConstantArrayDimExpr(dim) {
  const s = String(dim ?? '').trim();
  if (!s) return true;
  let stripped = s.replace(/\bsizeof\s*\([^()]*\)/g, () => ' 1 ');
  stripped = stripped.replace(/\b0[xX][0-9A-Fa-f]+[uUlL]*\b/g, () => ' 1 ');
  stripped = stripped.replace(/\b0[bB][01]+[uUlL]*\b/g, () => ' 1 ');
  stripped = stripped.replace(/\b\d+[uUlL]*\b/g, () => ' 1 ');
  return !/[A-Za-z_]/.test(stripped);
}

function stripTopLevelInitializer(decl) {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < decl.length; i++) {
    const ch = decl[i];
    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;
    else if (ch === '=' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const prev = decl[i - 1] ?? '';
      const next = decl[i + 1] ?? '';
      if (prev !== '!' && prev !== '<' && prev !== '>' && next !== '=') {
        return decl.slice(0, i).trim();
      }
    }
  }
  return decl.trim();
}

function parseLocalDeclaration(segment, context) {
  let text = String(segment ?? '').trim();
  if (text.endsWith(';')) text = text.slice(0, -1).trim();
  if (!text) return null;

  let pos = 0;
  let sawCompoundInt = false;
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(text.slice(pos));
    if (!m) break;
    const word = m[1];
    // REG-TU-ALIGNAS-LOCAL (practical-faithful-tu.test.mjs): _Alignas(16)
    // uint8_t buf[16] declares buf. Keep the specifier in the emitted body
    // and accept only the alignment used by our stack declarations.
    if (word === '_Alignas') {
      const spec = /^_Alignas\s*\(\s*16\s*\)/.exec(text.slice(pos));
      if (!spec) return null;
      pos += spec[0].length;
      continue;
    }
    if (DECL_LEADING_MODIFIERS.has(word)) {
      pos += word.length;
      continue;
    }
    if (DECL_COMPOUND_INT_MODIFIERS.has(word)) {
      sawCompoundInt = true;
      pos += word.length;
      continue;
    }
    break;
  }

  while (pos < text.length && /\s/.test(text[pos])) pos++;
  let baseType = null;
  const baseMatch = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(text.slice(pos));
  if (baseMatch) {
    const candidate = baseMatch[1];
    const isValidBase = !DECL_EXCLUDED_BASE_TYPES.has(candidate)
      && (TYPE_LIKE_IDENTIFIERS.has(candidate) || context.knownAliases.has(candidate));
    if (isValidBase) {
      baseType = candidate;
      pos += candidate.length;
      while (pos < text.length) {
        while (pos < text.length && /\s/.test(text[pos])) pos++;
        const qm = /^(?:const|volatile|restrict)\b/.exec(text.slice(pos));
        if (!qm) break;
        pos += qm[0].length;
      }
    } else if (sawCompoundInt) {
      baseType = 'int';
    } else {
      return null;
    }
  } else if (sawCompoundInt) {
    baseType = 'int';
  } else {
    return null;
  }

  const rest = text.slice(pos).trim();
  if (!rest) return null;
  const parts = splitTopLevelCommas(rest);
  if (!parts.length) return null;

  const declarators = [];
  for (const rawDecl of parts) {
    if (!rawDecl) return null;
    const declHead = stripTopLevelInitializer(rawDecl);
    if (!declHead) return null;
    const fnPtrMatch = /^\s*(?:\*+\s*(?:(?:const|volatile|restrict)\s+)*)?\(\s*\*+\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\([^)]*\)\s*$/.exec(declHead);
    if (fnPtrMatch) {
      const name = fnPtrMatch[1];
      if (NON_TYPE_KEYWORDS.has(name) || KEYWORDS.has(name)) return null;
      declarators.push({ name, isPointer: true, isVla: false });
      continue;
    }
    let head = declHead;
    let hasPtrStar = false;
    while (true) {
      head = head.trimStart();
      if (head.startsWith('*')) {
        hasPtrStar = true;
        head = head.slice(1);
        continue;
      }
      const qm = /^(?:const|volatile|restrict)\b/.exec(head);
      if (qm) {
        head = head.slice(qm[0].length);
        continue;
      }
      break;
    }
    let hasArrayDim = false;
    let isVla = false;
    while (true) {
      const am = /\s*\[([^\]]*)\]\s*$/.exec(head);
      if (!am) break;
      hasArrayDim = true;
      if (!isConstantArrayDimExpr(am[1])) isVla = true;
      head = head.slice(0, am.index);
    }
    head = head.trim();
    if (!C_IDENTIFIER.test(head) || NON_TYPE_KEYWORDS.has(head) || KEYWORDS.has(head)) return null;
    declarators.push({
      name: head,
      isPointer: hasPtrStar || hasArrayDim || baseType === 'id',
      isVla,
    });
  }
  return declarators.length ? { baseType, declarators } : null;
}

function isLocalDeclarationStart(segment, context) {
  return parseLocalDeclaration(segment, context) !== null;
}

function extractStatementSegment(codeText, startPos) {
  let paren = 0;
  let bracket = 0;
  for (let i = startPos; i < codeText.length; i++) {
    const ch = codeText[i];
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      return codeText.slice(startPos, i);
    }
  }
  return codeText.slice(startPos);
}

function collectDeclaredLocals(codeText, context, declaredLocals, pointerLocals) {
  let hasVla = false;
  const registerDecl = (segment) => {
    const parsed = parseLocalDeclaration(segment, context);
    if (!parsed) return;
    for (const d of parsed.declarators) {
      declaredLocals.add(d.name);
      if (d.isPointer) pointerLocals.add(d.name);
      if (d.isVla) hasVla = true;
    }
  };

  // Scan `for (<init>; ...)` headers for loop-scoped declarations.
  for (const match of codeText.matchAll(/\bfor\s*\(/g)) {
    const openIdx = match.index + match[0].length - 1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = openIdx + 1; i < codeText.length; i++) {
      const ch = codeText[i];
      if (ch === '(') paren++;
      else if (ch === ')') {
        if (paren === 0) break;
        paren--;
      } else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '{') brace++;
      else if (ch === '}' && brace > 0) brace--;
      else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) {
        registerDecl(codeText.slice(openIdx + 1, i));
        break;
      }
    }
  }

  // Scan statements at block/statement boundaries.
  let parenDepth = 0;
  let bracketDepth = 0;
  let ternaryDepth = 0;
  let stmtStart = -1;
  for (let i = 0; i < codeText.length; i++) {
    const ch = codeText[i];
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth--; continue; }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { if (bracketDepth > 0) bracketDepth--; continue; }
    if (ch === '?') { ternaryDepth++; continue; }
    if (ch === ':') {
      if (ternaryDepth > 0) {
        ternaryDepth--;
      } else if (parenDepth === 0 && bracketDepth === 0) {
        stmtStart = i + 1;
      }
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && ternaryDepth === 0) {
      if (ch === '{' || ch === '}' || ch === ';') {
        if (stmtStart >= 0 && i > stmtStart) {
          registerDecl(codeText.slice(stmtStart, i));
        }
        stmtStart = i + 1;
      }
    }
  }
  return { hasVla };
}

function analyzeLabelsAndGotos(codeText, context) {
  const definedLabels = new Set();
  const labelTokenOffsets = new Set();
  let parenDepth = 0;
  let bracketDepth = 0;
  let ternaryDepth = 0;
  let atStmtBoundary = false;

  const validateAfterColon = (colonIdx) => {
    let nextPos = colonIdx + 1;
    while (nextPos < codeText.length && /\s/.test(codeText[nextPos])) nextPos++;
    if (nextPos >= codeText.length || codeText[nextPos] === '}') {
      return { ok: false, reason: 'label-syntax-unavailable' };
    }
    const nextStmt = extractStatementSegment(codeText, nextPos);
    if (isLocalDeclarationStart(nextStmt, context)) {
      return { ok: false, reason: 'label-syntax-unavailable' };
    }
    return { ok: true };
  };

  for (let i = 0; i < codeText.length; i++) {
    const ch = codeText[i];
    if (/\s/.test(ch)) continue;
    if (ch === '(') { parenDepth++; atStmtBoundary = false; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth--; atStmtBoundary = false; continue; }
    if (ch === '[') { bracketDepth++; atStmtBoundary = false; continue; }
    if (ch === ']') { if (bracketDepth > 0) bracketDepth--; atStmtBoundary = false; continue; }
    if (ch === '?') { ternaryDepth++; atStmtBoundary = false; continue; }
    if (ch === ':') {
      if (ternaryDepth > 0) ternaryDepth--;
      atStmtBoundary = false;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && ternaryDepth === 0) {
      if (ch === '{' || ch === '}' || ch === ';') {
        atStmtBoundary = true;
        continue;
      }
      if (atStmtBoundary && /[A-Za-z_]/.test(ch)) {
        const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(codeText.slice(i));
        const word = idMatch[0];
        const afterWord = i + word.length;
        if (word === 'case' && (afterWord >= codeText.length || !/[A-Za-z0-9_]/.test(codeText[afterWord]))) {
          let p = 0;
          let b = 0;
          let t = 0;
          let colonIdx = -1;
          for (let j = afterWord; j < codeText.length; j++) {
            const cj = codeText[j];
            if (cj === '(') p++;
            else if (cj === ')' && p > 0) p--;
            else if (cj === '[') b++;
            else if (cj === ']' && b > 0) b--;
            else if (cj === '?') t++;
            else if (cj === ':') {
              if (t > 0) t--;
              else if (p === 0 && b === 0) { colonIdx = j; break; }
            } else if (p === 0 && b === 0 && (cj === ';' || cj === '{' || cj === '}')) {
              break;
            }
          }
          if (colonIdx >= 0) {
            const chk = validateAfterColon(colonIdx);
            if (!chk.ok) return chk;
            i = colonIdx;
            atStmtBoundary = true;
            continue;
          }
        } else if (word === 'default') {
          let j = afterWord;
          while (j < codeText.length && /\s/.test(codeText[j])) j++;
          if (codeText[j] === ':' && codeText[j + 1] !== ':') {
            const chk = validateAfterColon(j);
            if (!chk.ok) return chk;
            i = j;
            atStmtBoundary = true;
            continue;
          }
        } else if (!KEYWORDS.has(word)) {
          let j = afterWord;
          while (j < codeText.length && /\s/.test(codeText[j])) j++;
          if (codeText[j] === ':' && codeText[j + 1] !== ':') {
            if (definedLabels.has(word)) {
              return { ok: false, reason: 'duplicate-label-unavailable' };
            }
            definedLabels.add(word);
            labelTokenOffsets.add(i);
            const chk = validateAfterColon(j);
            if (!chk.ok) return chk;
            i = j;
            atStmtBoundary = true;
            continue;
          }
        }
        i = afterWord - 1;
        atStmtBoundary = false;
        continue;
      }
    }
    atStmtBoundary = false;
  }

  let hasGoto = false;
  for (const match of codeText.matchAll(/\bgoto\b/g)) {
    hasGoto = true;
    let pos = match.index + 4;
    while (pos < codeText.length && /\s/.test(codeText[pos])) pos++;
    if (codeText[pos] === '*') return { ok: false, reason: 'goto-syntax-unavailable' };
    const targetMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(codeText.slice(pos));
    if (!targetMatch) return { ok: false, reason: 'goto-syntax-unavailable' };
    const target = targetMatch[1];
    if (!definedLabels.has(target)) return { ok: false, reason: 'goto-syntax-unavailable' };
    labelTokenOffsets.add(pos);
  }

  return { ok: true, hasGoto, definedLabels, labelTokenOffsets };
}

function hasStatementMacroCallShape(codeText, context) {
  for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^;()]*)\)\s*\(/g)) {
    const name = match[1];
    const inner = match[2];
    if (context.keywordsLike.has(name)) continue;
    if (TYPE_LIKE_IDENTIFIERS.has(name) || context.knownAliases.has(name)) continue;
    if (/^\s*\*+\s*(?:(?:const|volatile|restrict)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*$/.test(inner)) continue;
    return true;
  }
  return false;
}

const UNION_BITCAST_PREFIX = /\(\s*union\s*\{\s*(?:(uint32_t)\s+(u)\s*;\s*(float)\s+(f)|(uint64_t)\s+(u)\s*;\s*(double)\s+(f)|(float)\s+(f)\s*;\s*(uint32_t)\s+(u)|(double)\s+(f)\s*;\s*(uint64_t)\s+(u))\s*;\s*\}\s*\)\s*\{\s*\.\s*([uf])\s*=/g;

function maskAnonymousUnionBitcasts(codeText) {
  const chars = codeText.split('');
  const bitcastMemberTokenOffsets = new Set();
  for (const match of codeText.matchAll(UNION_BITCAST_PREFIX)) {
    const isUFirst = Boolean(match[1] || match[5]);
    const m1 = isUFirst ? 'u' : 'f';
    const m2 = isUFirst ? 'f' : 'u';
    const initMember = match[17];
    if (initMember !== m1) continue;

    const litOpenIdx = match.index + match[0].lastIndexOf('{');
    const headerCloseIdx = codeText.lastIndexOf(')', litOpenIdx);
    if (headerCloseIdx < match.index) continue;

    let braceDepth = 0;
    let parenDepth = 0;
    let litCloseIdx = -1;
    for (let i = litOpenIdx; i < codeText.length; i++) {
      const ch = codeText[i];
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth--;
        if (braceDepth === 0 && parenDepth === 0) { litCloseIdx = i; break; }
        if (braceDepth < 0) break;
      } else if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth < 0) break;
      }
    }
    if (litCloseIdx < 0) continue;

    const afterClose = codeText.slice(litCloseIdx + 1);
    const trailingMatch = /^(\s*\.\s*)([uf])\b/.exec(afterClose);
    if (!trailingMatch || trailingMatch[2] !== m2) continue;
    const trailingMemberOffset = litCloseIdx + 1 + trailingMatch[1].length;

    const firstSemi = codeText.indexOf(';', match.index);
    const secondSemi = firstSemi >= 0 ? codeText.indexOf(';', firstSemi + 1) : -1;
    if (firstSemi < 0 || secondSemi < 0 || secondSemi > headerCloseIdx) continue;
    let m1Offset = firstSemi - 1;
    while (m1Offset >= match.index && /\s/.test(codeText[m1Offset])) m1Offset--;
    let m2Offset = secondSemi - 1;
    while (m2Offset >= firstSemi && /\s/.test(codeText[m2Offset])) m2Offset--;
    const initDotIdx = codeText.indexOf('.', litOpenIdx);
    if (initDotIdx < 0) continue;
    let initMemberOffset = initDotIdx + 1;
    while (initMemberOffset < codeText.length && /\s/.test(codeText[initMemberOffset])) initMemberOffset++;

    if (codeText[m1Offset] !== m1 || codeText[m2Offset] !== m2 || codeText[initMemberOffset] !== m1) continue;

    bitcastMemberTokenOffsets.add(m1Offset);
    bitcastMemberTokenOffsets.add(m2Offset);
    bitcastMemberTokenOffsets.add(initMemberOffset);
    bitcastMemberTokenOffsets.add(trailingMemberOffset);

    for (let k = match.index; k <= headerCloseIdx; k++) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  }
  return { maskedCodeText: chars.join(''), bitcastMemberTokenOffsets };
}

function hasRawObjcMessageSyntax(codeText) {
  const len = codeText.length;
  for (let i = 0; i < len; i++) {
    if (codeText[i] !== '[') continue;
    // Check whether `[` appears in expression-start position (not C array subscript `expr[...]`).
    let prev = i - 1;
    while (prev >= 0 && /\s/.test(codeText[prev])) prev--;
    let exprStart = prev < 0;
    if (!exprStart) {
      const ch = codeText[prev];
      if (/[=(,;?:{[+\-*/%&|^!~<>]/.test(ch)) {
        exprStart = true;
      } else if (/[A-Za-z0-9_]/.test(ch)) {
        let start = prev;
        while (start > 0 && /[A-Za-z0-9_]/.test(codeText[start - 1])) start--;
        const word = codeText.slice(start, prev + 1);
        if (word === 'return' || word === 'case') exprStart = true;
      }
    }
    if (!exprStart) continue;
    // Find matching `]` and inspect top-level content inside `[...]`.
    let depth = 0;
    let close = -1;
    for (let j = i; j < len; j++) {
      if (codeText[j] === '[') depth++;
      else if (codeText[j] === ']') {
        depth--;
        if (depth === 0) { close = j; break; }
      }
    }
    if (close < 0) continue;
    const afterClose = codeText.slice(close + 1).trimStart();
    if (afterClose.startsWith('=') && !afterClose.startsWith('==')) continue;
    if (prev >= 0 && (codeText[prev] === '{' || codeText[prev] === ',')) {
      let pos = 0;
      let validChain = true;
      while (pos < afterClose.length) {
        while (pos < afterClose.length && /\s/.test(afterClose[pos])) pos++;
        if (afterClose[pos] === '.') {
          pos++;
          while (pos < afterClose.length && /\s/.test(afterClose[pos])) pos++;
          const fieldMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(afterClose.slice(pos));
          if (!fieldMatch) { validChain = false; break; }
          pos += fieldMatch[0].length;
        } else if (afterClose[pos] === '[') {
          let subDepth = 0;
          let subClosed = false;
          for (; pos < afterClose.length; pos++) {
            if (afterClose[pos] === '[') subDepth++;
            else if (afterClose[pos] === ']') {
              subDepth--;
              if (subDepth === 0) { pos++; subClosed = true; break; }
            }
          }
          if (!subClosed) { validChain = false; break; }
        } else {
          break;
        }
      }
      while (pos < afterClose.length && /\s/.test(afterClose[pos])) pos++;
      if (validChain && afterClose[pos] === '=' && afterClose[pos + 1] !== '=') continue;
    }
    const inner = codeText.slice(i + 1, close).trim();
    if (!inner) continue;
    // Detect `[receiver selector]` or `[receiver sel:arg ...]` at top level.
    let paren = 0;
    let bracket = 0;
    let topLevel = '';
    for (let k = 0; k < inner.length; k++) {
      const c = inner[k];
      if (c === '(') { if (paren === 0 && bracket === 0) topLevel += ' _P_ '; paren++; continue; }
      if (c === ')') { if (paren > 0) paren--; continue; }
      if (c === '[') { if (paren === 0 && bracket === 0) topLevel += ' _B_ '; bracket++; continue; }
      if (c === ']') { if (bracket > 0) bracket--; continue; }
      if (paren === 0 && bracket === 0) topLevel += c;
    }
    const compact = topLevel.trim();
    if (/[A-Za-z0-9_]+\s*:/.test(compact) && !compact.includes('?')) return true;
    if (/^(?:[*&!~+-]\s*)*(?:(?:[A-Za-z_][A-Za-z0-9_]*|_P_|_B_)(?:\s*(?:->|\.)\s*[A-Za-z_][A-Za-z0-9_]*|\s+_P_)*)\s+[A-Za-z0-9_][A-Za-z0-9_-]*(?:\s+[A-Za-z0-9_][A-Za-z0-9_-]*)*(?:\s*,|\s*$)/.test(compact)) return true;
  }
  return false;
}
const FIXED_TYPELIKE_OPERATORS = new Set(['sizeof', 'offsetof', '_Alignof']);
const ARGUMENTS_UNKNOWN = /\/\*\s*arguments\s+unknown\s*\*\//;

function identifierIsCovered(name, context) {
  if (context.keywordsLike.has(name)) return true;
  if (context.selectedNames.has(name)) return true;
  if (context.prototypeNames.has(name)) return true;
  if (context.declaredGlobals.has(name)) return true;
  if (context.functionWindowAliasNames?.has(name)) return true;
  if (context.declaredLocals.has(name)) return true;
  if (context.knownAliases.has(name)) return true;
  if (context.fallbackNames.has(name)) return true;
  if (context.hoistedHelperNames?.has(name)) return true;
  return false;
}

function bodyEligibilityContext({ prototypes, globals, fallbackDeclarations, selectedNames, synthesizedStructs = new Map(), headers = new Set(), hoistedHelperNames = new Set(), windowAliasNames = new Set(), typeDeclarations = new Set(), stdlibFunctionAddressNames = new Set() }) {
  const keywordsLike = new Set([...KEYWORDS, ...FIXED_TYPELIKE_OPERATORS, '__asm', 'asm', '__HEX_ANY_ARGS', 'NULL', 'true', 'false', 'NAN', 'INFINITY']);
  const prototypeNames = new Set();
  const variadicPrototypes = new Set();
  for (const row of prototypes) {
    if (!row?.declaration || !C_IDENTIFIER.test(String(row.name ?? ''))) continue;
    prototypeNames.add(String(row.name));
    if (/[ (]\.\.\.\)/.test(String(row.declaration))) variadicPrototypes.add(String(row.name));
  }
  const declaredGlobals = new Set();
  const declaredArrayGlobals = new Set();
  for (const row of globals) {
    if (row?.declaration && C_IDENTIFIER.test(String(row.name ?? ''))) {
      const gName = String(row.name);
      declaredGlobals.add(gName);
      if (row.liveBinding || /\[\s*\d*\s*\]\s*;/.test(String(row.declaration))) declaredArrayGlobals.add(gName);
    }
  }
  for (const aliasName of windowAliasNames) {
    if (C_IDENTIFIER.test(String(aliasName ?? ''))) declaredGlobals.add(String(aliasName));
  }
  const fallbackNames = new Set();
  const fallbackArrayGlobals = new Set();
  for (const declaration of fallbackDeclarations) {
    const match = /\b(?:int|uint64_t|uint8_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\)|\[\])\s*;/.exec(String(declaration));
    if (!match) continue;
    fallbackNames.add(match[1]);
    if (/\[\]\s*;/.test(String(declaration))) fallbackArrayGlobals.add(match[1]);
  }
  const knownAliases = new Set([...FIXED_WIDTH_ALIASES.keys(), ...FIXED_WIDTH_ALIASES.values(), ...EXTENDED_128_TYPE_ALIASES.keys(), 'id', '__int128', '__fp16', ...synthesizedStructs.keys()]);
  for (const [alias, typedefLine] of MAY_ALIAS_TYPEDEFS) {
    if (typeDeclarations.has(typedefLine)) knownAliases.add(alias);
  }
  if (headers.has('<stdint.h>')) { knownAliases.add('uintptr_t'); knownAliases.add('intptr_t'); }
  if (headers.has('<stddef.h>') || headers.has('<stdlib.h>') || headers.has('<string.h>') || headers.has('<stdio.h>')) { knownAliases.add('size_t'); }
  if (headers.has('<stddef.h>')) { knownAliases.add('ptrdiff_t'); }
  if (headers.has('<stdbool.h>')) { knownAliases.add('bool'); }
  if (headers.has('<setjmp.h>')) knownAliases.add('jmp_buf');
  const synthesizedStructFields = new Set();
  for (const fieldMap of synthesizedStructs.values()) {
    for (const fieldName of fieldMap.keys()) synthesizedStructFields.add(fieldName);
  }
  const unprototypedFallbacks = new Set();
  for (const name of fallbackNames) unprototypedFallbacks.add(name);
  const declaredLocals = new Set();
  const knownAritySelected = new Set();
  const pointerParamPositions = new Map();
  const knownArityBounds = new Map();
  for (const row of prototypes) {
    if (!row?.declaration || !C_IDENTIFIER.test(String(row.name ?? ''))) continue;
    const protoName = String(row.name);
    const ptrIdx = parsePointerParameterIndices(row.declaration);
    if (ptrIdx) pointerParamPositions.set(protoName, ptrIdx);
    const bounds = parseSignatureArity(row.declaration, protoName);
    if (bounds) knownArityBounds.set(protoName, bounds);
  }
  const stdlibHeaderFunctions = new Set();
  for (const [fnName, header] of TU_LIBRARY_HEADERS) {
    if (headers.has(header)) stdlibHeaderFunctions.add(fnName);
  }
  for (const fnName of stdlibFunctionAddressNames) {
    stdlibHeaderFunctions.add(fnName);
  }
  const synthesizedStructNames = new Set(synthesizedStructs.keys());
  return { keywordsLike, prototypeNames, variadicPrototypes, unprototypedFallbacks, knownAritySelected, knownArityBounds, pointerParamPositions, declaredGlobals, declaredArrayGlobals, fallbackNames, fallbackArrayGlobals, knownAliases, synthesizedStructNames, synthesizedStructFields, declaredLocals, selectedNames, stdlibHeaderFunctions, hoistedHelperNames, stdlibFunctionAddressNames };
}

// REG-TU-TPIDR-EL0 (audit-entry-tu-fixes.test.mjs). A function starting
// with this register prelude used to lose its body. Accept the exact block
// emitted by c_printer.cpp, never a caller-defined macro or inline assembly.
const TPIDR_READ = '__hex_read_tpidr_el0';
const TPIDR_GUARD = 'HEX_A64_TPIDR_EL0';
const TPIDR_PROVIDER = 'extern uint64_t __hex_read_tpidr_el0(void);';
const TPIDR_PRELUDE = `#ifndef HEX_A64_TPIDR_EL0
#define HEX_A64_TPIDR_EL0
#if defined(__aarch64__)
#define __hex_read_tpidr_el0() __extension__ ({ uint64_t __hex_tp; __asm__ volatile("mrs %0, tpidr_el0" : "=r"(__hex_tp) :: "memory"); __hex_tp; })
#else
/* Supply this thread's AArch64 TLS image base, with the original layout. */
${TPIDR_PROVIDER}
#endif
#endif`;

// PR #10308 / 5120583494: the printer puts verified extern call prototypes
// before its word typedef and FP definitions. Preserve the declarations for
// ordinary eligibility; do not treat preprocessor fragments as declarations.
function isPrinterCallDeclaration(line) {
  return /^extern\s/.test(line.trim()) && isHelperPreludeLine(line);
}

// REG-TU-ORDERED-FP (practical-faithful-tu.test.mjs). The C printer's
// typed FADD prelude used to be parsed as a second function body and
// "defined" as a callee. Account for the exact definitions, including
// operand order and the host fallback. Never hoist arbitrary inline asm.
function orderedFpSource(source) {
  if (!source.includes(' hex_ordered_')) return null;
  const lines = source.split(/\r?\n/);
  let i = 0;
  // PR #10308 / 5120583500: the exact word typedef (if present) remains
  // in adapted text for wordAliasSource to verify and remove *after* these
  // FP definitions; the alias must never bind an unrelated declaration.
  while (i < lines.length && (!lines[i].trim() || isStandardHeaderInclude(lines[i]) ||
    isPrinterCallDeclaration(lines[i]) || lines[i] === MAY_ALIAS_TYPEDEFS.get('__hex_alias_u64'))) ++i;
  const helper = /^static inline (float|double) (hex_ordered_(scvtf|fadd|fsub|fmul|fdiv)_\w+)\(/;
  // A guarded printer prelude (e.g. NEON) can precede this block.
  // Preserve the entire prefix for the usual eligibility checks. Only
  // the exact FP definitions are private to the following function.
  if (lines[i]?.startsWith('#ifndef HEX_A64_')) {
    i = lines.findIndex((line, n) => lines[n - 1] === '#endif' && helper.test(line));
    if (i < 0) return null;
  }
  const start = i;
  const blocks = new Map();
  const operators = { fadd:'+', fsub:'-', fmul:'*', fdiv:'/' };
  while (i < lines.length) {
    const m = helper.exec(lines[i]);
    if (!m) break;
    const [, type, name, op] = m;
    if (blocks.size >= 5 || blocks.has(name)) return null;
    const lane = type === 'float' ? '%s' : '%d';
    const cvt = op === 'scvtf';
    const args = cvt ? 'int32_t a' : `${type} a, ${type} b`;
    const asm = cvt ? `"scvtf ${lane}0, %w1" : "=w"(r) : "r"(a)`
      : `"${op} ${lane}0, ${lane}1, ${lane}2" : "=w"(r) : "w"(a), "w"(b)`;
    const expected = [
      `static inline ${type} ${name}(${args}) {`,
      '#if defined(__aarch64__)', `    ${type} r;`,
      `    __asm__ volatile(${asm});`, '    return r;', '#else',
    ];
    if (cvt) {
      expected.push('    volatile int32_t x = a;');
      if (lines[i + expected.length] === `    return (${type})x;`) expected.push(`    return (${type})x;`);
      else expected.push(`    volatile ${type} r = (${type})x;`, '    return r;');
    } else {
      expected.push(`    volatile ${type} x = a, y = b, r = x ${operators[op]} y;`,
        '    return r; /* Host NaN priority is target-specific. */');
    }
    expected.push('#endif', '}');
    if (!expected.every((line, offset) => line === lines[i + offset])) return null;
    blocks.set(name, { text:expected.join('\n'), arity:cvt ? 1 : 2 });
    i += expected.length;
  }
  if (!blocks.size || !looksLikeSignature(lines[i])) return null;
  const functionText = lines.slice(i).join('\n');
  if (!extractFaithfulBodyText(functionText).ok) return null;
  const adapted = [...lines.slice(0, start), functionText].join('\n');
  // Only retain used helpers. Unused static definitions otherwise conflict
  // with real declarations in another function and trigger -Wunused-function.
  const calls = new Set(callLikeCallees(functionText, declarationBearingText(functionText)));
  for (const name of blocks.keys()) if (!calls.has(name)) blocks.delete(name);
  return { adapted, blocks };
}

// REG-TU-WORD-ALIAS. Only consume the printer's exact file-scope
// contract. aliasContractsForText owns the single shared declaration.
function wordAliasSource(source) {
  const line = MAY_ALIAS_TYPEDEFS.get('__hex_alias_u64') + '\n';
  const text = source.replace(/\r\n/g, '\n');
  const start = text.indexOf(line);
  if (start < 0 || (start && text[start - 1] !== '\n')) return null;
  const prefix = text.slice(0, start);
  const headers = prefix.endsWith(TPIDR_PRELUDE + '\n')
    ? prefix.slice(0, -TPIDR_PRELUDE.length - 1) : prefix;
  const rest = text.slice(start + line.length);
  if (!looksLikeSignature(rest.split('\n', 1)[0]) || rest.includes(line)) return null;
  const adapted = prefix + rest;
  // REG-TU-WORD-ENTRY. Leave validation of entry declarations and
  // matching register initializers to the normal entry-context parser.
  if (!headers.split('\n').every(row => !row.trim() || isStandardHeaderInclude(row) || isPrinterCallDeclaration(row)) &&
      !arm64EntryContext(adapted)) return null;
  return adapted;
}

function arm64ThreadPointerSource(source) {
  if (!source.includes(TPIDR_GUARD)) return null;
  const text = source.replace(/\r\n/g, '\n');
  const start = text.indexOf(TPIDR_PRELUDE + '\n');
  if (start < 0 || (start && text[start - 1] !== '\n')) return null;
  const prefix = text.slice(0, start);
  if (!prefix.split('\n').every(line => !line.trim() || isStandardHeaderInclude(line))) return null;
  const rest = text.slice(start + TPIDR_PRELUDE.length + 1);
  if (!looksLikeSignature(rest.split('\n', 1)[0]) || rest.includes('#') || rest.includes(TPIDR_GUARD)) return null;
  const body = extractFaithfulBodyText(rest);
  if (!body.ok) return null;
  const code = declarationBearingText(body.bodyText);
  // A local prototype such as uint64_t __hex_read_tpidr_el0(); would
  // also expand the macro. Require every use to be a zero-argument read
  // in an expression, counting only tokens outside comments and strings.
  const uses = code.match(/\b__hex_read_tpidr_el0\b/g);
  const calls = code.match(/(?:\breturn|[=(),?:+\/&|^!~-])\s*__hex_read_tpidr_el0\(\)/g);
  if (!uses || calls?.length !== uses.length) return null;
  return prefix + rest;
}

// #10016: a visible escaped FP/LR stack save needs its caller's actual
// entry state. Keep the generated body as a partial external-provider unit;
// never fabricate values, additional public arguments, or a complete ABI.
const ARM64_ENTRY_DECL = 'extern uint64_t __hex_entry_register(uint32_t); // implicit register value at entry';
function arm64EntryContext(source) {
  const lines = source.split(/\r?\n/);
  const marker = lines.findIndex((line) => line === ARM64_ENTRY_DECL);
  if (marker < 0 || !lines.slice(0, marker).every((line) => !line.trim() || isStandardHeaderInclude(line))) return null;
  const declarations = new Map();
  let end = marker + 1;
  for (; end < lines.length; ++end) {
    const match = /^(extern (?:u?int(?:32|64)_t|void) (sub_[0-9A-Fa-f]+)\(\);)$/.exec(lines[end]);
    if (!match) break;
    if (declarations.has(match[2])) return null;
    declarations.set(match[2], match[1]);
  }
  if (!looksLikeSignature(lines[end] ?? '')) return null;
  const adapted = [...lines.slice(0, marker), ...lines.slice(end)].join('\n');
  const body = extractFaithfulBodyText(adapted);
  if (!body.ok) return null;
  const code = declarationBearingText(body.bodyText);
  const uses = [...code.matchAll(/\b__hex_entry_register\b/g)];
  const initializers = [...code.matchAll(/\buint64_t\s+in_x(29|30)\s*=\s*(__hex_entry_register)\(\s*\1\s*\)\s*;/g)];
  if (!uses.length || uses.length !== initializers.length ||
      new Set(initializers.map((m) => m[1])).size !== uses.length ||
      !initializers.every((m, i) => uses[i].index === m.index + m[0].indexOf(m[2]))) return null;
  return { adapted, declarations };
}

// REG-TU-IR-GLOBAL (reg-ir-v2-unk-symbol-name.test.mjs). An immutable
// initializer has its own braces, before the signature. Hoist exactly the
// forms printed by materializeIrV2UnkGlobals, retaining every byte. Keep
// writable imports bound to their asm label and macros local to each body.
// Constructors, unrelated declarations and ambiguous aliases stay unhandled.
function irStoragePrelude(text) {
  const guardDeclaration = 'extern unsigned long __stack_chk_guard;';
  if (!text.includes('__hex_live_') && !text.includes('_Alignas(16) static const uint8_t ') &&
      !text.includes(guardDeclaration)) return null;
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && (isStandardHeaderInclude(lines[i]) ||
      isReemittedPreludeDeclaration(lines[i]) || isIdTypedefPreludeDeclaration(lines[i]) ||
      isHelperPreludeLine(lines[i]) || !lines[i].trim())) ++i;
  const start = i;
  const objects = [], aliases = [], names = new Set(), readBounds = new Map();
  while (i < lines.length) {
    const live = /^extern unsigned char (__hex_live_([a-f0-9]{1,16}))\[\] __asm__\("unk_\2"\); \/\* single-image link: bind VA 0x\2 to live storage \*\/$/.exec(lines[i]);
    const ro = /^_Alignas\(16\) static const uint8_t ((?:__hex_unk_ro_|unk_)([a-fA-F0-9]{1,16}))\[([1-9]\d{0,4})\] = \{(.*)$/.exec(lines[i]);
    if (!live && !ro) break;
    const [, name, hex] = live || ro;
    const address = BigInt('0x' + hex);
    const prefix = live ? 0 : Number(address & 15n);
    const direct = name.startsWith('unk_');
    if (!address || names.has(name) || (direct && prefix)) return null;
    names.add(name);
    const begin = i++;
    let size = null;
    if (ro) {
      const count = Number(ro[3]);
      size = count - prefix;
      if (size <= 0 || size > 65536 || address + BigInt(size) > 1n << 64n) return null;
      // Exactly one byte token per element, including the alignment padding.
      let bytes;
      if (count <= 16) {
        if (!ro[4].startsWith(' ') || !ro[4].endsWith(' };')) return null;
        bytes = ro[4].slice(1, -3);
      } else {
        const rows = Math.ceil(count / 16);
        if (ro[4] || lines[i + rows] !== '};') return null;
        bytes = lines.slice(i, i + rows).join('\n').replace(/\n    /g, ' ').slice(4);
        if (!lines[i].startsWith('    ')) return null;
        i += rows + 1;
      }
      const values = bytes.split(', ');
      if (values.length !== count || values.some((b, j) => j < prefix ? b !== '0x00' : !/^0x[0-9a-f]{2}$/.test(b))) return null;
    }
    const declaration = lines.slice(begin, i).join('\n');
    if (ro) readBounds.set(name, direct ? size : size + prefix);
    let extent = size ?? 1;
    if (!direct) {
      let first = true;
      while (i < lines.length) {
        const m = /^#define ([A-Za-z_]\w*) \((\w+) \+ (0|[1-9]\d{0,4})\)$/.exec(lines[i]);
        if (!m || m[2] !== name) break;
        const offset = Number(m[3]) - prefix;
        // The producer may restore a symbol name, preserving the independent
        // address in the backing identifier and the asm label. Synthetic
        // aliases must still agree exactly with that address and offset.
        const numeric = /^unk_([0-9a-fA-F]{1,16})$/.exec(m[1]);
        if (names.has(m[1]) || offset < 0 || offset >= (size ?? 65536) || (first && offset !== 0) ||
            (numeric ? address + BigInt(offset) !== BigInt('0x' + numeric[1])
              : /^unk_/.test(m[1]) || isReservedGlobalSymbolName(m[1]) || KEYWORDS.has(m[1]))) return null;
        names.add(m[1]);
        if (ro) readBounds.set(m[1], size - offset);
        extent = Math.max(extent, offset + 1);
        aliases.push({ aliasName:m[1], baseLabel:name, offset, defineLine:lines[i++], undefLine:`#undef ${m[1]}` });
        first = false;
      }
      if (first) return null;
    }
    // REG-ELF-BSS-COMMON (ir-v2-elf-relocation.test.mjs). A direct
    // writer can have a standalone default. Drop the complete, canonical
    // block for this VA only. Keep the TU's external binding requirement.
    if (live && lines[i] === '#ifndef HEX_EXTERNAL_BSS /* hex: shared output */') {
      const bytes = /,([1-9]\d{0,4}),/.exec(lines[i+1])?.[1];
      if (objects.length || aliases.length !== 1 || !bytes || Number(bytes) > 65536 ||
          lines[i+1] !== bssCommonDeclaration(address, Number(bytes)) ||
          lines[i+2] !== '#endif /* hex: shared output */') return null;
      i += 3;
    }
    objects.push({ name, address, live:!!live, end:address + BigInt(extent), size, declaration });
  }
  // REG-TYPED-GUARD-GOT: the guard has a named external owner. Its
  // former GOT page is not a storage address for the guard itself.
  const guard = lines[i] === guardDeclaration ? lines[i++] : null;
  if (guard) {
    if (names.has('__stack_chk_guard')) return null;
    names.add('__stack_chk_guard');
  }
  if (!objects.length && !guard) return null;
  const adapted = [...lines.slice(0, start), ...lines.slice(i)].join('\n');
  if (!extractFaithfulBodyText(adapted).ok) return null;
  return { objects, aliases, names, readBounds, adapted, guard };
}

// REG-ELF-LIVE-EVIDENCE: an import from the native producer can
// point into the same BSS array as a named legacy getter. Rebase only
// if a unique live owner contains every advertised address. Otherwise
// retain the independent VA import and its explicit link requirement.
function shareLiveBindings(preludes, globals) {
  const owners = globals.filter(g => g.liveBinding && g.declaration && g.size);
  if (!owners.length) return;
  for (const storage of preludes) {
    if (!storage) continue;
    // Only rebase with a complete access-width witness. A VA may be
    // the final byte of a symbol, yet an indexed or wider use may reach
    // beyond it. Retain the separate import in that case.
    const body = declarationBearingText(extractFaithfulBodyText(storage.adapted).bodyText);
    const load = /^\s*\{\s*return\s+\*\(\s*(u?int(?:8|16|32|64)_t|float|double)\s*\*\s*\)\s*([A-Za-z_]\w*)\s*;\s*\}\s*$/.exec(body);
    const byte = /^\s*\{\s*return\s+([A-Za-z_]\w*)\[0\]\s*;\s*\}\s*$/.exec(body);
    if (!load && !byte) continue;
    const access = load ? load[2] : byte[1];
    const width = load ? mayAliasSpecForCType(load[1]).width : 1;
    storage.objects = storage.objects.filter(obj => {
      if (obj.size != null) return true;
      const found = owners.filter(g => BigInt(g.address) <= obj.address && obj.end <= BigInt(g.address) + BigInt(g.size));
      if (found.length !== 1 || storage.names.has(found[0].name)) return true;
      const owner = found[0];
      const offset = obj.address - BigInt(owner.address);
      const used = storage.aliases.find(a => a.baseLabel === obj.name && a.aliasName === access);
      if (!used || offset + BigInt(used.offset + width) > BigInt(owner.size)) return true;
      for (const alias of storage.aliases) {
        if (alias.baseLabel !== obj.name) continue;
        alias.baseLabel = owner.name;
        alias.defineLine = `#define ${alias.aliasName} (${owner.name} + ${offset + BigInt(alias.offset)})`;
      }
      storage.names.delete(obj.name);
      return false;
    });
  }
}

// Two snapshots of overlapping bytes must never become independent C
// objects. Equal declarations share storage, all other overlaps fail closed.
function conflictingIrStorage(preludes, globals) {
  if (!preludes.some(Boolean)) return new Set();
  const ranges = globals.filter(g => g.certainty !== 'overlaid-storage').map(g => ({
    live:g.liveBinding, address:BigInt(g.address), end:BigInt(g.address) + (declaredGlobalByteExtent(g.declaration) ?? BigInt(g.size || 1)),
  }));
  for (const prelude of preludes) if (prelude) ranges.push(...prelude.objects);
  ranges.sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
  const conflicts = new Set();
  let active;
  for (const row of ranges) {
    if (active && active.end > row.address && !(active.live && row.live) &&
        (row.declaration !== active.declaration || conflicts.has(active.name))) {
      if (active.name) conflicts.add(active.name);
      if (row.name) conflicts.add(row.name);
    }
    if (!active || active.end < row.end) active = row;
  }
  return conflicts;
}

// REG-TU-IR-ACCESS (reg-ir-v2-unk-symbol-name.test.mjs). The storage
// element type is a byte, even when the producer prints a word read.
// Retain the same width, signedness and full address expression. Only
// change the type token of an immediate memory access to the existing
// GNU C alignment-one, may_alias typedef. Never edit literals/comments.
function storageAccessBody(body, storage, declarations, headers, unresolvedRows) {
  const code = declarationBearingText(body);
  const access = /\*\(\s*(u?int(?:16|32|64)_t|float|double)\s*\*\s*\)\s*(?:\(\s*\(\s*(?:uint64_t|uintptr_t)\s*\)\s*)?([A-Za-z_]\w*)\b/g;
  const proven = new Set();
  let result = '', pos = 0;
  for (const m of code.matchAll(access)) {
    if (!storage.names.has(m[2])) continue;
    const { ptrType:type, width } = mayAliasSpecForCType(m[1]);
    const atName = m.index + m[0].length - m[2].length;
    if (storage.readBounds.get(m[2]) >= width &&
        /^\s*;/.test(code.slice(atName + m[2].length)) &&
        /\breturn\s*$/.test(code.slice(0, m.index))) proven.add(atName);
    const at = m.index + m[0].indexOf(m[1]);
    declarations.add(MAY_ALIAS_TYPEDEFS.get(type));
    headers.add('<stdint.h>');
    result += body.slice(pos, at) + type;
    pos = at + m[1].length;
  }
  // Only direct, bounded reads prove complete use of an immutable
  // snapshot. Preserve other source (including escapes) with its unmet
  // storage requirement explicit. Live imports are already unresolved.
  const pending = new Set();
  for (const m of code.matchAll(/\b[A-Za-z_]\w*\b/g)) {
    const bound = storage.readBounds.get(m[0]);
    if (bound == null || proven.has(m.index)) continue;
    const byte = /^\[(0|[1-9]\d{0,4})\]\s*;/.exec(code.slice(m.index + m[0].length));
    if (byte && Number(byte[1]) < bound && /\breturn\s*$/.test(code.slice(0, m.index))) continue;
    pending.add(m[0]);
  }
  for (const name of pending) unresolvedRows.push(unresolved('unresolved-global-use', name, 'unverified-immutable-storage-access'));
  return result + body.slice(pos);
}

// REG-TU-JUMP-CONTEXT: C 7.13.1.1 does not allow a setjmp macro in
// an initializer or return expression. Preserve the original body as
// evidence, but do not claim such a unit is complete. Restrict verified
// uses to simple controlling expressions over a known jmp_buf.
function jumpContextIssue(signature, body) {
  const code = declarationBearingText(body);
  if (!/\b_?setjmp\s*\(/.test(code)) {
    if (/\b_?setjmp\b/.test(code)) return 'unverified-jump-buffer';
    return /\blongjmp\b/.test(code) ? 'unverified-jump-target' : null;
  }
  const initialized = new Set();
  // REG-TU-JUMP-LIFETIME: only a parameter or an earlier top-level
  // declaration in this function attests to the buffer binding. Decline
  // to infer shadowing through nested scopes or arbitrary declarators.
  const parameters = new Set([...signature.matchAll(/\bjmp_buf\s+([A-Za-z_]\w*)\s*(?=[,)])/g)].map(m => m[1]));
  for (const m of code.matchAll(/\b(_?setjmp)\s*\(/g)) {
    const rest = code.slice(m.index);
    const call = /^_?setjmp\s*\(\s*([A-Za-z_]\w*)\s*\)/.exec(rest);
    const before = code.slice(1, m.index);
    if (!call || /[{}]/.test(before)) return 'unverified-jump-buffer';
    const local = new RegExp(`(?:^|;)\\s*jmp_buf\\s+${call[1]}\\s*;`).test(before);
    if (parameters.has(call[1]) === local) return 'unverified-jump-buffer';
    initialized.add(call[1]);
    const control = /\b(?:if|while|switch)\s*\(\s*(!?)\s*$/.exec(code.slice(0, m.index));
    const tail = rest.slice(call[0].length);
    if (!control || !(control[1] ? /^\s*\)/ : /^\s*(?:(?:==|!=|<|>|<=|>=)\s*0\s*)?\)/).test(tail)) {
      return 'unsupported-setjmp-context';
    }
  }
  // REG-TU-JUMP-TARGET: accept only the small control-flow shape for
  // which the save dominates the matching jump. This also excludes
  // indirect calls, assignments through aliases, and clobbered locals
  // without trying to enumerate every possible C side effect.
  for (const m of code.matchAll(/\blongjmp\s*\(/g)) {
    const arg = /^\s*([A-Za-z_]\w*)\s*,/.exec(code.slice(m.index + m[0].length));
    if (!arg || !initialized.has(arg[1])) return 'unverified-jump-target';
  }
  const save = /^\{\s*(?:jmp_buf\s+([A-Za-z_]\w*)\s*;\s*)?if\s*\(\s*_?setjmp\s*\(\s*([A-Za-z_]\w*)\s*\)\s*\)\s*return\s+\d+\s*;\s*/.exec(code);
  if (!save || (save[1] && save[1] !== save[2]) || !code.endsWith('}')) return 'unverified-returns-twice-state';
  const tail = code.slice(save[0].length, -1).trim();
  if (/^return\s+\d+\s*;$/.test(tail)) return null;
  const jump = /^(?:if\s*\(\s*([A-Za-z_]\w*)\s*\)\s*)?longjmp\s*\(\s*([A-Za-z_]\w*)\s*,\s*\d+\s*\)\s*;\s*(return\s+\d+\s*;)?$/.exec(tail);
  if (!jump || jump[2] !== save[2] ||
      (jump[1] && (!jump[3] || !new RegExp(`\\bint\\s+${jump[1]}\\s*[,)]`).test(signature)))) {
    return 'unverified-returns-twice-state';
  }
  return null;
}

function faithfulBodyEligibility(fn, context) {
  const original = String(fn?.pseudocode ?? fn?.source ?? '');
  if (!original.trim()) return { eligible:false, reason:'body-empty' };
  if (fn?.lossReasons?.includes('opaque-external-branch') || /\b__hex_unresolved_external_branch\s*\(/.test(declarationBearingText(original))) {
    return { eligible:false, reason:'opaque-external-branch' };
  }
  if (fn?.lossReasons?.includes('unmodeled-arm64-wide-integer-return')) {
    return { eligible:false, reason:'unmodeled-arm64-wide-integer-return' };
  }
  const signature = safeSignatureDeclaration(fn?.originalSignature ?? fn?.signature, context.synthesizedStructNames);
  if (!signature) return { eligible:false, reason:'signature-unprovable' };
  const name = String(fn?.renderedName ?? fn?.name ?? '');
  if (!C_IDENTIFIER.test(name)) return { eligible:false, reason:'name-not-c-identifier' };
  const extracted = extractFaithfulBodyText(original);
  if (!extracted.ok) return { eligible:false, reason:extracted.reason };
  const bodyText = extracted.bodyText;
  if (!bodyText.startsWith('{')) return { eligible:false, reason:'body-start-unavailable' };
  if (!hasBalancedBraces(bodyText)) return { eligible:false, reason:'body-braces-unbalanced' };
  // REG-TU-JUMP-TARGET: (longjmp)(...) is a function call too. Feed
  // it through the same identifier and arity checks, preserving offsets
  // and the original emitted body. setjmp itself may be a macro.
  const rawCodeText = declarationBearingText(bodyText).replace(
    /\(\s*longjmp\s*\)(?=\s*\()/g, text => text.replace(/[()]/g, ' '));
  const { maskedCodeText: codeText, bitcastMemberTokenOffsets } = maskAnonymousUnionBitcasts(rawCodeText);
  if (/\b(?:typedef|struct|union|enum)\b/.test(codeText)) return { eligible:false, reason:'typelike-declaration-unavailable' };
  const labelAnalysis = analyzeLabelsAndGotos(codeText, context);
  if (!labelAnalysis.ok) return { eligible:false, reason:labelAnalysis.reason };
  if (hasStatementMacroCallShape(codeText, context)) return { eligible:false, reason:'statement-macro-call-shape' };
  if (/\b(?!case\b)[A-Za-z_][A-Za-z0-9_]*\s+\d+\s*:/.test(codeText)) return { eligible:false, reason:'bitfield-syntax-unavailable' };
  if (/\?\s*=/.test(codeText) || /=\s*\?\b/.test(codeText) || /\(\s*\?\s*[,)]/.test(codeText)) return { eligible:false, reason:'producer-placeholder-expression' };
  if (hasRawObjcMessageSyntax(codeText)) return { eligible:false, reason:'objc-message-syntax-unavailable' };
  if (/\b(?:__asm__|__asm|asm)\b/.test(codeText)) return { eligible:false, reason:'asm-syntax-unavailable' };
  if (codeText.includes('$')) return { eligible:false, reason:'dollar-identifier-unavailable' };
  // Local declarations inside the body are part of the body's own evidence;
  // accept the spellings the producer emits for them and mark them covered.
  const declaredLocals = context.declaredLocals;
  declaredLocals.clear();
  const pointerLocals = new Set();
  const sigOpen = signature.indexOf('(');
  const sigClose = signature.lastIndexOf(')');
  if (sigOpen >= 0 && sigClose > sigOpen) {
    for (const group of signature.slice(sigOpen + 1, sigClose).split(',')) {
      const value = group.trim();
      if (!value || /^void$/i.test(value)) continue;
      const param = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
      if (param?.[2]) {
        declaredLocals.add(param[2]);
        if (param[1].includes('*') || /(?:^|\s)id(?:\s|$)/.test(param[1])) pointerLocals.add(param[2]);
      }
    }
  }
  const { hasVla } = collectDeclaredLocals(codeText, context, declaredLocals, pointerLocals);
  // PR #10074 review (HeyDeer 4959426748 / Devin 4959461000): a window alias
  // `#define elem (*(T *)((uint8_t *)a1 + 0x4))` names its base object `a1`
  // at the point of EXPANSION, so a parameter or local `a1` of this function
  // would silently replace the global. Withhold the body instead.
  for (const base of context.functionWindowAliasBases || []) {
    if (declaredLocals.has(base)) return { eligible:false, reason:`window-alias-base-shadowed:${base}` };
  }
  if (labelAnalysis.hasGoto && hasVla) return { eligible:false, reason:'goto-syntax-unavailable' };
  // A `/* arguments unknown */` call site has no recovered argument count.
  // declarationBearingText erases that comment, so an arity-unknown site
  // becomes an empty argument list; detect it on the raw body (comment
  // present) and conservatively treat every empty-args call to a callee with
  // a known arity as an arity-unknown site as well.  Keep the body faithful
  // only when the callee's declaration cannot contradict that arity: exactly
  // the unprototyped `()` declarations and the variadic prototypes, whose own
  // evidence stays explicit either way.
  const arityUnknownCalls = new Set();
  for (const match of bodyText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^();]*)\)/g)) {
    if (ARGUMENTS_UNKNOWN.test(match[2])) arityUnknownCalls.add(match[1]);
  }
  for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)/g)) {
    if (context.keywordsLike.has(match[1])) continue;
    const bounds = context.knownArityBounds?.get(match[1]);
    if (bounds && bounds.min === 0 && bounds.max === 0) continue;
    const openIdx = match.index + match[0].indexOf('(');
    const closeIdx = match.index + match[0].length - 1;
    const rawInner = bodyText.slice(openIdx + 1, closeIdx);
    if (!hasNonCommentContent(rawInner)) arityUnknownCalls.add(match[1]);
  }
  for (const callee of arityUnknownCalls) {
    if (context.unprototypedFallbacks.has(callee)) continue;
    if (context.prototypeNames.has(callee) && !context.variadicPrototypes.has(callee)) {
      return { eligible:false, reason:`arity-unknown-call-contradicts-prototype:${callee}` };
    }
    if (context.knownAritySelected.has(callee)) {
      return { eligible:false, reason:`arity-unknown-call-contradicts-selected-signature:${callee}` };
    }
    if (context.stdlibHeaderFunctions?.has(callee)) {
      return { eligible:false, reason:`arity-unknown-call-contradicts-stdlib:${callee}` };
    }
  }
  if (context.knownArityBounds?.size) {
    for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const callee = match[1];
      if (context.keywordsLike.has(callee) || TYPE_LIKE_IDENTIFIERS.has(callee)) continue;
      const bounds = context.knownArityBounds.get(callee);
      if (!bounds) continue;
      const before = codeText.slice(0, match.index).trimEnd();
      if (before.endsWith('->') || before.endsWith('.')) continue;
      const openIdx = match.index + match[0].length - 1;
      if (isFunctionPointerCastOrDeclAfterParen(codeText.slice(openIdx + 1))) continue;
      const callInfo = extractCallArgCount(codeText, bodyText, openIdx);
      if (!callInfo || callInfo.argCount === null) continue;
      if (callInfo.argCount < bounds.min || callInfo.argCount > bounds.max) {
        return { eligible:false, reason:`call-arity-mismatch:${callee}` };
      }
    }
  }
  if (context.pointerParamPositions?.size) {
    for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const callee = match[1];
      const ptrIdx = context.pointerParamPositions.get(callee);
      if (!ptrIdx) continue;
      const before = codeText.slice(0, match.index).trimEnd();
      if (before.endsWith('->') || before.endsWith('.')) continue;
      const openIdx = match.index + match[0].length - 1;
      const args = extractCallArguments(codeText, openIdx);
      if (!args) continue;
      for (const idx of ptrIdx) {
        if (idx >= args.length) continue;
        if (!isPointerTypedArgExpr(args[idx], pointerLocals)) {
          return { eligible:false, reason:`call-pointer-arg-mismatch:${callee}` };
        }
      }
    }
  }
  // A global whose type evidence is missing is declared as a byte array
  // (`extern uint8_t name[]`).  That contract supports element access,
  // address-of, and sizeof only: any other usage (scalar read, assignment,
  // compound update, increment) needs the global's real type, which is
  // exactly the missing evidence.  Keep such bodies on the placeholder.
  for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const name = match[1];
    if (!context.fallbackArrayGlobals.has(name) || context.functionWindowAliasNames?.has(name)) continue;
    const after = codeText.slice(match.index + name.length);
    if (/^\s*\[/.test(after)) continue;
    const before = codeText.slice(0, match.index);
    if (/(?:^|[^&])&\s*\(*\s*$/.test(before)) continue;
    if (/\bsizeof\s*\(*\s*$/.test(before)) continue;
    return { eligible:false, reason:`global-byte-array-fallback-usage-unsupported:${name}` };
  }
  // N2: declared array globals (`extern T arr[N];` or `extern uint8_t arr[];`)
  // are non-modifiable lvalues in C — reject bare scalar writes/increments
  // (`arr++`, `++arr`, `arr = ...`, `arr += ...`) so uncompilable C is never
  // emitted as `syntaxOnly: false`.
  if (context.declaredArrayGlobals?.size) {
    for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const name = match[1];
      if (!context.declaredArrayGlobals.has(name) || context.declaredLocals.has(name) || context.functionWindowAliasNames?.has(name)) continue;
      const before = codeText.slice(0, match.index).trimEnd();
      if (before.endsWith('->') || before.endsWith('.')) continue;
      const after = codeText.slice(match.index + name.length);
      if (/^\s*\[/.test(after)) continue;
      if (/^\s*(?:\+\+|--|(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(after) || /(?:\+\+|--)$/.test(before)) {
        return { eligible:false, reason:`array-global-scalar-write-unsupported:${name}` };
      }
    }
  }
  for (const match of codeText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    if (labelAnalysis.labelTokenOffsets.has(match.index) || bitcastMemberTokenOffsets.has(match.index)) continue;
    const name = match[1];
    const before = codeText.slice(0, match.index).trimEnd();
    const after = codeText.slice(match.index + name.length);
    const isMemberAccess = before.endsWith('->') || before.endsWith('.');
    const isPureCallPos = /^\s*\(/.test(after)
      && !isFunctionPointerCastOrDeclAfterParen(after.replace(/^\s*\(/, ''))
      && !isMemberAccess
      && !context.keywordsLike.has(name)
      && !TYPE_LIKE_IDENTIFIERS.has(name);
    if (isPureCallPos) {
      if (
        context.selectedNames.has(name)
        || context.prototypeNames.has(name)
        || context.fallbackNames.has(name)
        || context.hoistedHelperNames?.has(name)
        || context.stdlibHeaderFunctions?.has(name)
        || SAFE_COMPILER_BUILTINS.has(name)
      ) {
        continue;
      }
      return { eligible:false, reason:`uncovered-identifier:${name}` };
    }
    if (identifierIsCovered(name, context)) continue;
    if (isMemberAccess && context.synthesizedStructFields?.has(name)) continue;
    if (context.stdlibHeaderFunctions?.has(name)) {
      const isCallPos = /^\s*\(/.test(after);
      const isAddrOfPos = before.endsWith('&') && !before.endsWith('&&');
      const isFnPtrCastPos = /\(\s*[^()]*\(\s*\*\s*\)\s*\([^()]*\)\s*\)$/.test(before);
      const isRecordedFnAddr = context.stdlibFunctionAddressNames?.has(name);
      if (isCallPos || isAddrOfPos || isFnPtrCastPos || isRecordedFnAddr) continue;
    }
    return { eligible:false, reason:`uncovered-identifier:${name}` };
  }
  return { eligible:true, reason:null, bodyText, signature };
}

function emittedFunctionAlias(fn, index) {
  const text = String(fn?.signature ?? fn?.pseudocode ?? '');
  // REG-ELF-LOCAL-BSS: in uint8 *get_bytes(void), the star belongs
  // to the result type. Keep the same name in the call and body scans.
  const match = /^\s*[^();{}]+\s+\**([A-Za-z_]\w*)\s*\(/.exec(text);
  const candidate = match?.[1] ?? null;
  return candidate && C_IDENTIFIER.test(candidate) ? candidate : `hex_tu_fn_${index}`;
}

function syntaxOnlyFunctionSource(signature, alias, knownStructNames = null) {
  const declaration = safeSignatureDeclaration(signature, knownStructNames);
  return `${declaration ? declaration.slice(0, -1) : `void ${alias}(void)`}\n{\n    __builtin_trap(); /* hex-tu-fallback: body withheld; syntax-only placeholder. */\n}`;
}

/* Unprototyped `()` declarations cannot contradict a call's arity, and the
 * producer's explicit `/* arguments unknown *​/` call sites may only target
 * them (or a variadic prototype) without inventing an argument count. */
function isUnprototypedDeclaration(declaration, name) {
  if (typeof declaration !== 'string') return false;
  const open = declaration.indexOf('(');
  const close = declaration.indexOf(')', open);
  if (open < 0 || close < 0) return false;
  const parameters = declaration.slice(open + 1, close).trim();
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(declaration)
    && parameters === '';
}

function instructionList(fn) {
  if (Array.isArray(fn?.ir?.instructions)) return fn.ir.instructions;
  if (Array.isArray(fn?.semanticIR?.instructions)) return fn.semanticIR.instructions;
  if (Array.isArray(fn?.semanticIR?.nodes)) return fn.semanticIR.nodes;
  return [];
}

function prototypeArguments(prototype) {
  if (!prototype || typeof prototype !== 'object') return null;
  if (Array.isArray(prototype.parameters)) return prototype.parameters;
  if (Array.isArray(prototype.args)) return prototype.args;
  if (Array.isArray(prototype.arguments)) return prototype.arguments;
  return null;
}

function renderPrototype(name, prototype) {
  if (!C_IDENTIFIER.test(String(name ?? '')) || !prototype || typeof prototype !== 'object') return null;
  const args = prototypeArguments(prototype);
  if (args == null) return null;
  const returnType = prototype.returnsValue === false ? 'void' : normalizedType(prototype.returnType ?? prototype.type ?? '');
  if (!returnType) return null;
  const rendered = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? {};
    const type = normalizedType(typeof arg === 'string' ? arg : arg.type ?? arg.cType ?? '');
    if (!type) return null;
    const nameCandidate = typeof arg === 'object' ? arg.name : null;
    const argName = C_IDENTIFIER.test(String(nameCandidate ?? '')) ? String(nameCandidate) : `a${i + 1}`;
    rendered.push(`${type} ${argName}`);
  }
  if (prototype.variadic === true) {
    if (!rendered.length) return null;
    rendered.push('...');
  }
  return `${returnType} ${name}(${rendered.length ? rendered.join(', ') : 'void'});`;
}

function callRecord(inst, symbolFor) {
  if (String(inst?.op ?? inst?.kind ?? '').toLowerCase() !== 'call') return null;
  const target = inst?.extra?.target ?? inst?.target ?? inst?.callTarget ?? inst?.call?.target ?? null;
  const name = inst?.extra?.name ?? inst?.name ?? inst?.callName ?? inst?.call?.name
    ?? (target != null ? symbolFor(target) : null) ?? null;
  const prototype = inst?.callPrototype ?? inst?.extra?.callPrototype ?? inst?.prototype ?? inst?.call?.prototype ?? null;
  return { target, name, prototype, indirect:inst?.extra?.indirect === true || inst?.indirect === true };
}

function buildGlobalEvidenceIndex(evidence) {
  if (!Array.isArray(evidence)) return null;
  const byAddr = new Map();
  const byName = new Map();
  for (let idx = 0; idx < evidence.length; idx++) {
    const item = evidence[idx];
    const itemKey = addressKey(item?.address);
    if (itemKey != null && !byAddr.has(itemKey)) byAddr.set(itemKey, { item, idx });
    const itemName = item?.name;
    if (!byName.has(itemName)) byName.set(itemName, { item, idx });
  }
  return { byAddr, byName };
}

function explicitGlobalEvidence(fn, address, name, evidenceIndex = null) {
  const evidence = fn?.globalEvidence;
  const key = addressKey(address);
  if (!evidence || key == null) return null;
  if (evidenceIndex) {
    const byAddrHit = evidenceIndex.byAddr.get(key) ?? null;
    const byNameHit = evidenceIndex.byName.get(name) ?? null;
    if (byAddrHit && byNameHit) return byAddrHit.idx <= byNameHit.idx ? byAddrHit.item : byNameHit.item;
    return (byAddrHit ?? byNameHit)?.item ?? null;
  }
  if (evidence instanceof Map) return evidence.get(key) ?? evidence.get(addressText(address)) ?? evidence.get(name) ?? null;
  if (Array.isArray(evidence)) return evidence.find((item) => addressKey(item?.address) === key || item?.name === name) ?? null;
  if (typeof evidence === 'object') return evidence[key] ?? evidence[addressText(address)] ?? evidence[name] ?? null;
  return null;
}

function locationType(fn, key) {
  const locations = fn?.types?.locations ?? fn?.locationTypes ?? null;
  let value = null;
  if (locations instanceof Map) value = locations.get(key) ?? null;
  else if (locations && typeof locations === 'object') value = locations[key] ?? null;
  if (typeof value === 'string') return normalizedType(value);
  return normalizedType(value?.name ?? value?.type ?? value?.cType ?? '');
}

function isClosureBinaryProvenance(provenance) {
  return provenance === 'closure-binary-data' || provenance === 'closure-binary-section';
}

function globalRecords(fn, symbolFor, preStrippedPseudocode = null, preDeclBearingCode = null, preWindowAliases = null) {
  const records = new Map();
  const evidenceIndex = buildGlobalEvidenceIndex(fn?.globalEvidence);
  const rawPseudocode = fn?.pseudocode ?? '';
  const windowAliases = preWindowAliases ?? extractWindowAliasesFromPrelude(rawPseudocode);
  const windowAliasNames = new Set(windowAliases.map((a) => a.aliasName));
  const windowAliasAddrs = new Set(windowAliases.map((a) => addressKey(a.address)));
  const remember = (address, name, type, provenance, size = null, rendered = false, extra = null) => {
    const key = addressKey(address);
    if (key == null) return;
    const fallback = `global_${BigInt(key).toString(16).toUpperCase()}`;
    const chosen = C_IDENTIFIER.test(String(name ?? '')) ? String(name) : fallback;
    const row = records.get(key) ?? {
      address:BigInt(key), names:new Set(), renderedNames:new Set(),
      irTypes:new Set(), irArrayTypes:new Set(), closureBinaryTypes:new Set(),
      renderedStorageTypes:new Set(), isRenderedAddress:false,
      provenance:new Set(), sizes:new Set(), hasArraySubscriptUse:false,
    };
    row.names.add(chosen);
    if (rendered) row.renderedNames.add(chosen);
    if (type) {
      if (isClosureBinaryProvenance(provenance)) row.closureBinaryTypes.add(type);
      else if (provenance === 'rendered-global-storage') row.renderedStorageTypes.add(type);
      else row.irTypes.add(type);
    }
    if (extra?.arrayType) row.irArrayTypes.add(extra.arrayType);
    if (extra?.isRenderedAddress) row.isRenderedAddress = true;
    if (provenance) row.provenance.add(provenance);
    if (Number.isSafeInteger(Number(size)) && Number(size) > 0) row.sizes.add(Number(size));
    records.set(key, row);
  };

  for (const inst of instructionList(fn)) {
    const loc = inst?.loc ?? inst?.location ?? inst?.memory?.location ?? null;
    if (String(loc?.kind ?? '').toLowerCase() !== 'global' || loc?.address == null) continue;
    const address = loc.address;
    // U06: skip global addresses that are window aliases of another base object
    // (their storage belongs to the base anchor, not a separate TU global).
    if (windowAliasAddrs.has(addressKey(address))) continue;
    const symbol = symbolFor(address) ?? loc.name ?? null;
    const explicit = explicitGlobalEvidence(fn, address, symbol, evidenceIndex);
    const recovered = locationType(fn, loc.key);
    const rawExplicitType = explicit?.type ?? explicit?.cType ?? '';
    const explicitType = normalizedType(rawExplicitType);
    const explicitArray = !explicitType ? normalizedArrayType(rawExplicitType) : null;
    const explicitProv = explicit?.provenance ?? ((explicitType || explicitArray) ? 'explicit-global-evidence' : 'global-memory-location');
    const size = explicit?.size ?? loc?.size ?? inst?.size ?? null;
    if (explicitType || explicitArray) {
      remember(address, symbol, explicitType, explicitProv, size, false, explicitArray ? { arrayType: `${explicitArray.elem}[${explicitArray.bound}]` } : null);
      if (recovered && isClosureBinaryProvenance(explicitProv)) {
        remember(address, symbol, recovered, 'recovered-location-type', loc?.size ?? inst?.size ?? null);
      }
    } else if (recovered) {
      remember(address, symbol, recovered, 'recovered-location-type', size);
    } else {
      remember(address, symbol, null, explicitProv, size);
    }
  }

  const strippedPseudocode = preStrippedPseudocode ?? stripStandaloneGlobalPreludeLines(rawPseudocode);
  const strippedCode = preDeclBearingCode ?? declarationBearingText(strippedPseudocode);
  // A-NEW-9: scan declaration-bearing code (comments/strings stripped) so
  // identifiers inside comments or string literals do not register globals.
  const presentIdentifiers = new Set(strippedCode.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || []);
  const renderedAddressNames = new Set();
  for (const entry of fn?.ctx?.renderedGlobalAddresses || []) {
    if (typeof entry?.name !== 'string' || !C_IDENTIFIER.test(entry.name) || entry.address == null) continue;
    if (!presentIdentifiers.has(entry.name)) continue;
    const explicit = explicitGlobalEvidence(fn, entry.address, entry.name, evidenceIndex);
    const rawExplicit = explicit?.type ?? explicit?.cType ?? '';
    const explicitType = normalizedType(rawExplicit);
    const explicitArray = !explicitType ? normalizedArrayType(rawExplicit) : null;
    remember(
      entry.address,
      entry.name,
      explicitType,
      explicit?.provenance ?? 'rendered-global-address',
      explicit?.size ?? null,
      true,
      { isRenderedAddress: true, ...(explicitArray ? { arrayType: `${explicitArray.elem}[${explicitArray.bound}]` } : {}) },
    );
    renderedAddressNames.add(entry.name);
  }
  for (const match of strippedCode.matchAll(/\bglobal_([0-9A-Fa-f]+)\b/g)) {
    if (windowAliasNames.has(match[0])) continue;
    const address = BigInt(`0x${match[1]}`);
    const explicit = explicitGlobalEvidence(fn, address, match[0], evidenceIndex);
    const rawExplicit = explicit?.type ?? explicit?.cType ?? '';
    const explicitType = normalizedType(rawExplicit);
    const explicitArray = !explicitType ? normalizedArrayType(rawExplicit) : null;
    remember(address, match[0], explicitType, explicit?.provenance ?? 'rendered-global-reference', explicit?.size ?? null, true, explicitArray ? { arrayType: `${explicitArray.elem}[${explicitArray.bound}]` } : null);
  }
  for (const entry of fn?.ctx?.renderedGlobals || []) {
    if (typeof entry?.name !== 'string' || !C_IDENTIFIER.test(entry.name) || entry.address == null) continue;
    if (!presentIdentifiers.has(entry.name)) continue;
    if (/^global_[0-9A-F]+$/.test(entry.name)) {
      // REG-ELF-LIVE-EVIDENCE: use a rendered, single-width scalar
      // access to constrain an interior alias. Do not turn its observed
      // width into an independent type or backing storage declaration.
      const seen = records.get(addressKey(entry.address));
      if (seen?.renderedNames.has(entry.name) && !entry.mixedSize && [1, 2, 4, 8, 16].includes(entry.size)) {
        seen.sizes.add(entry.size);
      }
      continue;
    }
    const explicit = explicitGlobalEvidence(fn, entry.address, entry.name, evidenceIndex);
    const rawExplicit = explicit?.type ?? explicit?.cType ?? '';
    const explicitType = normalizedType(rawExplicit);
    const explicitArray = !explicitType ? normalizedArrayType(rawExplicit) : null;
    const storageType = explicitType || renderedStorageTypeForSize(entry.size, entry.mixedSize === true, entry.maxSize ?? null);
    remember(
      entry.address,
      entry.name,
      storageType,
      explicitType ? (explicit?.provenance ?? 'explicit-global-evidence') : 'rendered-global-storage',
      explicit?.size ?? entry.size ?? null,
      true,
      explicitArray ? { arrayType: `${explicitArray.elem}[${explicitArray.bound}]` } : null,
    );
  }

  for (const entry of extractBinaryBackedGlobalEvidenceFromPrelude(rawPseudocode)) {
    remember(entry.address, entry.name, normalizedType(entry.type), entry.provenance, null, false);
  }

  // Preserve independent VA evidence even if the parent object is
  // absent. Require a matching identifier and address in this body.
  for (const binding of fn?.ctx?.liveGlobalBindings || []) {
    const row = records.get(addressKey(binding.address));
    if (!row?.renderedNames.has(binding.name)) continue;
    if (binding.interior && binding.size == null) {
      row.liveInterior = true;
      if (!binding.scalar) row.isRenderedAddress = true;
    } else {
      if (!row.isRenderedAddress || !Number.isInteger(binding.size) || binding.size < 1 || binding.size > 65536) continue;
      (row.liveSizes ??= new Set()).add(binding.size);
      if (binding.extentConflict) row.liveExtentConflict = true;
    }
    row.provenance.add('elf-local-live-binding');
  }
  const preludeArrayGlobals = extractUnresolvedArrayGlobalsFromPrelude(rawPseudocode);
  const subscriptedNames = new Set();
  for (const match of strippedCode.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\[/g)) {
    subscriptedNames.add(match[1]);
  }
  for (const row of records.values()) {
    for (const gName of row.names) {
      if (preludeArrayGlobals.has(gName) || subscriptedNames.has(gName) || renderedAddressNames.has(gName)) {
        row.hasArraySubscriptUse = true;
        break;
      }
    }
  }
  return [...records.values()];
}

function selectedFnName(fn) {
  return String(fn?.name ?? functionName(fn) ?? '');
}

function globalAddressForName(globalMap, name) {
  for (const [key, row] of globalMap) {
    if (row?.names?.has?.(name) || row?.renderedNames?.has?.(name)) return key;
  }
  return null;
}

function callLikeCallees(source, preDeclBearingText = null) {
  const text = preDeclBearingText ?? declarationBearingText(source);
  const names = new Set();
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const name = match[1];
    if (!C_IDENTIFIER.test(name)) continue;
    if (KEYWORDS.has(name)) continue;
    if (TYPE_LIKE_IDENTIFIERS.has(name)) continue;
    const after = text.slice(match.index + match[0].length);
    if (isFunctionPointerCastOrDeclAfterParen(after)) continue;
    names.add(name);
  }
  return [...names];
}

function globalLikeNames(source, preDeclBearingText = null) {
  const text = preDeclBearingText ?? declarationBearingText(source);
  const names = new Set();
  for (const match of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const name = match[1];
    if (!C_IDENTIFIER.test(name)) continue;
    if (KEYWORDS.has(name)) continue;
    if (/^global_/.test(name)) names.add(name);
  }
  return [...names];
}

function unresolved(kind, subject, reason, extra = {}) {
  return Object.freeze({ kind, subject, reason, declaration:null, ...extra });
}

function fallbackPrototypeFor(name) {
  if (!C_IDENTIFIER.test(String(name ?? ''))) return null;
  if (TYPE_LIKE_IDENTIFIERS.has(name)) return null;
  if (String(name).startsWith('global_')) return null;
  return `uint64_t ${name}(); /* hex-tu-fallback: unresolved prototype evidence unavailable; syntax-only fallback. */`;
}

// PR #10074 review (Devin 4959286107): a recorded FUNCTION address is declared
// as a function even when its real name starts with `global_` (a function
// named `global_cleanup`); fallbackPrototypeFor's `global_` guard is for
// data-looking identifiers, and synthetic `global_<hex>` names never reach
// here (functionAddressDeclaration rejects them).
function functionAddressPrototypeFor(name) {
  if (!C_IDENTIFIER.test(String(name ?? ''))) return null;
  if (TYPE_LIKE_IDENTIFIERS.has(name)) return null;
  return `uint64_t ${name}(); /* hex-tu-fallback: unresolved prototype evidence unavailable; syntax-only fallback. */`;
}

function fallbackGlobalFor(name) {
  if (!C_IDENTIFIER.test(String(name ?? ''))) return null;
  return `extern uint8_t ${name}[]; /* hex-tu-fallback: global type evidence unavailable; byte-array fallback. */`;
}

function fallbackHelperFor(name) {
  if (!C_IDENTIFIER.test(String(name ?? ''))) return null;
  if (TYPE_LIKE_IDENTIFIERS.has(name)) return null;
  if (name === 'unknown_call') return 'uint64_t unknown_call(); /* hex-tu-fallback: unresolved call sentinel; syntax-only fallback. */';
  return `uint64_t ${name}(); /* hex-tu-fallback: helper without evidence-backed declaration; syntax-only fallback. */`;
}

function compareAddressThenName(a, b) {
  const ak = addressKey(a?.address), bk = addressKey(b?.address);
  if (ak != null && bk != null) {
    const av = BigInt(ak), bv = BigInt(bk);
    if (av < bv) return -1;
    if (av > bv) return 1;
  } else if (ak != null) return -1;
  else if (bk != null) return 1;
  const sa = String(a?.name ?? ''); const sb = String(b?.name ?? ''); return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function unresolvedComment(row) {
  const subject = String(row.subject ?? 'unknown').replace(/\*\//g, '* /');
  const reason = String(row.reason ?? 'evidence-unavailable').replace(/\*\//g, '* /');
  return `/* hex-tu: ${row.kind} ${subject}: ${reason}; no declaration fabricated. */`;
}

/*
 * Declaration text that will be emitted before the function bodies.  Aliases
 * used here need their fixed-width contract emitted ahead of them.
 */
function declarationSectionText(declarations) {
  return declarations
    .map((row) => row?.declaration ?? row ?? '')
    .filter((text) => typeof text === 'string' && text.trim())
    .join('\n');
}

// REG-ELF-IMAGE-LINK (wasm-ir-v2-unk-globals.test.mjs): the linker can
// resolve a call to unk_20060 against a BSS definition. Check the actual
// output, including helper blocks and fallback imports, and the standalone
// consumers that may be compiled separately. Only the owner's own extern
// may claim its asm label. Unknown assembly cannot prove disjoint names.
function conflictsWithImageSymbols(owners, functions, source) {
  const symbols = new Set(owners.map(g => `unk_${BigInt(g.address).toString(16)}`));
  const declarations = new Set(owners.map(g => g.declaration));
  for (const g of owners) {
    declarations.add(namedGlobalAddressPreludeText(g.name, BigInt(g.address), g.size, true));
    // REG-ELF-BSS-COMMON: the standalone line is stripped. Only ignore its
    // exact spelling for this verified extent, never arbitrary assembler.
    declarations.add(bssCommonDeclaration(BigInt(g.address), g.size));
  }
  const conflict = text => {
    const other = text.replace(/\\\r?\n/g, '').split(/\r?\n/).filter(line => !declarations.has(line.trim())).join('\n');
    const code = declarationBearingText(other);
    for (const match of code.matchAll(/\b(?:unk_[a-f0-9]+|__asm__|__asm|asm)\b/g)) {
      if (symbols.has(match[0])) return true;
      if (match[0].startsWith('unk_')) continue;
      const label = /^(?:__asm__|__asm|asm)\s*\(\s*"([A-Za-z_]\w*)"\s*\)/.exec(other.slice(match.index));
      if (!label || symbols.has(label[1])) return true;
    }
    return false;
  };
  return conflict(source) || functions.some(fn => conflict(fn.originalPseudocode));
}

// REG-ELF-IMAGE-OWNER (wasm-ir-v2-unk-globals.test.mjs): a getter and a
// writer compiled separately must observe the same bytes. Emit one strong
// definition per VA in a separate, explicitly requested cold-start object.
// Never make the ordinary extern declarations weak or self-initializing.
function imageZeroFillProvider(globals, unresolved, functions, options, unitSource, liveViews) {
  const refuse = reason => Object.freeze({source:null, objects:Object.freeze([]), reason});
  const owners = globals.filter(g => g.liveBinding);
  if (!owners.length) return refuse('no-local-zero-fill-binding');
  if (owners.length > 32) return refuse('zero-fill-binding-limit');
  // A partial live range (including a word starting on the final byte)
  // needs an independent owner. Do not satisfy even its base by accident.
  if (functions.some(f => f.syntaxOnly) ||
      unresolved.some(r => r.kind.startsWith('unresolved-global') && r.reason !== 'requires-live-image-storage') ||
      globals.some(g => g.provenance.includes('linked-image-binding')) ||
      owners.some(g => !g.size || g.liveInterior || !g.declaration ||
        !g.provenance.includes('elf-local-live-binding'))) return refuse('incomplete-live-storage-evidence');

  if (conflictsWithImageSymbols(owners, functions, unitSource)) return refuse('conflicting-zero-fill-symbol');

  // Recheck the selected image in one native batch. Neither DWARF nor
  // a cached renderer extent can attest to relocation-free NOBITS bytes.
  const addresses = owners.map(g => BigInt(g.address));
  const sizes = wasmElfLocalBssSizes(options.fileBytes, addresses, options);
  if (!sizes || owners.some((g, i) => sizes.get(addresses[i]) !== g.size)) {
    return refuse('unverified-image-zero-fill');
  }
  // globals are in VA order. Preserve all distances without manufacturing
  // any storage between disjoint objects or coalescing ambiguous aliases.
  const start = addresses[0];
  let end = start;
  for (const [i, g] of owners.entries()) {
    if (addresses[i] !== end) return refuse('noncontiguous-zero-fill');
    end += BigInt(g.size);
  }
  const viewAddresses = new Map();
  for (const g of globals) {
    if (g.liveBinding) continue;
    // REG-ELF-IMAGE-VIEW: overlaid-storage alone does not prove a
    // usable alias. Require an actual bounds-checked use of this row.
    const view = liveViews.get(g.address);
    if (view && !view.conflict && view.name === g.name && view.width === g.size &&
        g.certainty === 'overlaid-storage' && !g.declaration &&
        g.provenance.every(p => p === 'rendered-global-reference')) {
      if (viewAddresses.has(g.name)) return refuse('ambiguous-zero-fill-overlap');
      viewAddresses.set(g.name, g.address);
      continue;
    }
    const at = BigInt(g.address);
    if (at < end && (!g.size || at + BigInt(g.size) > start)) return refuse('ambiguous-zero-fill-overlap');
  }
  // REG-ELF-IMAGE-OWNER: display precedence may discard a second,
  // conflicting 12-byte DWARF record. Check every producer independently,
  // including the address behind a matching display name.
  const byAddress = new Map(owners.map(g => [g.address, g]));
  const byName = new Map(owners.map(g => [g.name, g]));
  if (byName.size !== owners.length) return refuse('ambiguous-zero-fill-name');
  for (const fn of functions) {
    for (const binding of fn.ctx?.liveGlobalBindings || []) {
      const owner = byAddress.get(addressText(binding.address));
      if (binding.provenance !== 'elf-local-live-binding' || !owner ||
          owner.name !== binding.name || binding.size !== owner.size || binding.extentConflict ||
          binding.type !== owner.type) return refuse('unverified-live-binding');
    }
    const evidence = fn.imageGlobalEvidence ?? fn.globalEvidence ?? [];
    if (!Array.isArray(evidence)) return refuse('unverified-global-evidence');
    for (const row of evidence) {
      const address = addressText(row?.address);
      if (viewAddresses.has(row?.name)) {
        const view = liveViews.get(address);
        if (viewAddresses.get(row.name) !== address || !view.users.has(fn.index) ||
            row.provenance != null || row.size !== view.width ||
            mayAliasSpecForCType(row.type ?? row.cType)?.ptrType !== view.ptrType ||
            (row.cType != null && mayAliasSpecForCType(row.cType)?.ptrType !== view.ptrType)) {
          return refuse('conflicting-zero-fill-witness');
        }
        continue;
      }
      const owner = byName.get(row?.name) ?? byAddress.get(address);
      if (!owner) {
        if (address && BigInt(address) < end) {
          const extent = addressKey(row.size);
          if (BigInt(address) >= start || (extent && BigInt(address) + BigInt(extent) > start)) {
            return refuse('ambiguous-zero-fill-overlap');
          }
        }
        continue;
      }
      const type = row.type ?? row.cType;
      if ((row.address != null && address !== owner.address) || (row.size != null && row.size !== owner.size) ||
          (type != null && type !== owner.type && type !== 'uint8_t[]')) return refuse('conflicting-zero-fill-witness');
    }
  }
  const objects = owners.map((g, i) => Object.freeze({
    address:g.address, size:g.size, symbol:`unk_${addresses[i].toString(16)}`, provenance:'elf-local-live-binding',
  }));
  // One ELF section keeps adjacent addresses adjacent under optimization
  // and section GC. Match the original page offset for 4/16/64 KiB pages.
  // Prefix alignment padding is outside every exported symbol.
  const asm = ['.pushsection .bss.hex_image,"aw",%nobits', '.balign 65536'];
  if (start & 65535n) asm.push(`.skip ${start & 65535n}`);
  for (const {symbol, size} of objects) {
    asm.push(`.globl ${symbol}`, `.type ${symbol}, %object`, `${symbol}:`, `.zero ${size}`, `.size ${symbol}, ${size}`);
  }
  asm.push('.popsection');
  const source = [
    '/* Hex ELF cold-start BSS. Compile as GNU C and link exactly once for one image.',
    ' * Only the listed objects start at zero. Supply startup writes and other imports separately.',
    ' * Omit this file when binding to existing live state. */',
    '__asm__(',
    ...asm.map(line => '    ' + JSON.stringify(line + '\n')),
    ');', '',
  ].join('\n');
  return Object.freeze({source, objects:Object.freeze(objects), reason:null});
}

/**
 * Package one image's selected functions. With imageZeroFillProvider:true
 * and fileBytes from that image, also return a separate cold-start provider
 * for verified local BSS. Collect every consumer in this call and link the
 * provider once, even when compiling the consumers as separate files. A
 * refused provider has source:null and an explicit reason. No change to
 * unit.source, live link requirements or completeness is implied.
 */
export function buildCTranslationUnit(functions, options = {}) {
  if (!Array.isArray(functions) || !functions.length) throw new TypeError('translation-unit-functions-required');
  const symbolFor = typeof options.symbolFor === 'function' ? options.symbolFor : () => null;
  const headers = new Set();
  const typeDeclarations = new Set();
  const synthesizedStructs = new Map();
  const hoistedHelperBlocks = new Map();
  const hoistedHelperNames = new Set();
  const fallbackDeclarations = [];
  const fallbackNames = new Set();
  const selectedDefinitionRows = [];
  const prototypeMap = new Map();
  const prototypeNames = new Set();
  const globalMap = new Map();
  const globalOrderByKey = new Map();
  const globalKeyByName = new Map();
  let nextGlobalOrder = 0;
  const registerGlobalName = (name, key) => {
    const keyOrder = globalOrderByKey.get(key);
    const existingKey = globalKeyByName.get(name);
    if (existingKey == null || keyOrder < globalOrderByKey.get(existingKey)) {
      globalKeyByName.set(name, key);
    }
  };
  const helperMap = new Map();
  const unresolvedRows = [];
  const unresolvedGlobalNames = new Set();
  const orderedFpSources = new Array(functions.length);
  const orderedFpDefinitions = new Map();
  const wordAliasSources = new Array(functions.length);
  const threadPointerSources = new Array(functions.length);
  const irStorage = new Array(functions.length);
  const strippedByIndex = new Array(functions.length);
  const windowAliasesByIndex = new Array(functions.length);
  const fnDirectGlobalsByIndex = new Array(functions.length);
  const stdlibFunctionAddressNames = new Set();

  for (let index = 0; index < functions.length; index++) {
    const originalPseudocode = String(functions[index]?.pseudocode ?? functions[index]?.source ?? '');
    if (!originalPseudocode.trim()) throw new TypeError(`translation-unit-function-source-required:${index}`);
    for (const structDef of extractSynthesizedStructTypedefs(originalPseudocode)) {
      let fieldMap = synthesizedStructs.get(structDef.name);
      if (!fieldMap) {
        fieldMap = new Map();
        synthesizedStructs.set(structDef.name, fieldMap);
      }
      for (const field of structDef.fields) {
        const existingType = fieldMap.get(field.name);
        if (existingType === undefined) fieldMap.set(field.name, field.type);
        else if (existingType !== field.type) {
          unresolvedRows.push(unresolved('unresolved-struct-field-conflict', `${structDef.name}.${field.name}`, 'synthesized-struct-field-type-conflict', { existingType, conflictingType: field.type }));
        }
      }
    }
  }
  const synthesizedStructNames = new Set(synthesizedStructs.keys());

  const usedEmittedNames = new Set();
  const standaloneIncludes = [];
  const standaloneReturnViews = new Set();
  const normalizedFunctions = functions.map((fn, index) => {
    const originalPseudocode = String(fn?.pseudocode ?? fn?.source ?? '');
    const ordered = orderedFpSources[index] = orderedFpSource(originalPseudocode);
    wordAliasSources[index] = wordAliasSource(ordered?.adapted ?? originalPseudocode);
    for (const [name, block] of ordered?.blocks ?? []) {
      if (orderedFpDefinitions.has(name) && orderedFpDefinitions.get(name) !== block.text)
        orderedFpDefinitions.set(name, null);
      else orderedFpDefinitions.set(name, block.text);
    }
    const input = wordAliasSources[index] ?? ordered?.adapted ?? originalPseudocode;
    irStorage[index] = irStoragePrelude(input);
    threadPointerSources[index] = arm64ThreadPointerSource(input);
    const functionText = irStorage[index]?.adapted ?? threadPointerSources[index] ?? input;
    const suppliedSignature = String(fn?.signature ?? '');
    // REG-FP-REDUCTION-VIEWS (practical-faithful-tu.test.mjs). A standalone
    // selector may have a cached "float measure(...)" view. Neither branch
    // supplies a public prototype. Require both real directives outside
    // comments and literals so ordinary ambiguous calls keep their context.
    if (functionText.includes('HEX_A64_RETURN_X0')) {
      const code = declarationBearingText(functionText);
      if (/^[ \t]*#ifdef HEX_A64_RETURN_X0[ \t]*$/m.test(code) &&
          /^[ \t]*#ifndef HEX_A64_RETURN_FP[ \t]*$/m.test(code)) standaloneReturnViews.add(index);
    }
    const originalSignature = standaloneReturnViews.has(index) ? '' : looksLikeSignature(suppliedSignature)
      ? suppliedSignature
      : (signatureFromText(functionText) ?? (suppliedSignature || originalPseudocode.split(/\r?\n/, 1)[0] || ''));
    let emittedName = emittedFunctionAlias({ signature: originalSignature, pseudocode: functionText }, index);
    const baseEmittedName = emittedName;
    if (usedEmittedNames.has(emittedName)) {
      const addrSuffix = addressKey(functionAddress(fn));
      let disambig = addrSuffix != null
        ? `${baseEmittedName}_${BigInt(addrSuffix).toString(16)}`
        : `${baseEmittedName}_${index}`;
      let seq = 1;
      while (usedEmittedNames.has(disambig)) {
        disambig = `${baseEmittedName}_${index}_${seq++}`;
      }
      emittedName = disambig;
    }
    usedEmittedNames.add(emittedName);
    const renamedOriginalSignature = emittedName !== baseEmittedName && originalSignature
      ? originalSignature.replace(new RegExp(`\\b${baseEmittedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s*\\()`), emittedName)
      : originalSignature;
    const safeSignature = safeSignatureDeclaration(renamedOriginalSignature, synthesizedStructNames);
    const emittedSignature = safeSignature ? safeSignature.slice(0, -1) : `void ${emittedName}(void)`;
    const signature = emittedSignature;
    for (const header of extractStandardHeaderIncludes(originalPseudocode)) {
      standaloneIncludes.push({ index, header });
    }
    for (const helperBlock of extractHelperPreludeBlocks(functionText)) {
      const blockText = helperBlock.lines.join('\n');
      if (!hoistedHelperBlocks.has(helperBlock.key)) {
        hoistedHelperBlocks.set(helperBlock.key, blockText);
      }
      for (const helperName of helperBlock.names) hoistedHelperNames.add(helperName);
      headersForText(blockText, headers);
    }
    const strippedPseudocode = stripStandaloneGlobalPreludeLines(functionText);
    strippedByIndex[index] = strippedPseudocode;
    // A function's own typedef lines are never emitted (a faithful body is
    // the text after its signature), so they cannot stand in for the contract.
    aliasContractsForText(strippedPseudocode, headers, typeDeclarations, { ownTypedefsEmitted:false });
    headersForText(strippedPseudocode, headers);
    return {
      ...fn, index, address:functionAddress(fn), name:emittedName,
      // The original body remains the evidence surface. The emitted
      // definition below is chosen between the recovered body (faithful,
      // syntax-gated) and a syntax-only placeholder; the placeholder is never
      // counted as a parsed recovered function.
      renderedName:emittedName, signature, pseudocode:originalPseudocode,
      originalPseudocode, originalSignature:renamedOriginalSignature,
      sourcePseudocode:syntaxOnlyFunctionSource(renamedOriginalSignature, emittedName, synthesizedStructNames),
      syntaxOnly:true,
    };
  });

  const selectedByAddress = new Map();
  const selectedNames = new Set();
  for (const fn of normalizedFunctions) {
    const key = addressKey(fn.address);
    if (key != null) selectedByAddress.set(key, fn);
    for (const candidate of [fn.name, fn.renderedName]) {
      if (candidate) selectedNames.add(String(candidate));
    }
  }
  // PR #10074 review (Devin 4959707965): a standalone output includes the
  // header of every library function it calls or whose address it takes. When
  // that function is restored in THIS unit (`int32 usleep(void)` selected next
  // to `get_func` returning `(void *)usleep`), the header would only redeclare
  // it with the host type (`int usleep(useconds_t)`) and the unit stopped
  // compiling. An include is dropped only when every identifier of that
  // function that maps to the header is a selected definition and no header
  // type (`FILE`, `pid_t`, ...) is in use; anything else keeps it (and the
  // definition/header check below then refuses `complete`).
  // Regression: tests/reg-function-address-name.test.mjs ("restored definition").
  const HEADER_TYPE_NAME_RE = /^(?:FILE|DIR|va_list|jmp_buf|sigjmp_buf|fd_set|[A-Za-z_][A-Za-z0-9_]*_t)$/;
  const STDINT_STDDEF_TYPE_NAMES = new Set(['int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t', 'intptr_t', 'uintptr_t', 'intmax_t', 'uintmax_t', 'size_t', 'ptrdiff_t', 'wchar_t']);
  const includeOnlyForSelectedDefinitions = (index, header) => {
    const text = declarationBearingText(strippedByIndex[index] ?? '');
    let attributedToSelected = false;
    for (const id of new Set(text.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [])) {
      if (HEADER_TYPE_NAME_RE.test(id) && !STDINT_STDDEF_TYPE_NAMES.has(id)) return false;
      if ((TU_LIBRARY_HEADERS.get(id) ?? standardHeaderForIdentifier(id)) !== header) continue;
      if (!selectedNames.has(id)) return false;
      attributedToSelected = true;
    }
    return attributedToSelected;
  };
  for (const { index, header } of standaloneIncludes) {
    if (headers.has(header)) continue;
    if (!includeOnlyForSelectedDefinitions(index, header)) headers.add(header);
  }

  // A definition must be declared before any call to it. Selected definitions
  // are evidence-backed, so their rendered signatures are safe to publish here.
  for (const fn of normalizedFunctions) {
    const declaration = safeSignatureDeclaration(fn.signature, synthesizedStructNames);
    if (!declaration) continue;
    aliasContractsForText(declaration, headers, typeDeclarations);
    selectedDefinitionRows.push({ address:fn.address, name:fn.renderedName, declaration });
  }

  for (const fn of normalizedFunctions) {
    for (const inst of instructionList(fn)) {
      const call = callRecord(inst, symbolFor);
      if (!call || call.indirect) continue;
      const targetKey = addressKey(call.target);
      const selected = targetKey == null ? null : selectedByAddress.get(targetKey) ?? null;
      const name = call.name ?? selected?.name ?? null;
      if (!name || name === 'unknown_call') {
        unresolvedRows.push(unresolved('unresolved-call', addressText(call.target) ?? 'unknown_call', 'callee-identity-unavailable'));
        continue;
      }
      if (!selected && TU_LIBRARY_HEADERS.has(name)) {
        headers.add(TU_LIBRARY_HEADERS.get(name));
        // REG-TU-JUMP-IMPORT-ABI (#10308, practical-faithful-tu.test.mjs):
        // the ISO header does not override contradictory producer evidence.
        // A setjmp call typed as double/no args was wrongly certified through
        // its public spelling, although the same _setjmp record was refused.
        // Apply the same objection to all admitted jump entry points.
        if (name === '_setjmp' || name === 'setjmp' || name === 'longjmp') {
          const jump = name === 'longjmp';
          const args = call.prototype ? prototypeArguments(call.prototype) : null;
          const type = call.prototype?.returnType ?? call.prototype?.type;
          const body = declarationBearingText(strippedByIndex[fn.index]);
          const renderedCall = jump ? /\blongjmp\s*\(/.test(body) : /\b_?setjmp\s*\(/.test(body);
          const incompatibleResult = jump
            ? call.prototype?.returnsValue === true || (type && type !== 'void')
            : call.prototype?.returnsValue === false || (type && !/^(int|int32_t|int32)$/.test(type));
          // Both the environment pointer and the status integer use GP
          // arguments. An explicit scalar FP type is contradictory even
          // at the right arity; do not infer the type of an unknown carrier.
          const incompatibleArgument = args?.some(arg => {
            const types = typeof arg === 'string' ? [arg] : [arg?.type, arg?.cType];
            return types.some(t => typeof t === 'string' &&
              /^(?:float|double|long double|__fp16|__float128|_Float(?:16|32|64|128)x?|float(?:16|32|64|128)(?:_t)?)$/.test(
                t.replace(/\b(?:const|volatile|restrict)\b/g, '').trim().replace(/\s+/g, ' ')));
          });
          if (!renderedCall || (args && args.length !== (jump ? 2 : 1)) ||
              call.prototype?.variadic || incompatibleResult || incompatibleArgument) {
            unresolvedRows.push(unresolved('unresolved-jump-context', fn.name,
              jump ? 'unverified-longjmp-import' : 'unverified-setjmp-import'));
          }
        }
        continue;
      }
      let declaration = null;
      let evidence = null;
      if (selected || selectedNames.has(name)) {
        const defSig = selected ? signatureDeclaration(selected.signature) : null;
        if (defSig) {
          declaration = defSig;
          evidence = 'selected-function-definition-signature';
        } else {
          continue;
        }
      } else {
        declaration = renderPrototype(name, call.prototype);
        evidence = declaration ? 'call-prototype-evidence' : null;
      }
      if (!declaration) {
        if (!isReservedCompilerSymbol(name)) {
          const fallback = fallbackPrototypeFor(name);
          if (fallback && !fallbackNames.has(name)) {
            fallbackNames.add(name);
            fallbackDeclarations.push(fallback);
            headersForText('uint64_t', headers);
          }
        }
        unresolvedRows.push(unresolved('unresolved-prototype', name, 'prototype-evidence-unavailable', { address:addressText(call.target) }));
        continue;
      }
      headersForText(declaration, headers);
      const key = name;
      const prior = prototypeMap.get(key);
      if (!prior) {
        prototypeMap.set(key, { name, address:addressText(call.target), declaration, evidence, exact:call.prototype?.exact === true, conflict:false });
        prototypeNames.add(name);
      }
      else {
        if (prior.declaration !== declaration) prior.conflict = true;
        prior.exact = prior.exact && call.prototype?.exact === true;
      }
    }

    const fnScanSource = strippedByIndex[fn.index] ?? stripStandaloneGlobalPreludeLines(fn.pseudocode);
    const fnDeclBearing = declarationBearingText(fnScanSource);
    const fnWindowAliases = extractWindowAliasesFromPrelude(fn.pseudocode);
    windowAliasesByIndex[fn.index] = fnWindowAliases;
    const fnWindowAliasNameSet = new Set(fnWindowAliases.map((wa) => wa.aliasName));
    const fnDirectGlobals = new Map();
    fnDirectGlobalsByIndex[fn.index] = fnDirectGlobals;
    for (const global of globalRecords(fn, symbolFor, fnScanSource, fnDeclBearing, fnWindowAliases)) {
      const key = addressKey(global.address);
      fnDirectGlobals.set(key, {
        address: global.address,
        names: new Set(global.names),
        renderedNames: new Set(global.renderedNames),
        irTypes: new Set(global.irTypes),
        irArrayTypes: new Set(global.irArrayTypes),
        closureBinaryTypes: new Set(global.closureBinaryTypes),
        renderedStorageTypes: new Set(global.renderedStorageTypes),
        isRenderedAddress: global.isRenderedAddress,
        sizes: new Set(global.sizes),
      });
      const prior = globalMap.get(key);
      if (!prior) {
        globalMap.set(key, global);
        globalOrderByKey.set(key, nextGlobalOrder++);
      } else {
        for (const name of global.names) prior.names.add(name);
        for (const name of global.renderedNames) prior.renderedNames.add(name);
        for (const type of global.irTypes) prior.irTypes.add(type);
        for (const type of global.irArrayTypes) prior.irArrayTypes.add(type);
        for (const type of global.closureBinaryTypes) prior.closureBinaryTypes.add(type);
        for (const type of global.renderedStorageTypes) prior.renderedStorageTypes.add(type);
        if (global.isRenderedAddress) prior.isRenderedAddress = true;
        for (const provenance of global.provenance) prior.provenance.add(provenance);
        for (const size of global.sizes) prior.sizes.add(size);
        for (const size of global.liveSizes || []) (prior.liveSizes ??= new Set()).add(size);
        if (global.liveInterior) prior.liveInterior = true;
        if (global.liveExtentConflict) prior.liveExtentConflict = true;
        if (global.hasArraySubscriptUse) prior.hasArraySubscriptUse = true;
      }
      for (const name of global.names) registerGlobalName(name, key);
      for (const name of global.renderedNames) registerGlobalName(name, key);
    }
    // N5 (PR #10074, Devin comment 4957545827): a function's address spelled
    // by name (`atexit((void *)free)`, `__libc_start_main((void *)main, ...)`)
    // is declared as that function -- its standard header or a prototype --
    // never as data storage. Names with no sound declaration were already
    // anonymised by the renderer (functionAddressDeclaration).
    const fnFunctionAddressNames = new Set();
    for (const entry of fn?.ctx?.renderedFunctionAddresses || []) {
      const fnRefName = entry?.name;
      if (typeof fnRefName !== 'string' || !C_IDENTIFIER.test(fnRefName)) continue;
      if (!fnDeclBearingIdentifiers(fnDeclBearing).has(fnRefName)) continue;
      const decl = functionAddressDeclaration(fnRefName);
      if (decl) fnFunctionAddressNames.add(fnRefName);
      if (selectedNames.has(fnRefName) || prototypeNames.has(fnRefName)) continue;
      if (!decl) continue;
      if (decl.kind === 'header') {
        headers.add(decl.header);
        stdlibFunctionAddressNames.add(fnRefName);
        continue;
      }
      if (!fallbackNames.has(fnRefName)) {
        const protoLine = decl.kind === 'main' ? 'int main(); /* hex-tu: address of the program entry function */' : functionAddressPrototypeFor(fnRefName);
        if (protoLine) {
          fallbackNames.add(fnRefName);
          fallbackDeclarations.push(protoLine);
          if (decl.kind !== 'main') headersForText('uint64_t', headers);
        }
      }
    }

    // REG-FP-REDUCTION-VIEWS. The withheld standalone body can contain
    // #pragma message(...) alongside a real extern int32_t message in the
    // unit. Its directives and private helpers do not declare callees.
    // The independent IR call and global evidence above still applies.
    const textualCallees = standaloneReturnViews.has(fn.index) ? [] : callLikeCallees(fnScanSource, fnDeclBearing);
    for (const name of textualCallees) {
      if (name === TPIDR_READ && threadPointerSources[fn.index]) continue;
      if (orderedFpSources[fn.index]?.blocks.has(name)) continue;
      if (selectedNames.has(name)) continue;
      if (prototypeNames.has(name)) continue;
      if (helperMap.has(name)) continue;
      if (hoistedHelperNames.has(name)) continue;
      if (SAFE_COMPILER_BUILTINS.has(name)) continue;
      if (TU_LIBRARY_HEADERS.has(name)) {
        headers.add(TU_LIBRARY_HEADERS.get(name));
        continue;
      }
      if (isReservedCompilerSymbol(name)) {
        // Reserved compiler helpers are not redeclared; their unresolved row
        // remains explicit and a later syntax-only body can avoid using them.
      } else {
        const fallback = fallbackHelperFor(name);
        if (fallback && !fallbackNames.has(name)) {
          fallbackNames.add(name);
          fallbackDeclarations.push(fallback);
          headersForText('uint64_t uint8_t', headers);
        }
      }
      if (name === 'unknown_call') {
        helperMap.set(name, Object.freeze({ name, kind:'unresolved-call-sentinel', declaration:null, external:false, requires:'callee-resolution' }));
        unresolvedRows.push(unresolved('unresolved-call-sentinel', name, 'callee-resolution-required'));
      } else if (PSEUDO_INTRINSIC.test(name)) {
        helperMap.set(name, Object.freeze({ name, kind:'pseudo-intrinsic', declaration:null, external:false, requires:'lowering' }));
        unresolvedRows.push(unresolved('pseudo-intrinsic', name, 'semantic-lowering-required'));
      } else {
        helperMap.set(name, Object.freeze({ name, kind:'unresolved-callee', declaration:null, external:false, requires:'callee-resolution' }));
        unresolvedRows.push(unresolved('unresolved-callee', name, 'callee-declaration-unavailable'));
      }
    }

    for (const name of globalLikeNames(fnScanSource, fnDeclBearing)) {
      if (selectedNames.has(name)) continue;
      if (fnWindowAliasNameSet.has(name)) continue;
      if (fnFunctionAddressNames.has(name)) continue;
      const address = globalKeyByName.get(name) ?? null;
      if (address == null) {
        const fallback = fallbackGlobalFor(name);
        if (fallback && !fallbackNames.has(name)) {
          fallbackNames.add(name);
          fallbackDeclarations.push(fallback);
          headersForText('uint8_t', headers);
        }
        if (!unresolvedGlobalNames.has(name)) {
          unresolvedGlobalNames.add(name);
          unresolvedRows.push(unresolved('unresolved-global', name, 'global-type-evidence-unavailable', {}));
        }
      }
    }
  }

  /*
   * PR #10074 review (HeyDeer 4959261450, regression
   * tests/reg-function-address-name.test.mjs "TU function-address identity"):
   * function-address declarations are keyed by NAME, so two functions that
   * take the addresses of two different functions both rendered `my_cb`
   * (0x210400 and 0x210500) used to share one `my_cb` declaration and return
   * the same value. A name now denotes one address across the unit: it must
   * map to a single taken address, agree with a selected definition of that
   * name, and not also name data storage. Otherwise every function that takes
   * that address is withheld, and the name's fabricated prototype is dropped.
   */
  const fnAddrTargetsByName = new Map();
  const fnAddrTakersByName = new Map();
  for (const fn of normalizedFunctions) {
    for (const entry of fn?.ctx?.renderedFunctionAddresses || []) {
      const refName = entry?.name;
      const refKey = addressKey(entry?.address);
      if (typeof refName !== 'string' || !C_IDENTIFIER.test(refName) || refKey == null) continue;
      if (!fnAddrTargetsByName.has(refName)) fnAddrTargetsByName.set(refName, new Set());
      if (!fnAddrTakersByName.has(refName)) fnAddrTakersByName.set(refName, new Set());
      fnAddrTargetsByName.get(refName).add(refKey);
      fnAddrTakersByName.get(refName).add(fn.index);
    }
  }
  const definitionKeysByName = new Map();
  for (const fn of normalizedFunctions) {
    const defKey = addressKey(fn.address);
    if (defKey == null) continue;
    for (const candidate of new Set([fn.name, fn.renderedName])) {
      if (typeof candidate !== 'string' || !candidate) continue;
      if (!definitionKeysByName.has(candidate)) definitionKeysByName.set(candidate, new Set());
      definitionKeysByName.get(candidate).add(defKey);
    }
  }
  // PR #10074 review (Devin 4959461183): compare against the data names the
  // unit actually EMITS (a row's rendered spelling, else its symbol name, and
  // byte-array fallbacks), not every original symbol name: data whose symbol
  // is `read` but which is rendered `global_220438` does not collide with the
  // function `read`.
  const emittedDataNames = new Set();
  for (const row of globalMap.values()) {
    const emitted = [...row.renderedNames].sort()[0] ?? [...row.names].sort()[0] ?? null;
    if (emitted) emittedDataNames.add(emitted);
  }
  for (const fb of fallbackDeclarations) {
    const m = /^\s*extern\s+uint8_t\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\]/.exec(String(fb));
    if (m) emittedDataNames.add(m[1]);
  }
  const conflictingFnAddrNames = new Map();
  for (const [refName, targets] of fnAddrTargetsByName) {
    const defKeys = definitionKeysByName.get(refName);
    const definitionDisagrees = defKeys != null && (defKeys.size !== 1 || ![...targets].every((k) => defKeys.has(k)));
    // PR #10074 review (HeyDeer 4959261459 / Devin 4959461440): a function
    // whose header declares it only on some hosts (asprintf before glibc
    // 2.38) keeps its real name, but no unit claims its address compiles.
    const nonportable = !selectedNames.has(refName) && functionAddressDeclaration(refName)?.portable === false;
    if (targets.size > 1 || definitionDisagrees || emittedDataNames.has(refName)) {
      conflictingFnAddrNames.set(refName, { targets: [...targets].sort(), reason: 'conflicting-function-address-name' });
    } else if (nonportable) {
      conflictingFnAddrNames.set(refName, { targets: [...targets].sort(), reason: 'function-address-declaration-nonportable' });
    }
  }
  for (const [refName, { targets, reason }] of conflictingFnAddrNames) {
    unresolvedRows.push(unresolved('unresolved-function-address', refName, reason, { address: targets.map((k) => addressText(k)).join(',') }));
    stdlibFunctionAddressNames.delete(refName);
    if (selectedNames.has(refName)) continue;
    for (let i = fallbackDeclarations.length - 1; i >= 0; i--) {
      const m = /^\s*(?:int|uint64_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(String(fallbackDeclarations[i]));
      if (m && m[1] === refName) fallbackDeclarations.splice(i, 1);
    }
    fallbackNames.delete(refName);
  }

  // N5: a header-declared function whose address one function takes must not
  // also keep a `uint64_t name(...)` fallback another function's call added:
  // the two declarations conflict (`uint64_t sync()` vs `void sync(void)`).
  if (stdlibFunctionAddressNames.size) {
    for (let i = fallbackDeclarations.length - 1; i >= 0; i--) {
      const m = /^\s*(?:int|uint64_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(String(fallbackDeclarations[i]));
      if (m && stdlibFunctionAddressNames.has(m[1])) {
        fallbackDeclarations.splice(i, 1);
        fallbackNames.delete(m[1]);
      }
    }
  }

  const prototypes = [...prototypeMap.values()].map((row) => {
    if (!row.conflict) return Object.freeze({ name:row.name, address:row.address, declaration:row.declaration, evidence:row.evidence, exact:row.exact });
    unresolvedRows.push(unresolved('unresolved-prototype', row.name, 'conflicting-prototype-evidence', { address:row.address }));
    return Object.freeze({ name:row.name, address:row.address, declaration:null, evidence:'conflicting-prototype-evidence', exact:false });
  }).sort(compareAddressThenName);

  // REG-ELF-DISPUTED-INTERIOR: these are possible live spans, never
  // bounds for arithmetic. A disagreement about the end does not make
  // a separately observed VA available for binding by its C name.
  // REG-ELF-OVERLAP-WIDTH: a different function may be the only
  // witness for the array. Compare at most 15 following byte addresses,
  // without treating an observed scalar width as an object extent.
  const liveStarts = new Set();
  const disputedSpans = [];
  for (const row of globalMap.values()) {
    if (row.liveSizes?.size) liveStarts.add(row.address);
    if (!row.liveSizes?.size || (!row.liveExtentConflict && row.liveSizes.size === 1)) continue;
    for (const size of row.liveSizes) disputedSpans.push({ start:row.address, end:row.address + BigInt(size) });
  }
  const disputedInterior = address => disputedSpans.some(span => span.start < address && address < span.end);

  // REG-GLOBAL-WINDOW-ALIAS / N1 & N4: build a TU-wide address-to-backing-storage
  // map across all functions BEFORE emitting global declarations so a memory
  // address aliased into `garr + offset` in one function is NEVER split into a
  // separate disconnected `extern`/`static` variable in another function.
  const tuWindowBackingByAddr = new Map();
  const backingConflictAddrs = new Set();
  const provenExtentByBaseLabel = new Map();
  for (const fn of normalizedFunctions) {
    for (const wa of windowAliasesByIndex[fn.index] || []) {
      if (wa.independent || disputedInterior(wa.address)) continue;
      const addrKey = addressKey(wa.address);
      if (addrKey == null) continue;
      const offset = BigInt(`0x${wa.offsetHex}`);
      const baseAddr = wa.address - offset;
      const waWidth = widthOfAliasPtrType(wa.ptrType);
      const endExtent = waWidth != null ? offset + BigInt(waWidth) : null;
      if (endExtent != null) {
        const prevExt = provenExtentByBaseLabel.get(wa.label) ?? 0n;
        if (endExtent > prevExt) provenExtentByBaseLabel.set(wa.label, endExtent);
      }
      const prior = tuWindowBackingByAddr.get(addrKey);
      if (!prior) {
        tuWindowBackingByAddr.set(addrKey, {
          baseLabel: wa.label,
          baseAddr,
          offset,
          offsetHex: wa.offsetHex,
          address: wa.address,
        });
      } else if (prior.baseLabel !== wa.label || prior.offset !== offset) {
        backingConflictAddrs.add(addrKey);
      }
    }
  }

  const isWindowBaseRow = (row, backing) => backing.offset === 0n
    && (row.renderedNames.has(backing.baseLabel) || row.names.has(backing.baseLabel));
  const globals = [];
  for (const [key, row] of globalMap.entries()) {
    // N1/N4: addresses owned by a TU backing window are resolved onto that shared
    // backing storage below (never declared as a second disconnected C variable).
    // PR #10074 review (Devin 4959285794): an offset-0 window alias
    // (`global_220180` == `garr + 0x0`) shares the BASE's own address; the
    // base row itself must stay declared, or the alias has nothing to name.
    let leading = false;
    if (liveStarts.size && !row.liveSizes?.size && !row.isRenderedAddress) {
      const widths = [...row.sizes, ...[...row.irTypes, ...row.renderedStorageTypes, ...row.closureBinaryTypes].map(typeByteSizeForTu)];
      const maxWidth = widths.reduce((n, w) => w > n && w <= 16 ? w : n, 0);
      for (let i = 1; i < maxWidth && !leading; i++) leading = liveStarts.has(row.address + BigInt(i));
    }
    const interior = !row.liveSizes?.size && (row.liveInterior || leading || disputedInterior(row.address));
    if (interior && !row.isRenderedAddress && !row.irArrayTypes.size && !row.hasArraySubscriptUse) {
      // Recover the width per function, since separate functions can
      // legitimately use different widths at the same observed VA.
      tuWindowBackingByAddr.set(key, { independent:true, baseLabel:null, offset:0n, address:row.address });
      continue;
    }
    const ownedBacking = tuWindowBackingByAddr.get(key);
    if (ownedBacking && !isWindowBaseRow(row, ownedBacking)) continue;
    const renderedNames = [...row.renderedNames].sort();
    const names = [...row.names].sort();
    const name = renderedNames[0] ?? names[0] ?? `global_${BigInt(key).toString(16).toUpperCase()}`;
    const irTypes = [...row.irTypes].sort();
    const irArrayTypes = [...(row.irArrayTypes || [])].sort();
    const closureBinaryTypes = [...row.closureBinaryTypes].sort();
    const renderedStorageTypes = [...(row.renderedStorageTypes || [])].sort();
    let declaration = null;
    let resolvedType = null;
    let reason = null;
    let fallback = null;
    // N2 & N3: ANY non-array object type (scalar OR pointer like `uint8_t *`)
    // conflicts with bare address rendering (`row.isRenderedAddress`, where the
    // bare identifier evaluates to the object's address rather than its stored
    // value) AND conflicts with array-typed evidence (`irArrayTypes`, where bare
    // scalar writes like `garr++` do not compile).
    const hasNonArrayObjectEvidence = irTypes.length > 0 || closureBinaryTypes.length > 0 || renderedStorageTypes.length > 0;
    // REG-ELF-LIVE-IDENTITY: a disputed extent cannot be restored by
    // merging a second producer that only observed the same ELF size.
    const liveSize = !row.liveExtentConflict && row.liveSizes?.size === 1 ? [...row.liveSizes][0] : null;
    if (renderedNames.length > 1) {
      reason = 'conflicting-rendered-global-identifiers';
    } else if (row.liveSizes?.size || interior) {
      // REG-ELF-LIVE-EVIDENCE: DWARF and linker identity are orthogonal.
      // Even on a type conflict, retain the named import and report the
      // conflicting witness rather than linking to an unrelated C name.
      const va = row.address.toString(16);
      resolvedType = `uint8_t[${liveSize ?? ''}]`;
      declaration = `extern uint8_t ${name}[${liveSize ?? ''}] __asm__("unk_${va}");`;
      if ((!liveSize && !interior) || hasNonArrayObjectEvidence || [...row.sizes].some(n => n !== liveSize) ||
          irArrayTypes.some(t => t !== resolvedType && t !== 'uint8_t[]')) {
        unresolvedRows.push(unresolved('unresolved-global', name, 'conflicting-live-storage-extent', {address:addressText(row.address)}));
      }
      unresolvedRows.push(unresolved('unresolved-global', name, 'requires-live-image-storage', {address:addressText(row.address)}));
    } else if (row.isRenderedAddress && hasNonArrayObjectEvidence) {
      reason = 'conflicting-global-type-evidence';
    } else if (irArrayTypes.length > 0 && hasNonArrayObjectEvidence) {
      reason = 'conflicting-global-type-evidence';
    } else if (irTypes.length === 1 && C_IDENTIFIER.test(name)) {
      resolvedType = irTypes[0];
      declaration = `extern ${resolvedType} ${name};`;
    } else if (irTypes.length > 1) {
      reason = 'conflicting-global-type-evidence';
    } else if (irArrayTypes.length === 1 && C_IDENTIFIER.test(name)) {
      const am = /^(.+)\[(\d*)\]$/.exec(irArrayTypes[0]);
      if (am) {
        resolvedType = irArrayTypes[0];
        declaration = `extern ${am[1]} ${name}[${am[2]}];`;
      } else {
        reason = 'global-type-evidence-unavailable';
      }
    } else if (irArrayTypes.length > 1) {
      reason = 'conflicting-global-type-evidence';
    } else if (closureBinaryTypes.length === 1 && !row.hasArraySubscriptUse && C_IDENTIFIER.test(name)) {
      resolvedType = closureBinaryTypes[0];
      declaration = `static ${resolvedType} ${name};`;
    } else if (closureBinaryTypes.length > 1) {
      reason = 'conflicting-global-type-evidence';
    } else if (renderedStorageTypes.length === 1 && !row.isRenderedAddress && C_IDENTIFIER.test(name)) {
      resolvedType = renderedStorageTypes[0];
      declaration = `extern ${resolvedType} ${name};`;
    } else if (renderedStorageTypes.length > 1) {
      reason = 'conflicting-global-type-evidence';
    } else if (row.isRenderedAddress && C_IDENTIFIER.test(name)) {
      resolvedType = 'uint8_t[]';
      declaration = `extern uint8_t ${name}[];`;
    } else {
      reason = 'global-type-evidence-unavailable';
    }
    if (declaration) headersForText(declaration, headers);
    else {
      unresolvedRows.push(unresolved('unresolved-global', name, reason, { address:addressText(row.address) }));
      fallback = reason === 'global-type-evidence-unavailable' ? fallbackGlobalFor(name) : null;
      if (fallback && !fallbackNames.has(name)) {
        fallbackNames.add(name);
        fallbackDeclarations.push(fallback);
        headersForText('uint8_t', headers);
      }
    }
    globals.push(Object.freeze({
      name, address:addressText(row.address), declaration, type:resolvedType,
      size:row.liveSizes?.size || interior ? liveSize : [...row.sizes].sort((a, b) => a - b)[0] ?? null,
      ...(row.liveSizes?.size || interior ? {liveBinding:true} : {}), ...(interior ? {liveInterior:true} : {}), provenance:[...row.provenance].sort(),
      certainty:declaration ? 'evidence-backed-nonexact' : 'unresolved', exact:false,
    }));
  }
  globals.sort(compareAddressThenName);

  // Compute confirmed byte bounds for every base backing global in the TU.
  const globalDeclByName = new Map();
  const confirmedExtentByBaseLabel = new Map();
  const liveOwners = new Map();
  const nonOverlaidGlobalAddrs = [];
  for (const row of globals) {
    if (row.declaration && C_IDENTIFIER.test(row.name)) {
      globalDeclByName.set(row.name, row.declaration);
      if (row.liveBinding) liveOwners.set(row.name, row);
      const declExt = row.liveBinding && row.size ? BigInt(row.size) : declaredGlobalByteExtent(row.declaration);
      const provExt = provenExtentByBaseLabel.get(row.name) ?? null;
      if (declExt != null) confirmedExtentByBaseLabel.set(row.name, declExt);
      else if (!row.liveBinding && provExt != null) confirmedExtentByBaseLabel.set(row.name, provExt);
    }
    const rowKey = addressKey(row.address);
    if (rowKey != null) nonOverlaidGlobalAddrs.push(BigInt(rowKey));
  }
  for (const fb of fallbackDeclarations) {
    const m = /\buint8_t\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\]\s*;/.exec(String(fb));
    if (m && !globalDeclByName.has(m[1])) {
      globalDeclByName.set(m[1], String(fb));
      const provExt = provenExtentByBaseLabel.get(m[1]) ?? null;
      if (provExt != null && !confirmedExtentByBaseLabel.has(m[1])) {
        confirmedExtentByBaseLabel.set(m[1], provExt);
      }
    }
  }
  /*
   * PR #10074 review (HeyDeer 4959261443, regression
   * tests/reg-named-global-storage.test.mjs "contained direct access"): a
   * global whose address lies STRICTLY inside another declared global's
   * confirmed byte extent is the same storage, not a second object. With
   * `garr` evidenced as `uint8_t[64]`, `fn_mix(1)` writing `garr + 4` and a
   * second function reading 0x220184 used to get its own
   * `extern uint32_t global_220184;`, so the read never saw the write
   * (expected: the same 4 bytes). Such a row is never declared on its own:
   * each function that reads it gets a per-function alias onto the base below
   * (when its width fits the confirmed extent), or it stays undeclared and
   * the function is withheld. A row inside two bases, or one that is itself a
   * base/window label, is ambiguous and fails closed as a storage conflict.
   */
  const containedBaseRanges = [];
  for (const row of globals) {
    if (!row.declaration || !C_IDENTIFIER.test(row.name)) continue;
    const ext = confirmedExtentByBaseLabel.get(row.name);
    const rowKey = addressKey(row.address);
    if (ext == null || ext <= 0n || rowKey == null) continue;
    containedBaseRanges.push({ name: row.name, start: BigInt(rowKey), end: BigInt(rowKey) + ext });
  }
  const windowBaseLabels = new Set();
  for (const backing of tuWindowBackingByAddr.values()) windowBaseLabels.add(backing.baseLabel);
  const ownersByIndex = globals.map((row) => {
    if (row.liveInterior) return [];
    const rowKey = addressKey(row.address);
    if (rowKey == null) return [];
    const addr = BigInt(rowKey);
    return containedBaseRanges.filter((b) => b.name !== row.name && b.start < addr && addr < b.end);
  });
  const ownerNames = new Set(ownersByIndex.flatMap((owners) => owners.map((b) => b.name)));
  const containedBackingByAddr = new Map();
  for (let i = 0; i < globals.length; i++) {
    const row = globals[i];
    const rowKey = addressKey(row.address);
    const owners = ownersByIndex[i];
    if (rowKey == null || !owners.length) continue;
    const addr = BigInt(rowKey);
    const isBase = windowBaseLabels.has(row.name) || ownerNames.has(row.name);
    if (owners.length > 1 || isBase) {
      containedBackingByAddr.set(rowKey, { conflict: true });
    } else {
      const offset = addr - owners[0].start;
      containedBackingByAddr.set(rowKey, {
        baseLabel: owners[0].name, baseAddr: owners[0].start, offset,
        offsetHex: offset.toString(16).toUpperCase(), address: addr,
      });
    }
    if (row.declaration) {
      globals[i] = Object.freeze({ ...row, declaration: null, type: null, certainty: 'overlaid-storage' });
      globalDeclByName.delete(row.name);
      confirmedExtentByBaseLabel.delete(row.name);
    } else if (fallbackNames.has(row.name)) {
      // PR #10074 review (HeyDeer 4959426739): an evidence-less row inside a
      // confirmed base (`&global_220184` inside `uint8_t garr[64]`) must not
      // keep its `extern uint8_t global_220184[];` byte-array fallback either:
      // that is a second object at a different address. Its users get an
      // alias below or stay undeclared and are withheld.
      for (let f = fallbackDeclarations.length - 1; f >= 0; f--) {
        const m = /^\s*extern\s+uint8_t\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\]/.exec(String(fallbackDeclarations[f]));
        if (m && m[1] === row.name) fallbackDeclarations.splice(f, 1);
      }
      fallbackNames.delete(row.name);
      globalDeclByName.delete(row.name);
    }
  }
  if (containedBackingByAddr.size) {
    for (let i = nonOverlaidGlobalAddrs.length - 1; i >= 0; i--) {
      if (containedBackingByAddr.has(addressKey(nonOverlaidGlobalAddrs[i]))) nonOverlaidGlobalAddrs.splice(i, 1);
    }
  }
  nonOverlaidGlobalAddrs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hasInterveningBaseGlobal = (baseAddr, accessEnd) => {
    for (const a of nonOverlaidGlobalAddrs) {
      if (a <= baseAddr) continue;
      if (a < accessEnd) return true;
      break;
    }
    return false;
  };

  // REG-GLOBAL-WINDOW-ALIAS / U06 / A-R2-2 / B->A-5 / N1 / N4:
  // Resolve per-function typed `#define`/`#undef` aliases against the SINGLE
  // shared TU backing storage. Both functions that emitted window aliases AND
  // functions that directly accessed the same address map onto the same base
  // object whenever `offset + accessWidth <= confirmedBaseExtent`; otherwise
  // fail closed explicitly (never split one address into two variables and
  // never claim `complete` when bounds are unconfirmed).
  const liveViews = options.imageZeroFillProvider === true ? new Map() : null;
  const resolvedWindowAliasesByIndex = new Map();
  const addAliasForFn = (fnIdx, aliasName, baseLabel, baseDecl, offsetHex, ptrType) => {
    let list = resolvedWindowAliasesByIndex.get(fnIdx);
    if (!list) { list = []; resolvedWindowAliasesByIndex.set(fnIdx, list); }
    if (list.some((a) => a.aliasName === aliasName)) return;
    const baseIsArray = /\[\s*\d*\s*\]\s*(?:__asm__\("unk_[0-9a-f]+"\))?;/.test(baseDecl);
    const baseExpr = baseIsArray ? baseLabel : `&${baseLabel}`;
    const defineLine = `#define ${aliasName} (*(${ptrType} *)((uint8_t *)${baseExpr} + 0x${offsetHex})) /* hex: global window alias of ${baseLabel} */`;
    const undefLine = `#undef ${aliasName} /* hex: global window alias end */`;
    list.push({ aliasName, baseLabel, defineLine, undefLine });
    headers.add('<stdint.h>');
    if (MAY_ALIAS_TYPEDEFS.has(ptrType)) {
      typeDeclarations.add(MAY_ALIAS_TYPEDEFS.get(ptrType));
    } else if (FIXED_WIDTH_ALIASES.has(ptrType)) {
      typeDeclarations.add(`typedef ${FIXED_WIDTH_ALIASES.get(ptrType)} ${ptrType};`);
    }
  };

  // REG-ELF-LIVE-BOUNDS: a word at the last byte of a symbol is not
  // backed by that array. Keep the whole access at its VA and require a
  // provider for the complete span. Both alias paths use the same proof.
  const pendingAccesses = new Map();
  // A shared VA may have several access widths. Keep the widest for
  // overlap checks only, never as an assumed storage extent.
  const accessWidths = new Map();
  const needsSeparateAccess = (fnIdx, aliasName, label, address, offset, ptrType) => {
    const owner = liveOwners.get(label);
    if (label != null && !owner) return false;
    const width = widthOfAliasPtrType(ptrType) ?? (label == null ? typeByteSizeForTu(ptrType) : null);
    if (owner?.size && width && BigInt(owner.address) + offset === address &&
        offset + BigInt(width) <= BigInt(owner.size)) return false;
    const va = address.toString(16);
    const name = `__hex_live_access_${va}`;
    const declaration = `extern unsigned char ${name}[] __asm__("unk_${va}");`;
    if (width) accessWidths.set(name, Math.max(width, accessWidths.get(name) ?? 0));
    if (!pendingAccesses.has(name)) {
      pendingAccesses.set(name, Object.freeze({
        name, address:addressText(address), declaration, size:null, type:'unsigned char[]',
        provenance:['linked-image-binding'], certainty:'evidence-backed-nonexact', exact:false,
      }));
    }
    const type = ptrType === 'unsigned __int128' ? '__hex_alias_u128' : mayAliasSpecForCType(ptrType)?.ptrType ?? ptrType;
    addAliasForFn(fnIdx, aliasName, name, declaration, '0', type);
    unresolvedRows.push(unresolved('unresolved-global-use', aliasName,
      'live-storage-access-outside-proven-extent', {address:addressText(address), width}));
    return true;
  };

  for (const fn of normalizedFunctions) {
    const seenForFn = new Set();
    for (const wa of windowAliasesByIndex[fn.index] || []) {
      if (seenForFn.has(wa.aliasName)) continue;
      seenForFn.add(wa.aliasName);
      if (wa.independent || disputedInterior(wa.address)) {
        needsSeparateAccess(fn.index, wa.aliasName, null, wa.address, 0n, wa.ptrType);
        continue;
      }
      const addrKey = addressKey(wa.address);
      const baseDecl = globalDeclByName.get(wa.label);
      if (!baseDecl || (addrKey != null && backingConflictAddrs.has(addrKey))) {
        const failReason = (addrKey != null && backingConflictAddrs.has(addrKey))
          ? 'conflicting-global-backing-storage'
          : 'global-window-alias-base-unavailable';
        if (!unresolvedGlobalNames.has(wa.aliasName)) {
          unresolvedGlobalNames.add(wa.aliasName);
          unresolvedRows.push(unresolved('unresolved-global', wa.aliasName, failReason, { address: addressText(wa.address) }));
        }
        continue;
      }
      const offset = BigInt(`0x${wa.offsetHex}`);
      const waWidth = widthOfAliasPtrType(wa.ptrType);
      if (needsSeparateAccess(fn.index, wa.aliasName, wa.label, wa.address, offset, wa.ptrType)) continue;
      const explicitDeclExt = confirmedExtentByBaseLabel.get(wa.label);
      if (explicitDeclExt != null && waWidth != null && offset + BigInt(waWidth) > explicitDeclExt) {
        if (!unresolvedGlobalNames.has(wa.aliasName)) {
          unresolvedGlobalNames.add(wa.aliasName);
          unresolvedRows.push(unresolved('unresolved-global', wa.aliasName, 'global-backing-window-bounds-unconfirmed', { address: addressText(wa.address) }));
        }
        continue;
      }
      addAliasForFn(fn.index, wa.aliasName, wa.label, baseDecl, wa.offsetHex, wa.ptrType);
    }

    // Direct references in `fn` to any address owned by a TU backing window:
    const fnDirect = fnDirectGlobalsByIndex[fn.index];
    if (fnDirect) {
      for (const [addrKey, directRec] of fnDirect.entries()) {
        const backing = tuWindowBackingByAddr.get(addrKey) ?? containedBackingByAddr.get(addrKey);
        if (!backing) continue;
        const storageConflict = backingConflictAddrs.has(addrKey) || backing.conflict === true;
        const directNames = [...directRec.renderedNames, ...directRec.names].filter((n) => C_IDENTIFIER.test(n));
        const directName = directNames[0] ?? `global_${BigInt(addrKey).toString(16).toUpperCase()}`;
        if (seenForFn.has(directName)) continue;
        // The base object itself (offset 0, same name) is declared, never aliased to itself.
        if (directName === backing.baseLabel) continue;
        const baseDecl = storageConflict ? null : globalDeclByName.get(backing.baseLabel);
        const baseExtent = storageConflict ? null : confirmedExtentByBaseLabel.get(backing.baseLabel) ?? null;
        const directScalarTypes = [...new Set([...directRec.irTypes, ...directRec.closureBinaryTypes, ...directRec.renderedStorageTypes])];
        // The direct access width: its one evidence type, else its one IR
        // access size (unsigned, like the window aliases the closure emits).
        const directSizes = [...directRec.sizes];
        const aliasSpec = directRec.isRenderedAddress
          ? null
          : directScalarTypes.length === 1
            ? mayAliasSpecForCType(directScalarTypes[0])
            : (directScalarTypes.length === 0 && directSizes.length === 1
              ? mayAliasSpecForCType(({ 1: 'uint8_t', 2: 'uint16_t', 4: 'uint32_t', 8: 'uint64_t' })[directSizes[0]] ?? null)
              : null);
        if (backing.independent && !aliasSpec) {
          // Preserve the producer's standalone type without treating a
          // default spelling as evidence for array bounds or access width.
          const wide = !directScalarTypes.length && directSizes.length === 1 && directSizes[0] === 16;
          const fallback = directScalarTypes.length === 1 ? directScalarTypes[0] : wide ? 'unsigned __int128' : 'uint64_t';
          needsSeparateAccess(fn.index, directName, null, directRec.address, 0n, fallback);
          unresolvedRows.push(unresolved('unresolved-global-use', directName, 'unverified-live-access-width',
            {address:addressText(directRec.address)}));
          continue;
        }
        if (!storageConflict && aliasSpec && needsSeparateAccess(fn.index, directName, backing.baseLabel,
            directRec.address, backing.offset, aliasSpec.ptrType)) continue;
        const boundsConfirmed = Boolean(
          baseDecl
          && !storageConflict
          && aliasSpec
          && baseExtent != null
          && backing.offset + BigInt(aliasSpec.width) <= baseExtent
          && !hasInterveningBaseGlobal(backing.baseAddr, directRec.address + BigInt(aliasSpec.width)),
        );
        if (boundsConfirmed) {
          seenForFn.add(directName);
          addAliasForFn(fn.index, directName, backing.baseLabel, baseDecl, backing.offsetHex, aliasSpec.ptrType);
          // REG-ELF-IMAGE-VIEW (wasm-ir-v2-unk-globals.test.mjs):
          // global_20064 read through buffer+4 is not a second allocation.
          // Record only direct scalar aliases that passed the unique-owner,
          // VA and full-width checks above. Mixed evidence stays disputed.
          if (liveViews && backing.offset > 0n && liveOwners.has(backing.baseLabel)) {
            const address = addressText(directRec.address);
            const view = liveViews.get(address) ?? {name:directName, base:backing.baseLabel,
              ...aliasSpec, users:new Set()};
            if (view.name !== directName || view.base !== backing.baseLabel || view.ptrType !== aliasSpec.ptrType ||
                directSizes.length !== 1 || directSizes[0] !== aliasSpec.width ||
                !directRec.renderedNames.has(directName)) view.conflict = true;
            view.users.add(fn.index);
            liveViews.set(address, view);
          }
        } else {
          const failReason = storageConflict
            ? 'conflicting-global-backing-storage'
            : 'global-backing-window-bounds-unconfirmed';
          if (!unresolvedGlobalNames.has(directName)) {
            unresolvedGlobalNames.add(directName);
            unresolvedRows.push(unresolved('unresolved-global', directName, failReason, { address: addressText(directRec.address) }));
          }
        }
      }
    }
    const fnList = resolvedWindowAliasesByIndex.get(fn.index);
    if (fnList?.length) {
      fnList.sort((a, b) => (a.aliasName < b.aliasName ? -1 : a.aliasName > b.aliasName ? 1 : 0));
    }
  }

  /*
   * Declaration sections (evidence prototypes, and any future
   * declaration-bearing text) are emitted before the function texts, so an
   * alias spelling such as `uint64` inside a prototype cannot rely on the
   * per-function fixed-width prelude that follows it.  Give every alias used by
   * an emitted declaration its standard fixed-width contract in the prelude.
   * The definition is the standard spelling the decompiler already maps the
   * alias to, so a later per-function `typedef __UINT64_TYPE__ uint64;`
   * repeats an identical type, which C11 allows inside one translation unit.
   */
  const declarationAliasText = declarationSectionText([...prototypeMap.values()]);
  if (declarationAliasText) aliasContractsForText(declarationAliasText, headers, typeDeclarations);


  /*
   * Emitted-definition decision point.  A function whose recovered body passes
   * the conservative syntax gates keeps its real body in the emitted source
   * (`syntaxOnly:false`).  Everything else keeps the explicit placeholder, and
   * every placeholder stays recorded as `syntax-only-function-body` so a
   * placeholder can never be counted as a parsed recovered function.
   */
  const synthesizedStructDecls = (() => {
    const names = [...synthesizedStructs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!names.length) return [];
    const nameSet = new Set(names);
    const deps = new Map();
    for (const sName of names) {
      const d = new Set();
      const fieldMap = synthesizedStructs.get(sName);
      for (const fieldType of fieldMap.values()) {
        if (String(fieldType).includes('*')) continue;
        for (const other of nameSet) {
          if (other !== sName && new RegExp(`\\b${other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(String(fieldType))) {
            d.add(other);
          }
        }
      }
      deps.set(sName, d);
    }
    const ordered = [];
    const state = new Map();
    const visit = (n) => {
      const st = state.get(n) || 0;
      if (st === 2 || st === 1) return;
      state.set(n, 1);
      for (const dep of [...(deps.get(n) || [])].sort()) visit(dep);
      state.set(n, 2);
      ordered.push(n);
    };
    for (const n of names) visit(n);
    const fwdDecls = names.map((sName) => `typedef struct ${sName} ${sName};`);
    const bodyDecls = ordered.map((structName) => {
      const fieldMap = synthesizedStructs.get(structName);
      const fieldsText = [...fieldMap.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([fieldName, fieldType]) => `${fieldType} ${fieldName};`)
        .join(' ');
      return `struct ${structName} { ${fieldsText} };`;
    });
    return [...fwdDecls, ...bodyDecls];
  })();
  if (synthesizedStructDecls.length) {
    const structDeclText = synthesizedStructDecls.join('\n');
    aliasContractsForText(structDeclText, headers, typeDeclarations, { ownTypedefsEmitted:false });
    headersForText(structDeclText, headers);
  }

  if (hoistedHelperBlocks.size) {
    for (const blockText of hoistedHelperBlocks.values()) {
      aliasContractsForText(blockText, headers, typeDeclarations, { ownTypedefsEmitted: false });
    }
  }

  const eligibilityContext = bodyEligibilityContext({
    prototypes, globals,
    fallbackDeclarations, selectedNames,
    synthesizedStructs, headers, hoistedHelperNames,
    typeDeclarations,
    stdlibFunctionAddressNames,
  });
  // A selected definition whose recovered signature carries no parameter
  // spellings is emitted unprototyped; an arity-unknown call to it cannot
  // contradict that declaration.  A selected definition with recovered
  // parameters has a known arity: an arity-unknown call to it must not be
  // emitted faithfully, because its published declaration would reject the
  // call.
  for (const fn of normalizedFunctions) {
    const fnName = String(fn?.renderedName ?? '');
    if (!C_IDENTIFIER.test(fnName)) continue;
    const emittedDecl = safeSignatureDeclaration(fn?.signature, synthesizedStructNames);
    if (emittedDecl) {
      const bounds = parseSignatureArity(emittedDecl, fnName);
      if (bounds) eligibilityContext.knownArityBounds.set(fnName, bounds);
      else eligibilityContext.knownArityBounds.delete(fnName);
    }
    const declaration = safeSignatureDeclaration(fn?.originalSignature ?? fn?.signature, synthesizedStructNames);
    if (!declaration) continue;
    if (isUnprototypedDeclaration(declaration, fnName)) {
      eligibilityContext.unprototypedFallbacks.add(fnName);
    } else {
      eligibilityContext.knownAritySelected.add(fnName);
    }
    const ptrIdx = parsePointerParameterIndices(declaration);
    if (ptrIdx) eligibilityContext.pointerParamPositions.set(fnName, ptrIdx);
  }
  shareLiveBindings(irStorage, globals);
  const conflicts = conflictingIrStorage(irStorage, globals);
  // Hoisting a macro changes every definition in the unit. A separate
  // function or global must never be turned into a register read.
  const hasThreadPointer = threadPointerSources.some(Boolean);
  const threadPointerConflict = hasThreadPointer && (
    [TPIDR_READ, TPIDR_GUARD].some(name => selectedNames.has(name) || prototypeMap.has(name) ||
      globalDeclByName.has(name) || fallbackNames.has(name) || hoistedHelperNames.has(name)) ||
    normalizedFunctions.some(fn => /\b(?:__hex_read_tpidr_el0|HEX_A64_TPIDR_EL0)\b/.test(
      threadPointerSources[fn.index] ? fn.originalSignature : declarationBearingText(fn.originalPseudocode))));
  const threadPointerContext = hasThreadPointer && {
    ...eligibilityContext, hoistedHelperNames:new Set([...hoistedHelperNames, TPIDR_READ]),
  };
  const hoistedStorage = new Map();
  for (const fn of normalizedFunctions) {
    const storage = irStorage[fn.index];
    if (storage && [...storage.names].some(name => conflicts.has(name) || selectedNames.has(name) ||
        prototypeMap.has(name) || globalDeclByName.has(name) || fallbackNames.has(name))) {
      fn.bodyWithheldReason = 'conflicting-global-backing-storage';
      continue;
    }
    const fnAliases = resolvedWindowAliasesByIndex.get(fn.index);
    eligibilityContext.functionWindowAliasNames = fnAliases?.length
      ? new Set(fnAliases.map((a) => a.aliasName))
      : null;
    eligibilityContext.functionWindowAliasBases = fnAliases?.length
      ? new Set(fnAliases.map((a) => a.baseLabel))
      : null;
    const conflictingRef = [...conflictingFnAddrNames.keys()].find((refName) => fnAddrTakersByName.get(refName)?.has(fn.index));
    if (conflictingRef) {
      fn.bodyWithheldReason = `${conflictingFnAddrNames.get(conflictingRef).reason}:${conflictingRef}`;
      continue;
    }
    if (storage) {
      eligibilityContext.functionWindowAliasNames = new Set([...(eligibilityContext.functionWindowAliasNames || []), ...storage.names]);
      eligibilityContext.functionWindowAliasBases = new Set([...(eligibilityContext.functionWindowAliasBases || []), ...storage.names, ...storage.aliases.map(a => a.baseLabel)]);
    }
    const threadSource = threadPointerSources[fn.index];
    if (threadSource && threadPointerConflict) {
      fn.bodyWithheldReason = 'conflicting-thread-pointer-provider';
      continue;
    }
    // REG-TU-ORDERED-FP. Never bind an unrelated call to a private FP
    // helper. Check the whole unit before publishing any definition.
    const ordered = orderedFpSources[fn.index];
    let context = threadSource ? threadPointerContext : eligibilityContext;
    if (ordered) {
      const names = [...ordered.blocks.keys()];
      if (names.some(name => !orderedFpDefinitions.get(name) || selectedNames.has(name) ||
          prototypeMap.has(name) || globalDeclByName.has(name) || fallbackNames.has(name))) {
        fn.bodyWithheldReason = 'conflicting-ordered-fp-helper';
        continue;
      }
      const knownArityBounds = new Map(context.knownArityBounds);
      for (const [name, { arity }] of ordered.blocks) knownArityBounds.set(name, { min:arity, max:arity });
      context = { ...context, knownArityBounds,
        hoistedHelperNames:new Set([...hoistedHelperNames, ...names]) };
    }
    const adapted = storage?.adapted ?? threadSource ?? wordAliasSources[fn.index] ?? ordered?.adapted;
    let verdict = faithfulBodyEligibility(adapted ? { ...fn, pseudocode:adapted } : fn, context);
    if (verdict.reason === 'body-prefix-unaccounted') {
      const entry = arm64EntryContext(wordAliasSources[fn.index] ?? fn.originalPseudocode);
      // This standalone export must not add a conflicting declaration to a
      // multi-function unit or override recovered prototype evidence.
      if (entry && normalizedFunctions.length === 1 &&
          !selectedNames.has('__hex_entry_register') &&
          !prototypeMap.has('__hex_entry_register') &&
          !globals.some((row) => row.name === '__hex_entry_register') &&
          [...entry.declarations].every(([name]) =>
            !selectedNames.has(name) && !prototypeMap.has(name) &&
            !globals.some((row) => row.name === name))) {
        const accepted = new Set(['__hex_entry_register', ...entry.declarations.keys()]);
        const partialContext = { ...eligibilityContext,
          hoistedHelperNames: new Set([...hoistedHelperNames, ...accepted]) };
        const trial = faithfulBodyEligibility({ ...fn, pseudocode:entry.adapted }, partialContext);
        if (trial.eligible) {
          verdict = trial;
          for (let i = fallbackDeclarations.length - 1; i >= 0; --i) {
            const name = /\b([A-Za-z_][A-Za-z0-9_]*)\(/.exec(fallbackDeclarations[i])?.[1];
            if (accepted.has(name)) fallbackDeclarations.splice(i, 1);
          }
          headers.add('<stdint.h>');
          const provider = 'extern uint64_t __hex_entry_register(uint32_t);';
          const declarations = [provider];
          for (const [name, line] of entry.declarations) {
            const declaration = line.replace('();', '(__HEX_ANY_ARGS);');
            declarations.push(declaration);
            helperMap.set(name, Object.freeze({
              name, kind:'external-callee', declaration,
              external:true, requires:'argument-types-unverified',
            }));
          }
          hoistedHelperBlocks.set('arm64-entry-state-provider', declarations.join('\n'));
          for (let i = unresolvedRows.length - 1; i >= 0; --i) {
            const row = unresolvedRows[i];
            if (row.kind !== 'unresolved-callee') continue;
            if (row.subject === '__hex_entry_register') unresolvedRows.splice(i, 1);
            else if (entry.declarations.has(row.subject)) {
              unresolvedRows[i] = unresolved('unresolved-prototype', row.subject,
                'emitted-return-type-only; argument-types-unverified');
            }
          }
          helperMap.set('__hex_entry_register', Object.freeze({
            name:'__hex_entry_register', kind:'entry-state-provider', declaration:provider,
            external:true, requires:'caller-register-state',
          }));
          unresolvedRows.push(unresolved('unresolved-entry-state', fn.renderedName,
            'requires-caller-supplied-arm64-register-provider'));
        }
      }
    }
    if (verdict.eligible) {
      for (const [name, block] of ordered?.blocks ?? []) {
        if (block.arity === 1) headers.add('<stdint.h>');
        hoistedHelperBlocks.set('ordered-fp:' + name, block.text);
      }
      if (threadSource && !hoistedHelperBlocks.has(TPIDR_GUARD)) {
        headers.add('<stdint.h>');
        hoistedHelperBlocks.set(TPIDR_GUARD, TPIDR_PRELUDE);
        helperMap.set(TPIDR_READ, Object.freeze({
          name:TPIDR_READ, kind:'thread-pointer-provider', declaration:TPIDR_PROVIDER,
          external:true, requires:'aarch64-tls-layout-or-provider',
        }));
        unresolvedRows.push(unresolved('unresolved-thread-pointer', TPIDR_READ, 'requires-aarch64-tls-layout-or-provider'));
      }
      if (storage) {
        if (storage.guard && !hoistedHelperBlocks.has('__stack_chk_guard')) {
          hoistedHelperBlocks.set('__stack_chk_guard', storage.guard);
          unresolvedRows.push(unresolved('unresolved-global', '__stack_chk_guard', 'requires-external-symbol'));
        }
        for (const obj of storage.objects) hoistedStorage.set(obj.name, obj);
        resolvedWindowAliasesByIndex.set(fn.index, [...(fnAliases || []), ...storage.aliases]);
      }
      const issue = jumpContextIssue(verdict.signature, verdict.bodyText);
      if (issue) unresolvedRows.push(unresolved('unresolved-jump-context', fn.name, issue));
      const body = storage ? storageAccessBody(verdict.bodyText, storage, typeDeclarations, headers, unresolvedRows) : verdict.bodyText;
      fn.sourcePseudocode = `${verdict.signature.slice(0, -1)} ${body}`;
      fn.syntaxOnly = false;
    } else {
      fn.bodyWithheldReason = verdict.reason;
    }
  }
  for (const { name, address, declaration, size } of hoistedStorage.values()) {
    const live = size == null;
    if (live) unresolvedRows.push(unresolved('unresolved-global', name, 'requires-live-image-storage', {address:addressText(address)}));
    else headers.add('<stdint.h>');
    globals.push(Object.freeze({
      name, address:addressText(address), declaration, size,
      type:live ? 'unsigned char[]' : 'const uint8_t[]',
      provenance:[live ? 'linked-image-binding' : 'immutable-image-bytes'],
      certainty:'evidence-backed-nonexact', exact:false,
    }));
  }
  for (const access of pendingAccesses.values()) globals.push(access);
  if (hoistedStorage.size || pendingAccesses.size) globals.sort(compareAddressThenName);
  eligibilityContext.functionWindowAliasNames = null;
  eligibilityContext.functionWindowAliasBases = null;

  // PR #10074 review (Devin 4959707965): a restored definition whose name an
  // included header also declares (a selected `usleep` while another function
  // still needs <unistd.h>) redeclares a library function with a recovered
  // signature the host header may contradict; the unit cannot claim it
  // compiles. Regression: tests/reg-function-address-name.test.mjs
  // ("restored definition").
  // PR #10074 review (HeyDeer 4963647767): the header that declares the name
  // need not be included directly -- glibc's <string.h> includes <strings.h>
  // (and so declares `int strcasecmp(const char *, const char *)`) under the
  // default __USE_MISC, and which system header pulls in which other one is a
  // property of the host C library. A library-named definition is therefore
  // complete only when every included header declares no functions at all
  // (FUNCTION_FREE_HEADERS); otherwise the conflict cannot be ruled out.
  const FUNCTION_FREE_HEADERS = new Set(['<stdint.h>', '<stddef.h>', '<stdbool.h>', '<stdarg.h>', '<limits.h>', '<float.h>', '<stdalign.h>', '<stdnoreturn.h>', '<iso646.h>']);
  const functionDeclaringHeaders = [...headers].filter((h) => !FUNCTION_FREE_HEADERS.has(h)).sort();
  for (const fn of normalizedFunctions) {
    const header = TU_LIBRARY_HEADERS.get(fn.name) ?? standardHeaderForIdentifier(fn.name, { functionsOnly: true });
    if (!header) continue;
    if (headers.has(header)) {
      unresolvedRows.push(unresolved('unresolved-function-definition', fn.name, 'definition-name-declared-by-included-header', { header }));
    } else if (functionDeclaringHeaders.length) {
      unresolvedRows.push(unresolved('unresolved-function-definition', fn.name, 'definition-name-may-be-declared-by-included-header', { header, included: functionDeclaringHeaders.join(',') }));
    }
  }

  // Every placeholder is explicit regardless of other unresolved rows: a unit
  // whose only output is placeholders is not a faithful unit and must not
  // report `complete`.
  for (const fn of normalizedFunctions) {
    if (fn.syntaxOnly) unresolvedRows.push(unresolved('syntax-only-function-body', fn.renderedName ?? 'unknown', fn.bodyWithheldReason ?? 'body-syntax-unavailable'));
  }
  const helpers = [...helperMap.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const unresolvedList = unresolvedRows.slice().sort((a, b) => { const ka = `${a.kind}:${a.subject}`; const kb = `${b.kind}:${b.subject}`; return ka < kb ? -1 : ka > kb ? 1 : 0; });
  const includes = [...headers].sort();
  const fallbacks = fallbackDeclarations.slice().sort();
  const orderedFunctions = normalizedFunctions.slice().sort((a, b) => compareAddressThenName(a, b) || a.index - b.index);
  const hoistedHelpers = [...hoistedHelperBlocks.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, blockText]) => blockText);
  const declaredPrototypes = prototypes.filter((row) => row.declaration);
  const declaredGlobals = globals.filter((row) => row.declaration);
  const selectedDefinitionDeclarations = selectedDefinitionRows
    .sort(compareAddressThenName).map((row) => row.declaration);

  const emittedTuCodeText = declarationBearingText([
    ...selectedDefinitionDeclarations,
    ...orderedFunctions.map((fn) => String(fn.sourcePseudocode ?? fn.pseudocode)),
    ...synthesizedStructDecls,
    ...declaredPrototypes.map((row) => row.declaration),
    ...hoistedHelpers,
    ...declaredGlobals.map((row) => row.declaration),
  ].join('\n'));
  for (const [alias, standard] of EXTENDED_128_TYPE_ALIASES) {
    if (new RegExp(`\\b${alias}\\b`).test(emittedTuCodeText)) {
      typeDeclarations.add(`typedef ${standard} ${alias};`);
    }
  }
  const typeDecls = [...[...typeDeclarations].sort(), ...synthesizedStructDecls];

  const emittedFallbacks = fallbacks.map((line) => line.replace(/^(uint64_t\s+[A-Za-z_][A-Za-z0-9_]*)\(\);/, '$1(__HEX_ANY_ARGS);'));
  const anyArgsCheckText = declarationBearingText([
    ...orderedFunctions.filter((fn) => !fn.syntaxOnly).map((fn) => String(fn.sourcePseudocode ?? '')),
    ...declaredPrototypes.map((row) => row.declaration),
    ...selectedDefinitionDeclarations,
    ...emittedFallbacks,
    ...hoistedHelpers,
  ].join('\n'));
  const needsHexAnyArgsGuard = /\b__HEX_ANY_ARGS\b/.test(anyArgsCheckText);

  const sections = [];
  if (includes.length) sections.push(includes.map((header) => `#include ${header}`).join('\n'));
  if (needsHexAnyArgsGuard) sections.push(HEX_ANY_ARGS_GUARD);
  if (typeDecls.length) sections.push(typeDecls.join('\n'));
  if (hoistedHelpers.length) sections.push(hoistedHelpers.join('\n'));
  if (declaredPrototypes.length) sections.push(declaredPrototypes.map((row) => row.declaration).join('\n'));
  if (declaredGlobals.length) sections.push(declaredGlobals.map((row) => row.declaration).join('\n'));
  if (selectedDefinitionDeclarations.length) sections.push(selectedDefinitionDeclarations.join('\n'));
  if (emittedFallbacks.length) sections.push(`/* hex-tu-fallback-declarations: syntax-only fallbacks for evidence-missing externals; unresolved entries below stay explicit. */\n${emittedFallbacks.join('\n')}`);
  if (unresolvedList.length) sections.push(unresolvedList.map(unresolvedComment).join('\n'));
  const independent = declaredGlobals.filter(g => g.liveInterior || pendingAccesses.has(g.name));
  const independentNames = new Set(independent.map(g => g.name));
  const ownerNamesByVA = new Map(declaredGlobals.filter(g => g.liveBinding).map(g => [BigInt(g.address), g.name]));
  const spans = disputedSpans.map(span => ({ ...span, name:ownerNamesByVA.get(span.start) })).filter(span => span.name);
  for (const g of declaredGlobals) {
    if (!g.liveBinding || !g.size) continue;
    const start = BigInt(g.address);
    spans.push({name:g.name, start, end:start + BigInt(g.size)});
  }
  const overlap = overlappingLiveReferences(spans,
    independent.map(g => ({name:g.name, address:BigInt(g.address), width:accessWidths.get(g.name)})));
  for (const name of overlap) independentNames.add(name);
  const emittedFunctionChunks = orderedFunctions.map((fn) => {
    const body = String(fn.sourcePseudocode ?? fn.pseudocode).trim();
    if (fn.syntaxOnly) return body;
    const aliases = resolvedWindowAliasesByIndex.get(fn.index) || [];
    const references = new Set(aliases.map(a => a.baseLabel).filter(name => independentNames.has(name)));
    for (const rec of fnDirectGlobalsByIndex[fn.index]?.values() || []) {
      for (const name of rec.renderedNames) if (independentNames.has(name)) references.add(name);
    }
    if (!aliases.length && !references.size) return body;
    const refs = [...references].map(name => liveReferenceLines(name, false, overlap.has(name)));
    const defines = [...refs.flatMap(r => r.declarations), ...aliases.map(a => a.defineLine)].join('\n');
    const undefs = [...aliases.map(a => a.undefLine), ...refs.map(r => r.undef)].join('\n');
    return `${defines}\n${body}\n${undefs}`;
  });
  sections.push(emittedFunctionChunks.join('\n\n'));
  const source = `${sections.filter(Boolean).join('\n\n')}\n`;

  return Object.freeze({
    ...(options.imageZeroFillProvider === true
      ? { imageZeroFillProvider:imageZeroFillProvider(globals, unresolvedList, orderedFunctions, options, source, liveViews) } : {}),
    schema:'c-translation-unit/v1', includes:Object.freeze(includes), typeDeclarations:Object.freeze(typeDecls),
    fallbackDeclarations:Object.freeze(fallbacks),
    prototypes:Object.freeze(prototypes), globals:Object.freeze(globals), helpers:Object.freeze(helpers), unresolved:Object.freeze(unresolvedList),
    functions:Object.freeze(orderedFunctions.map((fn) => Object.freeze({
      functionId:fn.functionId ?? null, address:addressText(fn.address), name:fn.name,
      originalPseudocode:fn.originalPseudocode, pseudocode:fn.pseudocode,
      emittedPseudocode:fn.sourcePseudocode ?? fn.pseudocode, syntaxOnly:fn.syntaxOnly === true,
    }))),
    source,
    completeness:unresolvedList.length ? 'partial' : 'complete',
    reason:unresolvedList.length ? 'translation-unit-evidence-incomplete' : null,
  });
}

export { normalizedType as normalizeCType, parseSignatureArity };
