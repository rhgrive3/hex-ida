/**
 * Error-Tolerant C11 / POSIX Header Parser & DeferredHeaderTypeTable.
 * Spec: hex_ida_beyond_ida_design.md §10.2, §18.3
 * Supports: typedef, struct, union, enum, bitfields, pointer/const/restrict qualifiers,
 * function prototypes, #define 64-bit integer constants, #pragma pack, #include/comment stripping,
 * forward-declaration fixup, recursion depth guards, and panic-mode recovery.
 * INV-005: ZERO imports from js/targets/architecture/.
 */

import {
  TIL_PRIM,
  TIL_NS,
  HEX_KIND,
  HEX_SCALAR_AUX,
  SIG_FLAG,
  TYPE_QUAL,
  CALL_CONV,
  makeHexTypeId,
} from './til-lite-data.js';

export const DEFAULT_ABI_ADAPTER = Object.freeze({
  ptrSize: 8,
  ptrAlign: 8,
  longSize: 8,
  longAlign: 8,
  longDoubleSize: 16,
  longDoubleAlign: 16,
});

export const PARSER_MAX_DEPTH = 64;

// A bare identifier is not expanded by a definitely absent or function-like macro.
const NO_BARE_MACRO_EXPANSION = Symbol('no-bare-macro-expansion');
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_INT_EXPR_MAG = 1n << 128n;
const MAX_HEX_LITERAL_DIGITS = 64;
const MAX_DEC_LITERAL_DIGITS = 80;
const MAX_BIN_LITERAL_DIGITS = 256;

function assertBoundedBigInt(v) {
  if (v > MAX_INT_EXPR_MAG || v < -MAX_INT_EXPR_MAG) {
    throw new Error('integer constant overflow');
  }
  return v;
}

// Built-in C11/POSIX primitive & implicit standard types
const BUILTIN_PRIMITIVES = new Map([
  ['void', { tilId: TIL_PRIM.VOID, size: 0, align: 1, signed: false }],
  ['bool', { tilId: TIL_PRIM.BOOL, size: 1, align: 1, signed: false }],
  ['_Bool', { tilId: TIL_PRIM.BOOL, size: 1, align: 1, signed: false }],
  ['BOOL', { tilId: TIL_PRIM.BOOL, size: 1, align: 1, signed: false }],
  ['char', { tilId: TIL_PRIM.I8, size: 1, align: 1, signed: true }],
  ['signed char', { tilId: TIL_PRIM.I8, size: 1, align: 1, signed: true }],
  ['unsigned char', { tilId: TIL_PRIM.U8, size: 1, align: 1, signed: false }],
  ['int8_t', { tilId: TIL_PRIM.I8, size: 1, align: 1, signed: true }],
  ['uint8_t', { tilId: TIL_PRIM.U8, size: 1, align: 1, signed: false }],
  ['__int8', { tilId: TIL_PRIM.I8, size: 1, align: 1, signed: true }],
  ['short', { tilId: TIL_PRIM.I16, size: 2, align: 2, signed: true }],
  ['short int', { tilId: TIL_PRIM.I16, size: 2, align: 2, signed: true }],
  ['signed short', { tilId: TIL_PRIM.I16, size: 2, align: 2, signed: true }],
  ['unsigned short', { tilId: TIL_PRIM.U16, size: 2, align: 2, signed: false }],
  ['unsigned short int', { tilId: TIL_PRIM.U16, size: 2, align: 2, signed: false }],
  ['int16_t', { tilId: TIL_PRIM.I16, size: 2, align: 2, signed: true }],
  ['uint16_t', { tilId: TIL_PRIM.U16, size: 2, align: 2, signed: false }],
  ['__int16', { tilId: TIL_PRIM.I16, size: 2, align: 2, signed: true }],
  ['int', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['signed', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['signed int', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['unsigned', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['unsigned int', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['int32_t', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['uint32_t', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['__int32', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['wchar_t', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['long', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['long int', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['signed long', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['unsigned long', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['unsigned long int', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['long long', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['long long int', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['signed long long', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['unsigned long long', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['unsigned long long int', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['int64_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['uint64_t', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['__int64', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['size_t', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['ssize_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['ptrdiff_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['intptr_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['uintptr_t', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['off_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['time_t', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['pid_t', { tilId: TIL_PRIM.I32, size: 4, align: 4, signed: true }],
  ['uid_t', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['gid_t', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['mode_t', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['socklen_t', { tilId: TIL_PRIM.U32, size: 4, align: 4, signed: false }],
  ['__int128', { tilId: TIL_PRIM.I128, size: 16, align: 16, signed: true }],
  ['unsigned __int128', { tilId: TIL_PRIM.U128, size: 16, align: 16, signed: false }],
  ['_Float16', { tilId: TIL_PRIM.F16, size: 2, align: 2, signed: true }],
  ['float', { tilId: TIL_PRIM.F32, size: 4, align: 4, signed: true }],
  ['double', { tilId: TIL_PRIM.F64, size: 8, align: 8, signed: true }],
  ['long double', { tilId: TIL_PRIM.F64, size: 8, align: 8, signed: true }],
  ['float _Complex', { tilId: TIL_PRIM.F64, size: 8, align: 4, signed: true }],
  ['double _Complex', { tilId: TIL_PRIM.F64, size: 16, align: 8, signed: true }],
  ['long double _Complex', { tilId: TIL_PRIM.F64, size: 32, align: 16, signed: true }],
  ['id', { tilId: TIL_PRIM.OBJC_ID, size: 8, align: 8, signed: false }],
  ['SEL', { tilId: TIL_PRIM.OBJC_SEL, size: 8, align: 8, signed: false }],
  ['Class', { tilId: TIL_PRIM.OBJC_ID, size: 8, align: 8, signed: false }],
  ['NSInteger', { tilId: TIL_PRIM.I64, size: 8, align: 8, signed: true }],
  ['NSUInteger', { tilId: TIL_PRIM.U64, size: 8, align: 8, signed: false }],
  ['CGFloat', { tilId: TIL_PRIM.F64, size: 8, align: 8, signed: true }],
]);

// ---------------------------------------------------------------------------
// Safe 64-bit BigInt integer constant expression evaluator with recursion cap
// ---------------------------------------------------------------------------
const isValidPackAlignment = (n) => Number.isSafeInteger(n) && (n === 0 || (n > 0 && n <= 16 && (n & (n - 1)) === 0));

export function evalIntExpr(exprStr, envMap, maxDepth = PARSER_MAX_DEPTH, signedPreprocessor = false) {
  // Preprocessor arithmetic uses intmax_t/uintmax_t. Until unsigned
  // promotions are modeled, reject any value outside signed intmax_t.
  const bounded = v => {
    if (signedPreprocessor && (v < -(1n << 63n) || v >= (1n << 63n))) {
      throw new Error('unsupported preprocessor integer range');
    }
    return assertBoundedBigInt(v);
  };
  if (!exprStr || typeof exprStr !== 'string') return null;
  const tokens = [];
  let i = 0;
  const s = exprStr.trim();
  let unsignedLiteral = false;
  function readInteger(num, end) {
    i = end;
    while (i < s.length && /[uUlL]/.test(s[i])) i++;
    if (signedPreprocessor && i !== end) {
      const suffix = s.slice(end, i);
      if (!/^(?:[uU](?:[lL]|ll|LL)?|(?:[lL]|ll|LL)[uU]?)$/.test(suffix)) return false;
      if (/[uU]/.test(suffix)) unsignedLiteral = true;
    }
    tokens.push({ type: 'num', value: num });
    return true;
  }
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X')) {
      let j = i + 2;
      while (j < s.length && /[0-9a-fA-F_]/.test(s[j])) j++;
      const digits = s.slice(i + 2, j).replace(/_/g, '');
      if (!digits || digits.length > MAX_HEX_LITERAL_DIGITS) return null;
      const num = BigInt('0x' + digits);
      if (!readInteger(num, j)) return null;
      continue;
    }
    if (ch === '0' && (s[i + 1] === 'b' || s[i + 1] === 'B')) {
      let j = i + 2;
      while (j < s.length && /[01_]/.test(s[j])) j++;
      const digits = s.slice(i + 2, j).replace(/_/g, '');
      if (!digits || digits.length > MAX_BIN_LITERAL_DIGITS) return null;
      const num = BigInt('0b' + digits);
      if (!readInteger(num, j)) return null;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < s.length && /[0-9]/.test(s[j])) j++;
      if (s[j] === '.' || s[j] === 'e' || s[j] === 'E') return null; // float, not int
      const raw = s.slice(i, j);
      if (raw.length > MAX_DEC_LITERAL_DIGITS || (signedPreprocessor && /^0[0-7]*[89]/.test(raw))) return null;
      const num = raw.length > 1 && raw[0] === '0' && /^[0-7]+$/.test(raw)
        ? BigInt('0o' + raw)
        : BigInt(raw);
      if (!readInteger(num, j)) return null;
      continue;
    }
    if (ch === "'" && i + 2 < s.length && s[i + 2] === "'") {
      tokens.push({ type: 'num', value: BigInt(s.charCodeAt(i + 1)) });
      i += 3;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      const ident = s.slice(i, j);
      if (envMap && envMap.has(ident)) {
        const v = envMap.get(ident);
        tokens.push({ type: 'num', value: typeof v === 'bigint' ? v : BigInt(v) });
      } else {
        return null;
      }
      i = j;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%&|^~()!<>?:'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    return null;
  }
  if (tokens.length === 0) return null;
  // Truth conversion needs no unsigned promotions. Retain both branches
  // when arithmetic, comparison or a conditional would need those rules.
  if (unsignedLiteral && tokens.some(t => t.type === 'op' && !['(', ')', '!', '&&', '||'].includes(t.value))) return null;

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function parseTernary(depth, active = true) {
    if (depth > maxDepth) throw new Error('expr max depth exceeded');
    const cond = parseLogicalOr(depth, active);
    if (peek()?.value === '?') {
      consume();
      const thenVal = parseTernary(depth + 1, active && cond !== 0n);
      if (peek()?.value !== ':') throw new Error('expected : in ternary');
      consume();
      const elseVal = parseTernary(depth + 1, active && cond === 0n);
      return active ? (cond !== 0n ? thenVal : elseVal) : 0n;
    }
    return cond;
  }
  function parseLogicalOr(depth, active = true) {
    let left = parseLogicalAnd(depth, active);
    while (peek()?.value === '||') {
      consume();
      const right = parseLogicalAnd(depth, active && left === 0n);
      left = active ? (left !== 0n || right !== 0n ? 1n : 0n) : 0n;
    }
    return left;
  }
  function parseLogicalAnd(depth, active = true) {
    let left = parseBitOr(depth, active);
    while (peek()?.value === '&&') {
      consume();
      const right = parseBitOr(depth, active && left !== 0n);
      left = active ? (left !== 0n && right !== 0n ? 1n : 0n) : 0n;
    }
    return left;
  }
  function parseBitOr(depth, active = true) {
    if (depth > maxDepth) throw new Error('expr max depth exceeded');
    let left = parseBitXor(depth, active);
    while (peek()?.value === '|') {
      consume();
      const right = parseBitXor(depth, active);
      left = active ? (left | right) : 0n;
    }
    return left;
  }
  function parseBitXor(depth, active = true) {
    let left = parseBitAnd(depth, active);
    while (peek()?.value === '^') {
      consume();
      const right = parseBitAnd(depth, active);
      left = active ? (left ^ right) : 0n;
    }
    return left;
  }
  function parseBitAnd(depth, active = true) {
    let left = parseEquality(depth, active);
    while (peek()?.value === '&') {
      consume();
      const right = parseEquality(depth, active);
      left = active ? (left & right) : 0n;
    }
    return left;
  }
  function parseEquality(depth, active = true) {
    let left = parseRelational(depth, active);
    while (peek()?.value === '==' || peek()?.value === '!=') {
      const op = consume().value;
      const right = parseRelational(depth, active);
      left = active ? ((op === '==' ? left === right : left !== right) ? 1n : 0n) : 0n;
    }
    return left;
  }
  function parseRelational(depth, active = true) {
    let left = parseShift(depth, active);
    while (['<', '<=', '>', '>='].includes(peek()?.value)) {
      const op = consume().value;
      const right = parseShift(depth, active);
      if (!active) { left = 0n; continue; }
      left = (op === '<' ? left < right : op === '<=' ? left <= right :
        op === '>' ? left > right : left >= right) ? 1n : 0n;
    }
    return left;
  }
  function parseShift(depth, active = true) {
    let left = parseAdd(depth, active);
    while (peek()?.value === '<<' || peek()?.value === '>>') {
      const op = consume().value;
      const right = parseAdd(depth, active);
      if (!active) { left = 0n; continue; }
      if (right < 0n || right > 128n || (signedPreprocessor && (right >= 64n || left < 0n))) throw new Error('shift out of range');
      left = bounded(op === '<<' ? (left << right) : (left >> right));
    }
    return left;
  }
  function parseAdd(depth, active = true) {
    let left = parseMul(depth, active);
    while (peek()?.value === '+' || peek()?.value === '-') {
      const op = consume().value;
      const right = parseMul(depth, active);
      if (!active) { left = 0n; continue; }
      left = bounded(op === '+' ? left + right : left - right);
    }
    return left;
  }
  function parseMul(depth, active = true) {
    let left = parseUnary(depth, active);
    while (peek()?.value === '*' || peek()?.value === '/' || peek()?.value === '%') {
      const op = consume().value;
      const right = parseUnary(depth, active);
      if (!active) { left = 0n; continue; }
      // C makes both / and % undefined when the quotient is unrepresentable.
      if (signedPreprocessor && op !== '*' && left === -(1n << 63n) && right === -1n) {
        throw new Error('preprocessor division overflow');
      }
      if (op === '*') left = bounded(left * right);
      else if (op === '/') {
        if (right === 0n) {
          if (signedPreprocessor) throw new Error('division by zero');
          left = 0n;
        } else {
          left = bounded(left / right);
        }
      } else {
        if (right === 0n) {
          if (signedPreprocessor) throw new Error('modulo by zero');
          left = 0n;
        } else {
          left = bounded(left % right);
        }
      }
    }
    return left;
  }
  function parseUnary(depth, active = true) {
    if (depth > maxDepth) throw new Error('expr max depth exceeded');
    const t = peek();
    if (!t) throw new Error('unexpected end');
    if (t.value === '+') { consume(); return parseUnary(depth + 1, active); }
    if (t.value === '-') { consume(); const v = parseUnary(depth + 1, active); return active ? (signedPreprocessor ? bounded(-v) : -v) : 0n; }
    if (t.value === '~') { consume(); const v = parseUnary(depth + 1, active); return active ? ~v : 0n; }
    if (t.value === '!') { consume(); const v = parseUnary(depth + 1, active); return active ? (v === 0n ? 1n : 0n) : 0n; }
    if (t.value === '(') {
      consume();
      const v = parseTernary(depth + 1, active);
      if (peek()?.value !== ')') throw new Error('unclosed paren');
      consume();
      return v;
    }
    if (t.type === 'num') { consume(); if (signedPreprocessor) bounded(t.value); return active ? t.value : 0n; }
    throw new Error('bad token');
  }

  try {
    const res = parseTernary(0, true);
    if (pos !== tokens.length) return null;
    if (res >= MIN_SAFE_BIGINT && res <= MAX_SAFE_BIGINT) {
      return Number(res);
    }
    return res;
  } catch {
    return null;
  }
}

// Explicit platform/compiler macros used by buildPredefinedMacroConfig.
// Generic reserved include-guard names must not be confused with these.
const KNOWN_TARGET_PREDEFINED_MACROS = new Set(["WIN32","WIN64","_ILP32","_LP64","_MSC_VER","_M_AMD64","_M_ARM","_M_ARM64","_M_IX86","_M_X64","_WIN32","_WIN64","__ANDROID__","__APPLE__","__FreeBSD__","__ILP32__","__LLP64__","__LP64__","__MACH__","__MINGW32__","__MINGW64__","__NetBSD__","__OpenBSD__","__SIZEOF_INT__","__SIZEOF_LONG_DOUBLE__","__SIZEOF_LONG__","__SIZEOF_POINTER__","__STDC_VERSION__","__STDC__","__WIN32__","__WIN64__","__aarch64__","__amd64","__amd64__","__arm64","__arm64__","__arm__","__cplusplus","__i386","__i386__","__linux","__linux__","__riscv","__riscv_xlen","__unix","__unix__","__wasm__","__x86_64","__x86_64__","linux","unix"]);

function isTargetPredefinedMacro(name) {
  if (/^_[A-Z_]/.test(name)) return true;
  if (KNOWN_TARGET_PREDEFINED_MACROS.has(name)) return true;
  if (/^TARGET_(?:OS|CPU|RT)_/.test(name)) return true;
  return false;
}

function resolveTargetAbi(options) {
  const abiInput = { ...(options.abi || {}), ...(options.abiAdapter || {}) };

  const normalizeHint = (vals) => vals
    .filter(Boolean)
    .map(v => String(v).toLowerCase().replace(/[-/.:,;]+/g, ' '))
    .join(' ');

  const targetHint = normalizeHint([
    options.target,
    options.triple,
    options.targetTriple,
    options.platform,
    options.os,
    abiInput.target,
    abiInput.triple,
    abiInput.targetTriple,
    abiInput.platform,
    abiInput.os,
  ]);

  const archHint = normalizeHint([
    options.arch,
    options.architecture,
    options.cpu,
    abiInput.arch,
    abiInput.architecture,
    abiInput.cpu,
    targetHint,
  ]);

  let osKind = null;
  if (/\b(?:apple|darwin|macos|macosx|osx|ios|ipados|tvos|watchos|visionos|maccatalyst)\b/.test(targetHint)) {
    osKind = 'apple';
  } else if (/\b(?:win64|win32|windows|msvc|mingw(?:32|64)?|cygwin)\b/.test(targetHint)) {
    osKind = 'windows';
  } else if (/\b(?:linux|android|gnu|musl)\b/.test(targetHint)) {
    osKind = 'linux';
  } else if (/\b(?:freebsd|openbsd|netbsd|posix|unix|elf|baremetal|wasm|wasi|none)\b/.test(targetHint)) {
    osKind = 'other-non-apple';
  }

  let archKind = null;
  if (/\b(?:x86_64|amd64|x64)\b/.test(archHint)) {
    archKind = 'x86_64';
  } else if (/\b(?:aarch64|arm64)\b/.test(archHint)) {
    archKind = 'arm64';
  } else if (/\b(?:i386|i686|ia32|x86)\b/.test(archHint)) {
    archKind = 'x86';
  } else if (/\briscv64\b/.test(archHint)) {
    archKind = 'riscv64';
  } else if (/\briscv32\b/.test(archHint)) {
    archKind = 'riscv32';
  } else if (/\barm(?:v[0-9]+|hf|el)?\b/.test(archHint)) {
    archKind = 'arm';
  }

  const narrowArch = archKind === 'x86' || archKind === 'arm' || archKind === 'riscv32';
  // Explicit layout adapters take precedence over target hints and legacy aliases.
  // Keep the same effective widths for the layout and predefined macros.
  const toAbiNum = (raw) => (
    typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')
      ? Number(raw)
      : NaN
  );
  // A TIL member width must fit its unsigned 16-bit size field.
  const isValidAbiSize = (v) => Number.isSafeInteger(v) && v > 0 && v <= 0xffff;
  const isValidPow2Align = (v) => Number.isSafeInteger(v) && v > 0 && v <= 0xffff && (v & (v - 1)) === 0;
  const sanitizeAbiSize = (raw, fallback) => {
    const v = toAbiNum(raw);
    return isValidAbiSize(v) ? v : fallback;
  };
  const sanitizeAbiAlign = (raw, size, fallback) => {
    const defaultAlign = (isValidPow2Align(fallback) && (size % fallback) === 0)
      ? fallback
      : (size & -size);
    const v = toAbiNum(raw);
    return (isValidPow2Align(v) && (size % v) === 0) ? v : defaultAlign;
  };

  const rawPtrSize = options.abiAdapter?.ptrSize ?? options.abi?.ptrSize
    ?? options.pointerSize ?? options.ptrSize ?? abiInput.pointerSize;
  const defaultPtrSize = narrowArch ? 4 : DEFAULT_ABI_ADAPTER.ptrSize;
  const ptrSize = sanitizeAbiSize(rawPtrSize, defaultPtrSize);
  const ptrAlign = sanitizeAbiAlign(abiInput.ptrAlign ?? options.ptrAlign, ptrSize, ptrSize & -ptrSize);
  const explicitLongSize = abiInput.longSize ?? options.longSize;
  // Native Windows uses LLP64; 64-bit Cygwin keeps the LP64 data model.
  const nativeWindows = osKind === 'windows' && !/\bcygwin\b/.test(targetHint);
  const defaultLongSize = (ptrSize === 4 || nativeWindows) ? 4 : DEFAULT_ABI_ADAPTER.longSize;
  const longSize = sanitizeAbiSize(explicitLongSize, defaultLongSize);
  const longAlign = sanitizeAbiAlign(abiInput.longAlign ?? options.longAlign, longSize, longSize & -longSize);
  const explicitLongDoubleSize = abiInput.longDoubleSize ?? options.longDoubleSize;
  const explicitLongDoubleAlign = abiInput.longDoubleAlign ?? options.longDoubleAlign;
  /** @type {number} */
  let defaultLongDoubleSize = DEFAULT_ABI_ADAPTER.longDoubleSize;
  /** @type {number} */
  let defaultLongDoubleAlign = DEFAULT_ABI_ADAPTER.longDoubleAlign;
  if (
    (osKind === 'apple' && archKind === 'arm64')
    || (nativeWindows && !/\bmingw(?:32|64)?\b/.test(targetHint))
    || archKind === 'arm'
  ) {
    defaultLongDoubleSize = 8;
    defaultLongDoubleAlign = 8;
  } else if (archKind === 'x86' && osKind !== 'apple') {
    defaultLongDoubleSize = 12;
    defaultLongDoubleAlign = 4;
  }
  const parsedExplicitLdSize = toAbiNum(explicitLongDoubleSize);
  const hasValidExplicitLdSize = isValidAbiSize(parsedExplicitLdSize);
  const longDoubleSize = hasValidExplicitLdSize ? parsedExplicitLdSize : defaultLongDoubleSize;
  const fallbackLdAlign = hasValidExplicitLdSize ? (longDoubleSize & -longDoubleSize) : defaultLongDoubleAlign;
  const longDoubleAlign = sanitizeAbiAlign(explicitLongDoubleAlign, longDoubleSize, fallbackLdAlign);
  const abi = {
    ...DEFAULT_ABI_ADAPTER, ...abiInput,
    ptrSize, ptrAlign,
    longSize, longAlign,
    longDoubleSize, longDoubleAlign,
  };
  return { abi, osKind, archKind, targetHint };
}

function buildPredefinedMacroConfig(options = {}) {
  const { abi: { ptrSize, longSize, longDoubleSize }, osKind, archKind, targetHint } = resolveTargetAbi(options);
  const definedMacros = new Set(['__STDC__', '__STDC_VERSION__']);
  const macroBodies = new Map([['__STDC__', '1'], ['__STDC_VERSION__', '201112']]);
  const definitelyUndefined = new Set(['__cplusplus']);

  const defineMacro = (name, val = '1') => {
    definitelyUndefined.delete(name);
    definedMacros.add(name);
    macroBodies.set(name, String(val));
  };
  const undefineMacro = (name) => {
    definedMacros.delete(name);
    macroBodies.delete(name);
    definitelyUndefined.add(name);
  };

  defineMacro('__SIZEOF_POINTER__', String(ptrSize));
  defineMacro('__SIZEOF_LONG__', String(longSize));
  defineMacro('__SIZEOF_LONG_DOUBLE__', String(longDoubleSize));
  defineMacro('__SIZEOF_INT__', '4');

  if (ptrSize === 8 && longSize === 8) {
    defineMacro('__LP64__', '1');
    defineMacro('_LP64', '1');
    for (const m of ['__ILP32__', '_ILP32', '__LLP64__', '__i386__', '__i386', '_M_IX86', '__arm__', '_M_ARM']) {
      undefineMacro(m);
    }
  } else if (ptrSize === 8 && longSize === 4) {
    defineMacro('__LLP64__', '1');
    for (const m of ['__LP64__', '_LP64', '__ILP32__', '_ILP32', '__i386__', '__i386', '_M_IX86', '__arm__', '_M_ARM']) {
      undefineMacro(m);
    }
  } else if (ptrSize === 4) {
    if (longSize === 4) {
      defineMacro('__ILP32__', '1');
      defineMacro('_ILP32', '1');
    }
    for (const m of [
      '__LP64__', '_LP64', '__LLP64__', '_WIN64', 'WIN64', '__WIN64__',
      '__x86_64__', '__x86_64', '__amd64__', '__amd64', '__aarch64__', '__arm64__', '__arm64',
      '_M_X64', '_M_AMD64', '_M_ARM64',
    ]) {
      undefineMacro(m);
    }
  }

  if (osKind === 'apple') {
    for (const m of ['__APPLE__', '__MACH__', '__unix__', '__unix']) defineMacro(m, '1');
    for (const m of [
      '_WIN32', '_WIN64', 'WIN32', 'WIN64', '__WIN32__', '__WIN64__', '__MINGW32__', '__MINGW64__',
      '_MSC_VER', '__linux__', '__linux', 'linux', '__ANDROID__', '__FreeBSD__', '__OpenBSD__', '__NetBSD__',
    ]) undefineMacro(m);
  } else if (osKind === 'linux') {
    for (const m of ['__linux__', '__linux', 'linux', '__unix__', '__unix']) defineMacro(m, '1');
    if (/\bandroid\b/.test(targetHint)) defineMacro('__ANDROID__', '1');
    for (const m of [
      '__APPLE__', '__MACH__', '_WIN32', '_WIN64', 'WIN32', 'WIN64', '__WIN32__', '__WIN64__',
      '__MINGW32__', '__MINGW64__', '_MSC_VER', '__FreeBSD__', '__OpenBSD__', '__NetBSD__',
    ]) undefineMacro(m);
  } else if (osKind === 'windows') {
    defineMacro('_WIN32', '1');
    defineMacro('WIN32', '1');
    if (ptrSize === 8 || /\bwin64\b/.test(targetHint)) {
      defineMacro('_WIN64', '1');
      defineMacro('WIN64', '1');
    } else {
      undefineMacro('_WIN64');
      undefineMacro('WIN64');
    }
    if (/\bmsvc\b/.test(targetHint)) defineMacro('_MSC_VER', '1930');
    if (/\bmingw(?:32|64)?\b/.test(targetHint)) {
      defineMacro('__MINGW32__', '1');
      if (ptrSize === 8) defineMacro('__MINGW64__', '1');
    }
    for (const m of [
      '__APPLE__', '__MACH__', '__linux__', '__linux', 'linux', '__unix__', '__unix', 'unix',
      '__ANDROID__', '__FreeBSD__', '__OpenBSD__', '__NetBSD__',
    ]) undefineMacro(m);
  } else if (osKind === 'other-non-apple') {
    for (const m of [
      '__APPLE__', '__MACH__', '_WIN32', '_WIN64', 'WIN32', 'WIN64', '__WIN32__', '__WIN64__',
      '_MSC_VER', '__linux__', '__linux', 'linux', '__ANDROID__',
    ]) undefineMacro(m);
    if (/\bfreebsd\b/.test(targetHint)) defineMacro('__FreeBSD__', '1');
    if (/\bopenbsd\b/.test(targetHint)) defineMacro('__OpenBSD__', '1');
    if (/\bnetbsd\b/.test(targetHint)) defineMacro('__NetBSD__', '1');
    if (/\b(?:freebsd|openbsd|netbsd|posix|unix)\b/.test(targetHint)) {
      defineMacro('__unix__', '1');
      defineMacro('__unix', '1');
    }
    if (/\b(?:wasm|wasi)\b/.test(targetHint)) defineMacro('__wasm__', '1');
  }

  if (archKind === 'x86_64') {
    for (const m of ['__x86_64__', '__x86_64', '__amd64__', '__amd64']) defineMacro(m, '1');
    if (osKind === 'windows') { defineMacro('_M_X64', '100'); defineMacro('_M_AMD64', '100'); }
    for (const m of ['__aarch64__', '__arm64__', '__arm64', '_M_ARM64', '__i386__', '__i386', '_M_IX86', '__arm__', '_M_ARM', '__riscv']) undefineMacro(m);
  } else if (archKind === 'arm64') {
    for (const m of ['__aarch64__', '__arm64__', '__arm64']) defineMacro(m, '1');
    if (osKind === 'windows') defineMacro('_M_ARM64', '1');
    for (const m of ['__x86_64__', '__x86_64', '__amd64__', '__amd64', '_M_X64', '_M_AMD64', '__i386__', '__i386', '_M_IX86', '__arm__', '_M_ARM', '__riscv']) undefineMacro(m);
  } else if (archKind === 'x86') {
    for (const m of ['__i386__', '__i386']) defineMacro(m, '1');
    if (osKind === 'windows') defineMacro('_M_IX86', '600');
    for (const m of ['__x86_64__', '__x86_64', '__amd64__', '__amd64', '_M_X64', '_M_AMD64', '__aarch64__', '__arm64__', '__arm64', '_M_ARM64', '__arm__', '__riscv']) undefineMacro(m);
  } else if (archKind === 'riscv64' || archKind === 'riscv32') {
    defineMacro('__riscv', '1');
    defineMacro('__riscv_xlen', archKind === 'riscv64' ? '64' : '32');
    for (const m of ['__x86_64__', '__x86_64', '__amd64__', '__amd64', '__aarch64__', '__arm64__', '__arm64', '__i386__', '__arm__']) undefineMacro(m);
  } else if (archKind === 'arm') {
    defineMacro('__arm__', '1');
    for (const m of ['__x86_64__', '__x86_64', '__amd64__', '__amd64', '__aarch64__', '__arm64__', '__arm64', '__i386__', '__riscv']) undefineMacro(m);
  }

  const userDefines = options.predefinedMacros ?? options.defines ?? options.macros;
  if (userDefines instanceof Map) {
    for (const [k, v] of userDefines.entries()) {
      if (v === false || v === null || v === undefined) undefineMacro(String(k));
      else defineMacro(String(k), v === true ? '1' : String(v));
    }
  } else if (userDefines && typeof userDefines === 'object') {
    for (const [k, v] of Object.entries(userDefines)) {
      if (v === false || v === null || v === undefined) undefineMacro(k);
      else defineMacro(k, v === true ? '1' : String(v));
    }
  }
  if (Array.isArray(options.undefines) || options.undefines instanceof Set) {
    for (const k of options.undefines) undefineMacro(String(k));
  }

  return { definedMacros, macroBodies, definitelyUndefined };
}

// ---------------------------------------------------------------------------
// Stage 1: Comment Stripping & Preprocessor Handling
// ---------------------------------------------------------------------------
export function preprocessC11Header(source, options = {}) {
  // C translation phase 2 precedes comment stripping (phase 3).
  // Keep blank physical-line placeholders after each logical line for diagnostics.
  let text = String(source || '').replace(/\r\n?/g, '\n');
  if (text.includes('\\\n')) {
    const physicalLines = text.split('\n');
    const logicalLines = [];
    for (let i = 0; i < physicalLines.length; i++) {
      let line = physicalLines[i];
      let continued = 0;
      while (line.endsWith('\\') && i + 1 < physicalLines.length) {
        line = line.slice(0, -1) + physicalLines[++i];
        continued++;
      }
      logicalLines.push(line);
      while (continued-- > 0) logicalLines.push('');
    }
    text = logicalLines.join('\n');
  }
  // Copy intact spans. Appending each character separately creates a
  // chain of short strings even in headers with no comments.
  let stripped = '', span = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        const c = text[i];
        i++;
        if (c === '\\' && i < n) {
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      stripped += text.slice(span, i);
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      span = i;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      stripped += text.slice(span, i);
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') stripped += '\n';
        i++;
      }
      i += 2;
      stripped += ' ';
      span = i;
      continue;
    }
    i++;
  }

  stripped += text.slice(span);
  const rawLines = stripped.split('\n');
  const defines = new Map();
  const includes = [];
  const outLines = [];
  const { definedMacros, macroBodies, definitelyUndefined } = buildPredefinedMacroConfig(options);
  const uncertainMacros = new Set();
  const bareNonExpandingMacros = new Set();
  const macroByLine = new Map();
  // Keep bounded replacement provenance and reverse dependency edges.
  const replacementAlternatives = new Map();
  const reverseMacroDeps = new Map();
  const macroDeps = new Map();
  const macroToken = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+)[uUlL]*\b|[A-Za-z_]\w*/g;
  const references = body => [...body.matchAll(macroToken)].map(m => m[0]).filter(w => /^[A-Za-z_]/.test(w));
  const updateDependencies = (name, bodies) => {
    for (const dep of macroDeps.get(name) || []) {
      const users = reverseMacroDeps.get(dep);
      users?.delete(name);
      if (users?.size === 0) reverseMacroDeps.delete(dep);
    }
    macroDeps.delete(name);
    replacementAlternatives.delete(name);
    if (!bodies) return;
    replacementAlternatives.set(name, bodies);
    const deps = new Set(bodies.flatMap(references));
    macroDeps.set(name, deps);
    for (const dep of deps) {
      if (!reverseMacroDeps.has(dep)) reverseMacroDeps.set(dep, new Set());
      reverseMacroDeps.get(dep).add(name);
    }
  };

  let sawInclude = false;
  const unitStarts = new Set(Array.isArray(options.sourceUnitScopes) ? options.sourceUnitScopes.map((unit) => unit.startLine) : []);
  const diagnostics = [];
  const condStack = [];
  // Each branch owns its pack stack. Merge all feasible states at #endif;
  // a common top value is exact even if earlier push/pop history differs.
  const packByLine = new Map();
  const uncertainConditionByLine = new Map();
  const uncertainConditionalMeta = new Map();
  /** @typedef {{pack: number | null, label: string | null, unknownHistory?: boolean}} PackEntry */
  /** @type {PackEntry[][]} */
  let packStates = [[{ pack:0, label:null }]];
  /** @returns {PackEntry[]} */
  const unknownHistory = (pack = null) => [{pack, label:null, unknownHistory:true}];
  /** @param {(PackEntry[] | null)[]} states */
  const mergePackStates = (states) => {
    const normalized = states.map(state => state ?? unknownHistory());
    const unique = new Map(normalized.map(state => [JSON.stringify(state), state]));
    if (unique.size <= 32) return [...unique.values()];
    const first = normalized[0]?.at(-1)?.pack ?? null;
    return [unknownHistory(normalized.every(state => state.at(-1)?.pack === first) ? first : null)];
  };
  const effectivePack = () => {
    const first = packStates[0]?.at(-1)?.pack;
    return first != null && packStates.every(state => state?.at(-1)?.pack === first) ? first : null;
  };
  const finishPackArm = frame => {
    if (frame.active) frame.packOutcomes.push(...packStates);
    packStates = frame.packEntry;
  };
  const applyPack = (arg, lineNo = 0) => {
    const parts = arg.split(',').map(v => v.trim());
    // MSVC pack(show) reports the active alignment without changing it.
    if (parts.length === 1 && parts[0] === 'show') return true;
    const numeric = v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v));
    const validPack = v => numeric(v) && isValidPackAlignment(Number(v));
    const validIdent = v => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v);
    let invalidPackArg = false;
    packStates = mergePackStates(packStates.map(state => {
      const next = (state ?? unknownHistory()).slice();
      const top = () => next[next.length - 1];
      if (parts[0] === 'push') {
        if (next.length >= PARSER_MAX_DEPTH || parts.length > 3) { invalidPackArg = true; return null; }
        let label = null;
        let num = undefined;
        if (parts.length === 2) {
          if (validPack(parts[1])) num = parts[1];
          else if (validIdent(parts[1])) label = parts[1];
          else { invalidPackArg = true; return null; }
        } else if (parts.length === 3) {
          if (!validIdent(parts[1]) || !validPack(parts[2])) { invalidPackArg = true; return null; }
          label = parts[1];
          num = parts[2];
        }
        next.push({pack:num !== undefined ? Number(num) : top().pack, label});
      } else if (parts[0] === 'pop') {
        if (parts.length > 3) { invalidPackArg = true; return null; }
        let label = null;
        let num = undefined;
        if (parts.length === 2) {
          if (validPack(parts[1])) num = parts[1];
          else if (validIdent(parts[1])) label = parts[1];
          else { invalidPackArg = true; return null; }
        } else if (parts.length === 3) {
          if (!validIdent(parts[1]) || !validPack(parts[2])) { invalidPackArg = true; return null; }
          label = parts[1];
          num = parts[2];
        }
        let index = -1;
        if (label) for (let k = next.length - 1; k >= 1; k--) {
          if (next[k].label === label) { index = k; break; }
        }
        if (index >= 1) next.length = index;
        else if (label && next[0].unknownHistory) {
          // A labelled restore may refer to the discarded history.
          next.length = 1;
          next[0] = { ...next[0], pack:null };
        } else if (!label && next.length > 1) next.pop();
        else if (!label && next[0].unknownHistory) next[0] = { ...next[0], pack:null };
        if (num !== undefined) next[next.length - 1] = {...top(), pack:Number(num)};
      } else if (parts.length === 1 && (parts[0] === '' || validPack(parts[0]))) {
        next[next.length - 1] = {...top(), pack:parts[0] === '' ? 0 : Number(parts[0])};
      } else {
        invalidPackArg = true;
        return null;
      }
      return next;
    }));
    if (invalidPackArg) {
      diagnostics.push({ line: lineNo, message: `Unsupported #pragma pack(${arg})` });
    }
    return !invalidPackArg;
  };
  // Sparse undo journals isolate sibling arms. Join feasible terminal
  // states only; a missing else contributes the unchanged entry state.
  const readMacro = name => ({
    presence: definedMacros.has(name) ? 1 : definitelyUndefined.has(name) ? -1 : 0,
    body: macroBodies.get(name),
    alternatives: replacementAlternatives.get(name) ?? (macroBodies.has(name) ? [macroBodies.get(name)] : undefined),
    value: defines.get(name),
    uncertain: uncertainMacros.has(name),
    bareNonExpanding: definitelyUndefined.has(name) || bareNonExpandingMacros.has(name),
  });
  const writeMacro = (name, state) => {
    definedMacros.delete(name);
    definitelyUndefined.delete(name);
    macroBodies.delete(name);
    defines.delete(name);
    uncertainMacros.delete(name);
    bareNonExpandingMacros.delete(name);
    if (state.bareNonExpanding) bareNonExpandingMacros.add(name);
    if (state.presence === 1) definedMacros.add(name);
    if (state.presence === -1) definitelyUndefined.add(name);
    if (state.body !== undefined) macroBodies.set(name, state.body);
    updateDependencies(name, state.alternatives ?? (state.body !== undefined ? [state.body] : undefined));
    if (state.value !== undefined) defines.set(name, state.value);
    if (state.uncertain) uncertainMacros.add(name);
  };
  const noteMacroWrite = name => {
    const frame = condStack.at(-1);
    if (!frame) return;
    if (!frame.macroEntry.has(name)) frame.macroEntry.set(name, readMacro(name));
    frame.macroChanged.add(name);
  };
  const joinMacro = (a, b) => {
    const presence = a.presence === b.presence ? a.presence : 0;
    const uncertain = a.uncertain || b.uncertain || a.presence !== b.presence || a.body !== b.body;
    const alternatives = presence === 1 && a.alternatives && b.alternatives
      ? [...new Set([...a.alternatives, ...b.alternatives])] : undefined;
    return {
      presence,
      body: !uncertain && presence === 1 ? a.body : undefined,
      alternatives: alternatives?.length <= 32 ? alternatives : undefined,
      // An eager match without bounded replacement provenance cannot be
      // certified against subsequent dependency changes.
      value: presence === 1 && alternatives?.length <= 32 && a.value === b.value ? a.value : undefined,
      bareNonExpanding: a.bareNonExpanding && b.bareNonExpanding,
      uncertain,
    };
  };
  // Expand possible object-like replacements as tokens. Cross-products
  // overapproximate uncertain branch correlations: disagreements or budget
  // exhaustion remain unknown instead of certifying an arbitrary extent.
  const replacementValue = name => {
    let budget = 16384;
    const expand = (body, seen, depth) => {
      if (depth > PARSER_MAX_DEPTH || (budget -= body.length) < 0) throw new Error('macro expansion budget');
      let variants = [''];
      let previous = 0;
      for (const match of body.matchAll(macroToken)) {
        const word = match[0];
        const prefix = body.slice(previous, match.index);
        previous = match.index + word.length;
        let replacements = [word];
        if (/^[A-Za-z_]/.test(word)) {
          if (seen.has(word) || !definedMacros.has(word)) throw new Error('unknown numeric macro');
          const bodies = replacementAlternatives.get(word) ?? (macroBodies.has(word) ? [macroBodies.get(word)] : undefined);
          if (!bodies?.length) throw new Error('unknown replacement');
          const nextSeen = new Set(seen).add(word);
          replacements = bodies.flatMap(value => expand(value, nextSeen, depth + 1));
        }
        if (variants.length * replacements.length > 32) throw new Error('macro alternative budget');
        variants = variants.flatMap(left => replacements.map(right => left + prefix + ' ' + right + ' '));
        if (variants.some(value => value.length > 16384)) throw new Error('macro text budget');
      }
      return variants.map(value => value + body.slice(previous));
    };
    try {
      const variants = expand(name, new Set(), 0);
      const values = variants.map(value => evalIntExpr(value, new Map()));
      return values.length && values[0] !== null && values.every(v => v === values[0]) ? values[0] : null;
    } catch { return null; }
  };
  const refreshDependents = name => {
    const affected = new Set();
    const queue = [name];
    for (let i = 0; i < queue.length; i++) {
      for (const dependent of reverseMacroDeps.get(queue[i]) || []) {
        if (dependent === name || affected.has(dependent)) continue;
        affected.add(dependent);
        queue.push(dependent);
      }
    }
    // Invalidation is itself a branch-local mutation, so sibling restoration
    // and nested joins retain their original meaning.
    for (const dependent of affected) {
      noteMacroWrite(dependent);
      defines.delete(dependent);
    }
    for (const dependent of affected) {
      const value = replacementValue(dependent);
      if (value !== null) defines.set(dependent, value);
    }
  };
  const finishMacroArm = frame => {
    if (!frame.active) return;
    frame.macroArmCount++;
    for (const name of frame.macroChanged) {
      const state = readMacro(name);
      const previous = frame.macroOutcomes.get(name);
      frame.macroOutcomes.set(name, previous
        ? {state: joinMacro(previous.state, state), count: previous.count + 1}
        : {state, count: 1});
      writeMacro(name, frame.macroEntry.get(name));
    }
    frame.macroChanged.clear();
  };
  const isCondActive = () => condStack.length === 0 || condStack[condStack.length - 1].active;
  const isCondUncertain = () => condStack.some(frame => frame.active && frame.uncertain);
  const isUnknownExternalMacro = (name) => {
    if (definedMacros.has(name) || definitelyUndefined.has(name)) return false;
    return isTargetPredefinedMacro(name) || sawInclude;
  };
  const findNextDirectiveGuard = (startLn, expectedName) => {
    // An include processed before this directive can define the macro.
    // A default-value #ifndef after it is not a file include guard.
    if (sawInclude || KNOWN_TARGET_PREDEFINED_MACROS.has(expectedName) || /^TARGET_(?:OS|CPU|RT)_/.test(expectedName)) return null;
    for (let k = startLn + 1; k < rawLines.length && !unitStarts.has(k + 1); k++) {
      const t = rawLines[k].trim();
      if (!t) continue;
      const m = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s|$)/.exec(t);
      return m && m[1] === expectedName ? expectedName : null;
    }
    return null;
  };
  const macroDefined = (name, guardName = null) => {
    if (definedMacros.has(name)) return true;
    if (definitelyUndefined.has(name)) return false;
    if (uncertainMacros.has(name)) return null;
    if (guardName === name) return false;
    return null;
  };
  // Expand object-like macros at use time, retaining their token precedence.
  // Unsupported expansion/expressions stay unknown; neither branch is
  // certified as selected in that case.
  const evalIfCond = (expr, guardName = null) => {
    const expanding = new Set();
    let budget = 16384;
    const expand = (input, depth = 0) => {
      if (depth > PARSER_MAX_DEPTH || (budget -= input.length) < 0) throw new Error('macro expansion limit');
      const token = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\bdefined\b(?:\s*\(\s*([A-Za-z_]\w*)\s*\)|\s+([A-Za-z_]\w*))|\b(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+)[uUlL]*\b|[A-Za-z_]\w*/g;
      return input.replace(token, (word, paren, bare) => {
        const name = paren || bare;
        if (name) {
          const defined = macroDefined(name, guardName);
          if (defined === null) throw new Error('unknown macro definition');
          return defined ? '1' : '0';
        }
        if (!/^[A-Za-z_]/.test(word)) return word;
        if (word === 'defined' || uncertainMacros.has(word) || expanding.has(word))
          throw new Error('unsupported macro');
        if (!macroBodies.has(word)) {
          if (isUnknownExternalMacro(word)) throw new Error('unknown external macro');
          return '0';
        }
        expanding.add(word);
        const replacement = expand(macroBodies.get(word), depth + 1);
        expanding.delete(word);
        return ' ' + replacement + ' ';
      });
    };
    try {
      const expanded = expand(expr);
      const v = evalIntExpr(expanded, new Map(), PARSER_MAX_DEPTH, true);
      return v === null ? null : v !== 0 && v !== 0n;
    } catch { return null; }
  };
  const markUnknown = line => diagnostics.push({ line, message: 'Unresolved preprocessor condition; retaining possible declarations' });
  // PR #9993: retain a common declaration only when all feasible arms
  // agree on text, relevant macro facts, packing and branch provenance.
  // Bound total work; unknown includes can have unseen type/macro effects.
  let textBudget = Math.max(1024, stripped.length * 8);
  const finishTextArm = frame => {
    if (frame.active && frame.maybeTaken) {
      const key = String(frame.conditionalLine);
      let meta = uncertainConditionalMeta.get(key);
      if (!meta) { meta = { arms: new Set(), complete: false }; uncertainConditionalMeta.set(key, meta); }
      meta.arms.add(String(frame.armLine));
    }
    if (!frame.active || !frame.maybeTaken || frame.textBudgetExhausted) return;
    if (includes.length!==frame.includeEntry) {frame.textBudgetExhausted=true;frame.textArms=[];return;}
    const rows=[];
    for (let line=frame.armLine+1;line<=outLines.length;line++) {
      textBudget -= 1 + outLines[line-1].length + (uncertainConditionByLine.get(line)?.length??0);
      if(textBudget<0){frame.textBudgetExhausted=true;frame.textArms=[];return;}
      if(outLines[line-1].trim())rows.push(line);
    }
    frame.textArms.push(rows);
  };
  const foldIdenticalTextArms = frame => {
    if (frame.textBudgetExhausted || !frame.maybeTaken || !frame.branchTaken || frame.textArms.length<2) return;
    const first=frame.textArms[0];
    const context=line=>(uncertainConditionByLine.get(line)??'').split(',').filter(x=>x&&!x.startsWith(frame.conditionalLine+':')).join(',');
    const sameFacts=(a,b)=>{
      const left=macroByLine.get(a),right=macroByLine.get(b);
      if((left?.size??0)!==(right?.size??0))return false;
      for(const [key,value] of left??[])if(!right?.has(key)||right.get(key)!==value)return false;
      return true;
    };
    if(!frame.textArms.every(rows=>rows.length===first.length&&rows.every((line,i)=>{
      const a=first[i];
      return outLines[line-1].trim()===outLines[a-1].trim()&&packByLine.get(line)===packByLine.get(a)&&context(line)===context(a)&&sameFacts(line,a);
    })))return;
    for(const rows of frame.textArms.slice(1))for(const line of rows)outLines[line-1]='';
    for(const line of first){const remaining=context(line);if(remaining)uncertainConditionByLine.set(line,remaining);else uncertainConditionByLine.delete(line);}
  };
  const pushCondition = (cond, line) => {
    const parentActive = isCondActive();
    const parentUncertain = isCondUncertain();
    if (parentActive && cond === null) markUnknown(line);
    condStack.push({ parentActive, parentUncertain, conditionalLine:line, armLine:line, textArms:[], includeEntry:includes.length,
      active:parentActive && cond !== false, uncertain:parentUncertain || cond === null,
      branchTaken:cond === true, maybeTaken:cond === null,
      packEntry:packStates, packOutcomes:[],
      macroEntry:new Map(), macroChanged:new Set(), macroOutcomes:new Map(), macroArmCount:0 });
  };

  for (let ln = 0; ln < rawLines.length; ln++) {
    // #10046: an include in a.h does not precede the include guard in b.h.
    // Guard recognition and scan-ahead are local to each source header.
    if (unitStarts.has(ln + 1)) sawInclude = false;
    const line = rawLines[ln];
    const trim = line.trim();
    if (!trim.startsWith('#')) {
      if (isCondActive()) {
        const lineNo = outLines.length + 1;
        packByLine.set(lineNo, effectivePack());
        const uncertain = condStack.filter(frame => frame.active && frame.maybeTaken)
          .map(frame => `${frame.conditionalLine}:${frame.armLine}`).join(',');
        if (uncertain) uncertainConditionByLine.set(lineNo, uncertain);
        // Only snapshot facts for referenced names; later writes cannot
        // retroactively alter declarations retained within an earlier arm.
        const facts = new Map();
        for (const name of new Set(references(line))) {
          if (defines.has(name)) facts.set(name, defines.get(name));
          else if (definitelyUndefined.has(name) || bareNonExpandingMacros.has(name)) {
            facts.set(name, NO_BARE_MACRO_EXPANSION);
          } else if (definedMacros.has(name) || uncertainMacros.has(name)) {
            facts.set(name, replacementValue(name));
          }
        }
        if (facts.size) macroByLine.set(lineNo, facts);
      }
      outLines.push(isCondActive() ? line : '');
      continue;
    }

    const ifMatch = /^#\s*if\b(.*)$/.exec(trim);
    if (ifMatch) {
      const expr = ifMatch[1].trim();
      const negDefMatch = /^!\s*defined\b(?:\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)|\s+([A-Za-z_][A-Za-z0-9_]*))$/.exec(expr);
      const guardCandidate = negDefMatch ? (negDefMatch[1] || negDefMatch[2]) : null;
      const guardName = guardCandidate ? findNextDirectiveGuard(ln, guardCandidate) : null;
      pushCondition(isCondActive() ? evalIfCond(expr, guardName) : false, ln + 1);
      outLines.push('');
      continue;
    }
    const ifdefMatch = /^#\s*ifdef\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trim);
    if (ifdefMatch) {
      pushCondition(macroDefined(ifdefMatch[1]), ln + 1);
      outLines.push('');
      continue;
    }
    const ifndefMatch = /^#\s*ifndef\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trim);
    if (ifndefMatch) {
      const name = ifndefMatch[1];
      const guardName = findNextDirectiveGuard(ln, name);
      const defined = macroDefined(name, guardName);
      pushCondition(defined === null ? null : !defined, ln + 1);
      outLines.push('');
      continue;
    }
    const elifMatch = /^#\s*elif\b(.*)$/.exec(trim);
    if (elifMatch) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        finishTextArm(top);
        finishPackArm(top);
        finishMacroArm(top);
        if (!top.parentActive || top.branchTaken) {
          top.active = false;
        } else {
          top.armLine = ln + 1; top.includeEntry=includes.length;
          const cond = evalIfCond(elifMatch[1].trim());
          if (cond === null) markUnknown(ln + 1);
          top.active = cond !== false;
          top.uncertain = top.parentUncertain || top.maybeTaken || cond === null;
          if (cond === true) top.branchTaken = true;
          if (cond === null) top.maybeTaken = true;
        }
      }
      outLines.push('');
      continue;
    }
    if (/^#\s*else\b/.test(trim)) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        finishTextArm(top);
        finishPackArm(top);
        finishMacroArm(top);
        top.armLine = ln + 1; top.includeEntry=includes.length;
        top.active = top.parentActive && !top.branchTaken;
        top.uncertain = top.parentUncertain || top.maybeTaken;
        top.branchTaken = true;
      }
      outLines.push('');
      continue;
    }
    if (/^#\s*endif\b/.test(trim)) {
      if (condStack.length > 0) {
        const frame = condStack.pop();
        finishTextArm(frame);
        if (frame.maybeTaken) {
          const meta = uncertainConditionalMeta.get(String(frame.conditionalLine));
          if (meta) meta.complete = Boolean(frame.branchTaken);
        }
        foldIdenticalTextArms(frame);
        finishPackArm(frame);
        finishMacroArm(frame);
        if (frame.parentActive) {
          const armCount = frame.macroArmCount + (frame.branchTaken ? 0 : 1);
          for (const [name, outcome] of frame.macroOutcomes) {
            const state = outcome.count < armCount
              ? joinMacro(outcome.state, frame.macroEntry.get(name)) : outcome.state;
            noteMacroWrite(name);
            writeMacro(name, state);
          }
          if (!frame.branchTaken) frame.packOutcomes.push(...frame.packEntry);
          packStates = mergePackStates(frame.packOutcomes);
          if (effectivePack() === null) diagnostics.push({line:ln + 1, message:'Unresolved conditional packing state'});
        }
      }
      outLines.push('');
      continue;
    }
    if (!isCondActive()) {
      outLines.push('');
      continue;
    }

    const incMatch = /^#\s*include\s*([<"])([^>"]+)[>"]/i.exec(trim);
    if (incMatch) {
      includes.push({ path: incMatch[2], system: incMatch[1] === '<', line: ln + 1 });
      sawInclude = true;
      outLines.push('');
      continue;
    }

    const undefMatch = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trim);
    if (undefMatch) {
      const name = undefMatch[1];
      noteMacroWrite(name);
      writeMacro(name, {presence:-1, uncertain:false});
      refreshDependents(name);
      outLines.push('');
      continue;
    }
    const fnMacroMatch = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\(/.exec(trim);
    if (fnMacroMatch) {
      const name = fnMacroMatch[1];
      noteMacroWrite(name);
      writeMacro(name, {presence:1, uncertain:false, bareNonExpanding:true});
      refreshDependents(name);
      outLines.push('');
      continue;
    }
    const defMatch = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/.exec(trim);
    if (defMatch) {
      const name = defMatch[1];
      const rhs = (defMatch[2] || '').trim();
      noteMacroWrite(name);
      writeMacro(name, {presence:1, body:rhs, uncertain:false});
      if (rhs) {
        const val = replacementValue(name);
        if (val !== null) defines.set(name, val);
      }
      refreshDependents(name);
      outLines.push('');
      continue;
    }

    const packMatch = /^#\s*pragma\s+pack\s*\(([^)]*)\)/.exec(trim);
    if (packMatch) {
      const arg = packMatch[1].trim();
      // MSVC pack(show) only reports the current alignment.
      if (arg === 'show') { outLines.push(''); continue; }
      const packValid = applyPack(arg, ln + 1);
      if (isCondUncertain() || !packValid) {
        outLines.push('');
        continue;
      }
      const pushIdentNum = /^push\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*(\d+)$/.exec(arg);
      const pushNum = /^push\s*,\s*(\d+)$/.exec(arg);
      const pushIdent = /^push\s*,\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(arg);
      const popIdentNum = /^pop\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*(\d+)$/.exec(arg);
      const popIdent = /^pop\s*,\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(arg);
      const popNum = /^pop\s*,\s*(\d+)$/.exec(arg);
      if (pushIdentNum && isValidPackAlignment(Number(pushIdentNum[2]))) {
        outLines.push(`__hex_pragma_pack_push__(${pushIdentNum[2]}, ${pushIdentNum[1]});`);
      } else if (pushNum && isValidPackAlignment(Number(pushNum[1]))) {
        outLines.push(`__hex_pragma_pack_push__(${pushNum[1]});`);
      } else if (pushIdent) {
        outLines.push(`__hex_pragma_pack_push__(${pushIdent[1]});`);
      } else if (arg === 'push') {
        outLines.push('__hex_pragma_pack_push__();');
      } else if (popIdentNum && isValidPackAlignment(Number(popIdentNum[2]))) {
        outLines.push(`__hex_pragma_pack_pop__(${popIdentNum[1]}); __hex_pragma_pack__(${popIdentNum[2]});`);
      } else if (popIdent) {
        outLines.push(`__hex_pragma_pack_pop__(${popIdent[1]});`);
      } else if (popNum && isValidPackAlignment(Number(popNum[1]))) {
        outLines.push(`__hex_pragma_pack_pop__(); __hex_pragma_pack__(${popNum[1]});`);
      } else if (arg === 'pop') {
        outLines.push('__hex_pragma_pack_pop__();');
      } else if (/^\d+$/.test(arg) && isValidPackAlignment(Number(arg))) {
        outLines.push(`__hex_pragma_pack__(${arg});`);
      } else if (arg === '') {
        outLines.push('__hex_pragma_pack__(0);');
      } else {
        outLines.push('');
      }
      continue;
    }

    outLines.push('');
  }

  return {
    code: outLines.join('\n'),
    defines,
    includes,
    diagnostics,
    packByLine,
    macroByLine,
    uncertainConditionByLine,
    uncertainConditionalMeta,
  };
}

// ---------------------------------------------------------------------------
// Stage 2: Tokenizer
// ---------------------------------------------------------------------------
function tokenizeC11(code) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = code.length;

  while (i < n) {
    const ch = code[i];
    if (ch === '\n') { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }

    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < n && code[j] !== q) {
        if (code[j] === '\\') j++;
        j++;
      }
      tokens.push({ type: 'str', value: code.slice(i, j + 1), line });
      i = j + 1;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i;
      if (ch === '0' && (code[j + 1] === 'x' || code[j + 1] === 'X')) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(code[j])) j++;
        if (j < n && code[j] === '.') {
          j++;
          while (j < n && /[0-9a-fA-F_]/.test(code[j])) j++;
        }
        if (j < n && (code[j] === 'p' || code[j] === 'P')) {
          j++;
          if (j < n && (code[j] === '+' || code[j] === '-')) j++;
          while (j < n && /[0-9_]/.test(code[j])) j++;
        }
      } else if (ch === '0' && (code[j + 1] === 'b' || code[j + 1] === 'B')) {
        j += 2;
        while (j < n && /[01_]/.test(code[j])) j++;
      } else {
        while (j < n && /[0-9._]/.test(code[j])) j++;
        if (j < n && (code[j] === 'e' || code[j] === 'E')) {
          j++;
          if (j < n && (code[j] === '+' || code[j] === '-')) j++;
          while (j < n && /[0-9_]/.test(code[j])) j++;
        }
      }
      while (j < n && /[uUlLfF]/.test(code[j])) j++;
      tokens.push({ type: 'num', value: code.slice(i, j), line });
      i = j;
      continue;
    }

    if (/[A-Za-z_$@]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
      tokens.push({ type: 'ident', value: code.slice(i, j), line });
      i = j;
      continue;
    }

    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', line });
      i += 3;
      continue;
    }

    const two = code.slice(i, i + 2);
    if (
      two === '<<' || two === '>>' || two === '::' || two === '->'
      || two === '==' || two === '!=' || two === '<=' || two === '>='
      || two === '&&' || two === '||'
    ) {
      tokens.push({ type: 'punct', value: two, line });
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line });
    i++;
  }
  return tokens;
}

const SKIP_QUALIFIERS = new Set([
  'volatile', 'restrict', '__restrict', '__restrict__',
  'inline', '__inline', '__inline__', '__forceinline',
  'static', 'extern', 'register', 'auto', '_Atomic',
  '_Thread_local', '__thread', '_Noreturn',
  '__extension__', '__cdecl', '__stdcall', '__fastcall',
  '_Nullable', '_Nonnull', '_Null_unspecified', '__nullable', '__nonnull',
  '__kindof', 'API_AVAILABLE', 'NS_ASSUME_NONNULL_BEGIN', 'NS_ASSUME_NONNULL_END',
]);

const TYPE_SPEC_KEYWORDS = new Set([
  'void', 'bool', '_Bool', 'char', 'short', 'int', 'long',
  'signed', 'unsigned', 'float', 'double', '__int8', '__int16',
  '__int32', '__int64', '__int128', '_Float16', '_Complex', '__complex__',
]);

// ---------------------------------------------------------------------------
// Stage 3 & 4: Recursive-Descent Parser + 2-Pass Layout Calculation
// ---------------------------------------------------------------------------
export function parseLocalTypesHeader(source, options = {}) {
  const { abi, targetHint, archKind, osKind } = resolveTargetAbi(options);
  // On explicit MSVC targets, a requested field alignment can exceed
  // #pragma pack. Windows GNU and unspecified targets keep the usual cap.
  const msMemberAlignment = /\bmsvc(?:\d+)?\b/.test(targetHint)
    && !/\b(?:gnu|mingw(?:32|64)?|cygwin)\b/.test(targetHint);
  // #10197: both MSVC and MinGW allocate full bitfield units (so
  // unsigned a:4, b:5 leaves tail at byte 4). Their packing caps differ.
  // See tests/c11-spec-constructs.test.mjs.
  const msBitfields = osKind === 'windows' || msMemberAlignment;
  const aapcsBitfields = (archKind === 'arm' || archKind === 'arm64') && osKind !== 'apple' && osKind !== 'windows';
  const maxDepth = options.maxDepth ?? PARSER_MAX_DEPTH;
  const { code, defines, includes, diagnostics:preprocessorDiagnostics, packByLine, macroByLine, uncertainConditionByLine, uncertainConditionalMeta } = preprocessC11Header(source, options);
  const tokens = tokenizeC11(code);

  const structs = new Map();
  const unions = new Map();
  const compositeDefinitions = new WeakSet();
  const definitionHistory=new Map(), aliasHistory=new Map(), enumHistory=new Map();
  // PR #9993 Thread 1: underlying-type binding resolved at each enum
  // definition point, keyed by the def object so the public enum shape is
  // unchanged. See resolveEnumUnderlyingType below.
  const enumUnderlyingSnapshots = new WeakMap();
  const uncertainTypedefs=new Set(), uncertainTags=new Set(), uncertainEnumTags=new Set(), tagContexts=new Map();
  const intrinsicallyUncertainTypedefs = new Set();
  const enumUnderlyingMemo = new Map();
  const primitiveSynonyms=new Map([
    ['signed','int'],['signed int','int'],['unsigned','unsigned int'],
    ['short','signed short'],['short int','signed short'],['signed short int','signed short'],
    ['unsigned short int','unsigned short'],
    ['long','signed long'],['long int','signed long'],['signed long int','signed long'],['unsigned long int','unsigned long'],
    ['long long','signed long long'],['long long int','signed long long'],['signed long long int','signed long long'],['unsigned long long int','unsigned long long'],
  ]);
  const fingerprint=value=>JSON.stringify(value,function(key,v){
    if(key==='line')return undefined;
    if(key==='name'&&this?.kind==='primitive')return primitiveSynonyms.get(v)??v;
    return typeof v==='bigint'?['bigint',String(v)]:v;
  });
  const remember=(map,key,context,value)=>{
    let history=map.get(key);if(!history){history=new Map();map.set(key,history);}history.set(context,value);
  };
  // Source-unit provenance for type references (PR #9993 threads
  // PRRT_kwDOTzQT387B086j / PRRT_kwDOTzQT387B8vqP): a reference may only
  // bind to a tag/typedef definition visible in its declaring unit.
  // WeakMaps keep the public ref/def shapes unchanged.
  const refUnitIds=new WeakMap();
  const refContexts=new WeakMap();
  const refBindings=new WeakMap();
  const typedefBindings=[];
  const enumTypedefBindingsByName = new Map();
  const setRefUnit=(ref,line)=>{
    if(ref&&typeof ref==='object'){
      refUnitIds.set(ref,scopeIdForLine(line||0));
      refContexts.set(ref,uncertainConditionByLine.get(line)??'');
    }
    return ref;
  };
  const copyRefUnit=(dst,src)=>{
    if(dst&&src&&typeof src==='object'&&refUnitIds.has(src)){
      refUnitIds.set(dst,refUnitIds.get(src));
      refContexts.set(dst,refContexts.get(src));
    }
    return dst;
  };
  const unitScopes = Array.isArray(options.sourceUnitScopes) ? options.sourceUnitScopes : null;
  const unitIncludedBy = Array.isArray(options.unitIncludedBy) ? options.unitIncludedBy : null;
  const scopeIdForLine = (line) => {
    if (!unitScopes || unitScopes.length === 0) return 0;
    let lo = 0;
    let hi = unitScopes.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (unitScopes[mid].startLine <= line) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return unitScopes[best].scopeId ?? best;
  };
  const defVisibleToUnit=(defUnitId,refUnitId)=>{
    if (defUnitId===refUnitId) return true;
    if (!unitIncludedBy) return !unitScopes;
    return !!unitIncludedBy[defUnitId]?.has(refUnitId);
  };
  const unitsCoVisible = (a, b) => {
    if (a === b) return true;
    if (!unitIncludedBy) return false;
    const setA = unitIncludedBy[a];
    const setB = unitIncludedBy[b];
    if (!setA || !setB) return false;
    const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    for (const u of small) {
      if (large.has(u)) return true;
    }
    return false;
  };
  const fileScopeTagKinds = new Map();
  const noteTag=(name,kind,context,line,fileScope=false)=>{
    const unitId = scopeIdForLine(line);
    // Distinct prototype and nested C++ scopes may reuse a tag name.
    // Diagnose a same-condition collision only for file-scope definitions
    // within co-visible translation-unit scopes.
    if (fileScope) {
      let entries = fileScopeTagKinds.get(name);
      if (!entries) { entries = []; fileScopeTagKinds.set(name, entries); }
      const conflict = entries.some((e) => e.context === context && e.kind !== kind && unitsCoVisible(e.unitId, unitId));
      if (conflict && !uncertainTags.has(name)) {
        uncertainTags.add(name);
        diagnostics.push({line,message:`Conflicting file-scope tag kinds for ${name}`});
      }
      entries.push({ kind, context, unitId });
    }
    let kinds=tagContexts.get(name);if(!kinds){kinds=new Map();tagContexts.set(name,kinds);}
    for(const [priorKind,priorEntries] of kinds){
      if(priorKind===kind)continue;
      const coVisibleContexts=new Set();
      for(const entry of priorEntries){
        if(unitsCoVisible(entry.unitId, unitId)) coVisibleContexts.add(entry.context);
      }
      if(coVisibleContexts.size===0)continue;
      if((coVisibleContexts.size>1||!coVisibleContexts.has(context))&&(context||coVisibleContexts.size>1||!coVisibleContexts.has(''))){
        uncertainTags.add(name);diagnostics.push({line,message:`Conflicting conditional tag kinds for ${name}`});break;
      }
    }
    let entries=kinds.get(kind);if(!entries){entries=[];kinds.set(kind,entries);}entries.push({context,unitId});
  };
  const enums = new Map();
  const typedefs = new Map();
  const functions = [];
  const objcClasses = [];
  const diagnostics = [...preprocessorDiagnostics];

  const enumValueEnv = new Map();
  const parseContextMap = (ctx) => {
    const m = new Map();
    if (!ctx) return m;
    for (const part of ctx.split(',')) {
      if (!part) continue;
      const sep = part.indexOf(':');
      if (sep > 0) m.set(part.slice(0, sep), part.slice(sep + 1));
    }
    return m;
  };
  const contextsMutuallyExclusive = (mA, mB) => {
    for (const [cond, armA] of mA) {
      const armB = mB.get(cond);
      if (armB !== undefined && armB !== armA) return true;
    }
    return false;
  };
  const contextIsSubset = (sub, sup) => {
    for (const [cond, arm] of sub) {
      if (sup.get(cond) !== arm) return false;
    }
    return true;
  };
  // #10046: independent a.h and b.h can define N as 16 and 32. Keep
  // their arrays exact while a common includer sees conflicting values.
  // Regression: tests/issue-9993-c11-header-attribute-enum.test.mjs.
  const setEnumValue = (name, ctx, unitId, val) => {
    let byUnit = enumValueEnv.get(name);
    if (!byUnit) { byUnit = new Map(); enumValueEnv.set(name, byUnit); }
    let byCtx = byUnit.get(unitId);
    if (!byCtx) { byCtx = new Map(); byUnit.set(unitId, byCtx); }
    if (byCtx.has(ctx) && byCtx.get(ctx) !== val) {
      byCtx.set(ctx, null);
    } else {
      byCtx.set(ctx, val);
    }
  };
  // PR #9993: shared relative coverage check. Returns true only when, in
  // every feasible completion of the conditions not fixed by `base`, at
  // least one of `contextMaps` is a subset of that world. Nested
  // conditions are resolved one split at a time; an incomplete
  // conditional also has an "other arm" (null) world in which entries
  // mentioning it vanish, while a complete conditional expands to all
  // of its arms. Bounded to 1024 splits. Used for enumerator values
  // (#9993-T0) and for availability of effective typedef bindings in
  // resolveEnumUnderlyingType (missing-typedef regression).
  const contextCoversAllWorlds = (contextMaps, base) => {
    let coverageVisits = 0;
    const covers = (maps, world) => {
      if (maps.length === 0) return false;
      if (maps.some((m) => contextIsSubset(m, world))) return true;
      if (++coverageVisits > 1024) return false;
      let cond = null;
      for (const m of maps) {
        for (const c of m.keys()) {
          if (!world.has(c)) { cond = c; break; }
        }
        if (cond !== null) break;
      }
      if (cond === null) return false;
      const meta = uncertainConditionalMeta.get(cond);
      const worlds = new Set();
      for (const m of maps) {
        const v = m.get(cond);
        if (v !== undefined) worlds.add(v);
      }
      if (meta && meta.complete && meta.arms.size >= 2) {
        for (const arm of meta.arms) worlds.add(arm);
      } else {
        worlds.add(null);
      }
      for (const arm of worlds) {
        const nextWorld = new Map(world);
        if (arm !== null) nextWorld.set(cond, arm);
        const nextMaps = maps.filter((m) => {
          const v = m.get(cond);
          return v === undefined || v === arm;
        });
        if (!covers(nextMaps, nextWorld)) return false;
      }
      return true;
    };
    return covers(contextMaps, base);
  };
  const getEnumValueAt = (name, useCtx, useUnit) => {
    const byUnit = enumValueEnv.get(name);
    if (!byUnit) return undefined;
    const useMap = parseContextMap(useCtx);
    const applicable = [];
    for (const [defUnit, byCtx] of byUnit) {
      if (!defVisibleToUnit(defUnit, useUnit)) continue;
      for (const [defCtx, val] of byCtx) {
        const defMap = parseContextMap(defCtx);
        if (!contextsMutuallyExclusive(defMap, useMap)) {
          applicable.push({ defMap, val });
        }
      }
    }
    if (applicable.length === 0) return undefined;
    if (applicable.some((a) => a.val === null)) return null;
    const subsetEntries = applicable.filter((a) => contextIsSubset(a.defMap, useMap));
    const nonSubsetEntries = applicable.filter((a) => !contextIsSubset(a.defMap, useMap));
    if (subsetEntries.length > 0) {
      const baseVal = subsetEntries[subsetEntries.length - 1].val;
      if (subsetEntries.some((a) => a.val !== baseVal)) return null;
      if (nonSubsetEntries.some((a) => a.val !== baseVal)) return null;
      return baseVal;
    }
    // Only defined inside inner uncertain conditional branch(es) not fixed at useCtx:
    // valid only if every arm of a complete conditional (with #else) defines the same value.
    // PR #9993 Thread 0: coverage is relative to useCtx, not a context-size
    // comparison (defMap.size === useMap.size + 1 both missed definitions
    // whose every arm agrees but whose use sits under an unrelated #ifdef,
    // and wrongly accepted a Z-only definition used under #ifdef X).
    // Regression: tests/issue-9993-c11-header-attribute-enum.test.mjs (#9993-T0).
    const candidateVal = nonSubsetEntries[0].val;
    if (nonSubsetEntries.some((a) => a.val !== candidateVal)) return null;
    return contextCoversAllWorlds(nonSubsetEntries.map((a) => a.defMap), useMap) ? candidateVal : null;
  };
  const isQualTok = (val) => (
    val === 'const' || val === '__const' || val === '__const__'
    || val === 'volatile' || val === '__volatile' || val === '__volatile__'
    || val === 'restrict' || val === '__restrict' || val === '__restrict__'
    || val === '_Atomic'
  );

  const normQualName = (v) => {
    if (v === 'const' || v === '__const' || v === '__const__') return 'const';
    if (v === 'volatile' || v === '__volatile' || v === '__volatile__') return 'volatile';
    if (v === 'restrict' || v === '__restrict' || v === '__restrict__') return 'restrict';
    if (v === '_Atomic') return '_Atomic';
    return null;
  };

  const stripConstExprQuals = (tokList) => tokList.filter((tok) => !isQualTok(tok.value));

  const unwrapAtomicParens = (rawToks) => {
    const out = [];
    for (let i = 0; i < rawToks.length; i++) {
      if (rawToks[i].value === '_Atomic' && rawToks[i + 1]?.value === '(') {
        let d = 0;
        let end = -1;
        for (let k = i + 1; k < rawToks.length; k++) {
          if (rawToks[k].value === '(') d++;
          else if (rawToks[k].value === ')') { d--; if (d === 0) { end = k; break; } }
        }
        if (end > i + 1) {
          out.push(...unwrapAtomicParens(rawToks.slice(i + 2, end)));
          i = end;
          continue;
        }
      }
      out.push(rawToks[i]);
    }
    return out;
  };

  // Strip top-level qualifiers (C11 §6.5.1.1p2 lvalue conversion):
  // - If pointer: strip qualifiers after the last '*'.
  // - If non-pointer: strip top-level qualifiers (const/volatile/restrict/_Atomic).
  const stripTopLevelQuals = (tokList) => {
    let lastStar = -1;
    let dParen = 0;
    for (let i = 0; i < tokList.length; i++) {
      if (tokList[i].value === '(') dParen++;
      else if (tokList[i].value === ')') dParen = Math.max(0, dParen - 1);
      else if (tokList[i].value === '*' && dParen === 0) lastStar = i;
    }
    if (lastStar === -1) return stripConstExprQuals(tokList);
    const prefix = tokList.slice(0, lastStar + 1);
    const suffix = tokList.slice(lastStar + 1).filter((tok) => !isQualTok(tok.value));
    return [...prefix, ...suffix];
  };

  // Check if a typedef has conflicting conditional definitions across #if branches.
  const isTypedefAmbiguousAt = (name) => {
    if (uncertainTypedefs.has(name)) return true;
    const history = aliasHistory.get(name);
    if (!history || history.size < 2) return false;
    if (![...history.keys()].some(Boolean)) return false;
    const entries = [...history.values()];
    const first = fingerprint(entries[0].type);
    return entries.some((e) => fingerprint(e.type) !== first);
  };

  // Check if a struct/union tag has conflicting conditional definitions across #if branches.
  const isCompositeAmbiguousAt = (kind, name) => {
    if (uncertainTags.has(name)) return true;
    const history = definitionHistory.get(`${kind}:${name}`);
    if (!history || history.length < 2) return false;
    const byContext = new Map();
    for (const e of history) byContext.set(e.context, e);
    if (byContext.size < 2 || ![...byContext.keys()].some(Boolean)) return false;
    const defs = [...byContext.values()];
    const sig = (d) => fingerprint([d.pack, d.explicitAlign, d.fields]);
    const firstSig = sig(defs[0].def);
    return defs.some(({ def }) => def.layoutUnknown || sig(def) !== firstSig);
  };

  // Check if an enum tag has conflicting conditional definitions (size/align/underlyingType).
  const isEnumAmbiguousAt = (name) => {
    if (uncertainEnumTags.has(name) || uncertainTags.has(name)) return true;
    const history = enumHistory.get(name);
    if (!history || history.length < 2) return false;
    const byContext = new Map();
    for (const e of history) byContext.set(e.context, e);
    if (byContext.size < 2 || ![...byContext.keys()].some(Boolean)) return false;
    const defs = [...byContext.values()];
    const sig = (d) => {
      const snap = enumUnderlyingSnapshots.get(d);
      if (snap && snap.status === 'known') return `known:${snap.size}:${snap.align}`;
      if (snap && snap.status === 'ambiguous') return 'ambiguous';
      return d.underlyingType ? `u:${fingerprint(d.underlyingType)}` : `def:${d.size}:${d.align}`;
    };
    const firstSig = sig(defs[0].def);
    return defs.some(({ def }) => def.layoutUnknown || sig(def) !== firstSig);
  };

  // REG-C11-GENERIC-POINTER-QUAL: a qualifier written on a pointer typedef
  // qualifies the pointer itself. With `typedef int *P`, `const P` is
  // `int * const`, never `const int *`.
  // Regression: tests/c11-spec-constructs.test.mjs.
  const applyQualsForMatch = (base, quals) => {
    if (quals.length === 0) return base;
    const split = base.lastIndexOf('*') + 1;
    const words = base.slice(split).split(/\s+/).filter(Boolean);
    const merged = [...new Set([...quals, ...words.filter(isQualTok).map(normQualName)])].sort().join(' ');
    const rest = words.filter((w) => !isQualTok(w)).join(' ');
    return split > 0 ? `${base.slice(0, split)} ${merged}` : `${merged} ${rest}`;
  };

  // Recursively expand a typedef record into canonical `_Generic` string form
  // matching the exact spacing rule used for direct type names (` *` per pointer level).
  const canonicalizeTypeObjForMatch = (typeObj, visiting = new Set()) => {
    // Function and array types have no spelling in this canonical form.
    if (!typeObj || typeObj.isFuncPtr || typeObj.arrayLen != null) return null;
    let baseStr = null;
    if (typeObj.kind === 'named') {
      if (visiting.has(typeObj.name)) return null;
      if (typedefs.has(typeObj.name)) {
        if (isTypedefAmbiguousAt(typeObj.name)) return null;
        visiting.add(typeObj.name);
        try {
          baseStr = canonicalizeTypeObjForMatch(typedefs.get(typeObj.name), visiting);
        } finally {
          visiting.delete(typeObj.name);
        }
        if (!baseStr) return null;
      } else {
        baseStr = primitiveSynonyms.get(typeObj.name) ?? typeObj.name;
      }
    } else if (typeObj.kind === 'primitive') {
      baseStr = primitiveSynonyms.get(typeObj.name) ?? typeObj.name;
    } else if (typeObj.kind === 'struct' || typeObj.kind === 'union' || typeObj.kind === 'enum') {
      baseStr = `${typeObj.kind} ${typeObj.name}`;
    } else {
      return null;
    }
    const quals = [];
    if (typeObj.isConst) quals.push('const');
    if (typeObj.isVolatile) quals.push('volatile');
    if (typeObj.isRestrict) quals.push('restrict');
    if (typeObj.isAtomic) quals.push('_Atomic');
    const sortedQuals = [...new Set(quals)].sort();
    // The parser records only pointee qualifiers here (it drops those after a
    // declarator star), so they apply to the base before the outer stars.
    let out = applyQualsForMatch(baseStr, sortedQuals);
    const stars = typeObj.ptrDepth || 0;
    for (let s = 0; s < stars; s++) {
      out += ' *';
    }
    return out.replace(/\s+/g, ' ').trim();
  };

  const canonicalizeTypeNameForMatch = (rawToks, opts = {}, visiting = new Set()) => {
    const stripTop = Boolean(opts.stripTopLevel);
    // Preserve _Atomic(...) unless stripping top-level qualifiers on a non-pointer controlling expr.
    // Find top-level pointer stars outside parens first.
    const starIndices = [];
    {
      let dParen = 0;
      for (let i = 0; i < rawToks.length; i++) {
        if (rawToks[i].value === '(') dParen++;
        else if (rawToks[i].value === ')') dParen = Math.max(0, dParen - 1);
        else if (rawToks[i].value === '*' && dParen === 0) starIndices.push(i);
      }
    }
    // Unwrap _Atomic( ... ) anywhere in a non-pointer controlling expr when stripTop is true
    // (handles both `_Atomic(int)` and `const _Atomic(int)` / `_Atomic(int) const`).
    let toks = rawToks.slice();
    if (stripTop && starIndices.length === 0) {
      let changed = true;
      while (changed) {
        changed = false;
        let dParen = 0;
        for (let i = 0; i < toks.length; i++) {
          if (toks[i].value === '(') { dParen++; continue; }
          if (toks[i].value === ')') { dParen = Math.max(0, dParen - 1); continue; }
          if (dParen === 0 && toks[i].value === '_Atomic' && i + 1 < toks.length && toks[i + 1].value === '(') {
            let d = 0;
            let end = -1;
            for (let k = i + 1; k < toks.length; k++) {
              if (toks[k].value === '(') d++;
              else if (toks[k].value === ')') { d--; if (d === 0) { end = k; break; } }
            }
            if (end > i + 1) {
              toks.splice(i, end - i + 1, ...toks.slice(i + 2, end));
              changed = true;
              break;
            }
          }
        }
      }
    }
    if (stripTop) {
      toks = stripTopLevelQuals(toks);
    }
    if (toks.length === 0) return null;

    // Recompute top-level star indices after potential unwrapping/stripping.
    const stars = [];
    {
      let dParen = 0;
      for (let i = 0; i < toks.length; i++) {
        if (toks[i].value === '(') dParen++;
        else if (toks[i].value === ')') dParen = Math.max(0, dParen - 1);
        else if (toks[i].value === '*' && dParen === 0) stars.push(i);
      }
    }
    if (stars.length > 0) {
      const baseToks = toks.slice(0, stars[0]);
      let pointeeQuals = [];
      const coreToks = [];
      for (let bi = 0; bi < baseToks.length; bi++) {
        const bt = baseToks[bi];
        if (bt.value === '_Atomic' && baseToks[bi + 1]?.value === '(') {
          // Preserve `_Atomic(T)` as an atomic-qualified pointee type.
          let d = 0;
          let end = -1;
          for (let k = bi + 1; k < baseToks.length; k++) {
            if (baseToks[k].value === '(') d++;
            else if (baseToks[k].value === ')') { d--; if (d === 0) { end = k; break; } }
          }
          if (end > bi + 1) {
            pointeeQuals.push('_Atomic');
            coreToks.push(...baseToks.slice(bi + 2, end));
            bi = end;
            continue;
          }
        }
        const q = normQualName(bt.value);
        if (q) pointeeQuals.push(q);
        else coreToks.push(bt);
      }
      pointeeQuals = [...new Set(pointeeQuals)].sort();
      const base = coreToks.length > 0
        ? canonicalizeTypeNameForMatch(coreToks, { stripTopLevel: false }, visiting)
        : 'void';
      if (!base) return null;
      let out = applyQualsForMatch(base, pointeeQuals);
      for (let s = 0; s < stars.length; s++) {
        const start = stars[s] + 1;
        const end = (s + 1 < stars.length) ? stars[s + 1] : toks.length;
        const lvlQuals = [];
        for (let j = start; j < end; j++) {
          const q = normQualName(toks[j].value);
          if (q) lvlQuals.push(q);
        }
        const sortedLvl = [...new Set(lvlQuals)].sort();
        out += sortedLvl.length > 0 ? ` * ${sortedLvl.join(' ')}` : ' *';
      }
      return out.replace(/\s+/g, ' ').trim();
    }

    // Non-pointer: separate qualifiers and `_Atomic(...)` from core type tokens.
    const quals = [];
    const coreToks = [];
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (tk.value === '_Atomic' && toks[i + 1]?.value === '(') {
        let d = 0;
        let end = -1;
        for (let k = i + 1; k < toks.length; k++) {
          if (toks[k].value === '(') d++;
          else if (toks[k].value === ')') { d--; if (d === 0) { end = k; break; } }
        }
        if (end > i + 1) {
          quals.push('_Atomic');
          coreToks.push(...toks.slice(i + 2, end));
          i = end;
          continue;
        }
      }
      const q = normQualName(tk.value);
      if (q) quals.push(q);
      else coreToks.push(tk);
    }
    const sortedQuals = [...new Set(quals)].sort();
    if (coreToks.length === 0) return null;

    let baseStr = null;
    if (coreToks.length === 1 && typedefs.has(coreToks[0].value)) {
      const tdName = coreToks[0].value;
      if (isTypedefAmbiguousAt(tdName)) return null;
      if (visiting.has(tdName)) return null;
      visiting.add(tdName);
      try {
        baseStr = canonicalizeTypeObjForMatch(typedefs.get(tdName), visiting);
      } finally {
        visiting.delete(tdName);
      }
      if (!baseStr) return null;
      // If stripping top-level qualifiers from a typedef whose target is a qualified type,
      // strip the top-level qualifiers of the expanded result as well.
      if (stripTop) {
        if (!baseStr.includes('*')) {
          const parts = baseStr.split(/\s+/).filter((p) => !isQualTok(p));
          baseStr = parts.join(' ').trim();
        } else {
          const lastStarPos = baseStr.lastIndexOf('*');
          const pre = baseStr.slice(0, lastStarPos + 1);
          const suf = baseStr.slice(lastStarPos + 1).split(/\s+/).filter((p) => p && !isQualTok(p)).join(' ');
          baseStr = suf ? `${pre} ${suf}` : pre;
        }
      }
    } else if (coreToks.every((t) => TYPE_SPEC_KEYWORDS.has(t.value))) {
      const words = coreToks.map((t) => t.value);
      const canon = canonicalizePrimitiveSpec(words, coreToks[0]?.line || 0);
      if (canon) baseStr = primitiveSynonyms.get(canon) ?? canon;
      else baseStr = words.join(' ').trim();
    } else {
      const raw = coreToks.map((t) => t.value).join(' ').trim();
      baseStr = primitiveSynonyms.get(raw) ?? raw;
    }

    if (sortedQuals.length > 0 && !stripTop) {
      return applyQualsForMatch(baseStr, sortedQuals).replace(/\s+/g, ' ').trim();
    }
    return baseStr.replace(/\s+/g, ' ').trim();
  };

  // Resolve the ABI type name for `size_t` (used as the result type of sizeof/_Alignof).
  const resolveSizeTTypeName = () => {
    if (typedefs.has('size_t') && !isTypedefAmbiguousAt('size_t')) {
      const tdCanon = canonicalizeTypeObjForMatch(typedefs.get('size_t'));
      if (tdCanon) return tdCanon;
    }
    const ptrSize = abi.ptrSize ?? 8;
    const longSize = abi.longSize ?? ptrSize;
    if (ptrSize === 4) return 'unsigned int';
    if (longSize === 8) return 'unsigned long';
    return 'unsigned long long';
  };

  // Classify a C integer literal per C11 §6.4.4.1p5 using radix, suffix, value, and target ABI.
  const inferIntLiteralType = (raw) => {
    const m = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)([uUlL]*)$/.exec(raw);
    if (!m) return null;
    const digits = m[1];
    const suffix = m[2];
    const hasU = /[uU]/.test(suffix);
    const hasLL = /(ll|LL)/.test(suffix);
    const hasL = !hasLL && /[lL]/.test(suffix);
    const isHex = /^0[xX]/.test(digits);
    const isBin = /^0[bB]/.test(digits);
    const isOct = !isHex && !isBin && digits.length > 1 && digits[0] === '0';
    const isDec = !isHex && !isBin && !isOct;

    let val;
    try {
      if (isHex) val = BigInt(digits);
      else if (isBin) val = BigInt(digits);
      else if (isOct) val = BigInt('0o' + digits.slice(1));
      else val = BigInt(digits);
    } catch {
      return null;
    }

    const longBits = BigInt((abi.longSize ?? abi.ptrSize ?? 8) * 8);
    const maxOf = (name) => {
      if (name === 'int') return (1n << 31n) - 1n;
      if (name === 'unsigned int') return (1n << 32n) - 1n;
      if (name === 'signed long') return (1n << (longBits - 1n)) - 1n;
      if (name === 'unsigned long') return (1n << longBits) - 1n;
      if (name === 'signed long long') return (1n << 63n) - 1n;
      if (name === 'unsigned long long') return (1n << 64n) - 1n;
      return -1n;
    };

    let candidates;
    if (isDec) {
      if (hasU && hasLL) candidates = ['unsigned long long'];
      else if (hasLL) candidates = ['signed long long'];
      else if (hasU && hasL) candidates = ['unsigned long', 'unsigned long long'];
      else if (hasL) candidates = ['signed long', 'signed long long'];
      else if (hasU) candidates = ['unsigned int', 'unsigned long', 'unsigned long long'];
      else candidates = ['int', 'signed long', 'signed long long'];
    } else {
      if (hasU && hasLL) candidates = ['unsigned long long'];
      else if (hasLL) candidates = ['signed long long', 'unsigned long long'];
      else if (hasU && hasL) candidates = ['unsigned long', 'unsigned long long'];
      else if (hasL) candidates = ['signed long', 'unsigned long', 'signed long long', 'unsigned long long'];
      else if (hasU) candidates = ['unsigned int', 'unsigned long', 'unsigned long long'];
      else candidates = ['int', 'unsigned int', 'signed long', 'unsigned long', 'signed long long', 'unsigned long long'];
    }
    for (const c of candidates) {
      if (val >= 0n && val <= maxOf(c)) return c;
    }
    return null;
  };

  // Validate that tokens inside `(...)` actually form a C type-name (not a parenthesized expr like `(1)`).
  const isCastTypeNameTokens = (castToks) => {
    if (!castToks || castToks.length === 0) return false;
    let sawTypeBase = false;
    let dParen = 0;
    let dBrack = 0;
    for (let i = 0; i < castToks.length; i++) {
      const tk = castToks[i];
      const v = tk.value;
      if (v === '(') { dParen++; continue; }
      if (v === ')') { dParen = Math.max(0, dParen - 1); continue; }
      if (v === '[') { dBrack++; continue; }
      if (v === ']') { dBrack = Math.max(0, dBrack - 1); continue; }
      if (dBrack > 0) continue;
      if (v === '*') continue;
      if (isQualTok(v)) continue;
      if (TYPE_SPEC_KEYWORDS.has(v)) { sawTypeBase = true; continue; }
      if (v === 'struct' || v === 'union' || v === 'enum') {
        if (i + 1 < castToks.length && castToks[i + 1].type === 'ident') {
          sawTypeBase = true;
          i++;
          continue;
        }
        return false;
      }
      if (tk.type === 'ident' && typedefs.has(v)) { sawTypeBase = true; continue; }
      return false;
    }
    return sawTypeBase && dParen === 0 && dBrack === 0;
  };

  const REL_LOGIC_OPS = new Set(['<', '<=', '>', '>=', '==', '!=', '&&', '||']);
  const BINARY_ARITH_OPS = new Set(['+', '-', '*', '/', '%', '<<', '>>', '&', '^', '|']);

  // C11 6.3.1.8 usual arithmetic conversions on canonical type names.
  const usualArithmeticType = (lt, rt) => {
    if (lt === 'long double' || rt === 'long double') return 'long double';
    if (lt === 'double' || rt === 'double') return 'double';
    if (lt === 'float' || rt === 'float') return 'float';
    const promoteInt = (t) => (
      t === 'char' || t === 'signed char' || t === 'unsigned char'
      || t === 'short' || t === 'signed short' || t === 'unsigned short'
      || t === '_Bool'
    ) ? 'int' : t;
    const pl = promoteInt(lt);
    const pr = promoteInt(rt);
    if (pl === pr) return pl;
    const intInfo = (t) => {
      if (t === 'int' || t === 'signed int') return { rank: 1, unsigned: false, size: abi.intSize ?? 4 };
      if (t === 'unsigned int') return { rank: 1, unsigned: true, size: abi.intSize ?? 4 };
      if (t === 'long' || t === 'signed long') return { rank: 2, unsigned: false, size: abi.longSize ?? abi.ptrSize ?? 8 };
      if (t === 'unsigned long') return { rank: 2, unsigned: true, size: abi.longSize ?? abi.ptrSize ?? 8 };
      if (t === 'long long' || t === 'signed long long') return { rank: 3, unsigned: false, size: 8 };
      if (t === 'unsigned long long') return { rank: 3, unsigned: true, size: 8 };
      return null;
    };
    const il = intInfo(pl);
    const ir = intInfo(pr);
    if (il && ir) {
      if (il.unsigned === ir.unsigned) return il.rank >= ir.rank ? pl : pr;
      const u = il.unsigned ? { info: il, name: pl } : { info: ir, name: pr };
      const s = il.unsigned ? { info: ir, name: pr } : { info: il, name: pl };
      if (u.info.rank >= s.info.rank) return u.name;
      if (s.info.size > u.info.size) return s.name;
      return s.name.startsWith('unsigned ') ? s.name : `unsigned ${s.name.replace(/^signed\s+/, '')}`;
    }
    return null;
  };

  const inferControllingExprType = (exprToks, depth = 0) => {
    if (depth > maxDepth) return null;
    let toks = exprToks.slice();
    while (toks.length >= 2 && toks[0].value === '(' && toks[toks.length - 1].value === ')') {
      let d = 0;
      let wraps = true;
      for (let k = 0; k < toks.length - 1; k++) {
        if (toks[k].value === '(') d++;
        else if (toks[k].value === ')') d--;
        if (d === 0) { wraps = false; break; }
      }
      if (!wraps) break;
      toks = toks.slice(1, -1);
    }
    if (toks.length === 0) return null;
    // Nested controlling _Generic(...)
    if (toks[0].value === '_Generic' && toks[1]?.value === '(') {
      let d = 0;
      let closeIdx = -1;
      for (let k = 1; k < toks.length; k++) {
        if (toks[k].value === '(') d++;
        else if (toks[k].value === ')') { d--; if (d === 0) { closeIdx = k; break; } }
      }
      if (closeIdx === toks.length - 1) {
        const selected = evalGenericTokens(toks.slice(2, closeIdx), toks[0].line || 0, depth + 1);
        if (selected) return inferControllingExprType(selected, depth + 1);
        return null;
      }
    }
    // REG-C11-GENERIC-TERNARY: `?:` binds looser than every comparison, so
    // `1 < 2 ? 1.0 : 2.0` is double, not the int of its condition (6.5.15).
    {
      let d = 0;
      let question = -1;
      let nested = 0;
      for (let k = 0; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '(' || v === '[') d++;
        else if (v === ')' || v === ']') d = Math.max(0, d - 1);
        else if (d > 0) continue;
        else if (v === ',') return null;
        else if (v === '?') { if (question < 0) question = k; else nested++; }
        else if (v === ':' && question >= 0) {
          if (nested > 0) { nested--; continue; }
          const lt = inferControllingExprType(toks.slice(question + 1, k), depth + 1);
          const rt = inferControllingExprType(toks.slice(k + 1), depth + 1);
          if (!lt || !rt || lt.startsWith('enum ') || rt.startsWith('enum ')) return null;
          return usualArithmeticType(lt, rt);
        }
      }
      if (question >= 0) return null;
    }
    // Check top-level relational / equality / logical operators: C11 result type is always `int`.
    {
      let d = 0;
      for (let k = 0; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '(' || v === '[') d++;
        else if (v === ')' || v === ']') d = Math.max(0, d - 1);
        else if (d === 0 && REL_LOGIC_OPS.has(v)) {
          return 'int';
        }
      }
    }
    // Cast: (type-name) unary-expr — ONLY when the inside is a valid type-name
    // AND there is no trailing top-level binary operator (which would alter the result type).
    if (toks[0].value === '(') {
      let d = 0;
      let closeIdx = -1;
      for (let k = 0; k < toks.length; k++) {
        if (toks[k].value === '(') d++;
        else if (toks[k].value === ')') { d--; if (d === 0) { closeIdx = k; break; } }
      }
      if (closeIdx > 1 && closeIdx < toks.length - 1) {
        const castToks = toks.slice(1, closeIdx);
        const restToks = toks.slice(closeIdx + 1);
        let hasTopLevelBinary = false;
        let rd = 0;
        for (let k = 0; k < restToks.length; k++) {
          const v = restToks[k].value;
          if (v === '(' || v === '[') rd++;
          else if (v === ')' || v === ']') rd = Math.max(0, rd - 1);
          else if (rd === 0 && (BINARY_ARITH_OPS.has(v) || v === '?' || v === ',')) {
            // Allow leading unary +/-/*/& right after the cast paren.
            if (k === 0 && (v === '+' || v === '-' || v === '*' || v === '&')) continue;
            hasTopLevelBinary = true;
            break;
          }
        }
        if (!hasTopLevelBinary && isCastTypeNameTokens(castToks)) {
          const maybeType = canonicalizeTypeNameForMatch(castToks, { stripTopLevel: true });
          if (maybeType) return maybeType;
        }
      }
    }
    // Simple top-level binary arithmetic expression: infer left/right usual arithmetic type.
    {
      let d = 0;
      let splitIdx = -1;
      for (let k = 0; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '(' || v === '[') d++;
        else if (v === ')' || v === ']') d = Math.max(0, d - 1);
        // After an operator, `+ - *` are unary: 1.0 + -1 splits at the `+`.
        else if (d === 0 && k > 0 && (v === '+' || v === '-' || v === '*' || v === '/' || v === '%')
          && !BINARY_ARITH_OPS.has(toks[k - 1].value) && toks[k - 1].value !== '!' && toks[k - 1].value !== '~') {
          splitIdx = k;
        }
      }
      if (splitIdx > 0 && splitIdx < toks.length - 1) {
        const lt = inferControllingExprType(toks.slice(0, splitIdx), depth + 1);
        const rt = inferControllingExprType(toks.slice(splitIdx + 1), depth + 1);
        if (lt && rt) {
          return usualArithmeticType(lt, rt);
        }
        return null;
      }
    }
    // Leading unary +/-/~/! operators (C11 §6.5.3.3).
    if (toks.length >= 2) {
      const uv = toks[0].value;
      if (uv === '!') {
        const inner = inferControllingExprType(toks.slice(1), depth + 1);
        return inner ? 'int' : null;
      }
      if (uv === '+' || uv === '-' || uv === '~') {
        const inner = inferControllingExprType(toks.slice(1), depth + 1);
        if (!inner) return null;
        if (inner === 'char' || inner === 'signed char' || inner === 'unsigned char'
          || inner === 'short' || inner === 'signed short' || inner === 'unsigned short'
          || inner === '_Bool') {
          return 'int';
        }
        return inner;
      }
    }
    if (toks.length === 1) {
      const tok = toks[0];
      // C11 §6.4.4.4p10: integer character constant has type int.
      // Check before tok.type === 'str' because tokenizeC11 tags '...' as type 'str'.
      if (tok.type === 'char' || (typeof tok.value === 'string' && /^'(?:\\.|[^'\\])+'$/.test(tok.value))) {
        return 'int';
      }
      if (tok.type === 'str') return 'char *';
      if (tok.type === 'num') {
        const v = String(tok.value);
        if (/^[+-]?[0-9]*\.[0-9]+([eE][+-]?[0-9]+)?[fF]$/.test(v)
          || /^[+-]?[0-9]+[eE][+-]?[0-9]+[fF]$/.test(v)
          || /^0[xX]([0-9a-fA-F_]*\.[0-9a-fA-F_]+|[0-9a-fA-F_]+\.?)[pP][+-]?[0-9_]+[fF]$/.test(v)) return 'float';
        if (/^[+-]?[0-9]*\.[0-9]+([eE][+-]?[0-9]+)?[lL]$/.test(v)
          || /^[+-]?[0-9]+[eE][+-]?[0-9]+[lL]$/.test(v)
          || /^0[xX]([0-9a-fA-F_]*\.[0-9a-fA-F_]+|[0-9a-fA-F_]+\.?)[pP][+-]?[0-9_]+[lL]$/.test(v)) return 'long double';
        if (/[.eEpP]/.test(v) && !/^0[xX][0-9a-fA-F_]+[uUlL]*$/.test(v)) return 'double';
        return inferIntLiteralType(v);
      }
    }
    if (toks[0].value === '_Alignof' || toks[0].value === 'alignof' || toks[0].value === '__alignof__' || toks[0].value === '__alignof' || toks[0].value === 'sizeof') {
      return resolveSizeTTypeName();
    }
    return null;
  };

  const splitTopLevelCommas = (tokList) => {
    const parts = [];
    let cur = [];
    let dParen = 0;
    let dBrack = 0;
    let dBrace = 0;
    for (const tok of tokList) {
      if (tok.value === '(') dParen++;
      else if (tok.value === ')') dParen = Math.max(0, dParen - 1);
      else if (tok.value === '[') dBrack++;
      else if (tok.value === ']') dBrack = Math.max(0, dBrack - 1);
      else if (tok.value === '{') dBrace++;
      else if (tok.value === '}') dBrace = Math.max(0, dBrace - 1);
      if (tok.value === ',' && dParen === 0 && dBrack === 0 && dBrace === 0) {
        parts.push(cur);
        cur = [];
      } else {
        cur.push(tok);
      }
    }
    if (cur.length > 0 || parts.length > 0) parts.push(cur);
    return parts;
  };

  const computeAlignOfTypeObj = (typeObj, visiting = new Set()) => {
    if (!typeObj) return null;
    if (typeObj.ptrDepth > 0 || typeObj.isFuncPtr) {
      return Math.max(abi.ptrAlign ?? abi.ptrSize ?? 8, typeObj.explicitAlign || 0);
    }
    if (typeObj.kind === 'primitive') {
      const p = resolvePrimitiveForAbi(typeObj.name);
      return p ? Math.max(p.align, typeObj.explicitAlign || 0) : null;
    }
    if (typeObj.kind === 'named') {
      if (isTypedefAmbiguousAt(typeObj.name)) return null;
      if (!typedefs.has(typeObj.name)) {
        const p = resolvePrimitiveForAbi(typeObj.name);
        return p ? Math.max(p.align, typeObj.explicitAlign || 0) : null;
      }
      const td = typedefs.get(typeObj.name);
      if (visiting.has(td)) return null;
      visiting.add(td);
      try {
        const a = computeAlignOfTypeObj(td, visiting);
        return a === null ? null : Math.max(a, typeObj.explicitAlign || 0);
      } finally {
        visiting.delete(td);
      }
    }
    if (typeObj.kind === 'struct' && structs.has(typeObj.name)) {
      if (isCompositeAmbiguousAt('struct', typeObj.name)) return null;
      const a = computeAlignOfComposite(structs.get(typeObj.name), visiting);
      return a === null ? null : Math.max(a, typeObj.explicitAlign || 0);
    }
    if (typeObj.kind === 'union' && unions.has(typeObj.name)) {
      if (isCompositeAmbiguousAt('union', typeObj.name)) return null;
      const a = computeAlignOfComposite(unions.get(typeObj.name), visiting);
      return a === null ? null : Math.max(a, typeObj.explicitAlign || 0);
    }
    if (typeObj.kind === 'enum' && enums.has(typeObj.name)) {
      if (isEnumAmbiguousAt(typeObj.name)) return null;
      const eDef = enums.get(typeObj.name);
      // Prefer the resolved underlying-type snapshot over the initial default align=4.
      if (eDef.underlyingType) {
        const snap = enumUnderlyingSnapshots.get(eDef);
        if (snap) {
          if (snap.status === 'known') {
            return Math.max(snap.align || snap.size || 4, typeObj.explicitAlign || 0);
          }
          if (snap.status === 'ambiguous') return null;
        }
        const uAlign = computeAlignOfTypeObj(eDef.underlyingType, visiting);
        if (uAlign !== null) return Math.max(uAlign, typeObj.explicitAlign || 0);
        return null;
      }
      if (eDef.align && eDef.align > 0) return Math.max(eDef.align, typeObj.explicitAlign || 0);
      return Math.max(4, typeObj.explicitAlign || 0);
    }
    return null;
  };

  const computeAlignOfComposite = (def, visiting = new Set()) => {
    if (!def || def.layoutUnknown || def.layoutState !== 'defined') return null;
    if (visiting.has(def) || visiting.size > maxDepth) return null;
    // #10197: _Alignof must observe the same active bitfield unit and
    // barrier as sizeof and the exported layout (tests/c11-spec-constructs.test.mjs).
    if (def.fields.some(f => f.bitWidth != null)) return provisionalCompositeMetric(def, visiting, 'align');
    visiting.add(def);
    try {
      const packLimit = def.pack > 0 ? def.pack : Infinity;
      let maxAlign = def.explicitAlign || 1;
      for (const f of def.fields) {
        const rawAlign = computeAlignOfTypeObj(f.type, visiting);
        if (rawAlign === null) return null;
        const baseEffAlign = f.isPacked ? 1 : Math.max(1, Math.min(rawAlign, packLimit));
        const effAlign = Math.max(baseEffAlign, f.explicitAlign || f.type?.explicitAlign || 0);
        if (effAlign > maxAlign) maxAlign = effAlign;
      }
      return maxAlign;
    } finally {
      visiting.delete(def);
    }
  };

  const resolvedLayoutCache = new Map();
  const enumTagUncertain = ref => uncertainEnumTags.has(ref.name) && (ref.kind==='enum' || (ref.kind==='named' && !typedefs.has(ref.name) && !structs.has(ref.name) && !unions.has(ref.name)));

  // REG-C11-SIZEOF-DURING-PARSE: enum sizes and reference bindings are only
  // final after parsing. A sizeof evaluated earlier must read the declared
  // enum type and must not publish its layout: caching it gave
  // `enum E : unsigned char` a 4-byte slot in the exported struct.
  // Regression: tests/c11-spec-constructs.test.mjs.
  let provisionalLayouts = null;
  const provisionalCompositeMetric = (def, visiting, metric) => {
    if (visiting.has(def)) return null;
    if (provisionalLayouts) {
      computeCompositeLayout(def, visiting);
      return def.layoutUnknown || !provisionalLayouts.has(def) ? null : def[metric];
    }
    const diagnosticCount = diagnostics.length;
    provisionalLayouts = new Map();
    try {
      computeCompositeLayout(def, visiting);
      return def.layoutUnknown || !resolvedLayoutCache.has(def) ? null : def[metric];
    } finally {
      for (const [touched, before] of provisionalLayouts) {
        resolvedLayoutCache.delete(touched);
        for (const key of ['size', 'align', 'members', 'layoutUnknown', 'layoutState']) {
          if (Object.hasOwn(before, key)) touched[key] = before[key];
          else delete touched[key];
        }
      }
      provisionalLayouts = null;
      diagnostics.length = diagnosticCount;
    }
  };

  const computeSizeOfTypeObj = (typeObj, visiting = new Set()) => {
    if (!typeObj) return null;
    if (typeObj.ptrDepth > 0 || typeObj.isFuncPtr) {
      return abi.ptrSize ?? 8;
    }
    if (typeObj.kind === 'primitive') {
      const p = resolvePrimitiveForAbi(typeObj.name);
      return p ? p.size : null;
    }
    if (typeObj.kind === 'named') {
      if (isTypedefAmbiguousAt(typeObj.name)) return null;
      if (!typedefs.has(typeObj.name)) return resolvePrimitiveForAbi(typeObj.name)?.size ?? null;
      const td = typedefs.get(typeObj.name);
      if (visiting.has(td)) return null;
      // `typedef char B[]` is incomplete: it has no size to publish.
      if (td.arrayLen === 0) return null;
      visiting.add(td);
      try {
        const s = computeSizeOfTypeObj(td, visiting);
        const total = s === null ? null : s * (td.arrayLen ?? 1);
        return Number.isSafeInteger(total) ? total : null;
      } finally {
        visiting.delete(td);
      }
    }
    if (typeObj.kind === 'struct' && structs.has(typeObj.name)) {
      if (isCompositeAmbiguousAt('struct', typeObj.name)) return null;
      const def = structs.get(typeObj.name);
      if (!def || def.layoutUnknown || def.layoutState !== 'defined') return null;
      return provisionalCompositeMetric(def, visiting, 'size');
    }
    if (typeObj.kind === 'union' && unions.has(typeObj.name)) {
      if (isCompositeAmbiguousAt('union', typeObj.name)) return null;
      const def = unions.get(typeObj.name);
      if (!def || def.layoutUnknown || def.layoutState !== 'defined') return null;
      return provisionalCompositeMetric(def, visiting, 'size');
    }
    if (typeObj.kind === 'enum' && enums.has(typeObj.name)) {
      if (isEnumAmbiguousAt(typeObj.name)) return null;
      const eDef = enums.get(typeObj.name);
      if (eDef.underlyingType) {
        const snap = enumUnderlyingSnapshots.get(eDef);
        if (snap) {
          if (snap.status === 'known') return snap.size || 4;
          if (snap.status === 'ambiguous') return null;
        }
        return computeSizeOfTypeObj(eDef.underlyingType, visiting);
      }
      return eDef.size || 4;
    }
    return null;
  };

  // REG-C11-SIZEOF-UNSAFE: sizeof(int[1<<30][1<<30]) is 2^62, which a double
  // cannot carry exactly. An unknown size is better than a rounded one.
  const evalSizeofTokens = (argToks) => {
    const size = sizeofTokens(argToks);
    return Number.isSafeInteger(size) ? size : null;
  };

  const sizeofTokens = (argToks) => {
    let toks = unwrapAtomicParens(argToks);
    // Unwrap enclosing parens on expressions like sizeof((int)).
    while (toks.length >= 2 && toks[0].value === '(' && toks[toks.length - 1].value === ')') {
      let d = 0;
      let wraps = true;
      for (let k = 0; k < toks.length - 1; k++) {
        if (toks[k].value === '(') d++;
        else if (toks[k].value === ')') d--;
        if (d === 0) { wraps = false; break; }
      }
      if (!wraps) break;
      toks = toks.slice(1, -1);
    }
    let arrMult = 1;
    let brackets = 0;
    while (toks.length >= 2 && toks[toks.length - 1].value === ']') {
      let d = 0;
      let openIdx = -1;
      for (let k = toks.length - 1; k >= 0; k--) {
        if (toks[k].value === ']') d++;
        else if (toks[k].value === '[') { d--; if (d === 0) { openIdx = k; break; } }
      }
      if (openIdx === -1) break;
      const dimToks = toks.slice(openIdx + 1, toks.length - 1);
      if (dimToks.length === 0) return null;
      const dimRes = evaluateAt(dimToks.map((t) => t.value).join(' '), dimToks);
      if (dimRes.unknownMacro || dimRes.value === null) return null;
      const dimNum = Number(dimRes.value);
      if (!Number.isSafeInteger(dimNum) || dimNum < 0) return null;
      arrMult *= dimNum;
      brackets++;
      toks = toks.slice(0, openIdx);
    }
    const stripped = stripConstExprQuals(toks);
    if (stripped.length === 0) return null;
    if (stripped.length === 1 && (stripped[0].type === 'char' || /^'(?:\\.|[^'\\])+'$/.test(String(stripped[0].value)))) {
      return brackets === 0 ? 4 : null;
    }
    if (stripped.length === 1 && stripped[0].type === 'str' && /^"(?:\\.|[^"\\])*"$/.test(String(stripped[0].value))) {
      // REG-C11-SIZEOF-SUBSCRIPT: after a value, `[n]` selects one element
      // (`sizeof("abc"[0])` is 1); only after a type is it a dimension.
      if (brackets > 0) return brackets === 1 ? 1 : null;
      const inner = String(stripped[0].value).slice(1, -1);
      let bytes = 0;
      for (let i = 0; i < inner.length; i++) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          const next = inner[i + 1];
          if (next === 'x') {
            i += 1;
            while (i + 1 < inner.length && /[0-9a-fA-F]/.test(inner[i + 1])) i++;
          } else if (/[0-7]/.test(next)) {
            i += 1;
            let oct = 1;
            while (oct < 3 && i + 1 < inner.length && /[0-7]/.test(inner[i + 1])) { i++; oct++; }
          } else {
            i += 1;
          }
        }
        bytes++;
      }
      return bytes + 1;
    }
    if (stripped[stripped.length - 1].value === '*') {
      return (abi.ptrSize ?? 8) * arrMult;
    }
    const joined = stripped.map((tok) => tok.value).join(' ').trim();
    const prim = resolvePrimitiveForAbi(joined);
    // void is an incomplete type: no size and no alignment (C11 6.5.3.4p1).
    if (joined === 'void') return null;
    if (prim) return prim.size * arrMult;
    if (stripped.every((t) => TYPE_SPEC_KEYWORDS.has(t.value))) {
      const canon = canonicalizePrimitiveSpec(stripped.map((t) => t.value), stripped[0]?.line || 0);
      if (canon) {
        const cprim = resolvePrimitiveForAbi(canon);
        if (cprim) return cprim.size * arrMult;
      }
    }
    if (stripped.length === 1 && typedefs.has(stripped[0].value)) {
      if (isTypedefAmbiguousAt(stripped[0].value)) return null;
      // Through the name, so the typedef's own array length counts.
      const s = computeSizeOfTypeObj({ kind: 'named', name: stripped[0].value, ptrDepth: 0 });
      return s === null ? null : s * arrMult;
    }
    if (stripped.length === 2 && stripped[0].value === 'struct' && structs.has(stripped[1].value)) {
      const s = computeSizeOfTypeObj({ kind: 'struct', name: stripped[1].value, ptrDepth: 0 });
      return s === null ? null : s * arrMult;
    }
    if (stripped.length === 2 && stripped[0].value === 'union' && unions.has(stripped[1].value)) {
      const s = computeSizeOfTypeObj({ kind: 'union', name: stripped[1].value, ptrDepth: 0 });
      return s === null ? null : s * arrMult;
    }
    if (stripped.length === 2 && stripped[0].value === 'enum' && enums.has(stripped[1].value)) {
      const s = computeSizeOfTypeObj({ kind: 'enum', name: stripped[1].value, ptrDepth: 0 });
      return s === null ? null : s * arrMult;
    }
    return null;
  };

  const evalAlignofTokens = (argToks) => {
    let toks = unwrapAtomicParens(argToks);
    // Unwrap balanced outer parens on expressions like _Alignof((int)).
    while (toks.length >= 2 && toks[0].value === '(' && toks[toks.length - 1].value === ')') {
      let d = 0;
      let wraps = true;
      for (let k = 0; k < toks.length - 1; k++) {
        if (toks[k].value === '(') d++;
        else if (toks[k].value === ')') d--;
        if (d === 0) { wraps = false; break; }
      }
      if (!wraps) break;
      toks = toks.slice(1, -1);
    }
    // C11 §6.2.8: alignment of an array type equals alignment of its element type.
    while (toks.length >= 2 && toks[toks.length - 1].value === ']') {
      let d = 0;
      let openIdx = -1;
      for (let k = toks.length - 1; k >= 0; k--) {
        if (toks[k].value === ']') d++;
        else if (toks[k].value === '[') { d--; if (d === 0) { openIdx = k; break; } }
      }
      if (openIdx === -1) break;
      toks = toks.slice(0, openIdx);
    }
    const stripped = stripConstExprQuals(toks);
    if (stripped.length === 0) return null;
    if (stripped[stripped.length - 1].value === '*') {
      return abi.ptrAlign ?? abi.ptrSize ?? 8;
    }
    const joined = stripped.map((tok) => tok.value).join(' ').trim();
    const prim = resolvePrimitiveForAbi(joined);
    if (joined === 'void') return null;
    if (prim) return prim.align;
    if (stripped.every((t) => TYPE_SPEC_KEYWORDS.has(t.value))) {
      const canon = canonicalizePrimitiveSpec(stripped.map((t) => t.value), stripped[0]?.line || 0);
      if (canon) {
        const cprim = resolvePrimitiveForAbi(canon);
        if (cprim) return cprim.align;
      }
    }
    if (stripped.length === 1 && typedefs.has(stripped[0].value)) {
      if (isTypedefAmbiguousAt(stripped[0].value)) return null;
      return computeAlignOfTypeObj(typedefs.get(stripped[0].value));
    }
    if (stripped.length === 2 && stripped[0].value === 'struct' && structs.has(stripped[1].value)) {
      if (isCompositeAmbiguousAt('struct', stripped[1].value)) return null;
      return computeAlignOfComposite(structs.get(stripped[1].value));
    }
    if (stripped.length === 2 && stripped[0].value === 'union' && unions.has(stripped[1].value)) {
      if (isCompositeAmbiguousAt('union', stripped[1].value)) return null;
      return computeAlignOfComposite(unions.get(stripped[1].value));
    }
    if (stripped.length === 2 && stripped[0].value === 'enum' && enums.has(stripped[1].value)) {
      if (isEnumAmbiguousAt(stripped[1].value)) return null;
      return computeAlignOfTypeObj({ kind: 'enum', name: stripped[1].value, ptrDepth: 0 });
    }
    return null;
  };

  const evalGenericTokens = (argToks, line = 0, depth = 0) => {
    const parts = splitTopLevelCommas(argToks);
    if (parts.length < 2) return null;
    const ctrlType = inferControllingExprType(parts[0], depth);
    if (!ctrlType) return null;
    // REG-C11-GENERIC-DUPLICATE: `_Generic(0, int: 1, int: 2)` is a constraint
    // violation (C11 6.5.1.1p2) and selects nothing.
    const duplicate = (what) => {
      diagnostics.push({ line, message: `Duplicate association '${what}' in _Generic` });
      return null;
    };
    let defaultExprToks = null;
    let matchToks = null;
    const seenTypes = new Set();
    let unresolvedAssociation = false;
    for (let k = 1; k < parts.length; k++) {
      const assoc = parts[k];
      let dParen = 0;
      let colonIdx = -1;
      for (let j = 0; j < assoc.length; j++) {
        if (assoc[j].value === '(') dParen++;
        else if (assoc[j].value === ')') dParen = Math.max(0, dParen - 1);
        else if (assoc[j].value === ':' && dParen === 0) { colonIdx = j; break; }
      }
      if (colonIdx <= 0) return null;
      const lhsToks = assoc.slice(0, colonIdx);
      const rhsToks = assoc.slice(colonIdx + 1);
      if (lhsToks.length === 1 && lhsToks[0].value === 'default') {
        if (defaultExprToks) return duplicate('default');
        defaultExprToks = rhsToks;
        continue;
      }
      // C11 §6.5.1.1p2: do NOT strip qualifiers or _Atomic from association types.
      const assocType = canonicalizeTypeNameForMatch(lhsToks, { stripTopLevel: false });
      if (assocType === null) {
        unresolvedAssociation = true;
        continue;
      }
      if (seenTypes.has(assocType)) return duplicate(assocType);
      seenTypes.add(assocType);
      if (assocType === ctrlType) matchToks = rhsToks;
    }
    if (matchToks) return matchToks;
    // REG-C11-GENERIC-UNRESOLVED: a type with conditional definitions might be
    // the match, so neither `default` nor "no match" is known.
    if (unresolvedAssociation) return null;
    if (defaultExprToks) return defaultExprToks;
    diagnostics.push({
      line,
      message: `No matching association in _Generic for controlling type '${ctrlType}' and no default branch`,
    });
    return null;
  };

  const expandC11ConstExprTokens = (exprTokens, depth = 0, opts = {}) => {
    if (depth > maxDepth) return null;
    const allowSizeof = Boolean(opts.allowSizeof);
    const out = [];
    for (let i = 0; i < exprTokens.length; i++) {
      const tok = exprTokens[i];
      if ((tok.value === '_Alignof' || tok.value === 'alignof' || tok.value === '__alignof__' || tok.value === '__alignof') && exprTokens[i + 1]?.value === '(') {
        let j = i + 2;
        let d = 1;
        while (j < exprTokens.length && d > 0) {
          if (exprTokens[j].value === '(') d++;
          else if (exprTokens[j].value === ')') d--;
          j++;
        }
        if (d !== 0) return null;
        const inner = exprTokens.slice(i + 2, j - 1);
        const alignVal = evalAlignofTokens(inner);
        if (alignVal === null) return null;
        out.push({ type: 'num', value: String(alignVal), line: tok.line });
        i = j - 1;
        continue;
      }
      if (allowSizeof && tok.value === 'sizeof' && exprTokens[i + 1]?.value === '(') {
        let j = i + 2;
        let d = 1;
        while (j < exprTokens.length && d > 0) {
          if (exprTokens[j].value === '(') d++;
          else if (exprTokens[j].value === ')') d--;
          j++;
        }
        if (d !== 0) return null;
        const inner = exprTokens.slice(i + 2, j - 1);
        const sizeVal = evalSizeofTokens(inner);
        if (sizeVal === null) return null;
        out.push({ type: 'num', value: String(sizeVal), line: tok.line });
        i = j - 1;
        continue;
      }
      if (tok.value === '_Generic' && exprTokens[i + 1]?.value === '(') {
        let j = i + 2;
        let d = 1;
        while (j < exprTokens.length && d > 0) {
          if (exprTokens[j].value === '(') d++;
          else if (exprTokens[j].value === ')') d--;
          j++;
        }
        if (d !== 0) return null;
        const inner = exprTokens.slice(i + 2, j - 1);
        const selected = evalGenericTokens(inner, tok.line || 0, depth + 1);
        if (!selected) return null;
        const expanded = expandC11ConstExprTokens(selected, depth + 1, opts);
        if (!expanded) return null;
        out.push({ type: 'punct', value: '(', line: tok.line });
        out.push(...expanded);
        out.push({ type: 'punct', value: ')', line: tok.line });
        i = j - 1;
        continue;
      }
      out.push(tok);
    }
    return out;
  };

  let lastExprTokens = [];
  const evaluateAt = (expr, exprTokens = lastExprTokens, opts = {}) => {
    const allowSizeof = Boolean(opts.allowSizeof);
    const hasC11Expr = exprTokens.some((t) =>
      t.value === '_Alignof' || t.value === 'alignof' || t.value === '__alignof__'
      || t.value === '__alignof' || (allowSizeof && t.value === 'sizeof') || t.value === '_Generic');
    let activeTokens = exprTokens;
    let activeExpr = expr;
    if (hasC11Expr) {
      const expanded = expandC11ConstExprTokens(exprTokens, 0, opts);
      if (!expanded) return { value: null, unknownMacro: true };
      activeTokens = expanded;
      activeExpr = expanded.map((t) => t.value).join(' ');
    }
    const seen = new Map();
    for (let i = 0; i < activeTokens.length; i++) {
      const token = activeTokens[i];
      if (token.type !== 'ident') continue;
      const facts = macroByLine.get(token.line);
      const useCtx = uncertainConditionByLine.get(token.line) ?? '';
      const useUnit = scopeIdForLine(token.line);
      let value = facts?.has(token.value) ? facts.get(token.value) : getEnumValueAt(token.value, useCtx, useUnit);
      if (value === NO_BARE_MACRO_EXPANSION) {
        // A function-like invocation is not modeled; only the bare identifier
        // can refer to an enum, and only if that enum is known here.
        value = activeTokens[i + 1]?.value === '(' ? null : (getEnumValueAt(token.value, useCtx, useUnit) ?? null);
      }
      if (value === null || (seen.has(token.value) && seen.get(token.value) !== value)) return {value:null, unknownMacro:true};
      seen.set(token.value, value);
    }
    const env = {has: name => seen.get(name) !== undefined, get: name => seen.get(name)};
    return {value:evalIntExpr(activeExpr, env, maxDepth), unknownMacro:false};
  };
  const packStack = [{ pack: 0, label: null }];
  let anonCounter = 0;
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || null;
  const consume = () => tokens[pos++];
  const match = (val) => {
    if (peek()?.value === val) { pos++; return true; }
    return false;
  };
  const currentPack = () => packStack[packStack.length - 1]?.pack || 0;
  // The preprocessor merges branch-local packing. Synthetic tokens alone
  // cannot reconstruct that state, including a deliberately unresolved null.
  const packForLine = line => packByLine.has(line) ? packByLine.get(line) : currentPack();

  function skipBalanced(openCh, closeCh) {
    if (peek()?.value !== openCh) return;
    consume();
    let depth = 1;
    while (pos < tokens.length && depth > 0) {
      const v = consume().value;
      if (v === openCh) depth++;
      else if (v === closeCh) depth--;
    }
  }

  function parseStaticAssert() {
    const startTok = consume(); // _Static_assert / static_assert
    if (!match('(')) {
      panicRecover();
      return;
    }
    const exprStart = pos;
    let dParen = 0;
    let dBrack = 0;
    let dBrace = 0;
    while (pos < tokens.length) {
      const v = peek()?.value;
      if (dParen === 0 && dBrack === 0 && dBrace === 0 && (v === ',' || v === ')')) break;
      consume();
      if (v === '(') dParen++;
      else if (v === ')') dParen = Math.max(0, dParen - 1);
      else if (v === '[') dBrack++;
      else if (v === ']') dBrack = Math.max(0, dBrack - 1);
      else if (v === '{') dBrace++;
      else if (v === '}') dBrace = Math.max(0, dBrace - 1);
    }
    const exprToks = tokens.slice(exprStart, pos);
    let msg = '';
    if (match(',')) {
      while (pos < tokens.length && peek()?.value !== ')') {
        const mt = consume();
        if (mt.type === 'str') {
          const s = String(mt.value);
          msg += s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"' ? s.slice(1, -1) : s;
        }
      }
    }
    match(')');
    match(';');
    if (exprToks.length > 0) {
      const exprStr = exprToks.map((t) => t.value).join(' ');
      const { value: val, unknownMacro } = evaluateAt(exprStr, exprToks, { allowSizeof: true });
      if (unknownMacro || val === null) {
        diagnostics.push({
          line: startTok.line || 0,
          message: msg
            ? `static assertion could not be evaluated: ${msg}`
            : `static assertion could not be evaluated: ${exprStr}`,
        });
      } else if (BigInt(val) === 0n) {
        diagnostics.push({
          line: startTok.line || 0,
          message: msg ? `static assertion failed: ${msg}` : 'static assertion failed',
        });
      }
    }
  }

  const resolvePrimitiveForAbi = (primName) => {
    const ptrSize = abi.ptrSize ?? 8;
    const ptrAlign = abi.ptrAlign ?? ptrSize;
    const longSize = abi.longSize ?? ptrSize;
    const longAlign = abi.longAlign ?? longSize;
    if (primName === 'long double _Complex') {
      const ldSize = abi.longDoubleSize ?? 16;
      const ldAlign = abi.longDoubleAlign ?? ldSize;
      return { size: ldSize * 2, align: ldAlign };
    }
    if (primName === 'long double') {
      const ldSize = abi.longDoubleSize ?? 16;
      const ldAlign = abi.longDoubleAlign ?? ldSize;
      return { size: ldSize, align: ldAlign };
    }
    if (
      primName === 'long' || primName === 'long int' || primName === 'signed long'
      || primName === 'signed long int'
      || primName === 'unsigned long' || primName === 'unsigned long int'
    ) {
      return { size: longSize, align: longAlign };
    }
    if (
      primName === 'size_t' || primName === 'ssize_t' || primName === 'ptrdiff_t'
      || primName === 'intptr_t' || primName === 'uintptr_t'
      || primName === 'id' || primName === 'SEL' || primName === 'Class'
      || primName === 'NSInteger' || primName === 'NSUInteger' || primName === 'CGFloat'
    ) {
      return { size: ptrSize, align: ptrAlign };
    }
    const prim = BUILTIN_PRIMITIVES.get(primName);
    return prim ? { size: prim.size, align: prim.align } : null;
  };

  const evalAlignTokens = (argToks, allowZero = false) => {
    const expr = argToks.map((tok) => tok.value).join(' ').trim();
    if (!expr) return { align: 0, unknown: true };
    const { value: av, unknownMacro } = evaluateAt(expr, argToks);
    if (unknownMacro || av === null) return { align: 0, unknown: true };
    const bigVal = typeof av === 'bigint'
      ? av
      : (typeof av === 'number' && Number.isSafeInteger(av) ? BigInt(av) : null);
    // #10046: C11 _Alignas(0) leaves the natural alignment unchanged.
    if (allowZero && bigVal === 0n) return { align: 0, unknown: false };
    if (
      bigVal === null
      || bigVal <= 0n
      || (bigVal & (bigVal - 1n)) !== 0n
      || bigVal > MAX_SAFE_BIGINT
    ) {
      return { align: 0, unknown: true };
    }
    return { align: Number(bigVal), unknown: false };
  };

  const resolveAlignasTypeAlign = (argToks) => {
    const stripped = argToks.filter(
      (tok) => tok.value !== 'const' && tok.value !== '__const'
        && tok.value !== 'volatile' && tok.value !== 'restrict'
        && tok.value !== '__restrict' && tok.value !== '__restrict__',
    );
    if (stripped.length === 0) return null;
    if (stripped[stripped.length - 1].value === '*') {
      return abi.ptrAlign ?? abi.ptrSize ?? 8;
    }
    const expr = stripped.map((tok) => tok.value).join(' ').trim();
    const prim = resolvePrimitiveForAbi(expr);
    return prim ? prim.align : null;
  };

  function skipAttributes() {
    let isPacked = false;
    let alignAs = 0;
    let alignUnknown = false;
    let msAlignAs = 0;
    let msAlignUnknown = false;
    while (pos < tokens.length) {
      const t = peek();
      if (!t) break;
      if (t.value === '__attribute__' || t.value === '__declspec' || t.value === '__asm__' || t.value === '__asm' || t.value === '_Alignas' || t.value === 'alignas') {
        consume();
        if (peek()?.value === '(') {
          const attrStart = pos;
          skipBalanced('(', ')');
          const innerToks = tokens.slice(attrStart + 1, Math.max(attrStart + 1, pos - 1));
          if (t.value === '__attribute__') {
            const listToks = (
              innerToks.length >= 2
              && innerToks[0].value === '('
              && innerToks[innerToks.length - 1].value === ')'
            ) ? innerToks.slice(1, -1) : innerToks;
            let i = 0;
            while (i < listToks.length) {
              const tok = listToks[i];
              if (tok.value === ',') { i++; continue; }
              const name = tok.value;
              i++;
              let argToks = null;
              if (i < listToks.length && listToks[i].value === '(') {
                const startArg = i + 1;
                let depth = 1;
                i++;
                while (i < listToks.length && depth > 0) {
                  if (listToks[i].value === '(') depth++;
                  else if (listToks[i].value === ')') depth--;
                  i++;
                }
                argToks = listToks.slice(startArg, Math.max(startArg, i - 1));
              }
              if (name === 'packed' || name === '__packed__') {
                isPacked = true;
              } else if (name === 'aligned' || name === '__aligned__') {
                if (argToks === null) {
                  alignUnknown = true;
                } else {
                  const res = evalAlignTokens(argToks);
                  if (res.unknown) alignUnknown = true;
                  else if (res.align > alignAs) alignAs = res.align;
                }
              }
            }
          } else if (t.value === '__declspec') {
            let i = 0;
            while (i < innerToks.length) {
              const name = innerToks[i].value;
              i++;
              if ((name === 'align' || name === '__align__') && i < innerToks.length && innerToks[i].value === '(') {
                const startArg = i + 1;
                let depth = 1;
                i++;
                while (i < innerToks.length && depth > 0) {
                  if (innerToks[i].value === '(') depth++;
                  else if (innerToks[i].value === ')') depth--;
                  i++;
                }
                const argToks = innerToks.slice(startArg, Math.max(startArg, i - 1));
                const res = evalAlignTokens(argToks);
                if (res.unknown) { alignUnknown = true; msAlignUnknown = true; }
                else {
                  if (res.align > alignAs) alignAs = res.align;
                  if (res.align > msAlignAs) msAlignAs = res.align;
                }
              }
            }
          } else if (t.value === '_Alignas' || t.value === 'alignas') {
            const typeAlign = resolveAlignasTypeAlign(innerToks);
            if (typeAlign !== null) {
              if (typeAlign > alignAs) alignAs = typeAlign;
            } else {
              const res = evalAlignTokens(innerToks, true);
              if (res.unknown) alignUnknown = true;
              else if (res.align > alignAs) alignAs = res.align;
            }
          }
        }
        continue;
      }
      if (t.value === 'extern' && peek(1)?.type === 'str') {
        break;
      }
      if (t.value === '_Atomic' && peek(1)?.value === '(') {
        break;
      }
      if (SKIP_QUALIFIERS.has(t.value)) {
        consume();
        if (t.value === 'API_AVAILABLE' && peek()?.value === '(') skipBalanced('(', ')');
        continue;
      }
      break;
    }
    return { isPacked, alignAs, alignUnknown, msAlignAs, msAlignUnknown };
  }

  function panicRecover() {
    let braceDepth = 0;
    while (pos < tokens.length) {
      const v = consume().value;
      if (v === '{') braceDepth++;
      else if (v === '}') {
        if (braceDepth <= 0) break;
        braceDepth--;
      } else if (v === ';' && braceDepth === 0) {
        break;
      }
    }
  }

  function collectExprUntil(stopValues) {
    const parts = [];
    const start = pos;
    let parenDepth = 0;
    while (pos < tokens.length) {
      const t = peek();
      if (parenDepth === 0 && stopValues.has(t.value)) break;
      consume();
      if (t.value === '(') parenDepth++;
      else if (t.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      parts.push(t.value);
    }
    lastExprTokens = tokens.slice(start, pos);
    return parts.join(' ');
  }

  // PR #9993 Thread 1: the single typedef-chain resolver for enum
  // underlying types, used at definition time (snapshot), for the
  // post-parse branch comparison, and as the fail-closed check in
  // resolveEnumUnderlying. Capturing the result here (aliasHistory holds
  // only bindings parsed so far) prevents a later typedef rebinding of
  // the same name from changing an already-defined enum:
  // `typedef unsigned char B; enum E : B {...};` followed by
  // `typedef unsigned short B;` must keep E at 1 byte, not 2.
  // Status is `known` (unique primitive size), `ambiguous` (no unique
  // binding in the worlds where this definition exists), or
  // `unresolved` (forward reference / cycle / non-primitive terminal;
  // callers keep the legacy fallback for those only).
  // Regression #9993-T1 (adversarial P1/P2): an exact-context entry must
  // not shadow a compatible, not-superseded entry with a different type
  // (`typedef uchar B; #ifdef X typedef ushort B; #endif enum E:B` and
  // sibling-arm definitions before an unconditional enum both previously
  // resolved definitely from one arm or the final typedefs map). An
  // earlier binding is irrelevant when later declarations jointly cover
  // its applicable worlds. Compare resolved primitive representations,
  // not alias spellings, while preserving the conditional world.
  // Executable regressions: tests/issue-9993-c11-header-attribute-enum.test.mjs.
  const resolveEnumUnderlyingType = (underlyingType, defContext, { snapshot = false, unitId = refUnitIds.get(underlyingType) ?? 0, bindingCutoff = snapshot ? typedefBindings.length : null } = {}) => {
    if (!underlyingType) return { status: 'unresolved' };
    // A typedef declaration invalidates cached definition-point resolutions.
    // Keep the final pass separate because it can see forward bindings.
    const memoKey = JSON.stringify([snapshot, unitId, bindingCutoff, defContext ?? '', fingerprint(underlyingType)]);
    if (enumUnderlyingMemo.has(memoKey)) return enumUnderlyingMemo.get(memoKey);
    const histories = new Map();
    let splits = 0;
    const ambiguous = () => ({ status: 'ambiguous' });
    const unresolved = () => ({ status: 'unresolved' });
    const signature = result => JSON.stringify([result.size, result.align, result.signed, result.tilId]);
    const getHistory = (name, origin) => {
      const key = JSON.stringify([name, origin]);
      if (histories.has(key)) return histories.get(key);
      const history = aliasHistory.get(name);
      if (!history) return null;
      let order = 0;
      // The context-keyed legacy map collapses identical contexts across
      // files. Use the complete declaration list when source scopes exist.
      const declarations = unitScopes || bindingCutoff !== null
        ? (enumTypedefBindingsByName.get(name) ?? []).filter(b => !unitScopes || defVisibleToUnit(b.unitId, origin))
          .map(b => [b.context, b])
        : [...history];
      const entries = declarations.map(([ctx, entry]) => ({
        ctxMap: parseContextMap(ctx), type: entry.type, fingerprint: fingerprint(entry.type),
        unitId: entry.unitId ?? scopeIdForLine(entry.line ?? 0),
        line: entry.line ?? 0, order: order++, sequence: entry.sequence ?? 0, uncertain: entry.uncertain === true,
      })).sort((a, b) => b.line - a.line || b.order - a.order);
      histories.set(key, entries);
      return entries;
    };
    const resolveAt = (cur, world, seen, origin) => {
      if (!cur || cur.ptrDepth > 0 || cur.isFuncPtr) return unresolved();
      if (cur.kind === 'named') {
        const key = JSON.stringify([origin, cur.name]);
        if (seen.has(key) || seen.size >= maxDepth) return unresolved();
        if (!unitScopes && intrinsicallyUncertainTypedefs.has(cur.name)) return ambiguous();
        const nextSeen = new Set(seen).add(key);
        const entries = getHistory(cur.name, origin);
        if (entries?.length) {
          // Preserve bindings visible at the enum definition. Only an alias
          // missing in that world may be completed from later declarations.
          // Put prior declarations first, but retain forward candidates for
          // worlds not covered by any prior binding. resolveBinding selects
          // the first guaranteed binding independently in each world.
          let ordered = entries;
          if (bindingCutoff !== null) {
            const prior = entries.filter(entry => entry.sequence < bindingCutoff && !contextsMutuallyExclusive(entry.ctxMap, world));
            // No forward declaration can win a world already covered by
            // definition-point bindings, even if no single arm is exhaustive.
            ordered = prior.length && contextCoversAllWorlds(prior.map(entry => entry.ctxMap), world)
              ? prior : [...prior, ...entries.filter(entry => entry.sequence >= bindingCutoff)];
          }
          return resolveBinding(ordered, world, nextSeen);
        }
        // A hidden typedef must not leak through the final global-map fallback.
        // Standard primitive names still use the target ABI below.
        if (entries && !resolvePrimitiveForAbi(cur.name)) return ambiguous();
        if (!unitScopes && typedefs.has(cur.name)) return resolveAt(typedefs.get(cur.name), world, nextSeen, origin);
      }
      if (cur.kind !== 'primitive' && cur.kind !== 'named') return unresolved();
      const primAbi = resolvePrimitiveForAbi(cur.name);
      if (!primAbi) return unresolved();
      const prim = BUILTIN_PRIMITIVES.get(cur.name);
      const signed = prim ? prim.signed : !(cur.name && cur.name.includes('unsigned'));
      let tilId = prim ? prim.tilId : TIL_PRIM.I32;
      if (primAbi.size === 1) tilId = signed ? TIL_PRIM.I8 : TIL_PRIM.U8;
      else if (primAbi.size === 2) tilId = signed ? TIL_PRIM.I16 : TIL_PRIM.U16;
      else if (primAbi.size === 4) tilId = signed ? TIL_PRIM.I32 : TIL_PRIM.U32;
      else if (primAbi.size === 8) tilId = signed ? TIL_PRIM.I64 : TIL_PRIM.U64;
      return { status: 'known', size: primAbi.size, align: primAbi.align, signed, tilId };
    };
    const resolveBinding = (entries, world, seen) => {
      const candidates = [];
      let guaranteed = false;
      // In reverse declaration order, the first guaranteed binding makes
      // all older declarations irrelevant in this world.
      for (const entry of entries) {
        if (contextsMutuallyExclusive(entry.ctxMap, world)) continue;
        candidates.push(entry);
        if (contextIsSubset(entry.ctxMap, world)) { guaranteed = true; break; }
      }
      if (!candidates.length) return ambiguous();
      // Common case: a single spelling in every covered world. This avoids
      // the quadratic pairwise supersession scan, and the memo above avoids
      // repeating a shared history for each enum definition.
      if (candidates.length === 1 && guaranteed && candidates[0].uncertain) return ambiguous();
      if (!candidates.some(entry => entry.uncertain) && candidates.every(entry => entry.fingerprint === candidates[0].fingerprint)) {
        if (!guaranteed && !contextCoversAllWorlds(candidates.map(entry => entry.ctxMap), world)) return ambiguous();
        // A successful proof in the wider world also holds in each
        // candidate's narrower active world. Reuse it once per origin.
        let common = null, wideProof = true;
        const origins = new Set();
        for (const entry of candidates) {
          if (origins.has(entry.unitId)) continue;
          origins.add(entry.unitId);
          const result = resolveAt(entry.type, world, seen, entry.unitId);
          if (result.status === 'ambiguous' || (!snapshot && result.status !== 'known')
              || (common && (common.status !== result.status
                || (result.status === 'known' && signature(common) !== signature(result))))) {
            wideProof = false;
            break;
          }
          common = result;
        }
        if (wideProof && common) return common;
        // The wider world may contain impossible alias combinations.
        // Refine to the winning binding's active world below, within
        // the same bounded split budget as distinct alias spellings.
        if (candidates.length === 1 && guaranteed) {
          return resolveAt(candidates[0].type, world, seen, candidates[0].unitId);
        }
      }
      // Distinct spellings can still denote the same primitive ABI. Split
      // only on an unresolved condition of the latest candidate and resolve
      // the winning binding and its alias chain within each resulting world.
      // A missing arm, disagreement, or exhausted proof budget fails closed.
      if (++splits > 1024) return ambiguous();
      const cond = [...candidates[0].ctxMap.keys()].find(c => !world.has(c));
      if (cond === undefined) return ambiguous();
      const meta = uncertainConditionalMeta.get(cond);
      const arms = new Set(meta?.arms ?? []);
      for (const entry of candidates) {
        if (entry.ctxMap.has(cond)) arms.add(entry.ctxMap.get(cond));
      }
      if (!meta?.complete) arms.add(null);
      let common = null;
      for (const arm of arms) {
        const nextWorld = new Map(world).set(cond, arm);
        const result = resolveBinding(candidates, nextWorld, seen);
        if (result.status === 'ambiguous' || (!snapshot && result.status !== 'known')
            || (common && (common.status !== result.status
              || (result.status === 'known' && signature(common) !== signature(result))))) return ambiguous();
        common = result;
      }
      return common ?? ambiguous();
    };
    const result = resolveAt(underlyingType, parseContextMap(defContext ?? ''), new Set(), unitId);
    if (enumUnderlyingMemo.size >= 1024) enumUnderlyingMemo.clear();
    enumUnderlyingMemo.set(memoKey, result);
    return result;
  };

  function parseEnumSpecifier(fileScope=false) {
    const enumStart=consume(); // 'enum'
    skipAttributes();
    const scoped = peek()?.value === 'class' || peek()?.value === 'struct';
    if (scoped) {
      consume();
      skipAttributes();
    }
    let name = null;
    if (peek()?.type === 'ident') {
      name = consume().value;
    }
    skipAttributes();
    let underlyingType = null;
    if (match(':')) {
      underlyingType = parseTypeSpecifier(0);
      while (pos < tokens.length && peek()?.value !== '{' && peek()?.value !== ';') consume();
    }

    if (peek()?.value === '{') {
      consume(); // '{'
      const enumName = name || `__anon_enum_${++anonCounter}`;
      const enumContext = uncertainConditionByLine.get(enumStart.line) ?? '';
      const items = [];
      const omittedItems = [];
      let nextVal = 0n;
      let nextValUnknown = false;
      let hasOmittedItem = false;
      while (pos < tokens.length && peek()?.value !== '}') {
        skipAttributes();
        if (peek()?.value === '}') break;
        const itemTok = consume();
        if (itemTok.type !== 'ident') {
          while (pos < tokens.length && peek()?.value !== ',' && peek()?.value !== '}') consume();
          match(',');
          continue;
        }
        let val = nextVal;
        let itemUnknown = nextValUnknown;
        let conditionalItem = (uncertainConditionByLine.get(itemTok.line) ?? '') !== enumContext;
        if (match('=')) {
          const expr = collectExprUntil(new Set([',', '}']));
          conditionalItem ||= lastExprTokens.some(tok => (uncertainConditionByLine.get(tok.line) ?? '') !== enumContext);
          const { value: evaluated, unknownMacro } = evaluateAt(expr);
          if (unknownMacro || evaluated === null) {
            itemUnknown = true;
          } else {
            itemUnknown = false;
            val = typeof evaluated === 'bigint' ? evaluated : BigInt(evaluated);
          }
        }
        if (itemUnknown || conditionalItem) {
          hasOmittedItem = true;
          omittedItems.push(itemTok.value);
          // PR #9993: preserve known enumerators after an unresolved value,
          // but report each omitted name rather than inventing a value.
          // Regression: tests/issue-9993-c11-header-attribute-enum.test.mjs.
          // PRRT_kwDOTzQT387CHCvw: `enum Mode { M_A = EXTERNAL_BASE, M_B, M_C, M_D = 7 }`
          // omitted M_A/M_B/M_C silently in IR; expected: M_D=7 and the known
          // width retained, omitted names explicit via diagnostics/omittedItems,
          // without marking the whole enum/function unusable (no layoutUnknown).
          diagnostics.push({ line: itemTok.line, message: `Unresolved enum constant ${enumName}.${itemTok.value}` });
          setEnumValue(itemTok.value, enumContext, scopeIdForLine(itemTok.line), null);
          nextValUnknown = true;
        } else {
          const jsVal = val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT ? Number(val) : val;
          items.push({ name: itemTok.value, value: jsVal });
          setEnumValue(itemTok.value, enumContext, scopeIdForLine(itemTok.line), jsVal);
          nextVal = val + 1n;
          nextValUnknown = false;
        }
        match(',');
      }
      match('}');
      const nonZero = items.filter((it) => BigInt(it.value) > 0n);
      const isBitmask = !hasOmittedItem && nonZero.length >= 2 && nonZero.every((it) => {
        const b = BigInt(it.value);
        return (b & (b - 1n)) === 0n;
      });
      const def = { name: enumName, items, isBitmask, underlyingType, size: 4, align: 4, signed: true, underlyingTilId: TIL_PRIM.I32 };
      // #10194 ANA-R9-001 (tests/c11-spec-constructs.test.mjs): a bare
      // enum containing 0x8000000000000000ULL needs U64 even during
      // sizeof evaluation. Preserve fixed bases and the default int range.
      if (!underlyingType && !scoped) {
        let min = 0n, max = 0n;
        for (const item of items) {
          const value = BigInt(item.value);
          if (value < min) min = value;
          if (value > max) max = value;
        }
        if (min < -0x80000000n || max > 0x7fffffffn) {
          const signed = min < 0n;
          const size = !signed && max <= 0xffffffffn ? 4 : 8;
          if (min < -0x8000000000000000n || max > (signed ? 0x7fffffffffffffffn : 0xffffffffffffffffn)) {
            diagnostics.push({ line: enumStart.line, message: `Unrepresentable enum range for ${enumName}` });
            def.layoutUnknown = true;
            def.layoutState = 'partial';
            enumUnderlyingSnapshots.set(def, { status:'ambiguous' });
          } else {
            const tilId = signed ? TIL_PRIM.I64 : size === 4 ? TIL_PRIM.U32 : TIL_PRIM.U64;
            Object.assign(def, { size, align:size, signed, underlyingTilId:tilId });
            enumUnderlyingSnapshots.set(def, { status:'known', size, align:size, signed, tilId });
          }
        }
      }
      if (omittedItems.length) def.omittedItems = omittedItems;
      const enumDefContext = uncertainConditionByLine.get(enumStart.line) ?? '';
      if (underlyingType) {
        const underlyingSnapshot = resolveEnumUnderlyingType(underlyingType, enumDefContext, { snapshot: true, unitId:scopeIdForLine(enumStart.line) });
        enumUnderlyingSnapshots.set(def, { ...underlyingSnapshot, context: enumDefContext, unitId:scopeIdForLine(enumStart.line), bindingCutoff:typedefBindings.length });
      }
      noteTag(enumName,'enum',enumDefContext,enumStart.line,fileScope);
      let eHist = enumHistory.get(enumName);
      if (!eHist) { eHist = []; enumHistory.set(enumName, eHist); }
      eHist.push({ context: enumDefContext, unitId: scopeIdForLine(enumStart.line), def, line: enumStart.line, hasOmittedItem });
      enums.set(enumName, def);
      return setRefUnit({ kind: 'enum', name: enumName, ptrDepth: 0, isConst: false }, enumStart.line);
    }
    if (name && underlyingType && !enums.has(name)) {
      const fwdDef = { name, items: [], isBitmask: false, underlyingType, size: 4, align: 4, signed: true, underlyingTilId: TIL_PRIM.I32 };
      const fwdContext = uncertainConditionByLine.get(enumStart.line) ?? '';
      const fwdSnapshot = resolveEnumUnderlyingType(underlyingType, fwdContext, { snapshot: true, unitId:scopeIdForLine(enumStart.line) });
      enumUnderlyingSnapshots.set(fwdDef, { ...fwdSnapshot, context: fwdContext, unitId:scopeIdForLine(enumStart.line), bindingCutoff:typedefBindings.length });
      enums.set(name, fwdDef);
    }
    return setRefUnit({ kind: 'enum', name: name || 'int', ptrDepth: 0, isConst: false }, enumStart.line);
  }

  function parseStructOrUnionSpecifier(tagKind, depth = 0, fileScope=false) {
    const startPos = pos;
    const startTok = consume(); // 'struct' or 'union'
    const preAttr1 = skipAttributes();
    let isPacked = Boolean(preAttr1.isPacked);
    let explicitAlign = preAttr1.alignAs || 0;
    let alignUnknown = Boolean(preAttr1.alignUnknown);
    let name = null;
    if (peek()?.type === 'ident') {
      name = consume().value;
    }
    const preAttr2 = skipAttributes();
    if (preAttr2.isPacked) isPacked = true;
    if (preAttr2.alignAs > explicitAlign) explicitAlign = preAttr2.alignAs;
    if (preAttr2.alignUnknown) alignUnknown = true;

    const targetMap = tagKind === 'union' ? unions : structs;
    if (peek()?.value === '{') {
      if (depth >= maxDepth) {
        diagnostics.push({
          line: startTok?.line || 0,
          message: `Maximum struct/union nesting depth (${maxDepth}) exceeded`,
        });
        skipBalanced('{', '}');
        return setRefUnit({ kind: tagKind, name: name || `__overflow_${tagKind}_${++anonCounter}`, ptrDepth: 0, isConst: false }, startTok.line);
      }

      consume(); // '{'
      const structName = name || `__anon_${tagKind}_${++anonCounter}`;
      const fields = [];
      let invalidMemberType = false;
      while (pos < tokens.length && peek()?.value !== '}') {
        const fieldAttr = skipAttributes();
        if (peek()?.value === '}') break;
        if (peek()?.value === ';') { consume(); continue; }
        if (peek()?.value === '_Static_assert' || peek()?.value === 'static_assert') {
          parseStaticAssert();
          continue;
        }
        if (peek()?.value === '__hex_pragma_pack__' || peek()?.value === '__hex_pragma_pack_push__' || peek()?.value === '__hex_pragma_pack_pop__') {
          handlePragmaPackToken();
          continue;
        }

        const fieldLine = peek()?.line || 0;
        const beforeSpec = diagnostics.length;
        const baseType = parseTypeSpecifier(depth + 1, false, fieldAttr);
        if (!baseType) {
          // #10194 ANA-R8-004: rejecting unsigned double must not shift
          // a following char to offset 0 (tests/c11-spec-constructs.test.mjs).
          invalidMemberType ||= diagnostics.length > beforeSpec;
          panicRecover();
          continue;
        }
        // #pragma pack normally caps member alignment. A packed tag by
        // itself only lowers the natural alignment, not an explicit request.
        const pragma = packForLine(fieldLine);
        const alignLimit = !msMemberAlignment && pragma > 0 ? pragma : Infinity;
        const fieldAlignAs = Math.max(fieldAttr.alignAs || 0, baseType.explicitAlign || 0);
        const fieldAlignUnknown = Boolean(fieldAttr.alignUnknown || baseType.alignUnknown);

        if (peek()?.value === ';') {
          consume();
          fields.push({
            name: '',
            anonymous: true,
            type: baseType,
            arrayLen: null,
            bitWidth: null,
            explicitAlign: Math.min(alignLimit, fieldAlignAs),
            alignUnknown: fieldAlignUnknown,
            line: fieldLine,
          });
          continue;
        }

        while (pos < tokens.length) {
          const decl = parseDeclarator(baseType, depth + 1);
          let bitWidth = null;
          if (match(':')) {
            // #10197: in a:4 __attribute__((packed)), the suffix belongs to
            // the field. Including it in the width makes the record partial
            // (tests/c11-spec-constructs.test.mjs).
            const expr = collectExprUntil(new Set([',', ';', '__attribute__']));
            const {value:w, unknownMacro} = evaluateAt(expr);
            // #10046: e.g. sizeof(int) is not evaluable here. An unknown
            // width cannot provide an authoritative layout.
            if (unknownMacro || w === null) decl.arrayLayoutUnknown = true;
            if (w !== null) {
              const nw = Number(w);
              if (!Number.isSafeInteger(nw) || nw < 0) {
                decl.arrayLayoutUnknown = true;
                diagnostics.push({
                  line: peek()?.line || startTok?.line || 0,
                  message: `Invalid negative bitfield width (${nw})`,
                });
                bitWidth = 0;
              } else {
                bitWidth = nw;
              }
            }
          }
          // A suffix belongs to this declarator only. Consume it before checking
          // for the comma so the next member still gets its own declarator.
          const suffix = peek()?.value;
          const postField = suffix === '__attribute__' || suffix === '__declspec'
            || suffix === '_Alignas' || suffix === 'alignas' ? skipAttributes() : null;
          fields.push({
            name: decl.name || '',
            anonymous: !decl.name,
            type: decl.type,
            arrayLen: decl.arrayLen,
            arrayLayoutUnknown: decl.arrayLayoutUnknown,
            bitWidth,
            ...(fieldAttr.isPacked || postField?.isPacked ? { isPacked: true } : {}),
            // #10197: with pack(1), aligned(8) must remain distinct from
            // aligned(1) for bitfields (tests/c11-spec-constructs.test.mjs).
            ...(bitWidth != null && pragma > 0 ? { pragmaPack: pragma } : {}),
            explicitAlign: Math.min(bitWidth == null ? alignLimit : Infinity, Math.max(fieldAlignAs, postField?.alignAs ?? 0)),
            alignUnknown: fieldAlignUnknown || !!postField?.alignUnknown,
            line: fieldLine,
          });
          if (!match(',')) break;
        }
        match(';');
      }
      const closingLine = peek()?.line || startTok.line;
      match('}');

      if (peek()?.value === '__attribute__' || peek()?.value === '__declspec' || peek()?.value === '_Alignas' || peek()?.value === 'alignas') {
        const postAttr = skipAttributes();
        if (postAttr.isPacked) isPacked = true;
        if (postAttr.alignAs > explicitAlign) explicitAlign = postAttr.alignAs;
        if (postAttr.alignUnknown) alignUnknown = true;
      }

      const packLines = [startTok.line, closingLine, ...fields.map(field => field.line)];
      const packValues = packLines.map(packForLine);
      const unresolvedPack = packValues.some(value => value === null || value !== packValues[0]);
      if (unresolvedPack) diagnostics.push({line:startTok.line, message:`Unresolved packing for ${structName}`});
      const unresolvedExtent = fields.some(field => field.arrayLayoutUnknown);
      if (unresolvedExtent) diagnostics.push({line:startTok.line, message:`Unresolved macro extent for ${structName}`});
      const unresolvedAlign = alignUnknown || fields.some(field => field.alignUnknown);
      if (unresolvedAlign) diagnostics.push({line:startTok.line, message:`Unresolved alignment for ${structName}`});
      // Retained uncertain arms are useful for discovery, but cannot be
      // concatenated into a certified member layout. An enclosing uncertain
      // arm alone does not change the layout of a complete definition.
      const entryCondition = uncertainConditionByLine.get(startTok.line) ?? '';
      let unresolvedMembers = false;
      for (let i = startPos; i < pos; i++) {
        if ((uncertainConditionByLine.get(tokens[i].line) ?? '') !== entryCondition) {
          unresolvedMembers = true;
          break;
        }
      }
      if (unresolvedMembers) diagnostics.push({line:startTok.line, message:`Unresolved conditional members for ${structName}`});
      const layoutUnknown = invalidMemberType || unresolvedPack || unresolvedExtent || unresolvedAlign || unresolvedMembers;
      const def = {
        kind: tagKind,
        name: structName,
        fields,
        pack: isPacked ? 1 : (packValues[0] ?? 0),
        explicitAlign,
        layoutState: layoutUnknown ? 'partial' : 'defined',
        layoutUnknown,
        size: 0,
        align: 1,
        members: [],
      };
      // PR #9993 PRRT_kwDOTzQT387CHCvf: composite history must retain
      // every definition, not one per conditional context. Independent
      // units routinely define the same tag unconditionally (context
      // ''), and remember() keyed by context alone overwrote the
      // earlier unit's def, so a.h's struct S/union U vanished when
      // b.h parsed. Concrete input: a.h `struct S{int x;}; struct S
      // fa(void);` + b.h identical `struct S{int x;};` — expected fa
      // (and struct S*) published with a.h's layout. Append per-unit
      // entries here; conditional-variant collapsing happens per unit
      // in Pass 2. Alias history keeps remember() (separate lane).
      {
        const historyKey=tagKind+':'+structName;
        let entries=definitionHistory.get(historyKey);
        if(!entries){entries=[];definitionHistory.set(historyKey,entries);}
        entries.push({def,line:startTok.line,context:entryCondition,unitId:scopeIdForLine(startTok.line)});
      }
      noteTag(structName,tagKind,entryCondition,startTok.line,fileScope);
      targetMap.set(structName, def);
      const ref = { kind: tagKind, name: structName, ptrDepth: 0, isConst: false };
      compositeDefinitions.add(ref);
      return setRefUnit(ref, startTok.line);
    }

    if (name && !targetMap.has(name)) {
      targetMap.set(name, {
        kind: tagKind,
        name,
        fields: [],
        pack: packForLine(startTok.line) ?? 0,
        layoutState: 'partial',
        size: 0,
        align: 1,
        members: [],
      });
    }
    return setRefUnit({ kind: tagKind, name: name || 'void', ptrDepth: 0, isConst: false }, startTok.line);
  }

  function canonicalizePrimitiveSpec(words, line = 0) {
    if (words.length === 1 && words[0] !== '_Complex' && words[0] !== '__complex__') return words[0];
    let longCount = 0;
    let shortCount = 0;
    let hasSigned = false;
    let hasUnsigned = false;
    let hasChar = false;
    let hasDouble = false;
    let hasFloat = false;
    let hasVoid = false;
    let hasBool = false;
    let hasInt128 = false;
    let hasComplex = false;
    let other = null;
    for (const w of words) {
      if (w === 'long') longCount++;
      else if (w === 'short') shortCount++;
      else if (w === 'signed') hasSigned = true;
      else if (w === 'unsigned') hasUnsigned = true;
      else if (w === 'char') hasChar = true;
      else if (w === 'double') hasDouble = true;
      else if (w === 'float') hasFloat = true;
      else if (w === 'void') hasVoid = true;
      else if (w === 'bool' || w === '_Bool') hasBool = true;
      else if (w === '__int128') hasInt128 = true;
      else if (w === '_Complex' || w === '__complex__') hasComplex = true;
      else if (w !== 'int') other = w;
    }
    // #10194 ANA-R8-004: diagnose unsigned double instead of discarding
    // its invalid sign specifier (tests/c11-spec-constructs.test.mjs).
    if ((longCount > 0 && shortCount > 0) || (hasSigned && hasUnsigned)
        || ((hasFloat || hasDouble) && (hasSigned || hasUnsigned))) {
      diagnostics.push({ line, message: `Invalid type specifier combination '${words.join(' ')}'` });
      return null;
    }
    if (hasComplex) {
      if (hasVoid || hasBool || hasChar || shortCount > 0 || hasSigned || hasUnsigned || hasInt128 || other || (!hasFloat && !hasDouble)) {
        diagnostics.push({ line, message: `Invalid _Complex type specifier combination '${words.join(' ')}'` });
        return null;
      }
      if (hasFloat) return 'float _Complex';
      return longCount > 0 ? 'long double _Complex' : 'double _Complex';
    }
    if (other) return other;
    if (hasVoid) return 'void';
    if (hasBool) return '_Bool';
    if (hasFloat) return 'float';
    if (hasDouble) return longCount > 0 ? 'long double' : 'double';
    if (hasChar) return hasUnsigned ? 'unsigned char' : hasSigned ? 'signed char' : 'char';
    if (hasInt128) return hasUnsigned ? 'unsigned __int128' : '__int128';
    if (shortCount > 0) return hasUnsigned ? 'unsigned short' : 'signed short';
    if (longCount >= 2) return hasUnsigned ? 'unsigned long long' : 'signed long long';
    if (longCount === 1) return hasUnsigned ? 'unsigned long' : 'signed long';
    if (hasUnsigned) return 'unsigned int';
    if (hasSigned) return 'signed int';
    return 'int';
  }

  function parseTypeSpecifier(depth = 0, fileScope = false, fieldAttr = null) {
    if (depth > maxDepth) {
      diagnostics.push({ line: peek()?.line || 0, message: `Max parser recursion depth (${maxDepth}) exceeded` });
      return null;
    }
    const leadAttr = skipAttributes();
    let explicitAlign = leadAttr.alignAs || 0;
    let alignUnknown = Boolean(leadAttr.alignUnknown);
    let isConst = false;
    const specWords = [];
    const startLine = peek()?.line || 0;

    while (pos < tokens.length) {
      const a = skipAttributes();
      // #10197: unsigned __attribute__((packed)) b:5 also packs b.
      // Keep this on the field declaration (tests/c11-spec-constructs.test.mjs).
      if (fieldAttr && a.isPacked) fieldAttr.isPacked = true;
      if (a.alignAs > explicitAlign) explicitAlign = a.alignAs;
      if (a.alignUnknown) alignUnknown = true;
      const t = peek();
      if (!t) break;
      if (t.value === 'const' || t.value === '__const') {
        isConst = true;
        consume();
        continue;
      }
      if (t.value === '_Atomic' && peek(1)?.value === '(') {
        const atomicLine = t.line || 0;
        consume(); // '_Atomic'
        consume(); // '('
        const inner = parseTypeSpecifier(depth + 1, fileScope);
        let ptrDepth = inner?.ptrDepth || 0;
        let innerConst = Boolean(inner?.isConst);
        let parenDepth = 1;
        let unsupportedNested = false;
        while (pos < tokens.length && parenDepth > 0) {
          const curVal = peek()?.value;
          if (curVal === '(') {
            unsupportedNested = true;
            parenDepth++;
            consume();
            continue;
          }
          if (curVal === ')') {
            parenDepth--;
            consume();
            continue;
          }
          if (parenDepth === 1 && curVal === '*') {
            ptrDepth++;
            consume();
          } else if (parenDepth === 1 && (curVal === 'const' || curVal === '__const')) {
            innerConst = true;
            consume();
          } else if (parenDepth === 1 && SKIP_QUALIFIERS.has(curVal)) {
            consume();
          } else {
            if (parenDepth === 1 && curVal === '[') unsupportedNested = true;
            consume();
          }
        }
        if (unsupportedNested) {
          diagnostics.push({
            line: atomicLine,
            message: 'Unsupported nested declarator inside _Atomic(...)',
          });
          return null;
        }
        if (!inner) return null;
        const res = {
          ...inner,
          ptrDepth,
          isConst: isConst || innerConst,
          isAtomic: true,
        };
        if (explicitAlign) res.explicitAlign = explicitAlign;
        if (alignUnknown) res.alignUnknown = true;
        return copyRefUnit(res, inner);
      }
      if (t.value === 'struct' || t.value === 'union') {
        const res = parseStructOrUnionSpecifier(t.value, depth, fileScope);
        res.isConst = res.isConst || isConst;
        if (explicitAlign) res.explicitAlign = explicitAlign;
        if (alignUnknown) res.alignUnknown = true;
        return res;
      }
      if (t.value === 'enum') {
        const res = parseEnumSpecifier(fileScope);
        res.isConst = res.isConst || isConst;
        if (explicitAlign) res.explicitAlign = explicitAlign;
        if (alignUnknown) res.alignUnknown = true;
        return res;
      }
      if (TYPE_SPEC_KEYWORDS.has(t.value)) {
        specWords.push(consume().value);
        continue;
      }
      if (specWords.length === 0 && t.type === 'ident') {
        let name = consume().value;
        while (peek()?.value === '::' && peek(1)?.type === 'ident') {
          consume();
          name += '::' + consume().value;
        }
        if (peek()?.value === '<') {
          skipBalanced('<', '>');
        }
        return setRefUnit({ kind: 'named', name, ptrDepth: 0, isConst, explicitAlign, alignUnknown }, startLine);
      }
      break;
    }

    if (specWords.length > 0) {
      const canonical = canonicalizePrimitiveSpec(specWords, startLine);
      if (!canonical) return null;
      return setRefUnit({ kind: 'primitive', name: canonical, ptrDepth: 0, isConst, explicitAlign, alignUnknown }, startLine);
    }
    return null;
  }

  function parseDeclarator(baseType, depth = 0) {
    if (depth > maxDepth) {
      diagnostics.push({ line: peek()?.line || 0, message: `Max parser recursion depth (${maxDepth}) exceeded` });
      return { name: '', type: copyRefUnit({ ...baseType }, baseType), arrayLen: null };
    }
    let ptrDepth = baseType.ptrDepth || 0;
    let isConst = Boolean(baseType.isConst);
    let isFuncPtr = false;
    let funcParams = null;

    while (pos < tokens.length) {
      skipAttributes();
      if (peek()?.value === '*') {
        consume();
        ptrDepth++;
        while (peek()?.value === 'const' || peek()?.value === 'volatile' || peek()?.value === 'restrict' || peek()?.value === '__restrict') {
          consume();
        }
        continue;
      }
      if (peek()?.value === 'const') {
        isConst = true;
        consume();
        continue;
      }
      break;
    }

    let name = '';
    let arrayLen = null;
    let isArray = false;
    let arrayLayoutUnknown = false;
    // #10194 ANA-R8-001/003 (tests/c11-spec-constructs.test.mjs):
    // a[4][] is incomplete, unlike a[][4]. A rounded dimension product
    // (e.g. [2147483647][2147483647]) cannot certify an extent either.
    function parseArrayDimensions() {
      while (match('[')) {
        isArray = true;
        if (match(']')) {
          arrayLayoutUnknown ||= arrayLen !== null;
          arrayLen = 0;
          continue;
        }
        const expr = collectExprUntil(new Set([']']));
        match(']');
        const { value, unknownMacro } = evaluateAt(expr);
        const dim = Number(value);
        const count = (arrayLen ?? 1) * dim;
        if (unknownMacro || value === null || !Number.isSafeInteger(dim) || dim < 0 || !Number.isSafeInteger(count)) {
          arrayLayoutUnknown = true;
          arrayLen = null;
        } else {
          arrayLen = count;
        }
      }
    }
    let fpPtrDepth = 0;
    let isPtrToArray = false;
    if (peek()?.value === '(' && (peek(1)?.value === '*' || peek(1)?.value === '^')) {
      consume(); // '('
      while (pos < tokens.length && (peek()?.value === '*' || peek()?.value === '^')) {
        consume();
        fpPtrDepth++;
        while (pos < tokens.length) {
          skipAttributes();
          const q = peek()?.value;
          if (q === 'const' || q === '__const') {
            isConst = true;
            consume();
          } else if (q === 'volatile' || q === 'restrict' || q === '__restrict' || q === '__restrict__') {
            consume();
          } else {
            break;
          }
        }
      }
      skipAttributes();
      if (peek()?.type === 'ident') {
        name = consume().value;
      }
      parseArrayDimensions();
      let innerParenDepth = 0;
      while (pos < tokens.length) {
        const v = peek()?.value;
        if (v === ')' && innerParenDepth === 0) break;
        if (v === '(') innerParenDepth++;
        else if (v === ')') innerParenDepth--;
        consume();
      }
      match(')');
      if (peek()?.value === '(') {
        isFuncPtr = true;
        funcParams = parseParamList(depth + 1);
      } else if (peek()?.value === '[') {
        isPtrToArray = true;
        while (peek()?.value === '[') {
          consume();
          if (peek()?.value === ']') consume();
          else { collectExprUntil(new Set([']'])); match(']'); }
        }
      } else {
        ptrDepth += fpPtrDepth;
      }
    } else if (peek()?.type === 'ident') {
      name = consume().value;
    } else if (peek()?.value === '(') {
      // #10194 ANA-R8-002: int ((a))[2] names a. Only consume balanced
      // grouping around the identifier (tests/c11-spec-constructs.test.mjs).
      let n = 1;
      while (peek(n)?.value === '(') n++;
      if (peek(n)?.type === 'ident' && !TYPE_SPEC_KEYWORDS.has(peek(n).value)) {
        let end = n + 1;
        while (end <= 2 * n && peek(end)?.value === ')') end++;
        if (end === 2 * n + 1) {
          name = peek(n).value;
          pos += end;
        }
      }
    }

    if (!isPtrToArray) parseArrayDimensions();

    const finalType = {
      ...baseType,
      // A leading star belongs to a callback's return type, but to an
      // array's element type: int *(*row)[3] and typedef int *T; T (*row)[3].
      ptrDepth: isFuncPtr ? Math.max(1, fpPtrDepth) : ptrDepth + (isPtrToArray ? fpPtrDepth : 0),
      isConst,
      isFuncPtr,
      funcParams,
    };
    copyRefUnit(finalType, baseType);
    return { name, type: finalType, isArray, arrayLen, arrayLayoutUnknown };
  }

  function parseParamList(depth = 0) {
    if (depth > maxDepth) {
      diagnostics.push({ line: peek()?.line || 0, message: `Max parser recursion depth (${maxDepth}) exceeded` });
      if (peek()?.value === '(') skipBalanced('(', ')');
      return { params: [], isVariadic: false };
    }
    match('(');
    const params = [];
    let isVariadic = false;
    if (peek()?.value === ')') {
      consume();
      return { params, isVariadic };
    }
    if (peek()?.value === 'void' && peek(1)?.value === ')') {
      consume();
      consume();
      return { params, isVariadic };
    }

    while (pos < tokens.length && peek()?.value !== ')') {
      skipAttributes();
      if (peek()?.value === '...') {
        consume();
        isVariadic = true;
        match(',');
        continue;
      }
      const pBase = parseTypeSpecifier(depth);
      if (!pBase) {
        while (pos < tokens.length && peek()?.value !== ',' && peek()?.value !== ')') consume();
        match(',');
        continue;
      }
      const decl = parseDeclarator(pBase, depth);
      // #10197: int a[n] and int a[*] decay to int * even without a
      // constant extent. Members still require a known layout
      // (tests/c11-spec-constructs.test.mjs).
      if (decl.isArray) {
        decl.type = copyRefUnit({ ...decl.type, ptrDepth: decl.type.ptrDepth + 1 }, decl.type);
      }
      params.push({ name: decl.name || `arg${params.length}`, type: decl.type });
      if (!match(',')) break;
    }
    match(')');
    return { params, isVariadic };
  }

  function handlePragmaPackToken() {
    const cmd = consume().value;
    match('(');
    let hasVal = false;
    let val = 0;
    let label = null;
    if (peek()?.type === 'num') {
      hasVal = true;
      val = parseInt(consume().value, 10);
      if (match(',') && peek()?.type === 'ident') {
        label = consume().value;
      }
    } else if (peek()?.type === 'ident') {
      label = consume().value;
    }
    match(')');
    match(';');
    if (cmd === '__hex_pragma_pack_push__') {
      if (hasVal && !isValidPackAlignment(val)) return;
      packStack.push({ pack: hasVal ? val : currentPack(), label });
    } else if (cmd === '__hex_pragma_pack_pop__') {
      if (label) {
        let idx = -1;
        for (let i = packStack.length - 1; i >= 1; i--) {
          if (packStack[i].label === label) { idx = i; break; }
        }
        if (idx >= 1) packStack.length = idx;
      } else if (packStack.length > 1) {
        packStack.pop();
      }
    } else if (cmd === '__hex_pragma_pack__') {
      if (hasVal && !isValidPackAlignment(val)) return;
      packStack[packStack.length - 1] = { pack: hasVal ? val : 0, label: packStack[packStack.length - 1]?.label || null };
    }
  }

  function parseObjcInterface() {
    consume();
    const name = peek()?.type === 'ident' ? consume().value : '';
    let superName = null;
    if (match(':')) {
      if (peek()?.type === 'ident') superName = consume().value;
    }
    if (peek()?.value === '(') skipBalanced('(', ')');
    if (peek()?.value === '<') skipBalanced('<', '>');
    if (peek()?.value === '{') skipBalanced('{', '}');

    const properties = [];
    const methods = [];
    while (pos < tokens.length && peek()?.value !== '@end') {
      const t = peek();
      if (t.value === '@property') {
        consume();
        if (peek()?.value === '(') skipBalanced('(', ')');
        const pType = parseTypeSpecifier(0);
        const decl = pType ? parseDeclarator(pType, 0) : { name: '', type: null };
        match(';');
        if (decl.name) properties.push({ name: decl.name, type: decl.type });
        continue;
      }
      if (t.value === '-' || t.value === '+') {
        const isClass = consume().value === '+';
        let retType = { kind: 'primitive', name: 'id', ptrDepth: 0, isConst: false };
        if (match('(')) {
          retType = parseTypeSpecifier(0) || retType;
          while (pos < tokens.length && peek()?.value !== ')') {
            if (peek()?.value === '*') retType.ptrDepth++;
            consume();
          }
          match(')');
        }
        let selector = '';
        const params = [];
        while (pos < tokens.length && peek()?.value !== ';') {
          if (peek()?.type === 'ident') {
            selector += consume().value;
            if (match(':')) {
              selector += ':';
              let pType = { kind: 'primitive', name: 'id', ptrDepth: 0, isConst: false };
              if (match('(')) {
                pType = parseTypeSpecifier(0) || pType;
                while (pos < tokens.length && peek()?.value !== ')') {
                  if (peek()?.value === '*') pType.ptrDepth++;
                  consume();
                }
                match(')');
              }
              const pName = peek()?.type === 'ident' ? consume().value : `arg${params.length}`;
              params.push({ name: pName, type: pType });
              continue;
            }
          } else if (match(':')) {
            selector += ':';
            let pType = { kind: 'primitive', name: 'id', ptrDepth: 0, isConst: false };
            if (match('(')) {
              pType = parseTypeSpecifier(0) || pType;
              while (pos < tokens.length && peek()?.value !== ')') {
                if (peek()?.value === '*') pType.ptrDepth++;
                consume();
              }
              match(')');
            }
            const pName = peek()?.type === 'ident' ? consume().value : `arg${params.length}`;
            params.push({ name: pName, type: pType });
            continue;
          } else {
            consume();
          }
        }
        match(';');
        if (selector) {
          methods.push({ isClass, selector, retType, params });
        }
        continue;
      }
      consume();
    }
    match('@end');
    if (name) objcClasses.push({ name, superName, properties, methods });
  }

  while (pos < tokens.length) {
    const topAttr = skipAttributes();
    const t = peek();
    if (!t) break;

    if (t.value === ';') { consume(); continue; }

    if (t.value === '_Static_assert' || t.value === 'static_assert') {
      parseStaticAssert();
      continue;
    }

    if (t.value === '__hex_pragma_pack__' || t.value === '__hex_pragma_pack_push__' || t.value === '__hex_pragma_pack_pop__') {
      handlePragmaPackToken();
      continue;
    }

    if (t.value === 'extern' && peek(1)?.type === 'str') {
      consume();
      consume();
      if (peek()?.value === '{') {
        consume();
        continue;
      }
      continue;
    }
    if (t.value === '}') {
      consume();
      continue;
    }

    if (t.value === 'namespace') {
      consume();
      if (peek()?.type === 'ident') consume();
      if (peek()?.value === '{') consume();
      continue;
    }

    if (t.value === '@interface') {
      parseObjcInterface();
      continue;
    }
    if (t.value.startsWith('@')) {
      consume();
      while (pos < tokens.length && peek()?.value !== ';' && peek()?.value !== '@end') consume();
      match(';');
      match('@end');
      continue;
    }

    if (t.value === 'typedef') {
      const typedefStart=pos;
      const typedefContext=uncertainConditionByLine.get(t.line)??'';
      consume();
      const baseType = parseTypeSpecifier(0, true);
      if (!baseType) {
        diagnostics.push({ line: t.line, message: 'Malformed typedef base type' });
        panicRecover();
        continue;
      }
      // The body of a named inline composite can be partial without
      // making the typedef's identity itself ambiguous (notably T*).
      const inlineComposite=compositeDefinitions.has(baseType);
      let baseAmbiguous=false,braceDepth=0;
      for(let i=typedefStart;i<pos;i++){
        const tok=tokens[i],outer=!inlineComposite||braceDepth===0||(braceDepth===1&&tok.value==='}');
        if(outer&&(uncertainConditionByLine.get(tok.line)??'')!==typedefContext)baseAmbiguous=true;
        if(inlineComposite&&tok.value==='{')braceDepth++;
        else if(inlineComposite&&tok.value==='}')braceDepth=Math.max(0,braceDepth-1);
      }
      while (pos < tokens.length) {
        const declStart=pos;
        const decl = parseDeclarator(baseType, 0);
        if (decl.name) {
          const next=copyRefUnit({...decl.type,arrayLen:decl.arrayLen},decl.type);
          const bindingUncertain=decl.arrayLayoutUnknown||decl.type.alignUnknown||baseAmbiguous||tokens.slice(declStart,pos).some(tok=>(uncertainConditionByLine.get(tok.line)??'')!==typedefContext);
          if(bindingUncertain){
            uncertainTypedefs.add(decl.name);
            intrinsicallyUncertainTypedefs.add(decl.name);
            diagnostics.push({line:t.line,message:`Unresolved conditional typedef ${decl.name}`});
          }
          remember(aliasHistory,decl.name,typedefContext,{type:next,line:t.line});
          const binding = {name:decl.name,unitId:scopeIdForLine(t.line),context:typedefContext,line:t.line,type:next,uncertain:bindingUncertain,sequence:typedefBindings.length};
          typedefBindings.push(binding);
          const history = enumTypedefBindingsByName.get(decl.name) ?? [];
          history.push(binding);
          enumTypedefBindingsByName.set(decl.name, history);
          enumUnderlyingMemo.clear();
          typedefs.set(decl.name,next);
        }
        if (!match(',')) break;
      }
      match(';');
      continue;
    }

    const startLine = t.line;
    const beforeSpec = diagnostics.length;
    const baseType = parseTypeSpecifier(0, true);
    if (!baseType) {
      if (diagnostics.length === beforeSpec) diagnostics.push({ line: startLine, message: `Unexpected token '${t.value}'` });
      panicRecover();
      continue;
    }
    // PR #9993: _Alignas(64) struct S obj; aligns obj, not sizeof(S).
    // Preserve standalone type attributes and MS __declspec on an inline
    // type definition; do not mutate a shared tag for an object declaration.
    // Regression: tests/issue-9993-c11-header-attribute-enum.test.mjs.
    const standaloneType = peek()?.value === ';';
    const definesComposite = compositeDefinitions.has(baseType);
    const typeAlignAs = standaloneType ? topAttr.alignAs : definesComposite ? topAttr.msAlignAs : 0;
    const typeAlignUnknown = standaloneType ? topAttr.alignUnknown : definesComposite && topAttr.msAlignUnknown;
    if ((typeAlignAs > 0 || typeAlignUnknown) && (baseType.kind === 'struct' || baseType.kind === 'union')) {
      const targetDef = (baseType.kind === 'union' ? unions : structs).get(baseType.name);
      if (targetDef) {
        if (typeAlignAs > (targetDef.explicitAlign || 0)) targetDef.explicitAlign = typeAlignAs;
        if (typeAlignUnknown) {
          targetDef.layoutUnknown = true;
          targetDef.layoutState = 'partial';
          diagnostics.push({ line: startLine, message: `Unresolved alignment for ${targetDef.name}` });
        }
      }
    }

    if (match(';')) {
      continue;
    }

    const decl = parseDeclarator(baseType, 0);
    if (peek()?.value === '(') {
      const { params, isVariadic } = parseParamList(0);
      skipAttributes();
      if (peek()?.value === '{') {
        skipBalanced('{', '}');
      } else {
        match(';');
      }
      if (decl.name) {
        functions.push({
          name: decl.name,
          retType: decl.type,
          params,
          isVariadic,
          line: startLine,
        });
      }
      continue;
    }

    if (!match(';')) {
      panicRecover();
    }
  }

  // -------------------------------------------------------------------------
  // Pass 2: Resolve typedefs & compute struct/union layouts (with bitfields)
  // -------------------------------------------------------------------------
  // PR #9993: compare finalized definitions, including attributes attached
  // by the top-level declaration parser after the closing brace was parsed.
  // PR #9993 CHCvf: conditional-variant conflict is per unit. Variants
  // in different contexts within ONE unit that disagree (or are already
  // layoutUnknown) poison only that unit's defs; an independent unit's
  // unconditional def of the same tag is a separate candidate, not a
  // conditional variant, and must stay clean (a.h conditional S must
  // not withhold b.h's S refs). Single-unit/no-scope parsing collapses
  // to the previous global behaviour (all entries share unit 0).
  for(const history of definitionHistory.values()){
    const byUnit=new Map();
    for(const entry of history){
      let group=byUnit.get(entry.unitId);
      if(!group){group=[];byUnit.set(entry.unitId,group);}
      group.push(entry);
    }
    for(const group of byUnit.values()){
      const byContext=new Map();
      for(const entry of group)byContext.set(entry.context,entry);
      if(byContext.size<2||![...byContext.keys()].some(Boolean))continue;
      const defs=[...byContext.values()],first=defs[0].def;
      const signature=def=>fingerprint([def.pack,def.explicitAlign,def.fields]);
      const firstSignature=signature(first);
      if(defs.some(({def})=>def.layoutUnknown||signature(def)!==firstSignature)){
        for(const {def} of defs){def.layoutUnknown=true;def.layoutState='partial';}
        diagnostics.push({line:defs.at(-1).line,message:`Conflicting conditional definitions for ${first.name}`});
      }
    }
  }
  for(const [name,history] of aliasHistory){
    if(history.size<2||![...history.keys()].some(Boolean))continue;
    const defs=[...history.values()],first=fingerprint(defs[0].type);
    if(defs.some(x=>fingerprint(x.type)!==first)){
      uncertainTypedefs.add(name);diagnostics.push({line:defs.at(-1).line,message:`Conflicting conditional typedef for ${name}`});
    }
  }
  for (const [name, entries] of enumHistory) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const latestEntry = entries[entries.length - 1];
    // PR #9993 F1 (decl-origin review, muse-fix1-9993): unify only
    // conditional variants inside the latest entry's own unit here.
    // Independent-unit definitions that merely become co-visible
    // through a common includer are not conditional variants of one
    // definition; rewriting the global def (common items) and adding
    // the name to uncertainEnumTags for them poisoned references in
    // units that see a single representative (and truncated the last
    // unit's enumerators). Per-use visible-rep checks below handle
    // the includer instead. Concrete input: a.h conditional
    // `enum E:unsigned char{A}` + b.h `enum E:unsigned long long{B}`
    // + c.h including both: fa/fb keep their own reps, only c's refs
    // are ambiguous. Regression: issue-9993-review-semantic-regressions
    // tests "preserves independent enum widths ... (086j)" co-visible
    // block and "F1/F3 per-use enum visibility".
    const coVisible = entries.filter((e) => e.unitId === latestEntry.unitId);
    const byContext = new Map();
    for (const e of coVisible) byContext.set(e.context, e);
    if (byContext.size < 2 || ![...byContext.keys()].some(Boolean)) continue;
    const defs = [...byContext.values()];
    const maps = defs.map(({ def }) => new Map(def.items.map((it) => [it.name, it.value])));
    const commonItems = defs[0].def.items.filter((it) =>
      maps.every((m) => m.has(it.name) && m.get(it.name) === it.value),
    );
    const latest = enums.get(name);
    if (latest) {
      const sameItems = defs.every(({ def }) => def.items.length === commonItems.length) &&
        defs.every(({ hasOmittedItem }) => !hasOmittedItem);
      latest.items = commonItems;
      if (!sameItems) {
        latest.isBitmask = false;
        diagnostics.push({ line: defs.at(-1).line, message: `Conflicting conditional enum definitions for ${name}` });
      }
      // PR #9993 Thread 1: snapshots captured at each definition point are
      // authoritative when every branch resolved one and they all agree;
      // re-reading final typedefs here can be poisoned by a rebinding
      // that occurs after the enum definitions. The unified resolver
      // (resolveEnumUnderlyingType) supplies both the snapshot status and
      // the signature, so an ambiguous binding at any definition point
      // fails closed instead of falling back to the final typedefs map.
      // `unresolved` snapshots (forward references) are re-resolved now
      // that the full history is available.
      const underlyingResults = defs.map(({ def, context, unitId }) => {
        const snapped = enumUnderlyingSnapshots.get(def);
        return snapped && snapped.status !== 'unresolved'
          ? snapped
          : resolveEnumUnderlyingType(def.underlyingType ?? null, context, {unitId,bindingCutoff:snapped?.bindingCutoff ?? null});
      });
      const underlyingSigs = new Set(defs.map(({ def }, i) => {
        const result = underlyingResults[i];
        if (result.status === 'known') return `prim:${result.size}:${result.signed}:${result.tilId}`;
        if (result.status === 'ambiguous') return 'ambiguous';
        return `unresolved:${fingerprint(def.underlyingType ?? null)}`;
      }));
      if (underlyingResults.some((result) => result.status === 'ambiguous') || underlyingSigs.size > 1) {
        latest.layoutUnknown = true;
        latest.layoutState = 'partial';
        uncertainEnumTags.add(name);
      } else if (underlyingResults.every((result) => result.status === 'known')) {
        enumUnderlyingSnapshots.set(latest, { ...underlyingResults[0] });
      }
    }
  }
  for(const name of uncertainTags)for(const map of [structs,unions,enums]){
    const def=map.get(name);if(def){def.layoutUnknown=true;def.layoutState='partial';}
  }
  // An uncertain enum representation is not a cross-kind tag collision.
  for(const name of uncertainEnumTags){
    const def=enums.get(name);if(def){def.layoutUnknown=true;def.layoutState='partial';}
  }
  // PR #9993 threads PRRT_kwDOTzQT387B086j / PRRT_kwDOTzQT387B8vqP:
  // definitions in independent source units must not be resolved by bare
  // name against the last definition parsed. Build one representative per
  // unit (collapsing conditional variants inside a unit exactly as the
  // legacy enum pass does) and bind each reference to the
  // representative/typedef visible in its declaring unit. Ambiguity is
  // checked per use: a reference whose unit sees several conflicting
  // representatives (signature or enumerator identity, F3) is
  // uncertain, without poisoning representatives for units that see
  // only one of them (F1). Refs with no visible candidate keep legacy
  // fallback (see noVisibleBinding for the scoped-mode exception).
  // #10046: an enum may name a typedef in an included header. The SDK
  // discovery pass sees it before that header is loaded, so size lookup
  // must be safe before scoped representatives have been built.
  const enumRepsByName=new Map();
  const enumDefinitions=[];
  for (const [name, entries] of enumHistory) {
    for (const entry of entries) {
      const snapped=enumUnderlyingSnapshots.get(entry.def);
      const result=snapped&&snapped.status!=='unresolved'
        ? snapped
        : resolveEnumUnderlyingType(entry.def.underlyingType??null, entry.context, {unitId:entry.unitId,bindingCutoff:snapped?.bindingCutoff ?? null});
      entry.result=result;
      if (result.status==='known') {
        entry.def.size=result.size||4;
        entry.def.align=result.align||entry.def.size;
        entry.def.signed=result.signed;
        entry.def.underlyingTilId=result.tilId;
        entry.sig=`prim:${result.size}:${result.signed}:${result.tilId}`;
      } else if (result.status==='ambiguous') {
        entry.sig='ambiguous';
        entry.uncertain=true;
        entry.def.layoutUnknown=true;
        entry.def.layoutState='partial';
      } else {
        entry.sig=`unresolved:${fingerprint(entry.def.underlyingType??null)}`;
        resolveEnumUnderlying(entry.def);
      }
    }
    const byUnit=new Map();
    for (const e of entries) {
      let group=byUnit.get(e.unitId);
      if (!group) { group=[]; byUnit.set(e.unitId,group); }
      group.push(e);
    }
    const reps=[];
    for (const [unitId, group] of byUnit) {
      const contexts=new Set(group.map((e)=>e.context));
      let repEntry=group[group.length-1];
      let uncertain=!!repEntry.uncertain;
      let items=repEntry.def.items;
      if (group.length>1&&contexts.size>1) {
        const maps=group.map(({def})=>new Map(def.items.map((it)=>[it.name,it.value])));
        items=group[0].def.items.filter((it)=>maps.every((m)=>m.has(it.name)&&m.get(it.name)===it.value));
        repEntry.def.items=items;
        if (group.some((e)=>e.uncertain)||new Set(group.map((e)=>e.sig)).size>1) uncertain=true;
      }
      // itemsSig is the F3 enumerator-identity fingerprint: two reps
      // can share a width/signedness signature yet be different enum
      // types (e.g. `E:uchar{A=1}` vs `E:uchar{BB=2}`). Computed once
      // per rep so the per-use check stays linear in visible reps.
      const rep={id:enumDefinitions.length,name,unitId,def:repEntry.def,sig:repEntry.sig,uncertain,items,itemsSig:fingerprint([items,repEntry.def.isBitmask])};
      reps.push(rep);
      enumDefinitions.push(rep);
    }
    // No cross-rep poisoning (F1): reps keep only their within-unit
    // conditional uncertainty. A common includer that sees two
    // conflicting reps makes only its own references uncertain (see
    // enumRepsConflict in resolveRefBinding); references originating
    // in a.h/b.h, each seeing a single rep, stay valid. This also
    // removes the former O(reps^2) co-visibility pair loop.
    enumRepsByName.set(name,reps);
  }
  // PR #9993 PRRT_kwDOTzQT387CHCvf (composite history, F2 follow-up):
  // one representative per (tag, declaring unit), collapsing only
  // conditional variants inside that unit (exactly as enum reps do).
  // Concrete inputs: a.h `struct S{int x;}; struct S fa(void);` + b.h
  // identical S -> both fa/fb and S* publish (same layout fingerprints
  // share a TID in the IR); a.h `struct S{char}` + b.h `struct
  // S{int,int}` -> distinct reps/layouts/TIDs per unit; c.h including
  // both with differing layouts -> only c.h's own refs are uncertain.
  // Previously definitionHistory kept one def per context string, so
  // the b.h def overwrote a.h's under '' and a.h refs found no visible
  // candidate. Regression: tests/issue-9993-review-semantic-regressions
  // "composite definitionHistory retains independent struct/union
  // definitions per unit (#9993 CHCvf)".
  const compositeReps=[];
  const compositeRepsByKey=new Map();
  const compositeDefUnitId=new Map();
  for (const [key, history] of definitionHistory) {
    const byUnit=new Map();
    for (const entry of history) {
      compositeDefUnitId.set(entry.def,entry.unitId);
      let group=byUnit.get(entry.unitId);
      if (!group) { group=[]; byUnit.set(entry.unitId,group); }
      group.push(entry);
    }
    const reps=[];
    for (const [unitId, group] of byUnit) {
      const byContext=new Map();
      for (const entry of group) byContext.set(entry.context,entry);
      const contextDefs=[...byContext.values()];
      const signature=def=>fingerprint([def.pack,def.explicitAlign,def.fields]);
      const firstSignature=contextDefs.length?signature(contextDefs[0].def):'';
      const uncertain=byContext.size>1&&[...byContext.keys()].some(Boolean)&&contextDefs.some((e)=>e.def.layoutUnknown||signature(e.def)!==firstSignature);
      const repEntry=group[group.length-1];
      const rep={id:compositeReps.length,kind:repEntry.def.kind,name:repEntry.def.name,unitId,def:repEntry.def,defs:group.map((e)=>e.def),conditionalDefs:byContext.size>1&&[...byContext.keys()].some(Boolean)?contextDefs.map(e=>e.def):[],uncertain,fingerprint:undefined};
      reps.push(rep);compositeReps.push(rep);
    }
    compositeRepsByKey.set(key,reps);
  }
  // Resolved-field fingerprint of a composite def: raw field JSON alone
  // cannot tell a.h `struct W{enum E}` (E=uchar) from b.h's (E=ull), so
  // each field is described through its (possibly lazily resolved)
  // binding — enum rep sig/items, nested composite def fingerprint,
  // primitive, pointer/array depth. Cycles (self-referential pointers)
  // emit a placeholder; beyond depth 128 the def's unique id is used so
  // distinct defs are never merged on a truncated fingerprint.
  const compositeDefUids=new WeakMap();
  let nextCompositeDefUid=0;
  const compositeDefUid=(def)=>{let uid=compositeDefUids.get(def);if(uid===undefined){uid=++nextCompositeDefUid;compositeDefUids.set(def,uid);}return uid;};
  // Interned structural fingerprint IDs: each def's shallow key embeds
  // only its children's interned IDs (integers), never their full
  // fingerprint strings. Embedding nested JSON strings doubles in
  // size per nesting level (escaping), exhausting memory on long
  // pointer chains (Node0->Node1->...->Node1500); interning keeps
  // every key O(fields) and equality exact. Cycle/depth placeholders
  // are part of the shallow key at the referencing position.
  const compositeFingerprintCache=new Map();
  const compositeFingerprintIntern=new Map();
  let nextCompositeFingerprintId=0;
  const compositeFingerprintActive=new Set();
  const describeCompositeBinding=(binding,ref)=>{
    if(!binding)return [['none',ref?.kind||null,ref?.name||null,ref?.ptrDepth||0,ref?.arrayLen??null,ref?.isFuncPtr?1:0,ref?.isConst?1:0],false];
    if(binding.uncertain)return [['uncertain',binding.ptrDelta||0,binding.arrayLen??null,binding.noVisible?1:0],false];
    const parts=[binding.kind,binding.baseKind||null,binding.ptrDelta||0,binding.arrayLen||1,ref?.arrayLen??null,binding.isConst?1:0];
    let hasPlaceholder=false;
    if(binding.kind==='primitive')parts.push(primitiveSynonyms.get(binding.name)??binding.name);
    if(binding.rep)parts.push('rep',binding.rep.sig,binding.rep.itemsSig);
    else if(binding.kind==='enum')parts.push('enum-name',binding.name);
    if(binding.def){
      const sub=fingerprintCompositeDef(binding.def);
      parts.push('def',sub.part);
      hasPlaceholder=sub.hasPlaceholder;
    }
    return [parts,hasPlaceholder];
  };
  function fingerprintCompositeDef(def){
    const cached=compositeFingerprintCache.get(def);
    if(cached)return cached;
    if(compositeFingerprintActive.has(def))return {part:`@cycle:${def.kind}:${def.name}`,hasPlaceholder:true};
    if(compositeFingerprintActive.size>128)return {part:`@deep:${def.kind}:${def.name}#${compositeDefUid(def)}`,hasPlaceholder:true};
    const topLevel=compositeFingerprintActive.size===0;
    compositeFingerprintActive.add(def);
    let hasPlaceholder=false;
    let fields;
    try{
      fields=(def.fields||[]).map((f)=>{
        let fieldBinding=refBindings.get(f.type);
        if(!fieldBinding)fieldBinding=resolveRefBinding(f.type,compositeDefUnitId.get(def)??0,new Set(),false,true);
        const [described,placeholder]=describeCompositeBinding(fieldBinding,f.type);
        if(placeholder)hasPlaceholder=true;
        return [f.name,f.arrayLen??null,f.bitWidth??null,f.explicitAlign||0,f.alignUnknown?1:0,described,!!f.isPacked,f.pragmaPack||0];
      });
    }finally{compositeFingerprintActive.delete(def);}
    const shallowKey=fingerprint([def.kind,def.name,def.pack,def.explicitAlign,!!def.layoutUnknown,def.layoutState||null,fields]);
    let id=compositeFingerprintIntern.get(shallowKey);
    if(id===undefined){id=++nextCompositeFingerprintId;compositeFingerprintIntern.set(shallowKey,id);}
    const entry={part:id,hasPlaceholder};
    // Cache context-free results even when computed nested, so long
    // chains stay linear; placeholder results are cached only for
    // top-level computations, where placeholders refer to ancestors
    // inside this def's own subtree (bisimulation identity).
    if(topLevel||!hasPlaceholder)compositeFingerprintCache.set(def,entry);
    return entry;
  }
  const getCompositeRepFingerprint=(rep)=>{
    if(rep.fingerprint===undefined)rep.fingerprint=fingerprintCompositeDef(rep.def).part;
    return rep.fingerprint;
  };
  // Per-use composite visibility: a ref binds the rep visible in its
  // declaring unit. Several visible reps are usable only when their
  // resolved fingerprints agree (identical layouts, incl. same-layout
  // independent defs seen from a common includer); differing layouts
  // make only that ref uncertain (by-value withheld, pointer opaque).
  // A single visible rep that is within-unit conditional-conflicting
  // still binds its (layoutUnknown) def, preserving the prior
  // by-value-withheld / pointer-retains-tag behaviour.
  const compositeVisibilityBinding=(kind,name,origin,ptr,ref)=>{
    const reps=compositeRepsByKey.get(kind+':'+name);
    if(!reps?.length)return {status:'none'};
    const visible=reps.filter((r)=>defVisibleToUnit(r.unitId,origin));
    if(!visible.length)return {status:'invisible'};
    if(uncertainTags.has(name))return {status:'uncertain'};
    if(visible.length>1&&new Set(visible.map((r)=>getCompositeRepFingerprint(r))).size>1)return {status:'uncertain'};
    const rep=visible[visible.length-1];
    return {status:'bound',binding:{
      kind,name,def:rep.def,rep,ptrDelta:ptr,isConst:Boolean(ref?.isConst),
      ...(ref?.funcParams?{funcParams:ref.funcParams,funcParamsOriginUnitId:origin}:null),
    }};
  };
  const typedefBindingsByName=new Map();
  for (const binding of typedefBindings) {
    let list=typedefBindingsByName.get(binding.name);
    if (!list) { list=[]; typedefBindingsByName.set(binding.name,list); }
    list.push(binding);
  }
  // PR #9993 thread PRRT_kwDOTzQT387B086j (residual): a.h references
  // `enum E absent(void)`, `enum E *absent_ptr(void)` and bare
  // `E absent_bare(void)` while E is defined only in independent b.h.
  // Expected: absent/absent_bare are withheld and absent_ptr degrades to
  // opaque void*, never b.h's enum TID. Distinguish a *known*
  // no-visible binding (provenance recorded for the ref, a candidate
  // definition exists somewhere, but none is visible in the declaring
  // unit) from absent provenance / no candidate anywhere (genuinely
  // incomplete or legacy refs): only the former blocks fallback.
  // Per-use enum ambiguity (F1+F3): visible reps conflict when any is
  // within-unit uncertain, signatures differ (width/signedness/
  // underlying), or enumerator identity differs (itemsSig). Identical
  // reps (same signature and items) remain usable from an includer.
  const enumRepsConflict=(visible)=>visible.some((r)=>r.uncertain)||visible.some((r)=>r.sig!==visible[0].sig)||visible.some((r)=>r.itemsSig!==visible[0].itemsSig);
  // PR #9993-funcptr-typedef-identity: a function-pointer typedef such
  // as `typedef void (*handler_t)(int)` / `typedef int (*cmp_t)(...)`
  // stores `isFuncPtr` on the typedef *target*, while a named use-site
  // ref (`handler_t h`, `cmp_t cmp`) is a plain named ref. Binding the
  // use site to the target's base kind (primitive/enum/struct) dropped
  // that identity, so signal/qsort/bsearch handler/comparators
  // published as data pointers (old 8e01f482 hex 0x610001
  // VOID/FUNC_PTR ptr1; declaration-origin binding at c824086a/
  // a8ecf738 emitted 0x10001/0x10007 void*/int*). Preserve the
  // canonical funcptr identity in the binding itself — kind
  // 'funcptr', base kind/rep/def retained for provenance — so every
  // consumer emits HEX_KIND.FUNC_PTR. Genuine data pointers
  // (`typedef int *intp_t`, `enum E *ep_t`) never set isFuncPtr on any
  // link of the chain and stay data pointers.
  // Regression: tests/issue-9993-review-semantic-regressions.test.mjs
  // "named FUNC_PTR typedefs keep canonical kindTag (#9993-funcptr)".
  const asFuncPtrBinding=(base,ptrDelta,isConst)=>({
    ...base,
    kind:'funcptr',
    baseKind:base.kind==='funcptr'?(base.baseKind||'funcptr'):base.kind,
    isFuncPtr:true,
    ptrDelta:Math.max(1,ptrDelta||0),
    isConst:Boolean(isConst||base.isConst),
  });
  // PR #9993 A3 (#9993-funcptr-param-semantic): callback parameters
  // must be compared by declaration-scope semantics, not raw spelling.
  // Concrete failing input on 298671376/e604eaf69/c83f34df (publishes on
  // 8e01f482): a.h `typedef long LI; typedef void (*CB)(LI);`, b.h
  // `typedef void (*CB)(long);`, c.h includes both and declares
  // `void use(CB); CB get(void);` — fingerprint(named LI) !=
  // fingerprint(primitive long) withheld legitimate use/get. Expected:
  // resolve each param at its declaring typedef's unit (primitive
  // synonyms, typedef chains, enum rep sig+itemsSig, composite def,
  // const, ptrDepth/arrayLen, nested funcptr params) and publish
  // 0x610001; different enum identities or any unknown/uncertain/
  // cyclic/over-budget param yields a fresh tainted signature id that
  // can never compare equal, so multi-candidate uses stay withheld
  // (single-candidate uses are unaffected). Work is bounded by the
  // maxDepth path length and a per-candidate visit budget; clean
  // (untainted) results are memoised by ref object so shared
  // funcptr-param subgraphs (diamonds) stay linear, and signatures
  // are interned ids so shared subgraphs do not expand as strings.
  // Regression: tests/issue-9993-review-semantic-regressions.test.mjs
  // "callback typedef params compare by declaration-scope semantics
  // (#9993-funcptr-param-semantic A3)".
  const funcParamSigIntern=new Map();
  let funcParamSigUnknownSeq=0;
  const internFuncParamSig=(parts)=>{
    const key=JSON.stringify(parts);
    let id=funcParamSigIntern.get(key);
    if (id===undefined) { id=funcParamSigIntern.size+1; funcParamSigIntern.set(key,id); }
    return id;
  };
  const funcParamSigCache=new WeakMap();
  function semanticFuncParamTypeId(ref,fallbackUnitId=0,seenRefs=new Set(),budget=null,knownOrigin=false){
    if (!budget) budget={remaining:8192,taintCount:0};
    const unknown=()=>{ budget.taintCount++; return --funcParamSigUnknownSeq; };
    if (!ref||typeof ref!=='object') return unknown();
    if (seenRefs.has(ref)||seenRefs.size>maxDepth) return unknown();
    if (budget.remaining--<=0) return unknown();
    const cacheKey=`${fallbackUnitId}:${knownOrigin?1:0}`;
    const cached=funcParamSigCache.get(ref)?.get(cacheKey);
    if (cached!==undefined) return cached;
    const taintBefore=budget.taintCount;
    let binding=null;
    try { binding=resolveRefBinding(ref,fallbackUnitId,new Set(seenRefs),knownOrigin); }
    catch { return unknown(); }
    if (!binding||binding.uncertain) return unknown();
    const effectiveOrigin=refUnitIds.has(ref)?refUnitIds.get(ref):fallbackUnitId;
    const baseKind=binding.baseKind||binding.kind;
    const canonicalName=binding.name?((baseKind==='primitive'?primitiveSynonyms.get(binding.name):undefined)??binding.name):null;
    const enumIdentity=(binding.kind==='enum'||baseKind==='enum')
      ? (binding.rep?[binding.rep.sig??null,binding.rep.itemsSig??null]:['enum-no-rep',binding.name??null])
      : null;
    let compositeIdentity=null;
    if (binding.kind==='struct'||binding.kind==='union'||baseKind==='struct'||baseKind==='union') {
      try {
        compositeIdentity=binding.def
          ? fingerprintCompositeDef(binding.def).part
          : ['composite-no-def',binding.name??null];
      } catch { compositeIdentity=['composite-unfingerprintable',binding.name??null]; }
    }
    const nextSeen=new Set(seenRefs); nextSeen.add(ref);
    const retainedFuncParams=binding.funcParams??ref.funcParams??null;
    let funcParamsId=null;
    if (retainedFuncParams&&(binding.isFuncPtr||binding.kind==='funcptr'||ref.isFuncPtr)) {
      const fpOrigin=binding.funcParams?(binding.funcParamsOriginUnitId??effectiveOrigin):effectiveOrigin;
      const paramIds=(retainedFuncParams.params||[]).map((p)=>semanticFuncParamTypeId(p?.type,fpOrigin,nextSeen,budget,true));
      funcParamsId=internFuncParamSig(['funcparams',Boolean(retainedFuncParams.isVariadic),paramIds]);
    }
    const id=internFuncParamSig([
      (binding.isFuncPtr||binding.kind==='funcptr')?'funcptr':binding.kind,
      baseKind,
      canonicalName,
      enumIdentity,
      compositeIdentity,
      binding.ptrDelta||0,
      binding.arrayLen||1,
      ref.arrayLen??null,
      Boolean(binding.isConst),
      Boolean(ref.isConst),
      Boolean(binding.isFuncPtr),
      funcParamsId,
    ]);
    if (budget.taintCount===taintBefore) {
      let byKey=funcParamSigCache.get(ref);
      if (!byKey) { byKey=new Map(); funcParamSigCache.set(ref,byKey); }
      byKey.set(cacheKey,id);
    }
    return id;
  }
  const resolveRefBinding=(ref,fallbackUnitId=0,seen=new Set(),originKnown=false,conditionScoped=false)=>{
    if (!ref||seen.has(ref)) return null;
    if (seen.size >= maxDepth) return {uncertain:true,ptrDelta:ref.ptrDepth||0};
    seen.add(ref);
    const hasProvenance=refUnitIds.has(ref);
    const origin=hasProvenance?refUnitIds.get(ref):fallbackUnitId;
    const knownOrigin=hasProvenance||originKnown;
    const noVisibleBinding=(ptrDelta)=>knownOrigin?{uncertain:true,ptrDelta,noVisible:true}:null;
    const ptr=ref.ptrDepth||0;
    if (ref.kind==='primitive') {
      if (!resolvePrimitiveForAbi(ref.name)) return null;
      const primitiveBinding={kind:'primitive',name:ref.name,ptrDelta:ptr,isConst:Boolean(ref.isConst),...(ref.funcParams?{funcParams:ref.funcParams,funcParamsOriginUnitId:origin}:null)};
      return ref.isFuncPtr?asFuncPtrBinding(primitiveBinding,ptr,ref.isConst):primitiveBinding;
    }
    if (ref.kind==='enum') {
      const reps=enumRepsByName.get(ref.name);
      if (!reps?.length) return null;
      const visible=reps.filter((r)=>defVisibleToUnit(r.unitId,origin));
      if (!visible.length) return noVisibleBinding(ptr);
      if (uncertainTags.has(ref.name)) return {uncertain:true,ptrDelta:ptr};
      if (enumRepsConflict(visible)) return {uncertain:true,ptrDelta:ptr};
      const enumBinding={kind:'enum',name:ref.name,rep:visible[0],ptrDelta:ptr,isConst:Boolean(ref.isConst),...(ref.funcParams?{funcParams:ref.funcParams,funcParamsOriginUnitId:origin}:null)};
      return ref.isFuncPtr?asFuncPtrBinding(enumBinding,ptr,ref.isConst):enumBinding;
    }
    if (ref.kind==='struct'||ref.kind==='union') {
      const resolved=compositeVisibilityBinding(ref.kind,ref.name,origin,ptr,ref);
      if (resolved.status==='none') return null;
      if (resolved.status==='invisible') return noVisibleBinding(ptr);
      if (resolved.status==='uncertain') return {uncertain:true,ptrDelta:ptr};
      return ref.isFuncPtr?asFuncPtrBinding(resolved.binding,ptr,ref.isConst):resolved.binding;
    }
    if (ref.kind!=='named') return null;
    // #10046: wide() and narrow() in opposite conditional arms bind
    // to their own T. An unconditional use compares every compatible
    // declaration semantically below. Preserve the error-tolerant parser's
    // existing "optional alias fixed" contract: a missing declaration in
    // a world is not a contradictory type in that world. If every visible
    // declaration that actually exists agrees, its type remains usable.
    // Regression: tests/issue-9993-conditional-types.test.mjs.
    const useContext=parseContextMap(refContexts.get(ref)??'');
    const binds=(typedefBindingsByName.get(ref.name)||[]).filter((b)=>
      defVisibleToUnit(b.unitId,origin)&&(!conditionScoped||!contextsMutuallyExclusive(parseContextMap(b.context),useContext)));
    // Ordinary primitive shadowing: a builtin primitive name with no
    // visible typedef keeps legacy primitive fallback, even if another
    // unit defines an enum/struct/typedef under the same name.
    if (resolvePrimitiveForAbi(ref.name)&&binds.length===0) return null;
    if (binds.length) {
      if (binds.some((b)=>b.uncertain)) return {uncertain:true,ptrDelta:ptr};
      // PR #9993 PRRT_kwDOTzQT387CHCvj + PRRT_kwDOTzQT387CHCvp: resolve
      // EVERY visible candidate in its own declaration scope and compare
      // semantic identities, never syntactic fingerprints alone.
      // Concrete CHCvj input: a.h has a conditional
      // `enum E:unsigned char{A=1}` + `typedef enum E T;`, b.h has
      // `enum E:unsigned long long{B=2}` + `typedef enum E T;`, and c.h
      // includes both and declares `T fc(void);`. Both typedef targets
      // fingerprint identically (`enum E`), so picking binds[0] guessed
      // the 8-bit rep. Expected: c.h's by-value use is uncertain/withheld
      // and `T*` degrades to opaque void*, while fa/fb in a.h/b.h (each
      // uniquely visible) keep their own widths. Genuinely identical
      // candidates (same enum sig+itemsSig, ptrDepth, arrayLen, const)
      // remain usable from the includer.
      // Concrete CHCvp input: `typedef int *P; void use(P (*cb)(void));`
      // must publish 0x610001. The direct funcptr declarator already
      // carries its external depth in ref.ptrDepth (1); P's own depth
      // belongs to cb's return type and must not be added. A non-direct
      // use (`handler_t*`, `cb_t*`) is the opposite: ref.ptrDepth is
      // external stars and the typedef depth (incl. its own funcptr
      // depth) is added, so handler_t* stays depth 2. Aliases nesting a
      // funcptr (`typedef P (*cb_t)(void); typedef cb_t alias_t;`) route
      // through this same direct/non-direct distinction at each link.
      // Regression: tests/issue-9993-review-semantic-regressions.test.mjs
      // CHCvj/CHCvp tests below (#9993-typedef-semantic, #9993-direct-funcptr-depth).
      // Identical simple declarations in the same unit and conditional
      // context have the same resolution inputs. Keep complex callable
      // descriptors distinct, as their parameter provenance may differ.
      const distinct=new Set();
      const uniqueBinds=binds.filter(bind=>{
        const q=bind.type;
        if (!q || !['named','primitive'].includes(q.kind) || q.isFuncPtr || q.funcParams) return true;
        const key=JSON.stringify([bind.unitId,bind.context,refUnitIds.get(q),refContexts.get(q),q]);
        if(distinct.has(key))return false;
        distinct.add(key);return true;
      });
      const candidates=uniqueBinds.map((bind)=>({
        bind,
        sub:resolveRefBinding(bind.type,bind.unitId,new Set(seen),knownOrigin,conditionScoped),
      }));
      if (candidates.some((c)=>!c.sub)) {
        // Preserve the legacy no-binding fallback when no candidate
        // resolves at all (e.g. degenerate self-typedefs) — for a single
        // candidate, or for multiple candidates with one identical
        // spelling (the pre-existing path also resolved binds[0] and
        // fell back on null). A mix of resolved/unresolved candidates,
        // or unresolved candidates with differing spellings, can never
        // prove identity and must not guess.
        if (candidates.every((c)=>!c.sub) &&
            (candidates.length===1 || new Set(binds.map((b)=>fingerprint(b.type))).size<=1)) return null;
        return {uncertain:true,ptrDelta:ptr};
      }
      const effectivePtrDelta=(c)=>ref.isFuncPtr?Math.max(1,ptr||0):ptr+(c.sub.ptrDelta||0);
      if (candidates.some((c)=>c.sub.uncertain)) {
        // #10046: typedef int A[sizeof(int)]; typedef A *P[2];
        // struct S { P pair; char next; }; next must be at 16 on LP64.
        // The unknown pointee array extent cannot affect the outer pointer
        // array. Prove its shape across every candidate, including chains
        // truncated by the resolver depth bound; never guess one element.
        // Regression: tests/issue-9993-conditional-types.test.mjs.
        const shapes=candidates.map(c=>{
          const depth=effectivePtrDelta(c);
          if(ptr>0||ref.isFuncPtr)return {depth,arrayLen:1};
          const target=c.bind.type;
          const outer=target.arrayLen??1;
          const inner=c.sub.arrayLen??((target.ptrDepth>0||target.isFuncPtr||!c.sub.uncertain)?1:null);
          const arrayLen=outer*inner;
          return depth>0&&Number.isSafeInteger(outer)&&outer>0&&
            Number.isSafeInteger(inner)&&inner>0&&Number.isSafeInteger(arrayLen)
            ?{depth,arrayLen}:null;
        });
        const first=shapes[0];
        if(first&&shapes.every(s=>s&&s.depth===first.depth&&s.arrayLen===first.arrayLen)){
          return {uncertain:true,ptrDelta:first.depth,arrayLen:first.arrayLen,noVisible:candidates.some(c=>!!c.sub.noVisible)};
        }
        return {uncertain:true,ptrDelta:ptr};
      }
      const semanticSignature=(c)=>{
        const {bind,sub}=c;
        const target=bind.type;
        const isFuncPtrLink=Boolean(ref.isFuncPtr||target.isFuncPtr||sub.isFuncPtr||sub.kind==='funcptr');
        const baseKind=sub.baseKind||sub.kind;
        const canonicalName=sub.name?((baseKind==='primitive'?primitiveSynonyms.get(sub.name):undefined)??sub.name):null;
        const enumIdentity=(sub.kind==='enum'||baseKind==='enum')
          ? (sub.rep?[sub.rep.sig??null,sub.rep.itemsSig??null]:['enum-no-rep',sub.name??null])
          : null;
        let compositeIdentity=null;
        if (sub.kind==='struct'||sub.kind==='union'||baseKind==='struct'||baseKind==='union') {
          try {
            compositeIdentity=sub.def
              ? fingerprintCompositeDef(sub.def).part
              : ['composite-no-def',sub.name??null];
          } catch { compositeIdentity=['composite-unfingerprintable',sub.name??null]; }
        }
        let funcParams=null;
        const fpSource=target.funcParams
          ? {funcParams:target.funcParams,originUnitId:bind.unitId}
          : sub.funcParams
            ? {funcParams:sub.funcParams,originUnitId:sub.funcParamsOriginUnitId??bind.unitId}
            : null;
        if (fpSource) {
          try {
            const budget={remaining:8192,taintCount:0};
            const paramSeen=new Set(seen); paramSeen.add(target);
            const paramIds=(fpSource.funcParams.params||[]).map((p)=>semanticFuncParamTypeId(p?.type,fpSource.originUnitId,paramSeen,budget,true));
            funcParams=internFuncParamSig(['funcparams',Boolean(fpSource.funcParams.isVariadic),paramIds]);
          } catch { funcParams=['funcparams-unfingerprintable',bind.unitId]; }
        } else if (isFuncPtrLink&&(target.isFuncPtr||sub.isFuncPtr||sub.kind==='funcptr')) {
          funcParams=['funcparams-unresolved',bind.unitId,target.name??sub.name??null];
        }
        return JSON.stringify([
          isFuncPtrLink?'funcptr':sub.kind,
          baseKind,
          canonicalName,
          enumIdentity,
          compositeIdentity,
          effectivePtrDelta(c),
          sub.ptrDelta||0,
          target.arrayLen??null,
          isFuncPtrLink ? (sub.arrayLen??1) : (sub.arrayLen??null),
          (target.arrayLen||1)*(sub.arrayLen||1),
          Boolean(target.isConst),
          Boolean(sub.isConst),
          Boolean(ref.isConst||target.isConst||sub.isConst),
          // A direct declaration and a resolved typedef chain can describe
          // the same callable pointer; the spelling is not a type property.
          isFuncPtrLink ? true : Boolean(target.isFuncPtr),
          Boolean(sub.isFuncPtr),
          funcParams,
        ]);
      };
      if (new Set(candidates.map(semanticSignature)).size>1) return {uncertain:true,ptrDelta:ptr};
      const target=candidates[0].bind.type;
      const sub=candidates[0].sub;
      const mergedPtrDelta=effectivePtrDelta(candidates[0]);
      // #10046: typedef A *P points to A even if A is itself an array.
      // Only arrays outside this pointer participate in field size.
      const inheritedArrayLen=ptr>0?1:(target.arrayLen||1)*(sub.arrayLen||1);
      const mergedSub={...sub,ptrDelta:mergedPtrDelta,arrayLen:inheritedArrayLen,isConst:Boolean(ref.isConst||target.isConst||sub.isConst)};
      if (ref.funcParams) { mergedSub.funcParams=ref.funcParams; mergedSub.funcParamsOriginUnitId=origin; }
      // Funcptr identity may live on this use site (`int_t (*fp)(void)`,
      // direct: mergedPtrDelta is the external fp depth only), on the
      // chosen typedef target directly (`handler_t`), or on a chained
      // target (`typedef handler_t h2_t` -> h2's binding is already
      // kind 'funcptr'). Any link makes the merged binding a funcptr;
      // data-pointer chains set none of them.
      const isFuncPtrLink=Boolean(ref.isFuncPtr||target.isFuncPtr||sub.isFuncPtr||sub.kind==='funcptr');
      return isFuncPtrLink?asFuncPtrBinding(mergedSub,mergedPtrDelta,mergedSub.isConst):mergedSub;
    }
    let anyCandidate=(typedefBindingsByName.get(ref.name)?.length||0)>0;
    for (const kind of ['struct','union']) {
      const resolved=compositeVisibilityBinding(kind,ref.name,origin,ptr,ref);
      if (resolved.status==='none') continue;
      anyCandidate=true;
      if (resolved.status==='invisible') continue;
      if (resolved.status==='uncertain') return {uncertain:true,ptrDelta:ptr};
      return ref.isFuncPtr?asFuncPtrBinding(resolved.binding,ptr,ref.isConst):resolved.binding;
    }
    const reps=enumRepsByName.get(ref.name);
    if (reps?.length) {
      anyCandidate=true;
      const visible=reps.filter((r)=>defVisibleToUnit(r.unitId,origin));
      if (visible.length) {
        if (uncertainTags.has(ref.name)) return {uncertain:true,ptrDelta:ptr};
        if (enumRepsConflict(visible)) return {uncertain:true,ptrDelta:ptr};
        const bareEnumBinding={kind:'enum',name:ref.name,rep:visible[0],ptrDelta:ptr,isConst:Boolean(ref.isConst),...(ref.funcParams?{funcParams:ref.funcParams,funcParamsOriginUnitId:origin}:null)};
        return ref.isFuncPtr?asFuncPtrBinding(bareEnumBinding,ptr,ref.isConst):bareEnumBinding;
      }
    }
    return anyCandidate?noVisibleBinding(ptr):null;
  };
  const visitRefForBinding=(ref,fallbackUnitId=0,seen=new Set(),conditionScoped=false)=>{
    if (!ref||typeof ref!=='object'||seen.has(ref)) return;
    seen.add(ref);
    const binding=resolveRefBinding(ref,fallbackUnitId,new Set(),false,conditionScoped);
    if (binding) refBindings.set(ref,binding);
    const origin=refUnitIds.has(ref)?refUnitIds.get(ref):fallbackUnitId;
    const nested=ref.funcParams?.params;
    if (Array.isArray(nested)) for (const p of nested) visitRefForBinding(p?.type,origin,seen,conditionScoped);
  };
  // CHCvf: bind fields of every per-unit composite rep first (not only
  // the global last def in structs/unions), so earlier units' defs get
  // bound field refs and computable layouts, and function refs resolved
  // afterwards can fingerprint candidate reps through bound fields.
  for (const rep of compositeReps) {
    for (const def of rep.defs) {
      for (const field of (def.fields||[])) visitRefForBinding(field.type,scopeIdForLine(field.line||0),new Set(),true);
    }
  }
  // #10046: conditional definitions with identical field spellings can
  // resolve to different types (typedef int T vs typedef long long T;
  // struct S { T a; } in both arms). A shared tag cannot publish either
  // by-value layout or signature unless its declaration-scope semantic
  // fingerprints agree. Keep the tag usable through pointers.
  // Regression: tests/issue-9993-conditional-types.test.mjs.
  let changedConditionalRep=false;
  for(const rep of compositeReps){
    if(rep.uncertain||rep.conditionalDefs.length<2)continue;
    const identities=new Set(rep.conditionalDefs.map(def=>fingerprintCompositeDef(def).part));
    if(identities.size>1){
      rep.uncertain=true;
      for(const def of rep.defs){def.layoutUnknown=true;def.layoutState='partial';}
      diagnostics.push({line:rep.def.fields?.[0]?.line||0,message:`Conflicting resolved conditional definitions for ${rep.name}`});
      changedConditionalRep=true;
    }
  }
  if(changedConditionalRep){
    compositeFingerprintCache.clear();
    for(const rep of compositeReps)rep.fingerprint=undefined;
  }
  for (const fn of functions) {
    const unitId=scopeIdForLine(fn.line||0);
    visitRefForBinding(fn.retType,unitId,new Set(),true);
    if (Array.isArray(fn.params)) for (const p of fn.params) visitRefForBinding(p?.type,unitId,new Set(),true);
  }
  for (const binding of typedefBindings) visitRefForBinding(binding.type,scopeIdForLine(binding.line||0));
  for (const cls of objcClasses) {
    for (const prop of (cls.properties||[])) visitRefForBinding(prop.type,0);
    for (const method of (cls.methods||[])) {
      visitRefForBinding(method.retType,0);
      if (Array.isArray(method.params)) for (const p of method.params) visitRefForBinding(p?.type,0);
    }
  }


  function resolveTypeSizeAlign(typeRef, visiting = new Set()) {
    if (provisionalLayouts) {
      // Mid-parse, an unresolved type has no size; never guess one.
      const size = computeSizeOfTypeObj(typeRef, visiting);
      // #10197: _Alignof on struct S { struct S x; unsigned b:2; }
      // must detect the same cycle as sizeof and report unknown
      // (tests/c11-spec-constructs.test.mjs).
      const align = computeAlignOfTypeObj(typeRef, visiting);
      return size === null || align === null ? { size: 0, align: 1, layoutUnknown: true } : { size, align };
    }
    if (!typeRef || visiting.size > maxDepth) return { size: abi.ptrSize, align: abi.ptrAlign };
    if (typeRef.ptrDepth > 0 || typeRef.isFuncPtr) {
      return { size: abi.ptrSize, align: abi.ptrAlign };
    }
    const binding=refBindings.get(typeRef);
    if (binding) {
      // Array-of-pointers typedefs (`typedef handler_t handler_arr_t[4]`,
      // `typedef int *intp_arr_t[4]`; PR #9993-funcptr-typedef-identity):
      // binding.arrayLen carries the typedef array length (mirrors
      // resolveTypeRefBits below), so a struct field of that type is
      // 4 pointers (old size 32), not one pointer. Pointer-to-array
      // typedefs (`typedef int (*p_t)[4]`) record no decl-level
      // arrayLen on the binding and stay a single pointer.
      const bindingArrayScale=(binding.arrayLen||1)*(typeRef.arrayLen||1);
      if (binding.ptrDelta>0) return {size:abi.ptrSize*bindingArrayScale,align:abi.ptrAlign};
      if (binding.uncertain) return {size:0,align:1,layoutUnknown:true};
      const arrayScale=(binding.arrayLen||1)*(typeRef.arrayLen||1);
      if (binding.kind==='enum') {
        const e=binding.rep.def;
        return {size:(e.size||4)*arrayScale,align:e.align||4};
      }
      if (binding.kind==='primitive') {
        const prim=resolvePrimitiveForAbi(binding.name);
        if (prim) return arrayScale>1?{size:prim.size*arrayScale,align:prim.align}:prim;
      }
      if (binding.kind==='struct'||binding.kind==='union') {
        // CHCvf/F2: size from the bound def object, not a fresh
        // by-name clone (which drops the WeakMap binding and lands on
        // the global last def). a.h `struct W{struct S v;}` must use
        // a.h's S layout even when b.h defines S differently.
        const def=binding.def;
        if(!def){
          const res=resolveTypeSizeAlign({kind:binding.kind,name:binding.name,ptrDepth:0},visiting);
          return arrayScale>1?{...res,size:res.size*arrayScale}:res;
        }
        if(def.layoutUnknown||def.layoutState==='partial')return {size:0,align:1,layoutUnknown:!!def.layoutUnknown};
        if(visiting.has(def))return {size:0,align:1};
        computeCompositeLayout(def,visiting);
        if(def.layoutUnknown)return {size:0,align:1,layoutUnknown:true};
        const res={size:def.size,align:def.align};
        return arrayScale>1?{...res,size:res.size*arrayScale}:res;
      }
    }
    if ((typeRef.kind==='named'&&uncertainTypedefs.has(typeRef.name))||(['struct','union','enum','named'].includes(typeRef.kind)&&uncertainTags.has(typeRef.name))||enumTagUncertain(typeRef)) return {size:0,align:1,layoutUnknown:true};
    if (typeRef.kind === 'enum') {
      const e = enums.get(typeRef.name);
      return e ? { size: e.size || 4, align: e.align || 4 } : { size: 4, align: 4 };
    }
    if (typeRef.kind === 'primitive') {
      const prim = resolvePrimitiveForAbi(typeRef.name);
      if (prim) return prim;
      return { size: 4, align: 4 };
    }
    if (typeRef.kind === 'struct' || typeRef.kind === 'union') {
      const key = `${typeRef.kind}:${typeRef.name}`;
      if (visiting.has(key)) return { size: 0, align: 1 };
      const def = typeRef.kind === 'union' ? unions.get(typeRef.name) : structs.get(typeRef.name);
      if (!def || def.layoutState === 'partial') return { size: 0, align: 1, layoutUnknown: !!def?.layoutUnknown };
      computeCompositeLayout(def, visiting);
      return { size: def.size, align: def.align, layoutUnknown: !!def.layoutUnknown };
    }
    if (typeRef.kind === 'named') {
      const prim = resolvePrimitiveForAbi(typeRef.name);
      if (prim) return prim;
      if (typedefs.has(typeRef.name) && !visiting.has(`td:${typeRef.name}`)) {
        const nextVisit = new Set(visiting);
        nextVisit.add(`td:${typeRef.name}`);
        const target = typedefs.get(typeRef.name);
        const res = resolveTypeSizeAlign(target, nextVisit);
        if (target.arrayLen && target.arrayLen > 0) {
          return { ...res, size: res.size * target.arrayLen };
        }
        return res;
      }
      if (structs.has(typeRef.name)) {
        return resolveTypeSizeAlign({ kind: 'struct', name: typeRef.name, ptrDepth: 0 }, visiting);
      }
      if (unions.has(typeRef.name)) {
        return resolveTypeSizeAlign({ kind: 'union', name: typeRef.name, ptrDepth: 0 }, visiting);
      }
      if (enums.has(typeRef.name)) {
        const e = enums.get(typeRef.name);
        return { size: e.size || 4, align: e.align || 4 };
      }
    }
    return { size: abi.ptrSize, align: abi.ptrAlign };
  }

  function alignUp(offset, align) {
    if (align <= 1) return offset;
    return Math.ceil(offset / align) * align;
  }

  function computeCompositeLayout(def, visiting = new Set()) {
    // CHCvf: cache/cycle key is the def object only. Distinct
    // per-unit defs sharing a kind:name must not share a cached
    // layout or block each other's nested computation.
    if (resolvedLayoutCache.has(def)) return;
    if (visiting.has(def) || visiting.size > maxDepth) return;
    if (provisionalLayouts && !provisionalLayouts.has(def)) provisionalLayouts.set(def, { ...def });
    visiting.add(def);
    try {

    const members = [];
    const packLimit = def.pack > 0 ? def.pack : Infinity;
    let offset = 0;
    let maxAlign = def.explicitAlign || 1;
    let maxUnionSize = 0;

    let unusedBits = 0;
    let bfActive = false;
    let bfUnitOffset = 0;
    let bfUnitSize = 0;
    let bfBitCursor = 0;

    for (const f of def.fields) {
      const { size: elemSize, align: rawAlign, layoutUnknown } = resolveTypeSizeAlign(f.type, visiting);
      if (layoutUnknown) {
        def.layoutUnknown = true;
        def.layoutState = 'partial';
        return;
      }
      const baseEffAlign = f.isPacked ? 1 : Math.max(1, Math.min(rawAlign, packLimit));
      const effAlign = Math.max(baseEffAlign, f.explicitAlign || f.type?.explicitAlign || 0);

      if (f.bitWidth != null) {
        const unitSize = Math.max(1, elemSize || 4);
        const unitBits = unitSize * 8;
        if (f.bitWidth <= 0) {
          // #10197: MS layout ignores a barrier without a preceding unit.
          // In char x; unsigned :0; char tail; tail stays at byte 1 and
          // the record stays byte-aligned (tests/c11-spec-constructs.test.mjs).
          if (msBitfields && def.kind === 'union') {
            // #10197: after uchar a:1, uint :0 gives an MSVC union
            // four bytes but no extra alignment. MinGW counts one byte
            // (tests/c11-spec-constructs.test.mjs).
            if (!msMemberAlignment || bfActive) {
              maxUnionSize = Math.max(maxUnionSize, msMemberAlignment ? unitSize : 1);
            }
            bfActive = false;
            continue;
          }
          if (msBitfields && !bfActive) continue;
          // #10197: MinGW aligns a same-size barrier from the used
          // bits, so pack(1), char x; uint a:1; uint :0 ends at byte 4
          // (tests/c11-spec-constructs.test.mjs).
          if (msBitfields && !msMemberAlignment && unitSize === bfUnitSize) {
            offset = bfUnitOffset + Math.ceil(bfBitCursor / 8);
          }
          bfActive = false;
          // #10197: packed unsigned a:1, :0, b:1 resumes at byte 4.
          // Even under pack(1), the barrier uses natural alignment. AAPCS
          // also raises record alignment (tests/c11-spec-constructs.test.mjs).
          unusedBits = 0;
          const barrier = msMemberAlignment ? effAlign : Math.max(rawAlign, effAlign);
          offset = alignUp(offset, barrier);
          if (aapcsBitfields || msBitfields) maxAlign = Math.max(maxAlign, barrier);
          continue;
        }
        let effBitWidth = f.bitWidth;
        if (effBitWidth > unitBits) {
          diagnostics.push({
            line: f.line || 0,
            message: `Bitfield '${f.name || ''}' width (${effBitWidth}) exceeds type width (${unitBits} bits)`,
          });
          effBitWidth = unitBits;
        }
        // #10197: pack(1) and aligned(8) leave a nonzero field at bit 3
        // after a:3, but :0 aligned(8) above resumes at byte 8. A pragma
        // caps the record alignment independently of the bit position
        // (tests/c11-spec-constructs.test.mjs).
        const pragmaLimit = f.pragmaPack || Infinity;
        const bitfieldAlign = !msMemberAlignment && (msBitfields || f.pragmaPack)
          ? Math.min(pragmaLimit, Math.max(rawAlign, f.explicitAlign || 0)) : effAlign;
        // #10194 ANA-R7-002, #10197 (tests/c11-spec-constructs.test.mjs):
        // GNU packed uchar:4, uint:5 takes two bytes. Packing either
        // member alone must keep bit 4 as the next position. Only an
        // unpacked member must fit inside its natural allocation unit.
        if (!msBitfields) {
          if (f.name || aapcsBitfields) maxAlign = Math.max(maxAlign, bitfieldAlign);
          const packed = def.pack > 0 || f.isPacked;
          const alignBits = rawAlign * 8;
          let bit = offset * 8 - unusedBits;
          if (f.explicitAlign && f.explicitAlign <= pragmaLimit) bit = alignUp(bit, f.explicitAlign * 8);
          if (!packed && bit % alignBits + effBitWidth > unitBits) {
            bit = alignUp(bit, alignBits);
          }
          // Unnamed padding may have no effect on record alignment (e.g.
          // unsigned :3 alone occupies one byte on x86-64, #10197).
          const compact = packed || !f.name;
          const start = compact ? Math.floor(bit / 8) : Math.floor(bit / alignBits) * rawAlign;
          const end = Math.ceil((bit + effBitWidth) / 8);
          const size = compact ? end - start : unitSize;
          members.push({ name:f.name, type:f.type, offset:start, size, bfLsb:bit - start * 8, bfWidth:effBitWidth });
          if (def.kind === 'union') {
            maxUnionSize = Math.max(maxUnionSize, size);
          } else {
            offset = end;
            unusedBits = end * 8 - (bit + effBitWidth);
          }
          continue;
        }
        if (def.kind === 'union') {
          bfActive = true;
          members.push({
            name: f.name,
            offset: 0,
            size: unitSize,
            type: f.type,
            bfLsb: 0,
            bfWidth: effBitWidth,
          });
          maxUnionSize = Math.max(maxUnionSize, unitSize);
          continue;
        }
        // #10197: MS units can only share fields of the same storage
        // size. unsigned char a:3; unsigned b:4 starts a new uint unit
        // even under pack(1) (tests/c11-spec-constructs.test.mjs).
        const canPack = bfActive && unitSize === bfUnitSize && bfBitCursor + effBitWidth <= unitBits;
        if (!canPack || !msMemberAlignment) maxAlign = Math.max(maxAlign, bitfieldAlign);
        if (!canPack) {
          offset = alignUp(offset, bitfieldAlign);
          bfUnitOffset = offset;
          bfUnitSize = unitSize;
          bfBitCursor = 0;
          bfActive = true;
          offset += unitSize;
        }
        members.push({
          name: f.name,
          offset: bfUnitOffset,
          size: bfUnitSize,
          type: f.type,
          bfLsb: bfBitCursor,
          bfWidth: effBitWidth,
        });
        bfBitCursor += effBitWidth;
        continue;
      }

      bfActive = false;
      unusedBits = 0;
      maxAlign = Math.max(maxAlign, effAlign);

      const fieldSize = f.arrayLen === null
        ? elemSize
        : f.arrayLen === 0
          ? 0
          : elemSize * f.arrayLen;

      if (def.kind === 'union') {
        members.push({
          name: f.name,
          offset: 0,
          size: fieldSize,
          type: f.type,
          arrayLen: f.arrayLen,
          bfLsb: 0,
          bfWidth: 0,
        });
        maxUnionSize = Math.max(maxUnionSize, fieldSize);
      } else {
        offset = alignUp(offset, effAlign);
        members.push({
          name: f.name,
          offset,
          size: fieldSize,
          type: f.type,
          arrayLen: f.arrayLen,
          bfLsb: 0,
          bfWidth: 0,
        });
        offset += fieldSize;
      }
    }

    const occupied = def.kind === 'union' ? maxUnionSize : offset;
    // #10197: MSVC still gives an otherwise empty C record such as
    // struct S { unsigned :0; } four bytes (tests/c11-spec-constructs.test.mjs).
    const totalRaw = msMemberAlignment && occupied === 0 ? 4 : occupied;
    // #10194 ANA-R7-001 / R8-001 (tests/c11-spec-constructs.test.mjs):
    // byte offsets only grow. A char[2^50] already overflows the IR
    // bit count, so never publish the layout or cache its rounded size.
    const size = alignUp(totalRaw, maxAlign);
    if (!Number.isSafeInteger(size * 8)) {
      diagnostics.push({ line:def.fields.at(-1)?.line || 0, message:`Unsafe layout size for ${def.name}` });
      def.layoutUnknown = true;
      def.layoutState = 'partial';
      return;
    }
    def.align = maxAlign;
    def.size = size;
    def.members = members;
    resolvedLayoutCache.set(def, true);
    } finally {
      visiting.delete(def);
    }
  }

  function resolveEnumUnderlying(eDef) {
    if (!eDef || !eDef.underlyingType) return;
    // PR #9993 Thread 1: prefer the type resolved at the definition point
    // over the final typedefs map, which a later rebinding may have
    // overwritten (see resolveEnumUnderlyingType). An ambiguous snapshot
    // (or an ambiguous post-parse re-resolution of a forward reference)
    // fails closed: mark the enum partial/uncertain instead of assigning
    // a size walked from the final typedefs map. The legacy walk below
    // is kept only for `unresolved` terminals (unknown names, cycles,
    // non-primitive underlying types).
    const snapshot = enumUnderlyingSnapshots.get(eDef);
    const resolved = snapshot && snapshot.status !== 'unresolved'
      ? snapshot
      : resolveEnumUnderlyingType(eDef.underlyingType, snapshot?.context ?? '', {unitId:snapshot?.unitId,bindingCutoff:snapshot?.bindingCutoff ?? null});
    if (resolved.status === 'known') {
      eDef.size = resolved.size || 4;
      eDef.align = resolved.align || eDef.size;
      eDef.signed = resolved.signed;
      eDef.underlyingTilId = resolved.tilId;
      return;
    }
    if (resolved.status === 'ambiguous') {
      eDef.layoutUnknown = true;
      eDef.layoutState = 'partial';
      uncertainEnumTags.add(eDef.name);
      return;
    }
    let cur = eDef.underlyingType;
    const seen = new Set();
    while (cur && cur.kind === 'named' && typedefs.has(cur.name) && !seen.has(cur.name)) {
      seen.add(cur.name);
      cur = typedefs.get(cur.name);
    }
    const { size, align } = resolveTypeSizeAlign(cur);
    const prim = cur ? BUILTIN_PRIMITIVES.get(cur.name) : null;
    const signed = prim ? prim.signed : !(cur?.name && cur.name.includes('unsigned'));
    let tilId = /** @type {number} */ (TIL_PRIM.I32);
    if (size === 1) tilId = signed ? TIL_PRIM.I8 : TIL_PRIM.U8;
    else if (size === 2) tilId = signed ? TIL_PRIM.I16 : TIL_PRIM.U16;
    else if (size === 4) tilId = signed ? TIL_PRIM.I32 : TIL_PRIM.U32;
    else if (size === 8) tilId = signed ? TIL_PRIM.I64 : TIL_PRIM.U64;
    else if (prim) tilId = prim.tilId;
    eDef.size = size || 4;
    eDef.align = align || eDef.size;
    eDef.signed = signed;
    eDef.underlyingTilId = tilId;
  }

  for (const eDef of enums.values()) {
    resolveEnumUnderlying(eDef);
  }
  for (const rep of compositeReps) getCompositeRepFingerprint(rep);
  // CHCvf: compute layouts for every per-unit rep def, not only the
  // global last def per name, so earlier units' layouts/sizes exist
  // for bound refs and for per-def TID allocation in the IR.
  for (const rep of compositeReps) {
    if (rep.def.layoutState === 'defined') computeCompositeLayout(rep.def);
  }

  return {
    structs,
    unions,
    enums,
    typedefs,
    uncertainTypedefs,
    uncertainTags: new Set([...uncertainTags, ...uncertainEnumTags]),
    uncertainTagKinds: uncertainTags,
    uncertainEnumTags,
    enumDefinitions,
    compositeReps,
    refBindings,
    functions,
    objcClasses,
    defines,
    includes,
    diagnostics,
    abi,
  };
}

export const parseC11Header = parseLocalTypesHeader;

// ---------------------------------------------------------------------------
// Convert Parsed Header -> TIL1 IR
// ---------------------------------------------------------------------------
export function compileParsedHeaderToIr(parsed, {
  packId = 'local-header',
  baseTid = TIL_NS.LOCAL_MIN,
  localTidRelative = false,
} = {}) {
  let nextTid = baseTid;
  const typeNameToTid = new Map();
  const types = [];
  const structLayouts = [];
  const enumDefs = [];

  function allocTid(key, name, desc) {
    if (typeNameToTid.has(key)) return typeNameToTid.get(key);
    const tid = nextTid++;
    typeNameToTid.set(key, tid);
    types.push({ tid, name, ...desc });
    return tid;
  }

  const uncertainTagKinds = parsed.uncertainTagKinds ?? parsed.uncertainTags;
  const enumTagUncertain = ref => parsed.uncertainEnumTags?.has(ref.name) && (ref.kind==='enum' || (ref.kind==='named' && !parsed.typedefs.has(ref.name) && !parsed.structs.has(ref.name) && !parsed.unions.has(ref.name)));
  // PR #9993 CHCvf: allocate TIDs per composite rep (per declaring
  // unit), deduped by resolved-layout fingerprint so identical
  // same-layout independent defs share one TID while differing
  // layouts get distinct TIDs/sizes (mirrors enum reps above).
  // typeNameToTid legacy `struct:<name>` keeps the last rep's TID for
  // unbound fallback refs. Concrete input: a.h `struct S{char}` +
  // b.h `struct S{int,int}` — expected two S TIDs (8 and 64 bits)
  // with fa/fb bound to their own; identical S in both units shares.
  const compositeTidByDef=new Map();
  const compositeLayoutReps=[];
  const allocCompositeKind=(kindTag)=>{
    const kindId=kindTag==='union'?HEX_KIND.UNION:HEX_KIND.STRUCT;
    const sourceMap=kindTag==='union'?parsed.unions:parsed.structs;
    const reps=Array.isArray(parsed.compositeReps)
      ? parsed.compositeReps.filter((r)=>r.kind===kindTag)
      : [...sourceMap.entries()].map(([name,def])=>({kind:kindTag,name,def}));
    for(const rep of reps){
      if(uncertainTagKinds?.has(rep.name))continue;
      const def=rep.def;
      if(!def||compositeTidByDef.has(def))continue;
      const dedupeKey=Array.isArray(parsed.compositeReps)
        ? `${kindTag}:${rep.name}#${rep.fingerprint??''}#${def.size||0}:${def.align||0}:${!!def.layoutUnknown}:${def.layoutState||''}`
        : `${kindTag}:${rep.name}`;
      const tid=allocTid(dedupeKey,rep.name,{
        kind: kindId,
        bits: (def.size || 0) * 8,
        byteSize: def.size || 0,
        qualifiers: 0,
        pointeeTid: 0,
      });
      compositeTidByDef.set(def,tid);
      typeNameToTid.set(`${kindTag}:${rep.name}`,tid);
      compositeLayoutReps.push(rep);
    }
    for(const [name,def] of sourceMap.entries()){
      if(compositeTidByDef.has(def)||uncertainTagKinds?.has(name))continue;
      const tid=allocTid(`${kindTag}:${name}`,name,{
        kind: kindId,
        bits: (def.size || 0) * 8,
        byteSize: def.size || 0,
        qualifiers: 0,
        pointeeTid: 0,
      });
      compositeTidByDef.set(def,tid);
      typeNameToTid.set(`${kindTag}:${name}`,tid);
      compositeLayoutReps.push({kind:kindTag,name,def});
    }
  };
  allocCompositeKind('struct');
  allocCompositeKind('union');
  const enumTidByRep=new Map();
  const enumDefByTid=new Map();
  const allocEnumDef=(key,name,e,items)=>{
    const eSize = e.size || 4;
    const eSigned = e.signed !== undefined ? e.signed : true;
    const eTilId = e.underlyingTilId || (
      eSize === 1 ? (eSigned ? TIL_PRIM.I8 : TIL_PRIM.U8)
        : eSize === 2 ? (eSigned ? TIL_PRIM.I16 : TIL_PRIM.U16)
          : eSize === 8 ? (eSigned ? TIL_PRIM.I64 : TIL_PRIM.U64)
            : (eSigned ? TIL_PRIM.I32 : TIL_PRIM.U32)
    );
    const isNew=!typeNameToTid.has(key);
    const tid = allocTid(key, name, {
      kind: HEX_KIND.SCALAR,
      bits: eSize * 8,
      qualifiers: (eSigned ? TYPE_QUAL.SIGNED : 0) | (e.isBitmask ? TYPE_QUAL.BITMASK : TYPE_QUAL.ENUM),
      pointeeTid: eTilId,
    });
    if (isNew) {
      const enumDef = { tid, name, isBitmask: e.isBitmask, items };
      if (Array.isArray(e.omittedItems) && e.omittedItems.length) enumDef.omittedItems = [...e.omittedItems];
      enumDefs.push(enumDef);
      enumDefByTid.set(tid,enumDef);
    } else if (Array.isArray(e.omittedItems) && e.omittedItems.length) {
      const existing=enumDefByTid.get(tid);
      if (existing) existing.omittedItems=[...new Set([...(existing.omittedItems??[]),...e.omittedItems])];
    }
    return tid;
  };
  // PR #9993 PRRT_kwDOTzQT387B086j: independent units may define the same
  // enum name with different widths/items. Allocate one TID per distinct
  // representative (identical representatives share a TID); bound refs
  // resolve through enumTidByRep instead of the last definition parsed.
  // The legacy by-name key keeps pointing at the last representative for
  // refs that carry no binding (foreign/legacy fallback).
  const enumReps=Array.isArray(parsed.enumDefinitions)?parsed.enumDefinitions:[];
  const enumRepNames=new Set(enumReps.map((r)=>r.name));
  for (const rep of enumReps) {
    if(uncertainTagKinds?.has(rep.name)||rep.uncertain)continue;
    // #10046: 0x8000000000000000ULL remains exact through the enum identity key.
    const keyItems=rep.items.map(({name,value})=>[name,typeof value==='bigint'?value.toString():value]);
    const dedupeKey=`enum:${rep.name}#${JSON.stringify([rep.sig,keyItems,rep.def.isBitmask])}`;
    const tid=allocEnumDef(dedupeKey,rep.name,rep.def,rep.items);
    enumTidByRep.set(rep,tid);
    typeNameToTid.set(`enumRep:${rep.id}`,tid);
  }
  for (const rep of enumReps) {
    const tid=enumTidByRep.get(rep);
    if(tid!==undefined) typeNameToTid.set(`enum:${rep.name}`,tid);
  }
  for (const [name, e] of parsed.enums.entries()) {
    if (enumRepNames.has(name)) continue;
    if(uncertainTagKinds?.has(name)||parsed.uncertainEnumTags?.has(name))continue;
    allocEnumDef(`enum:${name}`,name,e,e.items);
  }

  function resolvePrimTilIdForAbi(primName) {
    const ptrSize = parsed.abi?.ptrSize ?? 8;
    const longSize = parsed.abi?.longSize ?? ptrSize;
    if (primName === 'long' || primName === 'long int' || primName === 'signed long' || primName === 'signed long int') {
      return longSize === 4 ? TIL_PRIM.I32 : TIL_PRIM.I64;
    }
    if (primName === 'unsigned long' || primName === 'unsigned long int') {
      return longSize === 4 ? TIL_PRIM.U32 : TIL_PRIM.U64;
    }
    if (ptrSize === 4) {
      if (primName === 'size_t' || primName === 'uintptr_t' || primName === 'NSUInteger') return TIL_PRIM.U32;
      if (primName === 'ssize_t' || primName === 'ptrdiff_t' || primName === 'intptr_t' || primName === 'NSInteger') return TIL_PRIM.I32;
      if (primName === 'CGFloat') return TIL_PRIM.F32;
    }
    const prim = BUILTIN_PRIMITIVES.get(primName);
    return prim ? prim.tilId : null;
  }

  function directUncertain(ref){
    const binding=parsed.refBindings?.get?.(ref);
    if (binding) return !!binding.uncertain;
    return !!ref && ((ref.kind==='named'&&parsed.uncertainTypedefs?.has(ref.name))||(['struct','union','enum','named'].includes(ref.kind)&&uncertainTagKinds?.has(ref.name))||enumTagUncertain(ref));
  }
  const uncertaintyCache=new Map();
  function byValueUncertain(ref){
    const seen=new Set();let result=false;let boundDetermined=false;
    while(ref&&!(ref.ptrDepth>0)&&!ref.isFuncPtr){
      const binding=parsed.refBindings?.get?.(ref);
      if (binding) {
        boundDetermined=true;
        if (binding.ptrDelta>0) result=false;
        else if (binding.uncertain) result=true;
        else if (binding.kind==='struct'||binding.kind==='union') {
          // CHCvf: the bound def decides; the global last def may be a
          // different unit's clean/unknown def of the same name.
          if(binding.def)result=!!binding.def.layoutUnknown;
          else{
            const mapDef=binding.kind==='struct'?parsed.structs.get(binding.name):parsed.unions.get(binding.name);
            result=!!mapDef?.layoutUnknown;
          }
        }
        break;
      }
      if(directUncertain(ref)){result=true;break;}
      const composite = ref.kind === 'struct' ? parsed.structs.get(ref.name)
        : ref.kind === 'union' ? parsed.unions.get(ref.name)
        : ref.kind === 'named' && !parsed.typedefs.has(ref.name) ? (parsed.structs.get(ref.name) ?? parsed.unions.get(ref.name)) : null;
      if(composite?.layoutUnknown){result=true;break;}
      if(ref.kind!=='named'||!parsed.typedefs.has(ref.name)||seen.has(ref.name))break;
      if(uncertaintyCache.has(ref.name)){result=uncertaintyCache.get(ref.name);break;}
      seen.add(ref.name);ref=parsed.typedefs.get(ref.name);
    }
    if(!boundDetermined)for(const name of seen)uncertaintyCache.set(name,result);
    return result;
  }
  function typeRefToHexTypeId(typeRef, depth = 0) {
    if (!typeRef || depth > 12) return makeHexTypeId({ baseTilId: TIL_PRIM.VOID });
    const ptrDepth = typeRef.ptrDepth || 0;
    const isConst = Boolean(typeRef.isConst);
    const binding=parsed.refBindings?.get?.(typeRef);
    if (binding?.uncertain) return makeHexTypeId({baseTilId:TIL_PRIM.VOID,ptrDepth:binding.ptrDelta??ptrDepth,isConst:Boolean(isConst||binding.isConst)});
    if(directUncertain(typeRef))return makeHexTypeId({baseTilId:TIL_PRIM.VOID,ptrDepth,isConst});
    // PR #9993-funcptr-typedef-identity: a bound funcptr (direct
    // declarator, named/chained FUNC_PTR typedef, enum/struct base)
    // keeps the canonical VOID-base FUNC_PTR encoding of the legacy
    // unbound path — never its return-base kind as a data pointer
    // (e.g. handler_t/cmp_t must stay 0x610001, handler_t* and decayed
    // handler_t[4] params 0x620001). Uncertain bindings handled above
    // stay fail-closed opaque void*.
    if(binding&&(binding.kind==='funcptr'||binding.isFuncPtr)) {
      return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, ptrDepth: Math.max(1,binding.ptrDelta??ptrDepth), isConst: Boolean(isConst||binding.isConst), kindTag: HEX_KIND.FUNC_PTR });
    }
    if (binding&&!binding.uncertain&&!typeRef.isFuncPtr) {
      const bPtr=binding.ptrDelta??ptrDepth;
      const bConst=Boolean(isConst||binding.isConst);
      if (binding.kind==='enum') {
        const tid=enumTidByRep.get(binding.rep)??typeNameToTid.get(`enumRep:${binding.rep.id}`)??typeNameToTid.get(`enum:${binding.name}`)??TIL_PRIM.I32;
        const auxMeta=binding.rep.def?.isBitmask?HEX_SCALAR_AUX.BITMASK:HEX_SCALAR_AUX.ENUM;
        return makeHexTypeId({ baseTilId: tid, ptrDepth: bPtr, isConst: bConst, kindTag: HEX_KIND.SCALAR, auxMeta });
      }
      if (binding.kind==='struct'||binding.kind==='union') {
        const tid=(binding.def?compositeTidByDef.get(binding.def):undefined)??typeNameToTid.get(`${binding.kind}:${binding.name}`)??TIL_PRIM.VOID;
        const kindTag=binding.kind==='union'?HEX_KIND.UNION:HEX_KIND.STRUCT;
        return makeHexTypeId({ baseTilId: tid, ptrDepth: bPtr, isConst: bConst, kindTag });
      }
      if (binding.kind==='primitive') {
        const tilId=resolvePrimTilIdForAbi(binding.name);
        return makeHexTypeId({ baseTilId: tilId??TIL_PRIM.I32, ptrDepth: bPtr, isConst: bConst });
      }
    }
    if (typeRef.isFuncPtr) {
      return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, ptrDepth: Math.max(1, ptrDepth), isConst, kindTag: HEX_KIND.FUNC_PTR });
    }
    if (typeRef.kind === 'primitive') {
      const tilId = resolvePrimTilIdForAbi(typeRef.name);
      return makeHexTypeId({ baseTilId: tilId ?? TIL_PRIM.I32, ptrDepth, isConst });
    }
    if (typeRef.kind === 'struct' || typeRef.kind === 'union') {
      const tid = typeNameToTid.get(`${typeRef.kind}:${typeRef.name}`) ?? TIL_PRIM.VOID;
      const kindTag = typeRef.kind === 'union' ? HEX_KIND.UNION : HEX_KIND.STRUCT;
      return makeHexTypeId({ baseTilId: tid, ptrDepth, isConst, kindTag });
    }
    if (typeRef.kind === 'enum') {
      const tid = typeNameToTid.get(`enum:${typeRef.name}`) ?? TIL_PRIM.I32;
      const e = parsed.enums.get(typeRef.name);
      const auxMeta = e?.isBitmask ? HEX_SCALAR_AUX.BITMASK : HEX_SCALAR_AUX.ENUM;
      return makeHexTypeId({ baseTilId: tid, ptrDepth, isConst, kindTag: HEX_KIND.SCALAR, auxMeta });
    }
    if (typeRef.kind === 'named') {
      const primTilId = resolvePrimTilIdForAbi(typeRef.name);
      if (primTilId !== null) return makeHexTypeId({ baseTilId: primTilId, ptrDepth, isConst });
      if (parsed.typedefs.has(typeRef.name)) {
        const target = parsed.typedefs.get(typeRef.name);
        const merged = {
          ...target,
          ptrDepth: (target.ptrDepth || 0) + ptrDepth,
          isConst: Boolean(target.isConst || isConst),
        };
        return typeRefToHexTypeId(merged, depth + 1);
      }
      if (typeNameToTid.has(`struct:${typeRef.name}`)) {
        return makeHexTypeId({ baseTilId: typeNameToTid.get(`struct:${typeRef.name}`), ptrDepth, isConst, kindTag: HEX_KIND.STRUCT });
      }
      if (typeNameToTid.has(`union:${typeRef.name}`)) {
        return makeHexTypeId({ baseTilId: typeNameToTid.get(`union:${typeRef.name}`), ptrDepth, isConst, kindTag: HEX_KIND.UNION });
      }
      if (typeNameToTid.has(`enum:${typeRef.name}`)) {
        return makeHexTypeId({ baseTilId: typeNameToTid.get(`enum:${typeRef.name}`), ptrDepth, isConst, kindTag: HEX_KIND.SCALAR });
      }
    }
    return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, ptrDepth, isConst });
  }

  function resolveTypeRefBits(typeRef, depth = 0) {
    const ptrBits = (parsed.abi?.ptrSize ?? 8) * 8;
    const longBits = (parsed.abi?.longSize ?? parsed.abi?.ptrSize ?? 8) * 8;
    const longDoubleBits = (parsed.abi?.longDoubleSize ?? 16) * 8;
    if (!typeRef || depth > 12) return ptrBits;
    const scaleArr = (elemBits) => (typeRef.arrayLen != null && typeRef.arrayLen > 0 ? elemBits * typeRef.arrayLen : elemBits);
    if ((typeRef.ptrDepth || 0) > 0 || typeRef.isFuncPtr) return scaleArr(ptrBits);
    if(byValueUncertain(typeRef))return 0;
    const binding=parsed.refBindings?.get?.(typeRef);
    if (binding?.ptrDelta>0) return ptrBits*(binding.arrayLen||1)*(typeRef.arrayLen||1);
    if (binding&&!binding.uncertain&&!typeRef.isFuncPtr) {
      const scale=(binding.arrayLen||1)*(typeRef.arrayLen||1);
      if (binding.kind==='enum') return (binding.rep.def.size||4)*8*scale;
      if (binding.kind==='struct') return ((binding.def?.size??parsed.structs.get(binding.name)?.size??0)*8)*scale;
      if (binding.kind==='union') return ((binding.def?.size??parsed.unions.get(binding.name)?.size??0)*8)*scale;
      if (binding.kind==='primitive') return resolveTypeRefBits({kind:'primitive',name:binding.name,ptrDepth:0,isConst:false,arrayLen:scale},depth+1);
    }
    if (typeRef.kind === 'primitive') {
      if (typeRef.name === 'long double _Complex') return scaleArr(longDoubleBits * 2);
      if (typeRef.name === 'long double') return scaleArr(longDoubleBits);
      if (
        typeRef.name === 'long' || typeRef.name === 'long int' || typeRef.name === 'signed long'
        || typeRef.name === 'signed long int'
        || typeRef.name === 'unsigned long' || typeRef.name === 'unsigned long int'
      ) return scaleArr(longBits);
      const prim = BUILTIN_PRIMITIVES.get(typeRef.name);
      return scaleArr(prim ? prim.size * 8 : 32);
    }
    if (typeRef.kind === 'struct') {
      return scaleArr((parsed.structs.get(typeRef.name)?.size || 0) * 8);
    }
    if (typeRef.kind === 'union') {
      return scaleArr((parsed.unions.get(typeRef.name)?.size || 0) * 8);
    }
    if (typeRef.kind === 'enum') {
      return scaleArr((parsed.enums.get(typeRef.name)?.size || 4) * 8);
    }
    if (typeRef.kind === 'named') {
      if (
        typeRef.name === 'size_t' || typeRef.name === 'ssize_t' || typeRef.name === 'ptrdiff_t'
        || typeRef.name === 'intptr_t' || typeRef.name === 'uintptr_t'
        || typeRef.name === 'id' || typeRef.name === 'SEL' || typeRef.name === 'Class'
        || typeRef.name === 'NSInteger' || typeRef.name === 'NSUInteger' || typeRef.name === 'CGFloat'
      ) {
        return scaleArr(ptrBits);
      }
      const prim = BUILTIN_PRIMITIVES.get(typeRef.name);
      if (prim) return scaleArr(prim.size * 8);
      if (parsed.typedefs.has(typeRef.name)) {
        return scaleArr(resolveTypeRefBits(parsed.typedefs.get(typeRef.name), depth + 1));
      }
      if (parsed.structs.has(typeRef.name)) {
        return scaleArr((parsed.structs.get(typeRef.name)?.size || 0) * 8);
      }
      if (parsed.unions.has(typeRef.name)) {
        return scaleArr((parsed.unions.get(typeRef.name)?.size || 0) * 8);
      }
      if (parsed.enums.has(typeRef.name)) {
        return scaleArr((parsed.enums.get(typeRef.name)?.size || 4) * 8);
      }
    }
    return scaleArr(ptrBits);
  }

  for (const [name, td] of parsed.typedefs.entries()) {
    if(parsed.uncertainTypedefs?.has(name)||byValueUncertain(td))continue;
    if (!typeNameToTid.has(`typedef:${name}`) && !typeNameToTid.has(`struct:${name}`) && !typeNameToTid.has(`union:${name}`) && !typeNameToTid.has(`enum:${name}`)) {
      // The same IR bound applies to a standalone array typedef (#10194 ANA-R8-001).
      const bits = resolveTypeRefBits(td);
      if (!Number.isSafeInteger(bits)) continue;
      const hex = typeRefToHexTypeId(td);
      allocTid(`typedef:${name}`, name, {
        kind: (hex >>> 21) & 0x07,
        bits,
        qualifiers: td.isConst ? TYPE_QUAL.CONST : 0,
        pointeeTid: hex & 0xFFFF,
      });
    }
  }

  // CHCvf: one layout per distinct rep TID (identical reps share),
  // computed from that rep's own members — not the global last def.
  {
    const emittedLayoutTids=new Set();
    for (const rep of compositeLayoutReps) {
      const def=rep.def;
      if (def.layoutState !== 'defined') continue;
      const tid = compositeTidByDef.get(def);
      if (tid === undefined || emittedLayoutTids.has(tid)) continue;
      emittedLayoutTids.add(tid);
      structLayouts.push({
        tid,
        name: rep.name,
        totalSize: def.size,
        members: def.members.map((m) => ({
          offset: m.offset,
          name: m.name,
          hexType: typeRefToHexTypeId(m.type),
          size: m.size,
          bfLsb: m.bfLsb || 0,
          bfWidth: m.bfWidth || 0,
        })),
      });
    }
  }

  const isComplexByValue = (ref, depth = 0) => {
    if (!ref || depth > 12 || (ref.ptrDepth || 0) > 0 || ref.isFuncPtr) return false;
    const binding = parsed.refBindings?.get?.(ref);
    if (binding && !binding.uncertain && binding.ptrDelta > 0) return false;
    if (binding && !binding.uncertain && binding.kind === 'primitive') {
      return binding.name === 'float _Complex' || binding.name === 'double _Complex' || binding.name === 'long double _Complex';
    }
    if (ref.kind === 'primitive') {
      return ref.name === 'float _Complex' || ref.name === 'double _Complex' || ref.name === 'long double _Complex';
    }
    if (ref.kind === 'named' && parsed.typedefs.has(ref.name)) {
      return isComplexByValue(parsed.typedefs.get(ref.name), depth + 1);
    }
    return false;
  };

  const functions = parsed.functions.filter((f) =>
    !byValueUncertain(f.retType) && !isComplexByValue(f.retType)
    && !f.params.some((p) => byValueUncertain(p.type) || isComplexByValue(p.type))
  ).map((f) => ({
    name: f.name,
    retHexType: typeRefToHexTypeId(f.retType),
    paramHexTypes: f.params.map((p) => typeRefToHexTypeId(p.type)),
    flags: f.isVariadic ? SIG_FLAG.VARIADIC : 0,
    fmtArgIdx: 0xFF,
    callConv: CALL_CONV.AAPCS64,
  }));

  const selectors = [];
  for (const cls of parsed.objcClasses) {
    for (const m of cls.methods) {
      if (byValueUncertain(m.retType) || isComplexByValue(m.retType)
        || m.params.some((p) => byValueUncertain(p.type) || isComplexByValue(p.type))) continue;
      const sign = m.isClass ? '+' : '-';
      const selfType = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
      const selType = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_SEL });
      selectors.push({
        name: `${sign}${cls.name}:${m.selector}`,
        retHexType: typeRefToHexTypeId(m.retType),
        paramHexTypes: [selfType, selType, ...m.params.map((p) => typeRefToHexTypeId(p.type))],
        flags: m.isClass ? SIG_FLAG.OBJC_CLASS_METHOD : 0,
        fmtArgIdx: 0xFF,
        callConv: CALL_CONV.AAPCS64,
      });
    }
  }

  return {
    packId,
    isCore: false,
    localTidRelative,
    types,
    functions,
    selectors,
    enums: enumDefs,
    structLayouts,
    diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics.map(d => ({ ...d })) : [],
  };
}

// ---------------------------------------------------------------------------
// §10.2 DeferredHeaderTypeTable (for large headers / il2cpp.h)
// ---------------------------------------------------------------------------
export class DeferredHeaderTypeTable {
  constructor(parsedHeader) {
    this.parsed = parsedHeader;
    this.ir = compileParsedHeaderToIr(parsedHeader, {
      packId: 'deferred-header',
      baseTid: TIL_NS.LOCAL_MIN,
      localTidRelative: false,
    });
    this.funcMap = new Map();
    for (const f of this.ir.functions) this.funcMap.set(f.name, f);
    this.typeMap = new Map();
    for (const t of this.ir.types) this.typeMap.set(t.name, t);
  }

  lookupFunction(name) {
    const f = this.funcMap.get(name);
    if (!f) return null;
    return {
      ...f,
      arity: f.paramHexTypes.length,
      formatFamily: (f.flags >>> 2) & 0x07,
      sigIndex: 0,
    };
  }

  lookupType(name) {
    return this.typeMap.get(name) || null;
  }

  selectForSlot3(symbolHints = new Set(), { maxTypes = 8192, maxFunctions = 4096 } = {}) {
    const hints = symbolHints instanceof Set ? symbolHints : new Set(symbolHints);
    const matchedFuncs = [];
    const restFuncs = [];
    for (const f of this.ir.functions) {
      if (hints.has(f.name) || hints.has(`_${f.name}`)) matchedFuncs.push(f);
      else restFuncs.push(f);
    }
    const selectedFuncs = [...matchedFuncs, ...restFuncs].slice(0, maxFunctions);
    const selectedTypes = this.ir.types.slice(0, maxTypes);
    return {
      ...this.ir,
      types: selectedTypes,
      functions: selectedFuncs,
    };
  }
}
