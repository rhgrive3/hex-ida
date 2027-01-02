/**
 * IDA-style view: a small, exact C expression layer for the last tidy-up.
 *
 * The earlier IDA-style rewrites work on text. This module parses each
 * statement into an expression tree with C types, so a cast can be removed
 * only when C says the value stays the same:
 *
 *   - a cast to the type the operand already has;
 *   - a cast inside `+ - * & | ^ ~ <<` whose result is cut to 32 bits anyway
 *     (`v = (unsigned int)(a + (unsigned int)b);` with an `unsigned int v`);
 *   - `(T *)(unsigned __int64)p` with a pointer `p`;
 *   - a 64-bit local that only ever holds a 32-bit value, or whose reads only
 *     look at the low 32 bits, becomes a 32-bit local (IDA: `int v1; // w8`).
 *
 * A statement that does not parse is left exactly as it is, and every name in
 * it is then treated as "used in an unknown way".
 */

import { containsIdentToken as hasIdent, isIdentCharCode } from './ida-style-lex.js';
import { knownCallSignature } from './call-prototypes.js';
import {
  parseTypeWasm,
  literalTypeWasm,
  tokenizeWasm,
  HEX_EXPR_PARSE_ERROR_SENTINEL,
  tidyExpressionsWasm,
} from './ida-expr-wasm-bridge.js';

const TOKEN_RE = /\s*(?:(0[xX][0-9A-Fa-f]+[uUlL]*(?![.\w])|\d+[uUlL]*(?![.eE\w]))|(0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)[pP][-+]?\d+[fFlL]?(?![.\w])|\d+\.\d*(?:[eE][-+]?\d+)?[fFlL]?|\d+[eE][-+]?\d+[fFlL]?)|("(?:\\.|[^"\\])*")|([A-Za-z_][A-Za-z0-9_]*(?:::~?[A-Za-z_][A-Za-z0-9_]*)*)|(->|\+\+|--|<<=|>>=|<<|>>|<=|>=|==|!=|&&|\|\||[-+*/%&|^]=|[-+*/%&|^~!<>=?:,.()[\]]))/y;

const INT_SPELL = new Map([
  ['unsigned __int64', [64, false]], ['unsigned long long', [64, false]], ['unsigned long', [64, false]],
  ['uint64', [64, false]], ['uint64_t', [64, false]], ['size_t', [64, false]], ['uintptr_t', [64, false]], ['_QWORD', [64, false]], ['pthread_t', [64, false]],
  ['__int64', [64, true]], ['long long', [64, true]], ['long', [64, true]], ['int64_t', [64, true]], ['int64', [64, true]],
  ['ssize_t', [64, true]], ['intptr_t', [64, true]], ['ptrdiff_t', [64, true]],
  ['unsigned int', [32, false]], ['unsigned', [32, false]], ['uint32_t', [32, false]], ['uint32', [32, false]], ['_DWORD', [32, false]],
  ['int', [32, true]], ['signed int', [32, true]], ['int32_t', [32, true]], ['int32', [32, true]],
  ['unsigned __int16', [16, false]], ['unsigned short', [16, false]], ['uint16_t', [16, false]], ['uint16', [16, false]], ['_WORD', [16, false]],
  ['__int16', [16, true]], ['short', [16, true]], ['int16_t', [16, true]], ['int16', [16, true]],
  ['unsigned __int8', [8, false]], ['unsigned char', [8, false]], ['uint8_t', [8, false]], ['uint8', [8, false]], ['_BYTE', [8, false]],
  ['__int8', [8, true]], ['signed char', [8, true]], ['int8_t', [8, true]], ['int8', [8, true]],
  ['unsigned __int128', [128, false]], ['uint128', [128, false]], ['_OWORD', [128, false]], ['__int128', [128, true]],
]);
const TYPE_TOKENS = new Set(['unsigned', 'signed', 'const', 'volatile', 'struct', 'union', 'enum', 'void', 'char', 'short', 'int', 'long', 'float', 'double', 'bool', '_Bool',
  '__int8', '__int16', '__int32', '__int64', '__int128', '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD', 'uint64', 'uint32', 'uint16', 'uint8', 'uint128', 'int64', 'int32', 'int16', 'int8', 'int128',
  'id', 'SEL', 'Class', 'BOOL', '__fastcall', '__cdecl']);

/* ── types ─────────────────────────────────────────────────────────────── */

const UNKNOWN = Object.freeze({ k: 'unknown' });
const intT = (w, s) => ({ k: 'int', w, s });
const I32 = intT(32, true);
const U32 = intT(32, false);
const I64 = intT(64, true);
const U64 = intT(64, false);
const U128 = intT(128, false);
const F32 = Object.freeze({ k: 'float', w: 32 });
const F64 = Object.freeze({ k: 'float', w: 64 });
const CHAR_PTR = Object.freeze({ k: 'ptr', to: 'char' });
const UNKNOWN_PTR = Object.freeze({ k: 'ptr', to: '?' });

const HELPER_SIGS = new Map([
  ['vaddvq_s8', { ret: intT(8, true), params: [U128] }],
  ['vaddvq_s16', { ret: intT(16, true), params: [U128] }],
  ['vaddvq_s32', { ret: I32, params: [U128] }],
  ['vaddvq_s64', { ret: I64, params: [U128] }],
  ['vaddvq_u8', { ret: intT(8, false), params: [U128] }],
  ['vaddvq_u16', { ret: intT(16, false), params: [U128] }],
  ['vaddvq_u32', { ret: U32, params: [U128] }],
  ['vaddvq_u64', { ret: U64, params: [U128] }],
  ['__hex_u32_to_f32', { ret: F32, params: [U32] }],
  ['__hex_u64_to_f64', { ret: F64, params: [U64] }],
  ['__hex_f32_to_u32', { ret: U32, params: [F32] }],
  ['__hex_f64_to_u64', { ret: U64, params: [F64] }],
  ['__builtin_clzll', { ret: I32, params: [U64] }],
  ['__builtin_clz', { ret: I32, params: [U32] }],
  ['__builtin_ctzll', { ret: I32, params: [U64] }],
  ['__builtin_ctz', { ret: I32, params: [U32] }],
  ['__builtin_popcountll', { ret: I32, params: [U64] }],
  ['__builtin_popcount', { ret: I32, params: [U32] }],
  ['__builtin_bswap32', { ret: U32, params: [U32] }],
  ['__builtin_bswap64', { ret: U64, params: [U64] }],
  ['pthread_create', { ret: I32, params: [{ k: 'ptr', to: 'pthread_t' }, { k: 'ptr', to: 'pthread_attr_t' }, { k: 'ptr', to: 'fn' }, { k: 'ptr', to: 'void' }] }],
  ['pthread_join', { ret: I32, params: [U64, { k: 'ptr', to: 'void*' }] }],
  ['_setjmp', { ret: I32 }],
  ['setjmp', { ret: I32 }],
  ['sigsetjmp', { ret: I32 }],
  ['fileno', { ret: I32, params: [{ k: 'ptr', to: 'FILE' }] }],
]);
const ZERO_EQ_INT_CALLS = new Set(['mprotect', 'munmap', 'mlock', 'munlock', 'msync', 'pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_mutex_init', 'pthread_mutex_destroy', 'pthread_cond_wait', 'pthread_cond_signal', 'pthread_cond_broadcast']);
const NEON_VEC_RE = /^v(?:add|sub|mul|and|orr|eor|bic|min|max|abs|neg|shl|shr|mov|dup|zip|uzp|trn|ext|rev|tbl|cnt|clz|cls)q?_[su](?:8|16|32|64)$/;
const FIXED_VARIADIC_PARAMS = new Map([
  ['__printf_chk', [I32]],
  ['__fprintf_chk', [null, I32]],
  ['__sprintf_chk', [null, I32, U64]],
  ['__snprintf_chk', [null, U64, I32, U64]],
]);
const CALL_RET_TYPE = new Map([
  ['int', I32],
  ['long', I64],
  ['size', U64],
  ['ptr', { k: 'ptr', to: 'void' }],
  ['float', F32],
  ['double', F64],
]);

const PARSE_TYPE_CACHE = new Map();
const LITERAL_TYPE_CACHE = new Map();
const CMP_LOGIC_OPS = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||']);
const CMP_OPS = new Set(['==', '!=', '<', '>', '<=', '>=']);
const REL_OPS = new Set(['<', '>', '<=', '>=']);
const MODULAR_BIN_OPS = new Set(['+', '-', '*', '&', '|', '^', '<<']);
const ARITH_BIT_OPS = new Set(['+', '-', '*', '&', '|', '^']);
const COMPOUND_MOD_OPS = new Set(['=', '+=', '-=', '*=', '&=', '|=', '^=']);
const COMPOUND_LOW_OPS = new Set(['=', '+=', '-=', '*=', '&=', '|=', '^=', '<<=']);
const UAC_OPS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '==', '!=', '<', '>', '<=', '>=']);
const FLOAT_BIN_OPS = new Set(['+', '-', '*', '/', '==', '!=', '<', '>', '<=', '>=']);
const KNOWN_INT_RET_RE = /^(?:strcmp|strncmp|memcmp|printf|fprintf|sprintf|snprintf|vprintf|vfprintf|vsprintf|vsnprintf|scanf|fscanf|sscanf|puts|fputs|fputc|putc|putchar|fgetc|getc|getchar|ungetc|fclose|fflush|fseek|fgetpos|fsetpos|feof|ferror|remove|rename|atoi|abs|rand|system|is(?:alpha|digit|alnum|space|upper|lower|xdigit|punct|print|graph|cntrl|blank)|to(?:lower|upper))$/;
const LIT_NUM_RE = /^(0[xX][0-9A-Fa-f]+|\d+)([uUlL]*)$/;
const LIT_PREFIX_RE = /^(0[xX][0-9A-Fa-f]+|\d+)/;
const ZERO_LIT_RE = /^0[uUlL]*$/;
const ONE_LIT_RE = /^1[uUlL]*$/;
const SUB_CALL_RE = /^sub_[0-9A-Fa-f]+$/;
const GLOBAL_ADDR_RE = /^global_[0-9A-Fa-f]+$/;
const HEXLIT_RE = /^__hexlit\d+__$/;
const FN_PTR_TYPE_RE = /\(\s*\*\s*\)\s*\(/;
const FN_PTR_RET_RE = /^(.+?)\s*\(\s*\*\s*\)\s*\(/;
const ARRAY_DECL_RE = /^((?:unsigned |signed )?[A-Za-z_][A-Za-z0-9_ ]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\[\d+\](?:\s*=\s*\{[^}]*\})?;$/;

/** Type from its spelling: `unsigned int`, `_DWORD *`, `char`. */
export function parseType(text) {
  const key = String(text);
  const cached = PARSE_TYPE_CACHE.get(key);
  if (cached) return cached;
  const wasmRes = parseTypeWasm(key);
  if (wasmRes != null) {
    if (PARSE_TYPE_CACHE.size < 4096) PARSE_TYPE_CACHE.set(key, wasmRes);
    return wasmRes;
  }
  const t = key.replace(/\bconst\b|\bvolatile\b/g, ' ').replace(/\s+/g, ' ').replace(/\s*\*/g, '*').trim();
  let res;
  if (FN_PTR_TYPE_RE.test(t)) res = Object.freeze({ k: 'ptr', to: 'fn' });
  else if (t.endsWith('*')) res = Object.freeze({ k: 'ptr', to: t.slice(0, -1).trim() });
  else if (t === 'float') res = F32;
  else if (t === 'double') res = F64;
  else {
    const s = INT_SPELL.get(t);
    res = s ? Object.freeze(intT(s[0], s[1])) : Object.freeze({ k: 'other', name: t });
  }
  if (PARSE_TYPE_CACHE.size < 4096) PARSE_TYPE_CACHE.set(key, res);
  return res;
}

const sameType = (a, b) => a.k === b.k && (
  a.k === 'int' ? a.w === b.w && a.s === b.s
    : a.k === 'ptr' ? (a.to === b.to || (a.to !== '?' && b.to !== '?' && a.to !== 'fn' && b.to !== 'fn' && a.to !== '_BYTE' && b.to !== '_BYTE' && sameType(parseType(a.to), parseType(b.to))))
      : a.k === 'float' ? a.w === b.w : false
);
const isInt = (t) => t.k === 'int';
const promote = (t) => (isInt(t) && t.w < 32 ? I32 : t);

function arith(a, b) {
  if (!isInt(a) || !isInt(b)) return UNKNOWN;
  const x = promote(a);
  const y = promote(b);
  if (x.s === y.s) return intT(Math.max(x.w, y.w), x.s);
  const [u, s] = x.s ? [y, x] : [x, y];
  if (u.w >= s.w) return intT(u.w, false);
  return intT(s.w, true);
}

function literalType(text) {
  const cached = LITERAL_TYPE_CACHE.get(text);
  if (cached) return cached;
  const wasmRes = literalTypeWasm(text);
  if (wasmRes != null) {
    if (wasmRes.k !== 'unknown' && LITERAL_TYPE_CACHE.size < 4096) LITERAL_TYPE_CACHE.set(text, wasmRes);
    return wasmRes;
  }
  const m = LIT_NUM_RE.exec(text);
  if (!m) return UNKNOWN;
  const v = BigInt(m[1]);
  const suf = m[2].toLowerCase();
  const hex = m[1].length > 1 && (m[1][1] === 'x' || m[1][1] === 'X');
  const u = suf.includes('u');
  const l = suf.includes('l');
  let res;
  if (!l && !u && v < 2n ** 31n) res = I32;
  else if (!l && (u || hex) && v < 2n ** 32n) res = U32;
  else if (!u && v < 2n ** 63n) res = I64;
  else res = U64;
  if (LITERAL_TYPE_CACHE.size < 4096) LITERAL_TYPE_CACHE.set(text, res);
  return res;
}

// Prove only the actual effective integer type of a parsed expression. Unlike
// the display type heuristics, unknown names/calls and member types are not
// evidence. LP64 integer promotions and usual arithmetic conversions apply.
// REG-IDA-FORWARD-CONVERSION (#10314): *p at a uint32_t *p and si + 1
// at int si can substitute a same-type assignment; u32 -> u64 cannot.
export function provenForwardIntegerType(expr, destType, types, arrayTypes, returns) {
  if (expr.length > 1024 || /\bvolatile\b/.test(expr)) return false;
  // A cast or Boolean result may hide an unknown/volatile operand type.
  for (const [name,type] of [...types,...arrayTypes]) {
    if (/\bvolatile\b/.test(type) && hasIdent(expr,name)) return false;
  }
  // C's distinct long and long long have equal width under LP64. Keep
  // rank families, including uncertain typedef families, separate.
  const family = text => {
    const t = text.replace(/\bconst\b/g,'').replace(/\s+/g,' ').trim();
    if (/^(?:unsigned )?long(?: int)?$/.test(t)) return 'long';
    if (/^(?:unsigned )?long long(?: int)?$/.test(t)) return 'long-long';
    if (/^(?:u?int64(?:_t)?)$/.test(t)) return 'fixed64';
    if (/^(?:unsigned )?__int64$|^_QWORD$/.test(t)) return 'ida64';
    return t;
  };
  const declared = (text) => {
    if (!text || /\bvolatile\b|^char$/.test(text.trim())) return UNKNOWN;
    const type = parseType(text);
    return isInt(type) && type.w === 64 ? {...type, family:family(text)} : type;
  };
  const computation = (a,b) => {
    const type = arith(a,b);
    if (!isInt(type) || type.w !== 64) return type;
    if (a.w === 64 && b.w === 64 && a.family !== b.family) return UNKNOWN;
    const f = a.w === 64 ? a.family : b.family;
    return f ? {...type,family:f} : UNKNOWN;
  };
  const infer = (n, depth = 0) => {
    if (!n || depth > 24) return UNKNOWN;
    const get = x => infer(x, depth + 1);
    switch (n.k) {
      case 'num':
        // Reject octal and unsuffixed values not representable in the C
        // candidate types rather than relying on JS BigInt token coercion.
        const lit = /^(0[xX][0-9a-fA-F]+|0|[1-9][0-9]*)([uU]?[lL]{0,2}|[lL]{1,2}[uU])$/.exec(n.text);
        if (!lit) return UNKNOWN;
        const val = BigInt(lit[1]);
        if (val > 0xffffffffffffffffn || (!/^0x/i.test(lit[1]) && !/[uU]/.test(lit[2]) && val > 0x7fffffffffffffffn)) return UNKNOWN;
        const type = literalType(n.text);
        return isInt(type) && type.w === 64 ? {...type,family:/ll/i.test(lit[2]) ? 'long-long' : 'long'} : type;
      case 'id': {
        const elem = arrayTypes.get(n.name);
        return elem ? declared(elem + ' *') : declared(types.get(n.name));
      }
      case 'cast': return declared(n.type);
      case 'idx': {
        const t = get(n.e);
        return t.k === 'ptr' ? declared(t.to) : UNKNOWN;
      }
      case 'un': {
        const t = get(n.e);
        if (n.op === '*') return t.k === 'ptr' ? declared(t.to) : UNKNOWN;
        if (n.op === '!') return t.k === 'unknown' || t.k === 'other' ? UNKNOWN : I32;
        return ['+','-','~'].includes(n.op) && isInt(t) ? promote(t) : UNKNOWN;
      }
      case 'bin': {
        const a = get(n.l), b = get(n.r);
        if (CMP_LOGIC_OPS.has(n.op)) return [a,b].every(t=>['int','ptr','float'].includes(t.k)) ? I32 : UNKNOWN;
        if (!isInt(a) || !isInt(b)) return UNKNOWN;
        return n.op === '<<' || n.op === '>>' ? promote(a) : computation(a,b);
      }
      case 'tern': return computation(get(n.a),get(n.b));
      case 'call': return n.f.k === 'id' && !types.has(n.f.name) && !arrayTypes.has(n.f.name) ? declared(returns.get(n.f.name)) : UNKNOWN;
      default: return UNKNOWN;
    }
  };
  try {
    const t = infer(parseExpr(expr, name => types.has(name) || arrayTypes.has(name)));
    const d = declared(destType);
    if (!isInt(t) || !isInt(d) || t.w !== d.w || t.s !== d.s) return 0;
    // 2: same C type family; 1: same complete value domain, but a
    // rank-observing use must retain the destination declaration.
    return t.w !== 64 || t.family === d.family ? 2 : 1;
  } catch (err) {
    if (!(err instanceof ParseError)) throw err;
    return false;
  }
}

// REG-IDA-FORWARD-EVALUATION (#10314): prove a read-only, unconditional
// value use. A type match alone does not permit replacing an lvalue, an
// unevaluated operand or changing the ordering of observations. For a
// relocated call, every other operand must be a literal. A pure memory
// read may also cross a local nonvolatile scalar read, never a global or
// another memory read. Unknown syntax/declarations are not evidence.
export function provenEvaluatedForwardUse(expr, name, types, returns, ordering, isAddressTaken) {
  if (expr.length > 1024) return false;
  const literal = (n, depth = 0) => n && depth <= 24 && (['num','fnum','str'].includes(n.k) ||
    n.k === 'cast' && literal(n.e,depth+1) || n.k==='un' && ['+','-','~','!'].includes(n.op) && literal(n.e,depth+1));
  const localScalar = n => n?.k==='id' && types.has(n.name) && !isAddressTaken(n.name) && !/\bvolatile\b/.test(types.get(n.name)) &&
    ['int','ptr','float'].includes(parseType(types.get(n.name)).k);
  // Even a pure expression must not move into an opaque sibling that can
  // mutate the value it originally read. These are non-observing operands.
  const other = n => literal(n) || ordering !== 'call' && localScalar(n) ||
    ordering === 'pure' && pureValue(n);
  const pureValue = (n, depth=0) => n && depth<=24 && (literal(n) || localScalar(n) ||
    n.k==='cast' && pureValue(n.e,depth+1) || n.k==='un' && ['+','-','~','!'].includes(n.op) && pureValue(n.e,depth+1) ||
    n.k==='bin' && !['&&','||'].includes(n.op) && pureValue(n.l,depth+1) && pureValue(n.r,depth+1));
  const find = (n, depth = 0) => {
    if (!n || depth > 24) return false;
    const child = x => find(x,depth+1);
    switch(n.k) {
      case 'id': return n.name === name;
      case 'cast': return child(n.e);
      case 'un': return ['+','-','~','!','*'].includes(n.op) && child(n.e);
      case 'bin': return !['&&','||'].includes(n.op) && ((child(n.l) && other(n.r)) || (child(n.r) && other(n.l)));
      // A plain store to a named object assigns after its RHS evaluation.
      // A compound store additionally reads the LHS; that read must be
      // non-observing. Never substitute into an assignment's LHS.
      case 'asg': return n.l.k==='id' && n.l.name !== name && child(n.r) && (n.op==='=' || other(n.l));
      case 'idx': return (child(n.e) && other(n.i)) || (child(n.i) && other(n.e));
      case 'call': {
        if(n.f.k!=='id' || n.f.name.startsWith('__builtin_') || types.has(n.f.name) || !returns.get(n.f.name)) return false;
        return n.args.some((arg,i)=>child(arg) && n.args.every((sibling,j)=>i===j || other(sibling)));
      }
      default: return false;
    }
  };
  try { return find(parseExpr(expr,n=>types.has(n))); }
  catch(err) { if (!(err instanceof ParseError)) throw err; return false; }
}

/* ── parser ────────────────────────────────────────────────────────────── */

class ParseError extends Error {}
const fail = () => { throw new ParseError(); };

function tokenize(s) {
  const wasmToks = tokenizeWasm(s);
  if (wasmToks === HEX_EXPR_PARSE_ERROR_SENTINEL) fail();
  if (wasmToks != null) return wasmToks;
  const out = [];
  // #9993 A34: TOKEN_RE consumes Unicode space before a token, but not
  // after the last one ('name + 2\u3000'). Stop at the same whitespace
  // boundary as JS \s. Preserve quoted text (ida-expr.test.mjs: JS display).
  const len = s.trimEnd().length;
  let at = 0;
  while (at < len) {
    while (at < len && s.charCodeAt(at) <= 32) at++;
    if (at >= len) break;
    TOKEN_RE.lastIndex = at;
    const m = TOKEN_RE.exec(s);
    if (!m || m.index !== at) fail();
    at = TOKEN_RE.lastIndex;
    if (m[1]) out.push({ t: 'num', v: m[1] });
    else if (m[2]) out.push({ t: 'fnum', v: m[2] });
    else if (m[3]) out.push({ t: 'str', v: m[3] });
    else if (m[4]) out.push({ t: 'id', v: m[4] });
    else out.push({ t: 'op', v: m[5] });
  }
  return out;
}

const BIN_PREC = new Map([
  ['||', 4], ['&&', 5], ['|', 6], ['^', 7], ['&', 8], ['==', 9], ['!=', 9],
  ['<', 10], ['>', 10], ['<=', 10], ['>=', 10], ['<<', 11], ['>>', 11],
  ['+', 12], ['-', 12], ['*', 13], ['/', 13], ['%', 13],
]);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

function parseExpr(text, isVar) {
  const toks = tokenize(text);
  let i = 0;
  let depth = 0;
  const MAX_PARSE_DEPTH = 256;
  const guard = (fn) => {
    if (++depth > MAX_PARSE_DEPTH) fail();
    try { return fn(); } finally { depth--; }
  };
  const peek = (o = 0) => toks[i + o];
  const isOp = (v, o = 0) => peek(o)?.t === 'op' && peek(o).v === v;
  const take = (v) => { if (!isOp(v)) fail(); i++; };
  const typeAhead = () => {
    // `(` type-name `)`
    let j = i + 1;
    let words = 0;
    let plain = 0; // other names: a type only when a `*` follows (`(FILE *)`)
    while (toks[j]?.t === 'id' && !isVar(toks[j].v)) {
      const v = toks[j].v;
      if (TYPE_TOKENS.has(v) || /_t$|^_[A-Z]+WORD$|^_BOOL\d$/.test(v) || toks[j - 1]?.v === 'struct') words++;
      else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) && !/^__hexlit\d+__$/.test(v)) plain++;
      else break;
      j++;
    }
    if (!words && !plain) return -1;
    let stars = 0;
    while (toks[j]?.t === 'op' && toks[j].v === '*') { j++; stars++; }
    // Function-pointer cast: `(ret (*)(args...))`
    if (toks[j]?.t === 'op' && toks[j].v === '(' && toks[j + 1]?.t === 'op' && toks[j + 1].v === '*') {
      let k = j + 2;
      while (toks[k]?.t === 'op' && toks[k].v === '*') k++;
      if (toks[k]?.t === 'op' && toks[k].v === ')' && toks[k + 1]?.t === 'op' && toks[k + 1].v === '(') {
        k += 2;
        let depth = 1;
        while (k < toks.length && depth > 0) {
          if (toks[k].t === 'op' && toks[k].v === '(') depth++;
          else if (toks[k].t === 'op' && toks[k].v === ')') depth--;
          k++;
        }
        if (depth === 0 && toks[k]?.t === 'op' && toks[k].v === ')') return k;
      }
      return -1;
    }
    if (plain && (!stars || plain + words > 3)) return -1;
    return toks[j]?.t === 'op' && toks[j].v === ')' ? j : -1;
  };
  const primary = () => {
    const tk = peek();
    if (!tk) fail();
    if (tk.t === 'num') { i++; return { k: 'num', text: tk.v }; }
    if (tk.t === 'fnum') { i++; return { k: 'fnum', text: tk.v }; }
    if (tk.t === 'str') { i++; return { k: 'str', text: tk.v }; }
    if (tk.t === 'id') {
      if (TYPE_TOKENS.has(tk.v) && tk.v !== 'id') fail();
      i++;
      return { k: 'id', name: tk.v };
    }
    if (isOp('(')) {
      i++;
      const e = guard(expr);
      take(')');
      return e;
    }
    return fail();
  };
  const postfix = () => {
    let e = primary();
    for (;;) {
      if (isOp('(')) {
        i++;
        const args = [];
        if (!isOp(')')) {
          for (;;) { args.push(guard(assign)); if (isOp(',')) { i++; continue; } break; }
        }
        take(')');
        e = { k: 'call', f: e, args };
      } else if (isOp('[')) {
        i++;
        const ix = guard(expr);
        take(']');
        e = { k: 'idx', e, i: ix };
      } else if (isOp('.') || isOp('->')) {
        const op = peek().v;
        i++;
        if (peek()?.t !== 'id') fail();
        e = { k: 'mem', op, e, name: peek().v };
        i++;
      } else if (isOp('++') || isOp('--')) {
        e = { k: 'post', op: peek().v, e };
        i++;
      } else break;
    }
    return e;
  };
  const unary = () => {
    if (isOp('(')) {
      const close = typeAhead();
      if (close > 0) {
        const rawType = toks.slice(i + 1, close).map((t) => t.v).join(' ');
        const isFnPtr = /\( \*/.test(rawType);
        const typeText = isFnPtr
          ? rawType.replace(/\(\s*\*\s*\)\s*\(/g, '(*)(').replace(/\s*,\s*/g, ', ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s+\*/g, ' *').replace(/\* \*/g, '**').replace(/\* \(\*\)/g, '*(*)').trim()
          : rawType.replace(/\s*\*\s*/g, ' *').replace(/\* \*/g, '**').replace(/\s+\*/g, ' *').trim();
        i = close + 1;
        return { k: 'cast', type: typeText, e: guard(unary) };
      }
    }
    for (const op of ['-', '+', '~', '!', '*', '&', '++', '--']) {
      if (isOp(op)) { i++; return { k: 'un', op, e: guard(unary) }; }
    }
    if (peek()?.t === 'id' && peek().v === 'sizeof') {
      i++;
      if (isOp('(') && peek(1)?.t === 'id' && isOp(')', 2)) {
        const name = peek(1).v;
        i += 3;
        return { k: 'sizeof', name };
      }
      fail();
    }
    return postfix();
  };
  const binary = (minPrec) => {
    let l = unary();
    for (;;) {
      const tk = peek();
      if (tk?.t !== 'op') break;
      const p = BIN_PREC.get(tk.v);
      if (p == null || p < minPrec) break;
      i++;
      const r = guard(() => binary(p + 1));
      l = { k: 'bin', op: tk.v, l, r };
    }
    return l;
  };
  const ternary = () => {
    const c = binary(4);
    if (!isOp('?')) return c;
    i++;
    const a = guard(assign);
    take(':');
    const b = guard(ternary);
    return { k: 'tern', c, a, b };
  };
  const assign = () => {
    const l = ternary();
    const tk = peek();
    if (tk?.t === 'op' && ASSIGN_OPS.has(tk.v)) {
      // Guard (REG-TYPED-DECL-AS-PRODUCT): a nested declaration
      // `hex_s_1 *s = (hex_s_1 *)v;` read as the product `hex_s_1 * s` being
      // assigned, and came out as `(hex_s_1 * s) = ...`. No operator result is
      // an lvalue, so such text is not an expression: leave it as written.
      // Regression: tests/decompiler/ida-nested-typed-decl.test.mjs
      if (l.k === 'bin' || l.k === 'tern') fail();
      i++;
      return { k: 'asg', op: tk.v, l, r: guard(assign) };
    }
    return l;
  };
  const expr = () => assign();
  const e = expr();
  if (i !== toks.length) fail();
  return e;
}

/* ── printer ───────────────────────────────────────────────────────────── */

const prec = (n) => {
  switch (n.k) {
    case 'asg': return 2;
    case 'tern': return 3;
    case 'bin': return BIN_PREC.get(n.op);
    case 'cast': case 'un': return 15;
    default: return 16;
  }
};
const FAMILY = (op) => (['<<', '>>'].includes(op) ? 'shift' : ['&', '|', '^'].includes(op) ? 'bit' : ['&&', '||'].includes(op) ? 'logic' : 'other');

function print(n) {
  const wrap = (child, need) => (need ? `(${print(child)})` : print(child));
  switch (n.k) {
    case 'num': case 'fnum': case 'str': return n.text;
    case 'id': return n.name;
    case 'sizeof': return `sizeof(${n.name})`;
    case 'cast': return `(${n.type})${wrap(n.e, prec(n.e) < 15)}`;
    case 'un': {
      const inner = wrap(n.e, prec(n.e) < 15);
      // `- -x`, `& &x`: keep the tokens apart
      return `${n.op}${(n.op === '-' || n.op === '+' || n.op === '&') && inner.startsWith(n.op) ? ' ' : ''}${inner}`;
    }
    case 'post': return `${wrap(n.e, prec(n.e) < 16)}${n.op}`;
    case 'call': return `${wrap(n.f, prec(n.f) < 16)}(${n.args.map(print).join(', ')})`;
    case 'idx': return `${wrap(n.e, prec(n.e) < 16)}[${print(n.i)}]`;
    case 'mem': return `${wrap(n.e, prec(n.e) < 16)}${n.op}${n.name}`;
    case 'tern': return `${wrap(n.c, prec(n.c) <= 3)} ? ${wrap(n.a, prec(n.a) <= 2)} : ${wrap(n.b, prec(n.b) < 3)}`;
    case 'asg': return `${wrap(n.l, prec(n.l) < 15)} ${n.op} ${wrap(n.r, prec(n.r) < 2)}`;
    case 'bin': {
      const p = BIN_PREC.get(n.op);
      const fam = FAMILY(n.op);
      // C precedence, plus parentheses where readers often misread it:
      // additive arithmetic inside a shift, mixed bit operators, mixed && / ||
      const needs = (c, right) => {
        const cp = prec(c);
        if (cp < p || (right && cp === p)) return true;
        if (c.k !== 'bin') return false;
        const cf = FAMILY(c.op);
        if (fam === 'logic' || cf === 'logic') return fam === 'logic' && cf === 'logic' && c.op !== n.op;
        // As in the native printer, products bind more tightly than shifts.
        if (fam === 'shift' && (c.op === '*' || c.op === '/' || c.op === '%')) return false;
        if (cf !== fam && (cf === 'shift' || cf === 'bit' || fam === 'shift' || fam === 'bit')) return true;
        if (fam === 'bit' && cf === 'bit' && c.op !== n.op) return true;
        return false;
      };
      return `${wrap(n.l, needs(n.l, false))} ${n.op} ${wrap(n.r, needs(n.r, true))}`;
    }
    default: return fail();
  }
}

/* ── statements ────────────────────────────────────────────────────────── */

// Statement shapes the layer understands; everything else is opaque.
// #9993 A34: retain CR and LF as boundaries. Keep U+2028/U+2029 in
// the expression for the tokenizer: otherwise e.g. return (x\u2028+ 2);
// is mistaken for a call to "return". Do not normalize inside quotes.
const SHAPES = [
  { re: /^return\s+([^\r\n]+);$/, kind: 'return' },
  { re: /^((?:(?:\}\s*)?else\s+)?if)\s*\(([^\r\n]+)\)(\s*\{)?$/, kind: 'if' },
  { re: /^while\s*\(([^\r\n]+)\)(\s*\{)?$/, kind: 'while' },
  { re: /^(\}\s*)?while\s*\(([^\r\n]+)\);$/, kind: 'dowhile' },
  { re: /^switch\s*\(([^\r\n]+)\)(\s*\{)?$/, kind: 'switch' },
];
const NO_EXPR_RE = /^(?:\{|\}|\}\s*else\s*\{|else\s*\{|do\s*\{|break;|continue;|return;|goto\s+\w+;|[A-Za-z_]\w*:|case\s+[-\w]+:|default:)$/;

function parseStatement(code, isVar) {
  if (NO_EXPR_RE.test(code)) return { kind: 'none' };
  const cm = /^((?:case\s+[^:]+|default):)\s+([^\r\n]+)$/.exec(code);
  if (cm) {
    const rest = cm[2].trim();
    if (NO_EXPR_RE.test(rest)) return { kind: 'none' };
    const rm = /^return\s+([^\r\n]+);$/.exec(rest);
    if (rm) return { kind: 'case-return', head: cm[1], e: parseExpr(rm[1], isVar) };
    if (/;$/.test(rest) && !/^(?:if|while|for|do|switch|else|case|default)\b/.test(rest)) {
      return { kind: 'case-expr', head: cm[1], e: parseExpr(rest.slice(0, -1), isVar) };
    }
    return null;
  }
  const fm = /^for\s*\(([^;]*);([^;]*);([^;]*)\)(\s*\{)?$/.exec(code);
  if (fm) {
    const init = fm[1].trim() ? parseExpr(fm[1].trim(), isVar) : null;
    const cond = fm[2].trim() ? parseExpr(fm[2].trim(), isVar) : null;
    const step = fm[3].trim() ? parseExpr(fm[3].trim(), isVar) : null;
    return { kind: 'for', init, cond, step, tail: fm[4] ?? '' };
  }
  for (const s of SHAPES) {
    const m = s.re.exec(code);
    if (!m) continue;
    const text = (s.kind === 'if' || s.kind === 'dowhile') ? m[2] : m[1];
    // the regex is greedy; the expression must still be one balanced unit
    const e = parseExpr(text, isVar);
    const spaced = /^\s/.test(text) && /\s$/.test(text);
    const head = s.kind === 'if' ? m[1] : s.kind === 'dowhile' ? (m[1] ?? '') : null;
    const tail = s.kind === 'if' ? (m[3] ?? '') : (s.kind === 'while' || s.kind === 'switch') ? (m[2] ?? '') : '';
    return { kind: s.kind, head, tail, spaced, e };
  }
  if (/;$/.test(code) && !/^(?:if|while|for|do|switch|else|case|default)\b/.test(code)) {
    return { kind: 'expr', e: parseExpr(code.slice(0, -1), isVar) };
  }
  return null;
}

function printStatement(st) {
  if (st.kind === 'for') {
    const a = st.init ? print(st.init) : '';
    const b = st.cond ? print(st.cond) : '';
    const c = st.step ? print(st.step) : '';
    return `for (${a}; ${b}; ${c})${st.tail ?? ' {'}`;
  }
  const e = st.e ? print(st.e) : '';
  const pad = st.spaced ? ' ' : '';
  const tail = st.tail ?? ' {';
  switch (st.kind) {
    case 'return': return `return ${e};`;
    case 'case-return': return `${st.head} return ${e};`;
    case 'case-expr': return `${st.head} ${e};`;
    case 'if': return `${st.head} (${pad}${e}${pad})${tail}`;
    case 'while': return `while (${pad}${e}${pad})${tail}`;
    case 'dowhile': return `${st.head ?? '} '}while (${pad}${e}${pad});`;
    case 'switch': return `switch (${pad}${e}${pad})${tail}`;
    case 'expr': return `${e};`;
    default: return null;
  }
}

// #9993 A34: keep initializers and declaration rewrites in sync. Pass a
// callback when replacing it; a literal "$&" is text, not a JS replacement.
const DECL_RE = /^((?:(?:const|unsigned|signed|struct)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:__int64|int|long|char|short|__int8|__int16|__int128))*)\s*(\**)\s*([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(?:\s*=\s*([^\r\n]+))?;$/;

/* ── the pass ──────────────────────────────────────────────────────────── */

const isModular = (n) => (n.k === 'bin' && MODULAR_BIN_OPS.has(n.op)) || (n.k === 'un' && (n.op === '-' || n.op === '~'));

/**
 * Tidies casts and local widths over the function-body records `recs`.
 * `decls` are declaration records, `params` maps parameter names to type text,
 * `ret` is the return type text. Records are changed in place; returns the
 * number of changed statements.
 */
export function tidyExpressions({ recs, declRecs, params, ret, sigRec, globalTypes = null, reexecutable = false, useWasm = true }) {
  const wasmChanged = useWasm === false ? null : tidyExpressionsWasm({ recs, declRecs, params, ret, sigRec, globalTypes, reexecutable });
  if (wasmChanged !== null) return wasmChanged;
  // declared types
  const vars = new Map();
  for (const [name, t] of params) vars.set(name, { name, type: parseType(t), param: true, rec: null });
  const declOf = new Map();
  const arrays = new Map();
  const arrayRecs = new Map();
  const arrayDeclRecs = new Set();
  for (const r of recs) {
    // `unsigned __int8 stack_buf[40] = {0};`: in an expression the array is a pointer
    const code = r.code ?? '';
    if (!code || code.startsWith('return ') || code.startsWith('goto ') || code.startsWith('case ')) continue;
    const am = ARRAY_DECL_RE.exec(code);
    if (am) {
      const elemType = am[1].trim();
      const firstWord = elemType.split(/\s+/)[0];
      if (TYPE_TOKENS.has(firstWord) || /_t$|^_[A-Z]+WORD$/.test(firstWord)) {
        arrays.set(am[2], Object.freeze({ k: 'ptr', to: elemType }));
        arrayRecs.set(am[2], { rec: r, elemType });
        arrayDeclRecs.add(r);
      }
    }
  }
  for (const r of declRecs) {
    const m = DECL_RE.exec(r.code);
    if (!m || m[4]) continue;
    vars.set(m[3], { name: m[3], type: parseType(`${m[1]} ${m[2]}`), param: false, rec: r, init: m[5] ?? null, typeText: `${m[1]}${m[2] ? ' ' + m[2] : ''}` });
    declOf.set(r, m[3]);
  }
  const isVar = (n) => vars.has(n);
  const retType = parseType(ret ?? 'void');
  const selfNameMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(sigRec?.code ?? '');
  const selfName = selfNameMatch && !vars.has(selfNameMatch[1]) ? selfNameMatch[1] : null;
  const paramNames = [...params.keys()];

  // parse every statement once
  const items = [];
  const opaque = new Set(); // names used where the layer cannot see
  const opaquePtr = new Set(); // names in opaque blocks: never retype to pointer
  const onlyLow32ReadInBlock = (code, name) => {
    const nlen = name.length;
    let hit = false;
    let idx = code.indexOf(name);
    while (idx !== -1) {
      const preOk = idx === 0 || !isIdentCharCode(code.charCodeAt(idx - 1));
      const postIdx = idx + nlen;
      const postOk = postIdx >= code.length || !isIdentCharCode(code.charCodeAt(postIdx));
      if (preOk && postOk) {
        hit = true;
        const before = code.slice(0, idx);
        const after = code.slice(postIdx);
        if (!/\((?:unsigned int|uint32_t|int32_t|int)\)\s*$/.test(before)) return false;
        if (/^\s*(?:[+\-*/%&|^]?=|<<=|>>=|\+\+|--|\()/.test(after)) return false;
      }
      idx = code.indexOf(name, idx + 1);
    }
    return hit;
  };
  for (const r of recs) {
    if (r.blank || r.removed) continue;
    if (arrayDeclRecs.has(r)) continue;
    if (declOf.has(r)) {
      const v = vars.get(declOf.get(r));
      if (v.init != null) {
        try { items.push({ r, st: { kind: 'decl', name: v.name, e: parseExpr(v.init, isVar) }, decl: v }); }
        catch { opaque.add(v.name); opaquePtr.add(v.name); }
      }
      continue;
    }
    let st = null;
    try { st = parseStatement(r.code, isVar); } catch { st = null; }
    if (!st) {
      const isInlineBlock = r.code.trimStart().startsWith('{');
      const seen = new Set();
      for (const m of r.code.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        const id = m[0];
        if (seen.has(id)) continue;
        seen.add(id);
        opaquePtr.add(id);
        if (!(isInlineBlock && vars.has(id) && onlyLow32ReadInBlock(r.code, id))) opaque.add(id);
      }
      continue;
    }
    if (st.kind === 'none') continue;
    items.push({ r, st });
  }

  // typing under an environment (name -> type)
  const typeOf = (n, env) => {
    switch (n.k) {
      case 'num': return literalType(n.text);
      case 'fnum': {
        const last = n.text.charCodeAt(n.text.length - 1);
        // Long double's ABI width is not established by this formatter.
        if (last === 76 || last === 108) return UNKNOWN;
        return (last === 102 || last === 70) ? F32 : F64;
      }
      case 'str': return CHAR_PTR;
      case 'sizeof': return U64;
      case 'id': {
        if (HEXLIT_RE.test(n.name)) return CHAR_PTR;
        return env.get(n.name) ?? arrays.get(n.name) ?? (globalTypes?.get(n.name) ? parseType(globalTypes.get(n.name)) : UNKNOWN);
      }
      case 'cast': return parseType(n.type);
      case 'un': {
        const t = typeOf(n.e, env);
        if (n.op === '!') return I32;
        if (n.op === '*') return t.k === 'ptr' ? parseType(t.to) : UNKNOWN;
        if (n.op === '&') return { k: 'ptr', to: '?' };
        if (n.op === '++' || n.op === '--') return t;
        return isInt(t) ? promote(t) : t.k === 'float' ? t : UNKNOWN;
      }
      case 'post': return typeOf(n.e, env);
      case 'bin': {
        if (CMP_LOGIC_OPS.has(n.op)) return I32;
        const a = typeOf(n.l, env);
        const b = typeOf(n.r, env);
        if (n.op === '<<' || n.op === '>>') return isInt(a) ? promote(a) : UNKNOWN;
        if ((n.op === '+' || n.op === '-') && a.k === 'ptr' && isInt(b)) return a;
        if (n.op === '+' && isInt(a) && b.k === 'ptr') return b;
        if (a.k === 'float' || b.k === 'float') return (a.k === 'float' && a.w === 64) || (b.k === 'float' && b.w === 64) ? F64 : F32;
        return arith(a, b);
      }
      case 'tern': {
        const ta = typeOf(n.a, env);
        const tb = typeOf(n.b, env);
        if (ta.k === 'ptr' && tb.k === 'ptr') return sameType(ta, tb) ? ta : UNKNOWN_PTR;
        return arith(ta, tb);
      }
      case 'asg': return typeOf(n.l, env);
      case 'idx': {
        const t = typeOf(n.e, env);
        return t.k === 'ptr' ? parseType(t.to) : UNKNOWN;
      }
      case 'call': {
        if (n.f.k === 'cast') {
          const fm = FN_PTR_RET_RE.exec(n.f.type);
          if (fm) return parseType(fm[1].trim());
        }
        if (n.f.k !== 'id' || vars.has(n.f.name)) return UNKNOWN;
        const h = HELPER_SIGS.get(n.f.name);
        if (h) return h.ret;
        if (selfName && n.f.name === selfName) return retType;
        if (NEON_VEC_RE.test(n.f.name)) return U128;
        const sig = knownCallSignature(n.f.name);
        if (sig?.retType === 'int' && !KNOWN_INT_RET_RE.test(n.f.name)) {
          return UNKNOWN;
        }
        return sig?.retType ? (CALL_RET_TYPE.get(sig.retType) ?? UNKNOWN) : UNKNOWN;
      }
      default: return UNKNOWN;
    }
  };
  const baseEnv = new Map([...vars].map(([k, v]) => [k, v.type]));

  // children of a node, for walking
  const kids = (n) => {
    switch (n.k) {
      case 'cast': case 'un': case 'post': return [n.e];
      case 'bin': case 'asg': return [n.l, n.r];
      case 'tern': return [n.c, n.a, n.b];
      case 'call': return [n.f, ...n.args];
      case 'idx': return [n.e, n.i];
      case 'mem': return [n.e];
      default: return [];
    }
  };
  // statement roots with the width that their value is cut to (null: whole value)
  const sinkWidth = (it, env) => {
    const { st } = it;
    if (st.kind === 'decl') {
      const t = env.get(st.name);
      return isInt(t) ? t.w : null;
    }
    if (st.kind === 'return' || st.kind === 'case-return') return isInt(retType) ? retType.w : null;
    return null;
  };

  const itemByRec = new Map();
  const declItemByVar = new Map();
  for (const it of items) {
    itemByRec.set(it.r, it);
    if (it.decl) declItemByVar.set(it.decl.name, it);
  }
  const recIndexByRec = new Map();
  for (let ri = 0; ri < recs.length; ri++) recIndexByRec.set(recs[ri], ri);

  // Truncating a result doesn't make a wide shift legal on a narrower left
  // operand. Carry the requirement through modular subexpressions, but not
  // across an explicit cast or into the shift count.
  const shiftFits = (count, width = 32n) => {
    const small = (x) => x.k === 'num' && numVal(x)?.val < width;
    return small(count) || (count.k === 'bin' && count.op === '&' && (small(count.l) || small(count.r)));
  };
  const shiftWidths = new Map();
  /* uses of each variable: [{ path: [root..node], it, part, shiftWidth }] */
  const usesOf = () => {
    shiftWidths.clear();
    const uses = new Map();
    const path = [];
    for (const it of items) {
      const walk = (n, part, shiftWidth = 0) => {
        if (!n) return;
        path.push(n);
        if (n.k === 'id' && vars.has(n.name)) {
          let arr = uses.get(n.name);
          if (!arr) { arr = []; uses.set(n.name, arr); }
          if (shiftWidth) shiftWidths.set(n.name, Math.max(shiftWidth, shiftWidths.get(n.name) ?? 0));
          arr.push({ path: path.slice(), it, part, shiftWidth });
        }
        switch (n.k) {
          case 'cast': case 'un': case 'post': case 'mem': walk(n.e, part, isModular(n) ? shiftWidth : 0); break;
          case 'bin': case 'asg': {
            if (n.op === '<<' || n.op === '<<=') {
              walk(n.l, part, Math.max(shiftWidth, shiftFits(n.r) ? 32 : 64));
              walk(n.r, part);
            } else {
              const w = isModular(n) ? shiftWidth : 0;
              walk(n.l, part, w); walk(n.r, part, w);
            }
            break;
          }
          case 'tern': walk(n.c, part); walk(n.a, part, shiftWidth); walk(n.b, part, shiftWidth); break;
          case 'call': walk(n.f, part); for (let ci = 0; ci < n.args.length; ci++) walk(n.args[ci], part); break;
          case 'idx': walk(n.e, part); walk(n.i, part); break;
          default: break;
        }
        path.pop();
      };
      if (it.st.kind === 'for') {
        walk(it.st.init, 'init');
        walk(it.st.cond, 'cond');
        walk(it.st.step, 'step');
      } else {
        walk(it.st.e, null);
      }
    }
    return uses;
  };
  let allUses = usesOf();
  const addrTakenVars = new Set();
  for (const [name, list] of allUses) {
    for (let ui = 0; ui < list.length; ui++) {
      const p = list[ui].path;
      const parent = p[p.length - 2];
      if (parent && parent.k === 'un' && parent.op === '&') { addrTakenVars.add(name); break; }
    }
  }

  // the width the value at path[k] is cut to by its ancestors, through modular ops only
  const cutWidth = (path, k, env, it) => {
    for (let j = k; j >= 0; j--) {
      const node = path[j];
      const parent = path[j - 1];
      if (!parent) {
        const w = sinkWidth(it, env);
        return w;
      }
      if (parent.k === 'cast') {
        const t = parseType(parent.type);
        return isInt(t) ? t.w : null;
      }
      if (parent.k === 'asg' && parent.r === node) {
        const t = typeOf(parent.l, env);
        if (!isInt(t)) return null;
        if (parent.op === '=') return t.w;
        if (['+=', '-=', '*=', '&=', '|=', '^='].includes(parent.op)) return t.w;
        return null;
      }
      if (parent.k === 'bin' && parent.op === '<<' && parent.r === node) return null;
      if (parent.k === 'tern' && parent.c === node) return null;
      if (!(isModular(parent) || parent.k === 'tern')) return null;
    }
    return null;
  };

  const isLhs = (path) => {
    const node = path[path.length - 1];
    const parent = path[path.length - 2];
    return parent && ((parent.k === 'asg' && parent.l === node) || ((parent.k === 'un' || parent.k === 'post') && (parent.op === '++' || parent.op === '--')));
  };
  /* 0. width-based live-range splitting for reused uint64 locals (1:1 with C++ ida_expr_narrow.cpp) */
  let splitChanged = 0;
  {
    const nodeContainsId = (n, name) => {
      if (!n) return false;
      if (n.k === 'id') return n.name === name;
      switch (n.k) {
        case 'un': case 'post': case 'cast': case 'mem': return nodeContainsId(n.e, name);
        case 'bin': case 'asg': return nodeContainsId(n.l, name) || nodeContainsId(n.r, name);
        case 'idx': return nodeContainsId(n.e, name) || nodeContainsId(n.i, name);
        case 'tern': return nodeContainsId(n.c, name) || nodeContainsId(n.a, name) || nodeContainsId(n.b, name);
        case 'call': return nodeContainsId(n.f, name) || n.args.some((a) => nodeContainsId(a, name));
        default: return false;
      }
    };
    const renameIdInNode = (n, oldName, newName) => {
      if (!n) return;
      if (n.k === 'id') { if (n.name === oldName) n.name = newName; return; }
      switch (n.k) {
        case 'un': case 'post': case 'cast': case 'mem': renameIdInNode(n.e, oldName, newName); break;
        case 'bin': case 'asg': renameIdInNode(n.l, oldName, newName); renameIdInNode(n.r, oldName, newName); break;
        case 'idx': renameIdInNode(n.e, oldName, newName); renameIdInNode(n.i, oldName, newName); break;
        case 'tern': renameIdInNode(n.c, oldName, newName); renameIdInNode(n.a, oldName, newName); renameIdInNode(n.b, oldName, newName); break;
        case 'call': renameIdInNode(n.f, oldName, newName); for (const a of n.args) renameIdInNode(a, oldName, newName); break;
        default: break;
      }
    };
    const isUnstructRec = (rc) => /^goto(?:$|\W)/.test(rc) || (/^[A-Za-z_][A-Za-z0-9_]*:$/.test(rc) && rc !== 'default:');
    const hasSegmentCtrlJump = (rc) => {
      if (!rc) return false;
      if (rc.endsWith(':')) return true;
      if (/\b(?:case|default|switch|break|continue|goto)\b/.test(rc)) return true;
      return false;
    };
    const isBracelessCtrl = (rc) => {
      if (!rc || rc.endsWith('{') || rc.endsWith(';')) return false;
      if (/^(?:if|else|while|for|do)(?:$|\W)/.test(rc)) return true;
      if (rc.startsWith('}') && /^else(?:$|\W)/.test(rc.slice(1).trim())) return true;
      return false;
    };
    const recIndexMap = new Map(recs.map((r, idx) => [r, idx]));
    const itemByRec0 = new Map(items.map((it) => [it.r, it]));
    let hasUnstruct = false;
    let topIndent = Infinity;
    for (let ri = 0; ri < recs.length; ri++) {
      const r = recs[ri];
      if (r.blank || r.removed) continue;
      if ((r.indent ?? 0) < topIndent) topIndent = r.indent ?? 0;
      if (isUnstructRec((r.code ?? '').trim())) { hasUnstruct = true; break; }
    }
    if (!hasUnstruct && recs.length > 0 && Number.isFinite(topIndent)) {
      const recDepth = new Int32Array(recs.length);
      const prevBraceless = new Uint8Array(recs.length);
      let depth = 0;
      let depthOk = true;
      let prevBc = false;
      for (let ri = 0; ri < recs.length; ri++) {
        recDepth[ri] = depth;
        const r = recs[ri];
        if (r.blank || r.removed) continue;
        const rc = (r.code ?? '').trim();
        if (rc.startsWith('}')) {
          depth--;
          if (depth < 0) { depthOk = false; break; }
        }
        recDepth[ri] = depth;
        prevBraceless[ri] = prevBc ? 1 : 0;
        prevBc = isBracelessCtrl(rc);
        if (rc.endsWith('{')) depth++;
      }
      if (depthOk && depth === 0) {
        const isRedefOf = (ri, vname) => {
          if (ri >= recs.length || recDepth[ri] !== 0 || (recs[ri].indent ?? 0) !== topIndent || prevBraceless[ri]) return null;
          const it = itemByRec0.get(recs[ri]);
          if (!it) return null;
          let en = null;
          let isFor = false;
          if (it.st.kind === 'expr' && it.st.e) {
            en = it.st.e;
          } else if (it.st.kind === 'for' && it.st.init) {
            let bracedFor = (recs[ri].code ?? '').trim().endsWith('{');
            if (!bracedFor) {
              for (let nk = ri + 1; nk < recs.length; nk++) {
                if (recs[nk].blank || recs[nk].removed) continue;
                if ((recs[nk].code ?? '').trim() === '{') bracedFor = true;
                break;
              }
            }
            if (!bracedFor) return null;
            en = it.st.init;
            isFor = true;
          } else {
            return null;
          }
          if (!(en.k === 'asg' && en.op === '=' && en.l.k === 'id' && en.l.name === vname)) return null;
          if (nodeContainsId(en.r, vname)) return null;
          return { rhs: en.r, isFor };
        };
        const nameInUse = (cand) => {
          if (vars.has(cand) || arrays.has(cand)) return true;
          if (globalTypes && globalTypes.has(cand)) return true;
          for (let ri = 0; ri < recs.length; ri++) {
            const r = recs[ri];
            if (r.blank || r.removed) continue;
            if (hasIdent(r.code ?? '', cand)) return true;
          }
          return false;
        };
        const origEntries = [...vars.entries()];
        let anySplit = false;
        for (const [vname, v] of origEntries) {
          if (v.param || opaque.has(vname) || addrTakenVars.has(vname)) continue;
          if (!(isInt(v.type) && v.type.w === 64 && !v.type.s)) continue;
          if (/^(?:sp|stack_ptr|__)/.test(vname)) continue;
          const vUses = allUses.get(vname);
          if (!vUses || !vUses.length) continue;
          if (v.rec && (hasIdent(v.rec.code ?? '', 'static') || hasIdent(v.rec.code ?? '', 'volatile'))) continue;

          let splitSeq = 1;
          let ri = 0;
          while (ri < recs.length) {
            const redefInfo = isRedefOf(ri, vname);
            if (!redefInfo || !v.rec) { ri++; continue; }
            const rhsNode = redefInfo.rhs;
            const isForRedef = redefInfo.isFor;
            const depth0 = recDepth[ri];

            let hasPriorUse = !!(v.init != null && !/^0[uUlL]*$|^0x0+[uUlL]*$/i.test(v.init.trim()));
            if (!hasPriorUse) {
              for (const u of vUses) {
                if ((recIndexMap.get(u.it.r) ?? Infinity) < ri) { hasPriorUse = true; break; }
              }
            }
            if (!hasPriorUse) { ri++; continue; }

            let scanStart = ri + 1;
            if (isForRedef) {
              let bodyStart = ri + 1;
              if (!(recs[ri].code ?? '').trim().endsWith('{')) {
                while (bodyStart < recs.length && (recs[bodyStart].blank || recs[bodyStart].removed)) bodyStart++;
                if (bodyStart < recs.length && (recs[bodyStart].code ?? '').trim() === '{') bodyStart++;
              }
              let foundForClose = false;
              for (let k = bodyStart; k < recs.length; k++) {
                if (recs[k].blank || recs[k].removed) continue;
                if (recDepth[k] === depth0 && (recs[k].code ?? '').trim().startsWith('}')) {
                  scanStart = k + 1;
                  foundForClose = true;
                  break;
                }
                if (recDepth[k] < depth0) break;
              }
              if (!foundForClose) { ri++; continue; }
            }

            const indent0 = recs[ri].indent ?? 0;
            let endRi = recs.length - 1;
            let foundEnd = depth0 === 0;
            for (let k = scanStart; k < recs.length; k++) {
              if (recs[k].blank || recs[k].removed) continue;
              if (recDepth[k] < depth0) {
                foundEnd = false;
                break;
              }
              if (recDepth[k] === depth0 && (recs[k].indent ?? 0) === indent0 && !prevBraceless[k]) {
                if (isRedefOf(k, vname)) {
                  endRi = k - 1;
                  foundEnd = true;
                  break;
                }
                if (itemByRec0.get(recs[k])?.st.kind === 'return') {
                  endRi = k;
                  foundEnd = true;
                  break;
                }
              }
            }
            if (!foundEnd || endRi < ri) { ri++; continue; }

            let rangeOk = true;
            for (let k = ri; k <= endRi; k++) {
              if (recs[k].blank || recs[k].removed) continue;
              if (k < endRi && recDepth[k] < depth0) { rangeOk = false; break; }
              if (hasSegmentCtrlJump((recs[k].code ?? '').trim())) {
                rangeOk = false;
                break;
              }
              if (k > ri && !itemByRec0.has(recs[k]) && hasIdent(recs[k].code ?? '', vname)) {
                rangeOk = false;
                break;
              }
            }
            if (!rangeOk) { ri = endRi + 1; continue; }

            let readsInRange = 0;
            let cast32Reads = 0;
            let signedReads = 0;
            let unsignedReads = 0;
            let hasUbOp = false;
            for (const u of vUses) {
              const uri = recIndexMap.get(u.it.r);
              if (uri == null || uri < ri || uri > endRi) continue;
              if (uri === ri && (!isForRedef || u.part === 'init')) continue;
              if (u.shiftWidth > 32) { rangeOk = false; break; }
              const p = u.path;
              if (isLhs(p)) {
                if (p.length !== 2) { rangeOk = false; break; }
                const parent = p[p.length - 2];
                if (parent.k === 'asg' && parent.op === '=') continue;
                if (parent.k === 'asg' && ['+=', '-=', '*=', '&=', '|=', '^=', '<<='].includes(parent.op)) {
                  hasUbOp = true;
                  continue;
                }
                if ((parent.k === 'un' || parent.k === 'post') && (parent.op === '++' || parent.op === '--')) {
                  hasUbOp = true;
                  continue;
                }
                rangeOk = false;
                break;
              }
              readsInRange++;
              if (p.length < 2) {
                const ust = u.it.st;
                if ((ust.kind === 'return' || ust.kind === 'case-return') && isInt(retType) && retType.w <= 32) continue;
                if (ust.kind === 'decl') {
                  const dt = baseEnv.get(ust.name);
                  if (dt && isInt(dt) && dt.w <= 32) continue;
                }
                rangeOk = false;
                break;
              }
              const parent = p[p.length - 2];
              const child = p[p.length - 1];
              if (parent.k === 'cast') {
                const ct = parseType(parent.type);
                if (isInt(ct) && ct.w <= 32) {
                  cast32Reads++;
                  if (ct.w === 32 && ct.s) signedReads++;
                  if (ct.w === 32 && !ct.s) unsignedReads++;
                  continue;
                }
                rangeOk = false;
                break;
              }
              if (parent.k === 'asg' && parent.r === child && parent.op === '=') {
                const lt = typeOf(parent.l, baseEnv);
                if (isInt(lt) && lt.w <= 32) continue;
              }
              if (parent.k === 'bin' && MODULAR_BIN_OPS.has(parent.op)) {
                let underCast32 = false;
                for (let pi2 = p.length - 2; pi2 > 0; pi2--) {
                  const anc = p[pi2 - 1];
                  if (anc.k === 'cast') {
                    const ct = parseType(anc.type);
                    if (isInt(ct) && ct.w <= 32) {
                      underCast32 = true;
                      cast32Reads++;
                      if (ct.w === 32 && ct.s) signedReads++;
                      if (ct.w === 32 && !ct.s) unsignedReads++;
                      hasUbOp = true;
                    }
                    break;
                  }
                  if (!(anc.k === 'bin' && MODULAR_BIN_OPS.has(anc.op))) break;
                }
                if (underCast32) continue;
              }
              rangeOk = false;
              break;
            }

            if (!rangeOk || readsInRange === 0 || cast32Reads === 0) { ri = endRi + 1; continue; }
            let canReprint = true;
            for (let k = (isForRedef ? ri : ri + 1); k <= endRi && canReprint; k++) {
              const kit = itemByRec0.get(recs[k]);
              if (!kit) continue;
              const touched = kit.st.kind === 'for'
                ? (nodeContainsId(kit.st.init, vname) || nodeContainsId(kit.st.cond, vname) || nodeContainsId(kit.st.step, vname))
                : nodeContainsId(kit.st.e, vname);
              if (!touched) continue;
              if (kit.st.kind === 'decl') {
                if (!kit.decl || !(recs[k].code ?? '').includes('=')) canReprint = false;
              } else {
                const chk = printStatement(kit.st);
                if (!chk) canReprint = false;
              }
            }
            if (!canReprint) { ri = endRi + 1; continue; }

            let newName = null;
            while (splitSeq <= 16) {
              const cand = `${vname}_w${splitSeq++}`;
              if (!nameInUse(cand)) { newName = cand; break; }
            }
            if (!newName) { ri = endRi + 1; continue; }

            const useSigned = signedReads > 0 && unsignedReads === 0 && !hasUbOp;
            const splitT = useSigned ? I32 : U32;
            const tStr = useSigned ? (reexecutable ? 'int32_t' : 'int') : (reexecutable ? 'uint32_t' : 'unsigned int');
            const rhsStr = print(rhsNode);
            if (!rhsStr) { ri = endRi + 1; continue; }

            const vIndent = '    '.repeat(v.rec.indent ?? 0);
            v.rec.code = `${v.rec.code}\n${vIndent}${tStr} ${newName};`;
            const newVar = { name: newName, type: splitT, param: false, rec: null, init: null, typeText: tStr };
            vars.set(newName, newVar);
            baseEnv.set(newName, splitT);

            const startIt = itemByRec0.get(recs[ri]);
            if (isForRedef) {
              if (startIt.st.init) renameIdInNode(startIt.st.init, vname, newName);
              if (startIt.st.cond) renameIdInNode(startIt.st.cond, vname, newName);
              if (startIt.st.step) renameIdInNode(startIt.st.step, vname, newName);
              const ftxt = printStatement(startIt.st);
              if (ftxt) {
                recs[ri].code = ftxt;
                splitChanged++;
              }
            } else {
              renameIdInNode(startIt.st.e, vname, newName);
              recs[ri].code = `${newName} = ${rhsStr};`;
              splitChanged++;
            }

            for (let k = ri + 1; k <= endRi; k++) {
              const kit = itemByRec0.get(recs[k]);
              if (!kit) continue;
              let touched = false;
              if (kit.st.kind === 'for') {
                if (nodeContainsId(kit.st.init, vname)) { renameIdInNode(kit.st.init, vname, newName); touched = true; }
                if (nodeContainsId(kit.st.cond, vname)) { renameIdInNode(kit.st.cond, vname, newName); touched = true; }
                if (nodeContainsId(kit.st.step, vname)) { renameIdInNode(kit.st.step, vname, newName); touched = true; }
              } else if (nodeContainsId(kit.st.e, vname)) {
                renameIdInNode(kit.st.e, vname, newName);
                touched = true;
              }
              if (!touched) continue;
              if (kit.st.kind === 'decl' && kit.decl) {
                const pr = print(kit.st.e);
                if (pr && (recs[k].code ?? '').includes('=')) {
                  recs[k].code = recs[k].code.replace(/=\s*[^\r\n]+;$/, () => `= ${pr};`);
                  kit.decl.init = pr;
                  splitChanged++;
                }
              } else {
                const txt = printStatement(kit.st);
                if (txt && txt !== recs[k].code) {
                  recs[k].code = txt;
                  splitChanged++;
                }
              }
            }

            anySplit = true;
            ri = endRi + 1;
          }
        }
        if (anySplit) {
          allUses = usesOf();
        }
      }
    }
  }

  /* 1. narrow 64-bit locals and parameters to 32 bits */
  const narrowed = new Map(); // name -> new type
  const liveEnv = new Map(baseEnv);
  const setNarrowed = (name, t, mode) => {
    narrowed.set(name, t);
    narrowedMode.set(name, mode);
    liveEnv.set(name, t);
  };
  const envWith = (extra) => {
    if (!extra || extra.length === 0) return liveEnv;
    if (extra.length === 1) {
      const [ek, et] = extra[0];
      return { get: (k) => (k === ek ? et : liveEnv.get(k)) };
    }
    const env = new Map(liveEnv);
    for (const [k, t] of extra) env.set(k, t);
    return env;
  };
  const addrTaken = (_uses, name) => addrTakenVars.has(name);
  /** Does the value computed at the ancestors of a read stay the same under `after`? */
  const readSafe = (path, it, before, after, mode) => {
    const allowFnPtr = mode === 'fitsSigned';
    if (mode === 'fitsSigned') mode = 'fits';
    // mode 'fits': the variable's value is the same number in both widths
    // mode 'low': only the low 32 bits of the variable are the same
    for (let j = path.length - 2; j >= 0; j--) {
      const node = path[j];
      const child = path[j + 1];
      if (node.k === 'cast') {
        const t = parseType(node.type);
        if (mode === 'fits') return true;
        return isInt(t) && t.w <= 32;
      }
      if (node.k === 'asg') {
        if (node.l === child) return false;
        const t = typeOf(node.l, mode === 'low' ? after : before);
        if (mode === 'fits') return isInt(t) || t.k === 'ptr';
        return isInt(t) && t.w <= 32 && node.op !== '/=' && node.op !== '%=' && node.op !== '>>=';
      }
      if (node.k === 'call') {
        if (node.f === child) return false;
        const callee = node.f.k === 'id' ? node.f.name : null;
        if (mode === 'low') {
          if (callee === 'bit_extract' && node.args.length === 3 && node.args[0] === child) {
            const lm = node.args[1].k === 'num' ? LIT_PREFIX_RE.exec(node.args[1].text) : null;
            const wm = node.args[2].k === 'num' ? LIT_PREFIX_RE.exec(node.args[2].text) : null;
            if (lm && wm && BigInt(lm[1]) + BigInt(wm[1]) <= 32n) return true;
          }
          return false;
        }
        if (allowFnPtr && node.f.k === 'cast' && FN_PTR_TYPE_RE.test(node.f.type)) return true;
        return !!callee && (!VARARGS.has(callee) || PRINTF_VARARGS.has(callee)) && !vars.has(callee);
      }
      if (node.k === 'idx') return mode === 'fits' && node.i === child;
      if (node.k === 'un' && node.op === '!') return mode === 'fits' ? true : false;
      if (node.k === 'bin' && (node.op === '&&' || node.op === '||')) return mode === 'fits';
      const tb = typeOf(node, before);
      const ta = typeOf(node, after);
      if (node.k === 'bin' && node.op === '&' && mode === 'low') {
        const other = node.l === child ? node.r : node.l;
        const om = other.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(other.text) : null;
        if (om && BigInt(om[1]) < 2n ** 32n) {
          mode = 'fits';
          continue;
        }
      }
      if (node.k === 'bin' && ['==', '!=', '<', '>', '<=', '>='].includes(node.op)) {
        const ob = arith(typeOf(node.l, before), typeOf(node.r, before));
        const oa = arith(typeOf(node.l, after), typeOf(node.r, after));
        if (!isInt(ob) || !isInt(oa)) return false;
        if (mode === 'fits') {
          // same comparison type, or both sides unsigned and fitting
          if (sameType(ob, oa)) return true;
          const other = node.l === child ? node.r : node.l;
          const ot = typeOf(other, after);
          return !oa.s && ((isInt(ot) && !ot.s) || (other.k === 'num' && /^(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(other.text) && BigInt(other.text) < 2n ** 31n));
        }
        return false;
      }
      if (sameType(tb, ta) && mode === 'fits') return true;
      if (isModular(node) || (node.k === 'tern' && node.c !== child)) {
        if (node.k === 'bin' && node.op === '<<' && node.r === child) return false;
        // the ancestors must cut the value to 32 bits or less
        const w = cutWidth(path, j, before, it);
        if (w != null && w <= 32) return true;
        if (mode === 'fits') {
          if (node.k === 'bin' && ['&', '|', '^'].includes(node.op) && isInt(tb) && !tb.s && isInt(ta) && !ta.s) {
            const other = node.l === child ? node.r : node.l;
            if (fits32(other, after)) continue;
          }
          // a 64-bit result: only safe if the operation keeps its 64-bit type
          return sameType(tb, ta);
        }
        return false;
      }
      if (node.k === 'bin' && node.op === '>>' && node.l === child && node.r.k === 'num' && j >= 1) {
        const km = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(node.r.text);
        const parent = path[j - 1];
        if (km && parent?.k === 'bin' && parent.op === '&') {
          const kv = BigInt(km[1]);
          const maskNode = parent.l === node ? parent.r : parent.l;
          const mm = maskNode.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(maskNode.text) : null;
          if (mm && kv >= 0n && kv < 32n && BigInt(mm[1]) < (1n << (32n - kv))) {
            j--;
            mode = 'fits';
            continue;
          }
        }
      }
      if (node.k === 'tern' && node.c === child) return mode === 'fits';
      return mode === 'fits' && sameType(tb, ta);
    }
    // the read is the whole statement value
    const kind = it.st.kind;
    if (kind === 'if' || kind === 'while' || kind === 'dowhile' || kind === 'for') return mode === 'fits';
    if (kind === 'return' || kind === 'case-return') {
      if (mode === 'fits') return isInt(retType) || retType.k === 'ptr';
      return isInt(retType) && retType.w <= 32;
    }
    if (kind === 'decl') {
      const t = before.get(it.st.name);
      if (mode === 'fits') return isInt(t) || t?.k === 'ptr';
      return isInt(t) && t.w <= 32;
    }
    return (kind === 'expr' || kind === 'case-expr') && mode === 'fits';
  };
  const fits32 = (e, env) => {
    if (e.k === 'num') {
      const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.text);
      return m && BigInt(m[1]) < 2n ** 32n;
    }
    if (e.k === 'bin' && e.op === '&') return fits32(e.l, env) || fits32(e.r, env);
    if (e.k === 'bin' && e.op === '>>') {
      const lt = typeOf(e.l, env);
      if (isInt(lt) && !lt.s) {
        if (fits32(e.l, env)) return true;
        const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
        if (lt.w === 64 && rm && BigInt(rm[1]) >= 32n) return true;
      }
    }
    if (e.k === 'bin' && e.op === '%' && isInt(typeOf(e.l, env)) && !typeOf(e.l, env).s) {
      const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
      if (rm && BigInt(rm[1]) > 0n && BigInt(rm[1]) <= 2n ** 32n) return true;
      if (fits32(e.l, env)) return true;
    }
    if (e.k === 'bin' && e.op === '/' && fits32(e.l, env)) return !typeOf(e.l, env).s;
    if (e.k === 'bin' && (e.op === '|' || e.op === '^')) return fits32(e.l, env) && fits32(e.r, env);
    if (e.k === 'tern') return fits32(e.a, env) && fits32(e.b, env);
    if (e.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(e.op)) return true;
    if (e.k === 'un' && e.op === '!') return true;
    const t = typeOf(e, env);
    return isInt(t) && !t.s && t.w <= 32;
  };
  const fitsSigned32 = (e, env) => {
    if (!e) return false;
    if (e.k === 'num') {
      const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.text);
      return !!(m && BigInt(m[1]) < 2n ** 31n);
    }
    if (e.k === 'un' && e.op === '-' && e.e.k === 'num') {
      const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.e.text);
      return !!(m && BigInt(m[1]) <= 2n ** 31n);
    }
    if (e.k === 'tern') return fitsSigned32(e.a, env) && fitsSigned32(e.b, env);
    if (e.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(e.op)) return true;
    if (e.k === 'un' && e.op === '!') return true;
    const t = typeOf(e, env);
    return isInt(t) && ((t.s && t.w <= 32) || (!t.s && t.w < 32));
  };
  const hasId = (node, name) => {
    if (!node) return false;
    if (node.k === 'id') return node.name === name;
    return kids(node).some((c) => hasId(c, name));
  };
  const deadInitCache = new Map();
  const deadInit = (name) => {
    const cached = deadInitCache.get(name);
    if (cached !== undefined) return cached;
    const v = vars.get(name);
    if (!v || v.param || v.init == null) { deadInitCache.set(name, false); return false; }
    const declIdx = recIndexByRec.get(v.rec) ?? -1;
    if (declIdx < 0) { deadInitCache.set(name, false); return false; }
    const baseIndent = v.rec.indent ?? 0;
    let res = false;
    for (let k = declIdx + 1; k < recs.length; k++) {
      const r = recs[k];
      if (r.blank || r.removed) continue;
      if ((r.indent ?? 0) !== baseIndent) break;
      const code = r.code ?? '';
      if (/^(?:if|while|for|do|switch|goto|return)\b|^[A-Za-z_]\w*:/.test(code)) break;
      const it = itemByRec.get(r);
      if (!it) {
        if (hasIdent(code, name)) break;
        continue;
      }
      if (it.st.kind === 'expr' && it.st.e.k === 'asg' && it.st.e.op === '=' && it.st.e.l.k === 'id' && it.st.e.l.name === name) {
        res = !hasId(it.st.e.r, name);
        break;
      }
      if (hasId(it.st.e, name)) break;
    }
    deadInitCache.set(name, res);
    return res;
  };
  const tryNarrow = (name, type, mode) => {
    const v = vars.get(name);
    if (!v || opaque.has(name) || shiftWidths.get(name) > 32) return false;
    const uses = allUses;
    if (addrTaken(uses, name)) return false;
    if ((mode === 'low' || v.param) && !(uses.get(name) ?? []).some((u) => !isLhs(u.path))) return false;
    const before = envWith([]);
    const after = envWith([[name, type]]);
    // every narrowed name is checked again: one narrowing can change another's context
    const names = [...narrowed.keys(), name];
    for (const n of names) {
      const m = n === name ? mode : narrowedMode.get(n);
      for (const u of uses.get(n) ?? []) {
        if (isLhs(u.path)) {
          if (m === 'fits') {
            const parent = u.path[u.path.length - 2];
            if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2) return false;
            if (!fits32(parent.r, after)) return false;
          } else {
            // `v op= e` also reads v: only operations whose low bits need only low bits
            const parent = u.path[u.path.length - 2];
            if (parent.k === 'asg' && !['=', '+=', '-=', '*=', '&=', '|=', '^=', '<<='].includes(parent.op)) return false;
          }
          continue;
        }
        if (!readSafe(u.path, u.it, before, after, m)) return false;
      }
      if (m === 'fits' && n === name && v.init != null && !deadInit(n)) {
        const it = declItemByVar.get(n);
        if (it && !fits32(it.st.e, after)) return false;
        if (!it && !/^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(v.init)) return false;
      }
    }
    // a parameter keeps its caller's 64-bit value: only reads of the low half are allowed
    if (v.param && (reexecutable || mode !== 'low')) return false;
    return true;
  };
  const narrowedMode = new Map();
  for (let outerRound = 0; outerRound < 2; outerRound++) {
  let lowNarrowedAny = false;
  for (const mode of ['fits', 'low']) {
    if (outerRound > 0 && mode === 'low') break;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [name, v] of vars) {
        if (narrowed.has(name)) continue;
        if (!isInt(v.type) || v.type.w !== 64 || v.type.s) continue;
        if (/^(?:sp|stack_ptr|__)/.test(name)) continue;
        if ((mode === 'fits' || reexecutable) && v.param) continue;
        const t = intT(32, false);
        if (tryNarrow(name, t, mode)) {
          setNarrowed(name, t, mode);
          progressed = true;
          if (mode === 'low') lowNarrowedAny = true;
        }
      }
    }
    // Optimistic fixed-point narrowing for mutual copy cycles (`v1 = v2; ... v2 = v1;`)
    const cand = new Set();
    for (const [name, v] of vars) {
      if (narrowed.has(name) || opaque.has(name) || addrTaken(allUses, name) || shiftWidths.get(name) > 32) continue;
      if (!isInt(v.type) || v.type.w !== 64 || v.type.s) continue;
      if (/^(?:sp|stack_ptr|__)/.test(name)) continue;
      if ((mode === 'fits' || reexecutable) && v.param) continue;
      if ((mode === 'low' || v.param) && !(allUses.get(name) ?? []).some((u) => !isLhs(u.path))) continue;
      cand.add(name);
    }
    if (cand.size >= 2) {
      const t = intT(32, false);
      for (;;) {
        let dropped = false;
        const before = envWith([]);
        const after = envWith([...cand].map((n) => [n, t]));
        for (const n of [...cand]) {
          const v = vars.get(n);
          let ok = true;
          for (const u of allUses.get(n) ?? []) {
            if (isLhs(u.path)) {
              const parent = u.path[u.path.length - 2];
              if (mode === 'fits') {
                if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fits32(parent.r, after)) { ok = false; break; }
              } else if (parent.k === 'asg' && !['=', '+=', '-=', '*=', '&=', '|=', '^=', '<<='].includes(parent.op)) {
                ok = false; break;
              }
              continue;
            }
            if (!readSafe(u.path, u.it, before, after, mode)) { ok = false; break; }
          }
          if (ok && mode === 'fits' && v.init != null && !deadInit(n)) {
            const it = declItemByVar.get(n);
            if (it && !fits32(it.st.e, after)) ok = false;
            else if (!it && !/^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(v.init)) ok = false;
          }
          if (!ok) { cand.delete(n); dropped = true; }
        }
        if (!dropped) break;
      }
      // Re-verify existing narrowed variables against the newly added set
      if (cand.size > 0) {
        const before = envWith([]);
        const after = envWith([...cand].map((n) => [n, t]));
        let safeWithPrev = true;
        for (const [prevName, prevMode] of narrowedMode) {
          for (const u of allUses.get(prevName) ?? []) {
            if (isLhs(u.path)) {
              if (prevMode === 'fits') {
                const parent = u.path[u.path.length - 2];
                if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fits32(parent.r, after)) { safeWithPrev = false; break; }
              }
              continue;
            }
            if (!readSafe(u.path, u.it, before, after, prevMode)) { safeWithPrev = false; break; }
          }
          if (!safeWithPrev) break;
        }
        if (safeWithPrev) {
          for (const n of cand) {
            setNarrowed(n, t, mode);
            if (mode === 'low') lowNarrowedAny = true;
          }
        }
      }
    }
  }
  if (!lowNarrowedAny) break;
  }

  /* 1a-signed. 64-bit locals assigned only signed 32-bit values and read as `(int)` become `int` */
  let signedProgressed = true;
  while (signedProgressed) {
  signedProgressed = false;
  for (const [name, v] of vars) {
    if (narrowed.has(name) || v.param || opaque.has(name) || addrTaken(allUses, name) || shiftWidths.has(name)) continue;
    if (!isInt(v.type) || v.type.w !== 64) continue;
    if (/^(?:sp|stack_ptr|__)/.test(name)) continue;
    const list = allUses.get(name) ?? [];
    if (!list.length) continue;
    const before = envWith([]);
    const after = envWith([[name, I32]]);
    let ok = true;
    let signedHint = false;
    if (v.init != null && !deadInit(name)) {
      const it = declItemByVar.get(name);
      if (!it || !fitsSigned32(it.st.e, after)) ok = false;
    }
    for (const u of list) {
      if (!ok) break;
      if (isLhs(u.path)) {
        const parent = u.path[u.path.length - 2];
        if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fitsSigned32(parent.r, after)) { ok = false; break; }
        continue;
      }
      const parent = u.path[u.path.length - 2];
      if (parent?.k === 'cast') {
        const ct = parseType(parent.type);
        if (isInt(ct) && ct.w === 32 && ct.s) signedHint = true;
      }
      if (!readSafe(u.path, u.it, before, after, 'fitsSigned')) { ok = false; break; }
    }
    if (!ok || !signedHint) continue;
    // Re-verify existing narrowed variables against adding name -> I32
    let safeWithPrev = true;
    for (const [prevName, prevMode] of narrowedMode) {
      for (const u of allUses.get(prevName) ?? []) {
        if (isLhs(u.path)) {
          if (prevMode === 'fits') {
            const parent = u.path[u.path.length - 2];
            if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fits32(parent.r, after)) { safeWithPrev = false; break; }
          }
          continue;
        }
        if (!readSafe(u.path, u.it, before, after, prevMode)) { safeWithPrev = false; break; }
      }
      if (!safeWithPrev) break;
    }
    if (safeWithPrev) {
      setNarrowed(name, I32, 'fitsSigned');
      signedProgressed = true;
    }
  }
  }

  /* 1a-read32. uint64 locals whose reads are strictly 32-bit casts / 32-bit sinks
   * or modular 32-bit self-updates (1:1 with C++ ida_expr_narrow.cpp) */
  for (let r32Round = 0; r32Round < 3; r32Round++) {
    let r32Progressed = false;
    let env0 = envWith([]);
    for (const [name, v] of vars) {
      if (narrowed.has(name) || v.param || opaque.has(name) || opaquePtr.has(name) || addrTakenVars.has(name) || shiftWidths.get(name) > 32) continue;
      if (!(isInt(v.type) && v.type.w === 64 && !v.type.s)) continue;
      if (/^(?:sp|stack_ptr|__)/.test(name)) continue;
      if (v.rec && (hasIdent(v.rec.code ?? '', 'static') || hasIdent(v.rec.code ?? '', 'volatile'))) continue;
      const list = allUses.get(name);
      if (!list || !list.length) continue;

      let ok = true;
      let reads = 0;
      let cast32Reads = 0;
      let signedReads = 0;
      let unsignedReads = 0;
      let hasModularOp = false;
      for (const u of list) {
        const p = u.path;
        if (isLhs(p)) {
          if (p.length !== 2) { ok = false; break; }
          const parent = p[p.length - 2];
          if (parent.k === 'asg' && parent.op === '=') continue;
          if (parent.k === 'asg' && ['+=', '-=', '*=', '&=', '|=', '^='].includes(parent.op)) {
            if (!isInt(typeOf(parent.r, env0))) { ok = false; break; }
            hasModularOp = true;
            continue;
          }
          if (parent.k === 'asg' && parent.op === '<<=') {
            const sv = parent.r.k === 'num' ? numVal(parent.r) : null;
            if (sv && sv.val < 32n) { hasModularOp = true; continue; }
            ok = false;
            break;
          }
          if ((parent.k === 'un' || parent.k === 'post') && (parent.op === '++' || parent.op === '--')) {
            hasModularOp = true;
            continue;
          }
          ok = false;
          break;
        }
        reads++;
        let readOk = false;
        for (let j = p.length - 1; ; j--) {
          if (j === 0) {
            const ust = u.it.st;
            if ((ust.kind === 'return' || ust.kind === 'case-return') && isInt(retType) && retType.w <= 32) {
              readOk = true;
            } else if (ust.kind === 'decl') {
              const dt = env0.get(ust.name);
              if (dt && isInt(dt) && dt.w <= 32) readOk = true;
            }
            break;
          }
          const parent = p[j - 1];
          const child = p[j];
          if (parent.k === 'cast') {
            const ct = parseType(parent.type);
            if (isInt(ct) && ct.w <= 32) {
              cast32Reads++;
              if (j === p.length - 1) {
                if (ct.w === 32 && ct.s) signedReads++;
                if (ct.w === 32 && !ct.s) unsignedReads++;
              } else {
                hasModularOp = true;
              }
              readOk = true;
            }
            break;
          }
          if (parent.k === 'asg' && parent.r === child &&
              (parent.op === '=' || ['+=', '-=', '*=', '&=', '|=', '^='].includes(parent.op))) {
            if (j - 1 === 0) {
              if (parent.l.k === 'id' && parent.l.name === name) {
                hasModularOp = true;
                readOk = true;
              } else {
                const lt = typeOf(parent.l, env0);
                if (isInt(lt) && lt.w <= 32) {
                  if (j < p.length - 1 || parent.op !== '=') hasModularOp = true;
                  readOk = true;
                }
              }
            }
            break;
          }
          if (parent.k === 'bin') {
            if (['+', '-', '*', '&', '|', '^'].includes(parent.op)) {
              const other = parent.l === child ? parent.r : parent.l;
              if (!isInt(typeOf(parent, env0)) || !isInt(typeOf(other, env0))) break;
              hasModularOp = true;
              continue;
            }
            if (parent.op === '<<' && parent.l === child && parent.r.k === 'num') {
              const sv = numVal(parent.r);
              if (sv && sv.val < 32n && isInt(typeOf(parent, env0))) { hasModularOp = true; continue; }
            }
            break;
          }
          if (parent.k === 'un' && ['-', '~', '+'].includes(parent.op)) {
            if (!isInt(typeOf(parent, env0))) break;
            hasModularOp = true;
            continue;
          }
          if (parent.k === 'tern' && (parent.a === child || parent.b === child)) {
            const other = parent.a === child ? parent.b : parent.a;
            if (!isInt(typeOf(parent, env0)) || !isInt(typeOf(other, env0))) break;
            continue;
          }
          break;
        }
        if (!readOk) { ok = false; break; }
      }
      if (!ok || reads === 0 || cast32Reads === 0) continue;

      let useSigned = !hasModularOp && signedReads > 0 && unsignedReads === 0;
      if (useSigned) {
        const chkI32 = envWith([[name, I32]]);
        if (v.init != null && !deadInit(name)) {
          const declIt = items.find((it) => it.decl === v);
          if (!declIt || !fitsSigned32(declIt.st.e, chkI32)) useSigned = false;
        }
        for (const u of list) {
          if (!useSigned) break;
          if (isLhs(u.path)) {
            const parent = u.path[u.path.length - 2];
            if (!fitsSigned32(parent.r, chkI32)) useSigned = false;
          }
        }
      }
      const targetT = useSigned ? I32 : U32;
      const targetM = useSigned ? 'fitsSigned' : 'low';
      const before = envWith([]);
      const after = envWith([[name, targetT]]);
      let safeWithPrev = true;
      for (const [prevName, prevMode] of narrowedMode) {
        for (const u of allUses.get(prevName) ?? []) {
          if (isLhs(u.path)) {
            if (prevMode === 'fits' || prevMode === 'fitsSigned') {
              const parent = u.path[u.path.length - 2];
              const fitsOk = parent.k === 'asg' && parent.op === '=' && u.path.length === 2 &&
                (prevMode === 'fits' ? fits32(parent.r, after) : fitsSigned32(parent.r, after));
              if (!fitsOk) { safeWithPrev = false; break; }
            }
            continue;
          }
          if (!readSafe(u.path, u.it, before, after, prevMode)) { safeWithPrev = false; break; }
        }
        if (!safeWithPrev) break;
      }
      if (safeWithPrev) {
        setNarrowed(name, targetT, targetM);
        env0 = envWith([]);
        r32Progressed = true;
      }
    }
    if (!r32Progressed) break;
  }

  // REG-SIGN-PROMOTE-WRAP (#10314, arm64-signature-recovery.test.mjs):
  // the addition in y += x uses both operands' arithmetic conversions.
  // typeOf(assignment) only gives y's storage type. Check every operation
  // before the result is converted, for scalar and array element accesses.
  const signPromotionSafe = (path, env, proposed) => {
    if (!reexecutable) return true;
    for (let j = 0; j + 1 < path.length; ++j) {
      const node = path[j];
      const compound = node.k === 'asg' && ['+=', '-=', '*='].includes(node.op);
      if (j + 2 === path.length && (
        (node.k === 'asg' && node.l === path[j + 1] && (compound || node.op === '<<=')) ||
        ((node.k === 'un' || node.k === 'post') && ['++', '--'].includes(node.op))
      )) return false;
      const risky = compound || (node.k === 'bin' && ['+', '-', '*', '<<'].includes(node.op)) ||
        (node.k === 'un' && node.op === '-');
      if (!risky) continue;
      const operationType = e => compound ? arith(typeOf(node.l, e), typeOf(node.r, e)) : typeOf(node, e);
      const before = operationType(env);
      const after = operationType(proposed);
      if (compound && (!isInt(before) || !isInt(after))) return false;
      if (isInt(before) && !before.s && (!isInt(after) || after.s)) return false;
    }
    return true;
  };

  // #10314 REG-SIGN-PROMOTE-WRAP: a write can itself yield a value
  // consumed by a wider operation, as in (x = a) + y for int64_t y.
  const signWriteSafe = (path, it) => !reexecutable || (path.length === 2 && it.st.kind === 'expr');

  /* 1b. 32/64-bit locals and parameters read as signed become `int` / `__int64` when no unsigned-dependent use exists */
  {
    const uses = allUses;
    for (let pass = 0; pass < 3; pass++) {
      let promoted = false;
      for (const [name, v] of vars) {
        if (/^(?:sp|stack_ptr|__)/.test(name) || (reexecutable && v.param)) continue;
        if (shiftWidths.has(name)) continue; // Do not turn unsigned left shifts into signed arithmetic.
        const cur = narrowed.get(name) ?? v.type;
        if (!isInt(cur) || (cur.w !== 32 && cur.w !== 64) || cur.s || opaque.has(name) || opaquePtr.has(name) || addrTaken(uses, name)) continue;
        const W = cur.w;
        const list = uses.get(name) ?? [];
        const env0 = envWith([]);
        const promotedEnv = envWith([[name, intT(W, true)]]);
        let signedReads = 0;
        let ok = list.length > 0;
        for (const { path, it } of list) {
          const parent0 = path[path.length - 2];
          if (!signPromotionSafe(path, env0, promotedEnv)) { ok = false; break; }
          if (isLhs(path)) {
            if (!signWriteSafe(path, it)) { ok = false; break; }
            if (parent0.k === 'asg' && ['=', '+=', '-=', '*=', '&=', '|=', '^=', '<<='].includes(parent0.op)) continue;
            if ((parent0.k === 'un' || parent0.k === 'post') && (parent0.op === '++' || parent0.op === '--')) continue;
            ok = false;
            break;
          }
          // Walk up ancestors from the read to verify no unsigned-dependent op or widening depends on unsignedness
          let safe = false;
          for (let j = path.length - 2; j >= 0; j--) {
            const node = path[j];
            const child = path[j + 1];
            if (node.k === 'cast') {
              const ct = parseType(node.type);
              if (isInt(ct) && ct.w <= W) {
                if (ct.w === W && ct.s && j === path.length - 2) signedReads++;
                safe = true;
              }
              break;
            }
            if (node.k === 'asg') {
              if (node.l === child) break;
              const lt = typeOf(node.l, env0);
              if (isInt(lt) && lt.w <= W && ['=', '+=', '-=', '*=', '&=', '|=', '^='].includes(node.op)) safe = true;
              break;
            }
            if (node.k === 'un') {
              if (node.op === '!') { safe = true; break; }
              if (node.op === '-' || node.op === '+' || node.op === '~') continue;
              break;
            }
            if (node.k === 'bin') {
              if (node.op === '&&' || node.op === '||') { safe = true; break; }
              if (node.op === '==' || node.op === '!=') {
                const other = node.l === child ? node.r : node.l;
                const ot = typeOf(other, env0);
                if ((isInt(ot) && ot.w <= W) || (other.k === 'num' && /^(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(other.text) && BigInt(other.text) < (1n << BigInt(W - 1)))) safe = true;
                break;
              }
              if (['+', '-', '*', '&', '|', '^'].includes(node.op)) {
                const other = node.l === child ? node.r : node.l;
                const ot = typeOf(other, env0);
                if (!isInt(ot)) break;
                if (ot.w > W) {
                  // A later cut cannot undo sign extension. Even if the sum
                  // remains int64_t, 0x80000000 + INT64_MIN can now overflow.
                  if (reexecutable) break;
                  const cw = cutWidth(path, j, env0, it);
                  if (cw != null && cw <= W) safe = true;
                  break;
                }
                if (!ot.s && ot.w === W) { safe = true; break; }
                continue;
              }
              if (node.op === '<<') {
                if (node.r === child) { safe = true; break; }
                continue;
              }
              if (node.op === '>>') {
                if (node.r === child) { safe = true; break; }
                if (node.l === child && node.r.k === 'num' && j >= 1) {
                  const km = LIT_PREFIX_RE.exec(node.r.text);
                  const parent = path[j - 1];
                  if (km && parent?.k === 'bin' && parent.op === '&') {
                    const kv = BigInt(km[1]);
                    const maskNode = parent.l === node ? parent.r : parent.l;
                    const mm = maskNode.k === 'num' ? LIT_PREFIX_RE.exec(maskNode.text) : null;
                    if (mm && kv >= 0n && kv < BigInt(W) && BigInt(mm[1]) < (1n << (BigInt(W) - kv))) {
                      safe = true;
                      break;
                    }
                  }
                }
              }
              break; // <, >, <=, >=, /, %, >> are unsigned-dependent when uncast
            }
            if (node.k === 'tern') {
              if (node.c === child) { safe = true; break; }
              const other = node.a === child ? node.b : node.a;
              const ot = typeOf(other, env0);
              if (!isInt(ot)) break;
              if (ot.w > W) {
                if (reexecutable) break;
                const cw = cutWidth(path, j, env0, it);
                if (cw != null && cw <= W) safe = true;
                break;
              }
              if (!ot.s && ot.w === W) { safe = true; break; }
              continue;
            }
            if (node.k === 'call') {
              if (node.f === child) break;
              const fname = node.f.k === 'id' && !vars.has(node.f.name) ? node.f.name : null;
              const argIdx = node.args.indexOf(child);
              if (fname) {
                if (fname === 'bit_extract' && argIdx === 0 && node.args.length === 3) {
                  const lm = node.args[1].k === 'num' ? LIT_PREFIX_RE.exec(node.args[1].text) : null;
                  const wm = node.args[2].k === 'num' ? LIT_PREFIX_RE.exec(node.args[2].text) : null;
                  if (lm && wm && BigInt(lm[1]) + BigInt(wm[1]) <= BigInt(W)) { safe = true; break; }
                }
                const sig = knownCallSignature(fname);
                if (sig && !sig.variadic && Array.isArray(sig.paramTypes)) {
                  const pt = sig.paramTypes[argIdx];
                  if ((W === 32 && pt === 'int') || (W === 64 && (pt === 'long' || pt === 'size'))) { safe = true; break; }
                }
                if (VARARGS.has(fname)) { safe = true; break; }
                if (argIdx >= 0) {
                  if (selfName && fname === selfName && argIdx < paramNames.length) {
                    const pt = env0.get(paramNames[argIdx]);
                    if (pt && isInt(pt) && /** @type {any} */ (pt).w === W) { safe = true; break; }
                  }
                  const hs = HELPER_SIGS.get(fname);
                  if (hs?.params && argIdx < hs.params.length) {
                    const pt = hs.params[argIdx];
                    if (pt && isInt(pt) && pt.w === W) { safe = true; break; }
                  }
                }
              }
              if (W === 64) { safe = true; break; }
              break;
            }
            if (node.k === 'idx') {
              if (W === 64 && node.i === child) safe = true;
              break;
            }
            break;
          }
          if (!safe && !parent0) {
            const k = it.st.kind;
            if (k === 'if' || k === 'while' || k === 'dowhile' || k === 'for' || k === 'expr' || k === 'case-expr') safe = true;
            else if ((k === 'return' || k === 'case-return') && isInt(retType) && retType.w <= W) safe = true;
            else if (k === 'decl') {
              const dt = env0.get(it.st.name);
              if (isInt(dt) && dt.w <= W) safe = true;
            }
          } else if (!safe) {
            // If the loop finished walking all the way to root without breaking early
            let reachedRoot = true;
            for (let j = path.length - 2; j >= 0; j--) {
              const node = path[j];
              const child = path[j + 1];
              if (node.k === 'un' && (node.op === '-' || node.op === '+' || node.op === '~')) continue;
              if (node.k === 'bin' && ['+', '-', '*', '&', '|', '^'].includes(node.op)) {
                const other = node.l === child ? node.r : node.l;
                const ot = typeOf(other, env0);
                if (isInt(ot) && ot.w <= W && !(!ot.s && ot.w === W)) continue;
              }
              if (node.k === 'bin' && node.op === '<<' && node.l === child) continue;
              if (node.k === 'tern' && node.c !== child) {
                const other = node.a === child ? node.b : node.a;
                const ot = typeOf(other, env0);
                if (isInt(ot) && ot.w <= W && !(!ot.s && ot.w === W)) continue;
              }
              reachedRoot = false;
              break;
            }
            if (reachedRoot) {
              const k = it.st.kind;
              if (k === 'if' || k === 'while' || k === 'dowhile' || k === 'for' || k === 'expr' || k === 'case-expr') safe = true;
              else if ((k === 'return' || k === 'case-return') && isInt(retType) && retType.w <= W) safe = true;
              else if (k === 'decl') {
                const dt = env0.get(it.st.name);
                if (isInt(dt) && dt.w <= W) safe = true;
              }
            }
          }
          if (!safe) { ok = false; break; }
        }
        if (!ok || !signedReads) continue;
        setNarrowed(name, intT(W, true), 'sign');
        promoted = true;
      }
      if (!promoted) break;
    }

    // Pass 1b-ubsafe (1:1 with C++ ida_expr_narrow.cpp)
    const env0 = envWith([]);
    const isUbsafeU32Read = (path, it, signedReadsRef) => {
      if (path.length < 2) {
        const { st } = it;
        if (st.kind === 'if' || st.kind === 'while' || st.kind === 'dowhile' ||
            st.kind === 'for' || st.kind === 'switch' || st.kind === 'expr' ||
            st.kind === 'case-expr') return true;
        if (st.kind === 'return' || st.kind === 'case-return') {
          return isInt(retType) && retType.w <= 32;
        }
        if (st.kind === 'decl') {
          const dt = env0.get(st.name);
          return !!(dt && isInt(dt) && dt.w <= 32);
        }
        return false;
      }
      const parent = path[path.length - 2];
      const child = path[path.length - 1];
      if (parent.k === 'cast') {
        const ct = parseType(parent.type);
        if (isInt(ct) && ct.w <= 32) {
          if (ct.w === 32 && ct.s) signedReadsRef.n++;
          return true;
        }
        return false;
      }
      if (parent.k === 'asg') {
        if (parent.l === child || parent.op !== '=') return false;
        const lt = typeOf(parent.l, env0);
        return isInt(lt) && lt.w <= 32;
      }
      if (parent.k === 'un') return parent.op === '!';
      if (parent.k === 'bin') {
        if (parent.op === '&&' || parent.op === '||') return true;
        if (parent.op === '==' || parent.op === '!=') {
          const other = parent.l === child ? parent.r : parent.l;
          const ot = typeOf(other, env0);
          if (isInt(ot) && ot.w <= 32) return true;
          if (other.k === 'num') {
            const m = /^(0[xX][0-9A-Fa-f]+|\d+)([uUlL]*)$/.exec(other.text);
            if (m) {
              const val = BigInt(m[1]);
              if (val === 0n || (!m[2] && val < 2n ** 31n)) return true;
            }
          }
          return false;
        }
        return false;
      }
      if (parent.k === 'call' && parent.f !== child) {
        if (parent.f.k === 'id' && !vars.has(parent.f.name)) {
          const fname = parent.f.name;
          if (VARARGS.has(fname)) return true;
          const argIdx = parent.args.indexOf(child);
          if (argIdx >= 0) {
            const ks = knownCallSignature(fname);
            if (ks && !ks.variadic && Array.isArray(ks.paramTypes) && ks.paramTypes[argIdx] === 'int') return true;
            if (selfName && fname === selfName && argIdx < paramNames.length) {
              const pt = env0.get(paramNames[argIdx]);
              if (pt && isInt(pt) && /** @type {any} */ (pt).w === 32) return true;
            }
            const hs = HELPER_SIGS.get(fname);
            if (hs?.params && argIdx < hs.params.length) {
              const pt = hs.params[argIdx];
              if (pt && isInt(pt) && /** @type {any} */ (pt).w === 32) return true;
            }
          }
        }
        return false;
      }
      return false;
    };
    for (const [name, v] of vars) {
      const cur = env0.get(name);
      if (!isInt(cur) || cur.s || cur.w !== 32) continue;
      if (v.param || /^(?:sp|stack_ptr|__)/.test(name) || opaque.has(name) || opaquePtr.has(name) || addrTaken(allUses, name)) continue;
      const list = allUses.get(name) ?? [];
      if (!list.length) continue;
      const signedReadsRef = { n: 0 };
      let ok = true;
      for (const { path, it } of list) {
        if (isLhs(path)) {
          if (!signWriteSafe(path, it)) { ok = false; break; }
          const parent = path[path.length - 2];
          if (!(parent.k === 'asg' && parent.op === '=')) { ok = false; break; }
          continue;
        }
        if (!isUbsafeU32Read(path, it, signedReadsRef)) { ok = false; break; }
      }
      if (ok && signedReadsRef.n > 0) {
        setNarrowed(name, I32, 'sign');
      }
    }
  }

  /* 1b-array. `unsigned int arr[N]` whose indexed reads are signed/sign-agnostic becomes `int arr[N]` */
  let arrayPromoted = 0;
  {
    const u32Arrays = new Set();
    for (const [arrName, info] of arrayRecs) {
      if ((info.elemType === 'unsigned int' || info.elemType === 'uint32_t' || info.elemType === 'uint32') && !opaque.has(arrName) && !opaquePtr.has(arrName)) {
        u32Arrays.add(arrName);
      }
    }
    if (u32Arrays.size > 0) {
      const arrUses = new Map();
      const walkPath = [];
      for (const it of items) {
        const walk = (n) => {
          if (!n) return;
          walkPath.push(n);
          if (n.k === 'id' && u32Arrays.has(n.name)) {
            let list = arrUses.get(n.name);
            if (!list) { list = []; arrUses.set(n.name, list); }
            list.push({ path: walkPath.slice(), it });
          }
          switch (n.k) {
            case 'cast': case 'un': case 'post': case 'mem': walk(n.e); break;
            case 'bin': case 'asg': walk(n.l); walk(n.r); break;
            case 'tern': walk(n.c); walk(n.a); walk(n.b); break;
            case 'call': walk(n.f); for (let ci = 0; ci < n.args.length; ci++) walk(n.args[ci]); break;
            case 'idx': walk(n.e); walk(n.i); break;
            default: break;
          }
          walkPath.pop();
        };
        if (it.st.kind === 'for') { walk(it.st.init); walk(it.st.cond); walk(it.st.step); }
        else walk(it.st.e);
      }
      const env0 = envWith([]);
      const checkElemRead = (elemPath, it, proposed) => {
        if (!signPromotionSafe(elemPath, env0, proposed)) return { safe: false, signed: 0 };
        const parent0 = elemPath[elemPath.length - 2];
        if (isLhs(elemPath)) {
          if (!signWriteSafe(elemPath, it)) return { safe:false, signed:0 };
          if (parent0.k === 'asg' && ['=', '+=', '-=', '*=', '&=', '|=', '^=', '<<='].includes(parent0.op)) return { safe: true, signed: 0 };
          if ((parent0.k === 'un' || parent0.k === 'post') && (parent0.op === '++' || parent0.op === '--')) return { safe: true, signed: 0 };
          return { safe: false, signed: 0 };
        }
        let safe = false;
        let signed = 0;
        for (let j = elemPath.length - 2; j >= 0; j--) {
          const node = elemPath[j];
          const child = elemPath[j + 1];
          if (node.k === 'cast') {
            const ct = parseType(node.type);
            if (isInt(ct) && ct.w <= 32) {
              if (ct.w === 32 && ct.s && j === elemPath.length - 2) signed = 1;
              safe = true;
            }
            break;
          }
          if (node.k === 'asg') {
            if (node.l === child) break;
            const lt = typeOf(node.l, env0);
            if (isInt(lt) && lt.w <= 32 && ['=', '+=', '-=', '*=', '&=', '|=', '^='].includes(node.op)) safe = true;
            break;
          }
          if (node.k === 'un') {
            if (node.op === '!') { safe = true; break; }
            if (node.op === '-' || node.op === '+' || node.op === '~') continue;
            break;
          }
          if (node.k === 'bin') {
            if (node.op === '&&' || node.op === '||') { safe = true; break; }
            if (node.op === '==' || node.op === '!=') {
              const other = node.l === child ? node.r : node.l;
              const ot = typeOf(other, env0);
              if ((isInt(ot) && ot.w <= 32) || (other.k === 'num' && /^(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(other.text) && BigInt(other.text) < 2n ** 31n)) safe = true;
              break;
            }
            if (['+', '-', '*', '&', '|', '^'].includes(node.op)) {
              const other = node.l === child ? node.r : node.l;
              const ot = typeOf(other, env0);
              if (!reexecutable && ot.k === 'unknown') {
                const cw = cutWidth(elemPath, j, env0, it);
                if (cw != null && cw <= 32) { safe = true; break; }
                break;
              }
              if (!isInt(ot) || ot.w > 32) break;
              if (!ot.s && ot.w === 32) { safe = true; break; }
              continue;
            }
            if (node.op === '<<') {
              if (node.r === child) { safe = true; break; }
              continue;
            }
            if (node.op === '>>') {
              if (node.r === child) { safe = true; break; }
              if (node.l === child && node.r.k === 'num' && j >= 1) {
                const km = LIT_PREFIX_RE.exec(node.r.text);
                const parent = elemPath[j - 1];
                if (km && parent?.k === 'bin' && parent.op === '&') {
                  const kv = BigInt(km[1]);
                  const maskNode = parent.l === node ? parent.r : parent.l;
                  const mm = maskNode.k === 'num' ? LIT_PREFIX_RE.exec(maskNode.text) : null;
                  if (mm && kv >= 0n && kv < 32n && BigInt(mm[1]) < (1n << (32n - kv))) {
                    safe = true;
                    break;
                  }
                }
              }
            }
            break;
          }
          if (node.k === 'tern') {
            if (node.c === child) { safe = true; break; }
            const other = node.a === child ? node.b : node.a;
            const ot = typeOf(other, env0);
            if (!isInt(ot) || ot.w > 32) break;
            if (!ot.s && ot.w === 32) { safe = true; break; }
            continue;
          }
          if (node.k === 'call') {
            if (node.f === child) break;
            const fname = node.f.k === 'id' && !vars.has(node.f.name) ? node.f.name : null;
            const argIdx = node.args.indexOf(child);
            if (fname) {
              const sig = knownCallSignature(fname);
              if (sig && !sig.variadic && Array.isArray(sig.paramTypes) && sig.paramTypes[argIdx] === 'int') { safe = true; break; }
              if (VARARGS.has(fname)) { safe = true; break; }
            }
            break;
          }
          break;
        }
        if (!safe && !parent0) {
          const k = it.st.kind;
          if (k === 'if' || k === 'while' || k === 'dowhile' || k === 'for' || k === 'expr' || k === 'case-expr') safe = true;
          else if ((k === 'return' || k === 'case-return') && isInt(retType) && retType.w <= 32) safe = true;
          else if (k === 'decl') {
            const dt = env0.get(it.st.name);
            if (isInt(dt) && dt.w <= 32) safe = true;
          }
        } else if (!safe) {
          let reachedRoot = true;
          for (let j = elemPath.length - 2; j >= 0; j--) {
            const node = elemPath[j];
            const child = elemPath[j + 1];
            if (node.k === 'un' && (node.op === '-' || node.op === '+' || node.op === '~')) continue;
            if (node.k === 'bin' && ['+', '-', '*', '&', '|', '^'].includes(node.op)) {
              const other = node.l === child ? node.r : node.l;
              const ot = typeOf(other, env0);
              if (isInt(ot) && ot.w <= 32 && !(!ot.s && ot.w === 32)) continue;
            }
            if (node.k === 'bin' && node.op === '<<' && node.l === child) continue;
            if (node.k === 'tern' && node.c !== child) {
              const other = node.a === child ? node.b : node.a;
              const ot = typeOf(other, env0);
              if (isInt(ot) && ot.w <= 32 && !(!ot.s && ot.w === 32)) continue;
            }
            reachedRoot = false;
            break;
          }
          if (reachedRoot) {
            const k = it.st.kind;
            if (k === 'if' || k === 'while' || k === 'dowhile' || k === 'for' || k === 'expr' || k === 'case-expr') safe = true;
            else if ((k === 'return' || k === 'case-return') && isInt(retType) && retType.w <= 32) safe = true;
            else if (k === 'decl') {
              const dt = env0.get(it.st.name);
              if (isInt(dt) && dt.w <= 32) safe = true;
            }
          }
        }
        return { safe, signed };
      };
      for (const arrName of u32Arrays) {
        const list = arrUses.get(arrName) ?? [];
        if (!list.length) continue;
        let ok = true;
        let signedReads = 0;
        let dwordCasts = 0;
        const proposed = envWith([[arrName, { k: 'ptr', to: 'int' }]]);
        for (const { path, it } of list) {
          const node = path[path.length - 1];
          const parent = path[path.length - 2];
          if (parent?.k === 'idx' && parent.e === node) {
            const res = checkElemRead(path.slice(0, -1), it, proposed);
            if (!res.safe) { ok = false; break; }
            signedReads += res.signed;
          } else if (parent?.k === 'un' && parent.op === '*') {
            const res = checkElemRead(path.slice(0, -1), it, proposed);
            if (!res.safe) { ok = false; break; }
            signedReads += res.signed;
          } else if (parent?.k === 'cast' && parseType(parent.type).k === 'ptr' && parseType(parent.type).to === '_DWORD') {
            dwordCasts++;
          } else if (parent?.k === 'bin' && (parent.op === '+' || parent.op === '-')) {
            const gp = path[path.length - 3];
            if (gp?.k === 'un' && gp.op === '*') { ok = false; break; }
            if (gp?.k === 'cast' && parseType(gp.type).k === 'ptr' && parseType(gp.type).to === '_DWORD') dwordCasts++;
          }
        }
        if (ok && signedReads > dwordCasts) {
          const info = arrayRecs.get(arrName);
          info.rec.code = info.rec.code.replace(/^(?:unsigned int|uint32_t|uint32)\b/, 'int');
          arrays.set(arrName, Object.freeze({ k: 'ptr', to: 'int' }));
          arrayPromoted++;
        }
      }
    }
  }

  /* 1c. a 64-bit parameter or local only ever used as one pointer type is that pointer */
  const ptrText = new Map();
  if (!reexecutable) {
    const uses = allUses;
    const isPtrCallExpr = (e) => e?.k === 'call' && e.f.k === 'id' && !vars.has(e.f.name) && knownCallSignature(e.f.name)?.retType === 'ptr';
    const isPtrDefExpr = (e) => {
      while (e?.k === 'cast' && isInt(parseType(e.type)) && parseType(e.type).w === 64) e = e.e;
      if (!e) return false;
      return isPtrCallExpr(e) || typeOf(e, baseEnv).k === 'ptr';
    };
    for (const [name, v] of vars) {
      if (narrowed.has(name) || opaquePtr.has(name) || !isInt(v.type) || v.type.w !== 64 || v.type.s) continue;
      if (addrTaken(uses, name) || /^(?:sp|__)/.test(name)) continue;
      const defs = [];
      if (!v.param && v.init != null) {
        if (/^0[uUlL]*$/.test(v.init)) {
          defs.push({ kind: 'zero' });
        } else {
          const dit = declItemByVar.get(name);
          if (dit && isPtrDefExpr(dit.st.e)) defs.push({ kind: 'ptr' });
          else continue;
        }
      }
      let text = null;
      let ok = true;
      let hasRead = false;
      for (const { path, it } of uses.get(name) ?? []) {
        const node = path[path.length - 1];
        const parent = path[path.length - 2];
        if (isLhs(path)) {
          // a local takes pointers only: `v = (unsigned __int64)fopen(...)`, `v = 0`
          if (v.param || parent.k !== 'asg' || parent.op !== '=' || path.length !== 2) { ok = false; break; }
          const r = parent.r;
          if (r.k === 'num' && /^0[uUlL]*$/.test(r.text)) { defs.push({ it, kind: 'zero' }); continue; }
          if (isPtrDefExpr(r)) { defs.push({ it, kind: 'ptr' }); continue; }
          ok = false;
          break;
        }
        hasRead = true;
        if (!parent) {
          if (['if', 'while', 'dowhile'].includes(it.st.kind)) continue;
          ok = false;
          break;
        }
        if (parent.k === 'cast' && parseType(parent.type).k === 'ptr' && parseType(parent.type).to !== 'fn') {
          const raw = parent.type.replace(/\s+/g, ' ').replace(/\s*\*/g, ' *').trim();
          const t = raw === 'const void *' ? 'void *' : raw;
          if (text != null && text !== t) {
            if (t === 'void *') continue;
            if (text === 'void *') { text = t; continue; }
            ok = false;
            break;
          }
          text = t;
          continue;
        }
        if (parent.k === 'call' && parent.f !== node) {
          const fname = parent.f.k === 'id' && !vars.has(parent.f.name) ? parent.f.name : null;
          const argIdx = parent.args.indexOf(node);
          const callee = fname ? knownCallSignature(fname) : null;
          const hs = fname ? HELPER_SIGS.get(fname) : null;
          if ((callee && Array.isArray(callee.paramTypes) && callee.paramTypes[argIdx] === 'ptr')
              || (hs?.params?.[argIdx]?.k === 'ptr')) {
            continue;
          }
        }
        if (parent.k === 'bin' && (parent.op === '==' || parent.op === '!=')) {
          const other = parent.l === node ? parent.r : parent.l;
          if (other.k === 'num' && /^0[uUlL]*$/.test(other.text)) continue;
        }
        if (parent.k === 'un' && parent.op === '!') continue;
        if (parent.k === 'bin' && (parent.op === '&&' || parent.op === '||')) continue;
        ok = false;
        break;
      }
      if (!ok || !hasRead) continue;
      if (text == null && !v.param && defs.some((d) => d.kind === 'ptr')) text = 'void *';
      if (text == null || /\(\*\)|\[/.test(text)) continue;
      if (!v.param && !defs.some((d) => d.kind === 'ptr')) continue;
      setNarrowed(name, parseType(text), 'ptr');
      ptrText.set(name, text);
    }
  }

  /* 2. casts that keep the value */
  const env = envWith([]);
  const globalU32 = new Set(); // 64-bit locals whose EVERY write in the function fits in [0, 2^32 - 1]
  const globalI32 = new Set(); // 64-bit locals whose EVERY write in the function fits in [-2^31, 2^31 - 1]
  {
    const candU = new Set();
    const candI = new Set();
    for (const [name, v] of vars) {
      if (v.param || opaque.has(name) || addrTaken(allUses, name) || /^(?:sp|__)/.test(name)) continue;
      const vt = env.get(name);
      if (!isInt(vt) || vt.w !== 64) continue;
      const list = allUses.get(name) ?? [];
      if (list.some((u) => isLhs(u.path)) || v.init != null) {
        candU.add(name);
        candI.add(name);
      }
    }
    const fits32Set = (e, uSet) => {
      if (!e) return false;
      if (e.k === 'id' && uSet.has(e.name)) return true;
      if (e.k === 'num') {
        const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.text);
        return !!(m && BigInt(m[1]) < 2n ** 32n);
      }
      if (e.k === 'bin' && e.op === '&') return fits32Set(e.l, uSet) || fits32Set(e.r, uSet);
      if (e.k === 'bin' && e.op === '>>') {
        const lt = typeOf(e.l, env);
        if (isInt(lt) && !lt.s) {
          if (fits32Set(e.l, uSet)) return true;
          const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
          if (lt.w === 64 && rm && BigInt(rm[1]) >= 32n) return true;
        }
      }
      if (e.k === 'bin' && e.op === '%' && isInt(typeOf(e.l, env)) && !typeOf(e.l, env).s) {
        const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
        if (rm && BigInt(rm[1]) > 0n && BigInt(rm[1]) <= 2n ** 32n) return true;
        if (fits32Set(e.l, uSet)) return true;
      }
      if (e.k === 'bin' && e.op === '/' && fits32Set(e.l, uSet)) return !typeOf(e.l, env).s;
      if (e.k === 'bin' && (e.op === '|' || e.op === '^')) return fits32Set(e.l, uSet) && fits32Set(e.r, uSet);
      if (e.k === 'tern') return fits32Set(e.a, uSet) && fits32Set(e.b, uSet);
      if (e.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(e.op)) return true;
      if (e.k === 'un' && e.op === '!') return true;
      const t = typeOf(e, env);
      return isInt(t) && !t.s && t.w <= 32;
    };
    /* declItemByVar already built above */
    for (;;) {
      let dropped = false;
      for (const name of [...candU]) {
        const v = vars.get(name);
        let ok = true;
        if (v.init != null && !deadInit(name)) {
          const dit = declItemByVar.get(name);
          if (!dit || !fits32Set(dit.st.e, candU)) ok = false;
        }
        for (const u of allUses.get(name) ?? []) {
          if (!ok) break;
          if (!isLhs(u.path)) continue;
          const parent = u.path[u.path.length - 2];
          if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fits32Set(parent.r, candU)) { ok = false; break; }
        }
        if (!ok) { candU.delete(name); dropped = true; }
      }
      if (!dropped) break;
    }
    for (const name of candU) globalU32.add(name);
    const fitsI32Set = (e, iSet) => {
      if (!e) return false;
      if (e.k === 'id' && iSet.has(e.name)) return true;
      if (e.k === 'tern') return fitsI32Set(e.a, iSet) && fitsI32Set(e.b, iSet);
      return fitsSigned32(e, env);
    };
    for (;;) {
      let dropped = false;
      for (const name of [...candI]) {
        const v = vars.get(name);
        let ok = true;
        if (v.init != null && !deadInit(name)) {
          const dit = declItemByVar.get(name);
          if (!dit || !fitsI32Set(dit.st.e, candI)) ok = false;
        }
        for (const u of allUses.get(name) ?? []) {
          if (!ok) break;
          if (!isLhs(u.path)) continue;
          const parent = u.path[u.path.length - 2];
          if (parent.k !== 'asg' || parent.op !== '=' || u.path.length !== 2 || !fitsI32Set(parent.r, candI)) { ok = false; break; }
        }
        if (!ok) { candI.delete(name); dropped = true; }
      }
      if (!dropped) break;
    }
    for (const name of candI) if (!globalU32.has(name)) globalI32.add(name);
  }
  const curU32 = new Set(); // 64-bit vars currently guaranteed in [0, 2^32 - 1]
  const curI32 = new Set(); // 64-bit vars currently guaranteed in [-2^31, 2^31 - 1]
  const zeroVars = new Set(); // 64-bit vars currently guaranteed to be 0
  const isCurU32 = (n) => n?.k === 'id' && (curU32.has(n.name) || globalU32.has(n.name));
  const isCurI32 = (n) => n?.k === 'id' && (curI32.has(n.name) || globalI32.has(n.name));
  const fits32Now = (e) => {
    if (!e) return false;
    if (isCurU32(e)) return true;
    if (e.k === 'num') {
      const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.text);
      return !!(m && BigInt(m[1]) < 2n ** 32n);
    }
    if (e.k === 'bin' && e.op === '&') return fits32Now(e.l) || fits32Now(e.r);
    if (e.k === 'bin' && e.op === '>>') {
      const lt = typeOf(e.l, env);
      if (isInt(lt) && !lt.s) {
        if (fits32Now(e.l)) return true;
        const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
        if (lt.w === 64 && rm && BigInt(rm[1]) >= 32n) return true;
      }
    }
    if (e.k === 'bin' && e.op === '%' && isInt(typeOf(e.l, env)) && !typeOf(e.l, env).s) {
      const rm = e.r.k === 'num' ? /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(e.r.text) : null;
      if (rm && BigInt(rm[1]) > 0n && BigInt(rm[1]) <= 2n ** 32n) return true;
      if (fits32Now(e.l)) return true;
    }
    if (e.k === 'bin' && e.op === '/' && fits32Now(e.l)) return !typeOf(e.l, env).s;
    if (e.k === 'bin' && (e.op === '|' || e.op === '^')) return fits32Now(e.l) && fits32Now(e.r);
    if (e.k === 'tern') return fits32Now(e.a) && fits32Now(e.b);
    if (e.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(e.op)) return true;
    if (e.k === 'un' && e.op === '!') return true;
    const t = typeOf(e, env);
    return isInt(t) && !t.s && t.w <= 32;
  };
  const fitsSigned32Now = (e) => {
    if (!e) return false;
    if (isCurI32(e)) return true;
    return fitsSigned32(e, env);
  };
  const isPtrIntType = (ty) => {
    const tr = String(ty ?? '').trim();
    return tr === 'uintptr_t' || tr === 'intptr_t';
  };
  const isBoolExpr = (node) => (node?.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(node.op))
    || (node?.k === 'un' && node.op === '!');
  const stripBoolCondCast = (node) => {
    let cur = node;
    while (cur && cur.k === 'cast') {
      if (reexecutable && isPtrIntType(cur.type)) break;
      if (reexecutable && cur.type.trim() === 'size_t') break;
      const ct = parseType(cur.type);
      const et = typeOf(cur.e, env);
      if (isInt(ct) && isInt(et) && ct.w >= et.w) {
        cur = cur.e;
        continue;
      }
      break;
    }
    return cur;
  };
  const sameValueCast = (n, outerWidth) => {
    // (T)e -> e when C converts e to T anyway or nothing can change
    const t = parseType(n.type);
    const et = typeOf(n.e, env);
    if (isAllocaCall(n.e)) return false;
    if (reexecutable && (isPtrIntType(n.type) || n.type.trim() === 'size_t')) return false;
    if (reexecutable && n.e.k === 'cast' && isPtrIntType(n.e.type) && !isPtrIntType(n.type)) return false;
    if (reexecutable && n.e.k === 'call' && isInt(t) && t.w <= 32 && t.s) return false;
    if (sameType(t, et)) return true;
    if (t.k === 'ptr' && et.k === 'ptr' && (et.to === t.to)) return true;
    if (isInt(t) && t.w === 32 && t.s && isInt(et) && et.w < 32) return true;
    if (isInt(t) && t.w === 32 && t.s && n.e.k === 'num') {
      const nv = numVal(n.e);
      if (nv && nv.val > 2n ** 31n && nv.val < 2n ** 32n) return false;
    }
    if (isInt(t) && isInt(et) && outerWidth != null && t.w >= outerWidth && et.w >= outerWidth) return true;
    if (isInt(t) && et.k === 'unknown' && n.e.k === 'call' && !isFloatWrap(n.e) && outerWidth != null && outerWidth <= 32 && t.w >= outerWidth) return true;
    return false;
  };
  // `x = (unsigned __int64)10;`: the whole value is a literal that fits; the sink converts it
  const literalCastAtRoot = (n, w) => {
    if (n.k !== 'cast' || n.e.k !== 'num' || w == null) return false;
    if (reexecutable && isPtrIntType(n.type)) return false;
    const t = parseType(n.type);
    const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(n.e.text);
    if (!isInt(t) || !m || t.w < w) return false;
    const v = BigInt(m[1]);
    return v < 2n ** BigInt(Math.min(w, t.s ? t.w - 1 : t.w) - 1);
  };
  const isSubCall = (n) => n?.k === 'call' && n.f?.k === 'id' && SUB_CALL_RE.test(n.f.name);
  const isAllocaCall = (n) => n?.k === 'call' && n.f?.k === 'id' && (n.f.name === '__builtin_alloca' || n.f.name === 'alloca');
  const isFloatWrap = (node) => node?.k === 'cast' && !isInt(typeOf(node.e, env));
  const isIntOrCallModular = (node) => {
    if (!node) return false;
    const nt = typeOf(node, env);
    if (isInt(nt)) return true;
    if (nt.k === 'unknown' && node.k === 'call' && !isAllocaCall(node)) return true;
    if (node.k === 'bin' && MODULAR_BIN_OPS.has(node.op)) return isIntOrCallModular(node.l) && isIntOrCallModular(node.r);
    if (node.k === 'un' && (node.op === '-' || node.op === '~')) return isIntOrCallModular(node.e);
    return false;
  };
  const stripSinkCast = (e, targetType) => {
    if (!e || !targetType) return e;
    if (e.k === 'tern' && isInt(targetType)) {
      const stripBranch = (branch, other) => {
        if (branch.k !== 'cast') return branch;
        const ct = parseType(branch.type);
        const bt = typeOf(branch.e, env);
        const ot = typeOf(other, env);
        if (!isInt(ct) || !isInt(bt) || !isInt(ot) || isFloatWrap(branch.e)) return branch;
        if (ct.w === targetType.w && sameType(bt, ot) && (targetType.w <= 32 || (targetType.w === 64 && ct.w === 64))) return branch.e;
        return branch;
      };
      const na = stripBranch(e.a, e.b);
      const nb = stripBranch(e.b, na);
      return (na === e.a && nb === e.b) ? e : { ...e, a: na, b: nb };
    }
    if (e.k !== 'cast') return e;
    const t = parseType(e.type);
    const et = typeOf(e.e, env);
    if (targetType.k === 'ptr') {
      if (t.k === 'ptr') {
        if (targetType.to === 'void' && t.to === 'void' && et.k === 'ptr') return e.e;
        if (targetType.to !== 'fn' && sameType(t, targetType) && ((et.k === 'ptr' && (!reexecutable || sameType(et, targetType) || et.to === 'void' || targetType.to === 'void')) || (e.e.k === 'num' && ZERO_LIT_RE.test(e.e.text)))) return e.e;
      }
      if (isPtrIntType(e.type) && et.k === 'ptr' && targetType.to !== 'fn' &&
          (sameType(et, targetType) || et.to === 'void' || targetType.to === 'void')) {
        return e.e;
      }
    }
    if (targetType.k === 'float' && t.k === 'float' && sameType(t, targetType) && et.k === 'float') return e.e;
    if (!isInt(targetType)) return e;
    if (isFloatWrap(e.e)) return e;
    if (isAllocaCall(e.e)) return e;
    if (reexecutable && (isPtrIntType(e.type) || e.type.trim() === 'size_t' || (e.e.k === 'cast' && isPtrIntType(e.e.type)))) return e;
    if (isInt(t) && isBoolExpr(e.e)) return e.e;
    if (reexecutable && e.e.k === 'call' && targetType.w <= 32 && targetType.s) return e;
    if (isInt(t) && t.w === 32 && t.s && e.e.k === 'num') {
      const nv = numVal(e.e);
      if (nv && nv.val > 2n ** 31n && nv.val < 2n ** 32n) return e;
    }
    if (isInt(t) && t.w >= targetType.w) {
      if (targetType.w <= 32 && e.e.k === 'num') {
        const nv = numVal(e.e);
        if (nv && nv.val < 2n ** BigInt(targetType.w)) return { k: 'num', text: nv.raw };
      }
      if (targetType.w <= 32 && (isInt(et) || (et.k === 'unknown' && ((e.e.k === 'call' && (sameType(t, targetType) || isSubCall(e.e))) || ((sameType(t, targetType) || t.w === targetType.w) && isIntOrCallModular(e.e)))))) return e.e;
      if (targetType.w === 64 && t.w === 64 && ((isInt(et) && (et.w === 64 || sameType(t, targetType))) || (et.k === 'unknown' && e.e.k === 'call' && (sameType(t, targetType) || isSubCall(e.e))))) return e.e;
    }
    if (isInt(t) && t.w === 32 && !t.s && targetType.w >= 32 && fits32Now(e.e)) return e.e;
    return e;
  };
  function numVal(n) {
    if (n?.k !== 'num') return null;
    if (n._nv !== undefined) return n._nv;
    const m = LIT_NUM_RE.exec(n.text);
    const res = m ? { raw: m[1], suf: m[2], val: BigInt(m[1]) } : null;
    n._nv = res;
    return res;
  }
  const literalCastToSuffix = (n) => {
    if (n.k !== 'cast') return n;
    if (reexecutable && isPtrIntType(n.type)) return n;
    const t = parseType(n.type);
    if (n.e.k === 'fnum' && t.k === 'float' && !/[fFlL]$/.test(n.e.text)) {
      if (t.w === 64) return n.e;
      if (t.w === 32) {
        const fv = Number(n.e.text);
        if (Number.isFinite(fv) && Math.fround(fv) === fv) return { k: 'fnum', text: `${n.e.text}f` };
      }
    }
    if (n.e.k === 'un' && n.e.op === '-' && n.e.e?.k === 'num' && isInt(t) && t.s) {
      const nv = numVal(n.e.e);
      if (nv) {
        if (t.w === 32 && nv.val < 2n ** 31n) return { k: 'un', op: '-', e: { k: 'num', text: nv.raw } };
        if (t.w === 64 && nv.val < 2n ** 63n) return { k: 'un', op: '-', e: { k: 'num', text: `${nv.raw}LL` } };
      }
    }
    let innerNum = n.e;
    if (innerNum.k === 'bin' && innerNum.l.k === 'num' && innerNum.r.k === 'num') {
      const lv = numVal(innerNum.l);
      const rv = numVal(innerNum.r);
      if (lv && rv && !lv.suf && !rv.suf && lv.val < 2n ** 31n && rv.val < 2n ** 31n) {
        let folded = null;
        if (innerNum.op === '+') folded = lv.val + rv.val;
        else if (innerNum.op === '-' && lv.val >= rv.val) folded = lv.val - rv.val;
        else if (innerNum.op === '*') folded = lv.val * rv.val;
        if (folded != null && folded >= 0n && folded < 2n ** 31n) innerNum = { k: 'num', text: String(folded) };
      }
    }
    if (innerNum.k !== 'num') return n;
    const nv = numVal(innerNum);
    if (!isInt(t) || !nv) return n;
    if (t.w < 32 && !t.s && nv.val < (1n << BigInt(t.w))) return { k: 'num', text: nv.raw };
    if (t.w === 32 && t.s && nv.val < 2n ** 31n) return { k: 'num', text: nv.raw };
    if (t.w === 32 && t.s && nv.val > 2n ** 31n && nv.val < 2n ** 32n) return { k: 'un', op: '-', e: { k: 'num', text: String(2n ** 32n - nv.val) } };
    if (t.w === 32 && !t.s && nv.val < 2n ** 32n) return { k: 'num', text: `${nv.raw}u` };
    if (t.w === 64 && !t.s && nv.val < 2n ** 64n) return { k: 'num', text: `${nv.raw}ULL` };
    if (t.w === 64 && t.s && nv.val < 2n ** 63n) return { k: 'num', text: `${nv.raw}LL` };
    return n;
  };
  // A mask below the sign bit keeps the shifted value nonnegative, but its
  // signedness still affects surrounding arithmetic. As in the native printer,
  // simplify only at a direct, originally unsigned 32-bit assignment.
  const stripAssignedMaskShift = (lhs, rhs) => {
    if (lhs.k !== 'id' || rhs.k !== 'bin' || rhs.op !== '>>' || rhs.l.k !== 'cast') return rhs;
    const mask = rhs.l.e;
    if (mask.k !== 'bin' || mask.op !== '&' || !sameType(parseType(rhs.l.type), I32)) return rhs;
    const id = mask.l.k === 'num' ? mask.r : mask.l;
    if (id.k !== 'id') return rhs;
    const bits = numVal(mask.l.k === 'num' ? mask.l : mask.r);
    const count = numVal(rhs.r);
    if (!bits || bits.val >= 2n ** 31n || !count || count.val >= 32n) return rhs;
    if (!sameType(typeOf(mask, env), U32) || !sameType(typeOf(id, env), U32) ||
        !sameType(typeOf(id, baseEnv), U32) || !sameType(typeOf(lhs, baseEnv), U32)) return rhs;
    return { ...rhs, l: mask };
  };
  const tidyBin = (op, l, r) => {
    // `x >> 0` / `x << 0` on >= 32-bit int is a no-op
    if (op === '>>' || op === '<<') {
      if (l.k === 'id' && zeroVars.has(l.name) && numVal(r)) {
        const lt0 = typeOf(l, env);
        if (isInt(lt0) && lt0.w === 64 && numVal(r).val < 64n) return { k: 'num', text: lt0.s ? '0LL' : '0ULL' };
      }
      if (l.k === 'cast' && l.e.k === 'id' && zeroVars.has(l.e.name) && numVal(r)) {
        const ct0 = parseType(l.type);
        if (isInt(ct0) && ct0.w === 64 && numVal(r).val < 64n) return { k: 'num', text: ct0.s ? '0LL' : '0ULL' };
      }
      // Shift amount masked by < 2^31: `x << ((unsigned int)y & 63)` -> `x << (y & 63)`
      if (r.k === 'bin' && r.op === '&') {
        const stripShiftMaskCast = (a, b) => {
          const bv = numVal(b);
          if (!bv || bv.val >= 2n ** 31n || a.k !== 'cast') return a;
          const ct = parseType(a.type);
          const et = typeOf(a.e, env);
          if (isInt(ct) && isInt(et) && ct.w >= 32 && et.w >= 32) return a.e;
          return a;
        };
        const rl = stripShiftMaskCast(r.l, r.r);
        const rr = stripShiftMaskCast(r.r, rl);
        if (rl !== r.l || rr !== r.r) r = { ...r, l: rl, r: rr };
      }
      if (r.k === 'cast' && !(reexecutable && isPtrIntType(r.type)) && !(reexecutable && r.type.trim() === 'size_t')) {
        const ct = parseType(r.type);
        const et = typeOf(r.e, env);
        if (isInt(ct) && isInt(et) && ct.w >= et.w && (ct.s === et.s || !et.s || (ct.w === et.w && ct.w >= 32))) {
          r = r.e;
        }
      }
      const lv = numVal(l);
      const rv = numVal(r);
      const lt = typeOf(l, env);
      if (lv && lv.val === 0n && rv && isInt(lt) && rv.val < 64n) {
        if (lt.w >= 32 && rv.val < BigInt(lt.w)) return l;
        const ztxt = (!lt.s && lt.w >= 32) ? (lt.w === 64 ? '0ULL' : '0u') : '0';
        return { k: 'num', text: ztxt };
      }
      if (l.k === 'cast' && numVal(l.e)?.val === 0n && rv) {
        const ct0 = parseType(l.type);
        if (isInt(ct0) && ct0.w >= 32 && rv.val < BigInt(ct0.w)) return { k: 'num', text: ct0.w === 64 ? (ct0.s ? '0LL' : '0ULL') : (ct0.s ? '0' : '0u') };
      }
      if (rv && rv.val === 0n && isInt(lt) && lt.w >= 32) return l;
      if (op === '>>' && l.k === 'cast' && l.e.k === 'bin' && l.e.op === '&') {
        const ct = parseType(l.type);
        const et = typeOf(l.e, env);
        const mv = numVal(l.e.r) ?? numVal(l.e.l);
        if (isInt(ct) && ct.w === 32 && isInt(et) && et.w === 32 && ct.s === et.s && mv && mv.val < 2n ** 31n) {
          l = l.e;
        }
      }
      // Signed divide-by-2^k recovery (1:1 with C++ ida_expr_tidy.cpp):
      // 1) Ternary bias: (int32_t)((int32_t)x >= 0 ? x : x + (2^k - 1)) >> k -> ((int32_t)x / 2^k)
      if (op === '>>' && rv && rv.val >= 1n && rv.val <= 62n && l.k === 'cast' && l.e.k === 'tern') {
        const ltCast = parseType(l.type);
        if (isInt(ltCast) && ltCast.s && ((ltCast.w === 32 && rv.val <= 30n) || (ltCast.w === 64 && rv.val <= 62n))) {
          const W = ltCast.w;
          const wantBias = (1n << rv.val) - 1n;
          const unwrapIdW = (node) => {
            if (!node) return null;
            if (node.k === 'id') return node;
            if (node.k === 'cast' && node.e.k === 'id') {
              const ict = parseType(node.type);
              if (isInt(ict) && ict.w === W) return node.e;
            }
            return null;
          };
          const tn = l.e;
          const cn = tn.c;
          if (cn.k === 'bin' && (cn.op === '>=' || cn.op === '<') && cn.r.k === 'num' && ZERO_LIT_RE.test(cn.r.text)) {
            let xid = null;
            if (cn.l.k === 'cast' && cn.l.e.k === 'id') {
              const cct = parseType(cn.l.type);
              if (isInt(cct) && cct.w === W && cct.s) xid = cn.l.e;
            } else if (cn.l.k === 'id') {
              const xt = typeOf(cn.l, env);
              if (isInt(xt) && xt.w === W && xt.s) xid = cn.l;
            }
            if (xid) {
              const posBr = cn.op === '<' ? tn.b : tn.a;
              const negBr = cn.op === '<' ? tn.a : tn.b;
              const posId = unwrapIdW(posBr);
              if (posId && posId.name === xid.name) {
                let nb = negBr;
                if (nb.k === 'cast') {
                  const nct = parseType(nb.type);
                  if (isInt(nct) && nct.w === W) nb = nb.e;
                }
                if (nb.k === 'bin' && nb.op === '+') {
                  const matchBias = (a, b) => {
                    const aid = unwrapIdW(a);
                    const bv = numVal(b);
                    return !!(aid && aid.name === xid.name && bv && bv.val === wantBias);
                  };
                  if (matchBias(nb.l, nb.r) || matchBias(nb.r, nb.l)) {
                    const xt = typeOf(xid, env);
                    const lhsNode = (isInt(xt) && xt.w === W && xt.s)
                      ? xid
                      : { k: 'cast', type: W === 64 ? (reexecutable ? 'int64_t' : '__int64') : (reexecutable ? 'int32_t' : 'int'), e: xid };
                    const divText = `${1n << rv.val}${W === 64 ? 'LL' : ''}`;
                    return { k: 'bin', op: '/', l: lhsNode, r: { k: 'num', text: divText } };
                  }
                }
              }
            }
          }
        }
      }
      // 2) `((int)(((unsigned int)x >> 31) + x) >> 1)` -> `x / 2`, and `((int32_t)((u32 >> 31) + u32) >> 1)` -> `(int32_t)u32 / 2`
      if (op === '>>' && rv && rv.val === 1n && l.k === 'cast' && l.e.k === 'bin' && l.e.op === '+') {
        const ltCast = parseType(l.type);
        if (isInt(ltCast) && ltCast.w === 32 && ltCast.s) {
          const matchDiv2 = (shNode, idNode) => {
            if (idNode.k !== 'id' || shNode.k !== 'bin' || shNode.op !== '>>') return null;
            const shAmt = numVal(shNode.r);
            if (!shAmt || shAmt.val !== 31n) return null;
            const idt = typeOf(idNode, env);
            if (!isInt(idt) || idt.w !== 32) return null;
            if (idt.s) {
              if (shNode.l.k === 'cast' && shNode.l.e.k === 'id' && shNode.l.e.name === idNode.name) {
                const sct = parseType(shNode.l.type);
                if (isInt(sct) && sct.w === 32 && !sct.s) return idNode;
              }
              return null;
            }
            let sid = null;
            if (shNode.l.k === 'id') sid = shNode.l;
            else if (shNode.l.k === 'cast' && shNode.l.e.k === 'id') {
              const sct = parseType(shNode.l.type);
              if (isInt(sct) && sct.w === 32 && !sct.s) sid = shNode.l.e;
            }
            if (sid && sid.name === idNode.name) {
              return { k: 'cast', type: reexecutable ? 'int32_t' : 'int', e: idNode };
            }
            return null;
          };
          const divVar = matchDiv2(l.e.l, l.e.r) ?? matchDiv2(l.e.r, l.e.l);
          if (divVar) return { k: 'bin', op: '/', l: divVar, r: { k: 'num', text: '2' } };
        }
      }
      // `(__int64)((unsigned __int64)e << 32) >> S` (S in 29..31) -> `(2^(32-S))LL * (int)e`
      if (op === '>>' && rv && rv.val >= 29n && rv.val <= 31n && l.k === 'cast') {
        const ltCast = parseType(l.type);
        if (isInt(ltCast) && ltCast.w === 64 && ltCast.s && l.e.k === 'bin' && l.e.op === '<<') {
          const sh = numVal(l.e.r);
          if (sh && sh.val === 32n) {
            let innerExpr = null;
            if (l.e.l.k === 'cast' && isInt(parseType(l.e.l.type)) && parseType(l.e.l.type).w === 64) innerExpr = l.e.l.e;
            else if (isInt(typeOf(l.e.l, env)) && typeOf(l.e.l, env).w === 64) innerExpr = l.e.l;
            const et = innerExpr ? typeOf(innerExpr, env) : UNKNOWN;
            if (innerExpr && isInt(et)) {
              const factor = 1n << (32n - rv.val);
              const rhs = et.w === 32 && et.s ? innerExpr : { k: 'cast', type: 'int', e: innerExpr };
              return { k: 'bin', op: '*', l: { k: 'num', text: `${factor}LL` }, r: rhs };
            }
          }
        }
      }
      // `(unsigned __int64)e << k` (k in 1..6, 32-bit e) -> `(2^k)ULL * e` (and `__int64` -> `LL`)
      if (op === '<<' && rv && rv.val >= 1n && rv.val <= 6n && l.k === 'cast') {
        const ct = parseType(l.type);
        const et = typeOf(l.e, env);
        if (isInt(ct) && ct.w === 64 && isInt(et) && et.w <= 32) {
          const factor = 1n << rv.val;
          return { k: 'bin', op: '*', l: { k: 'num', text: `${factor}${ct.s ? 'LL' : 'ULL'}` }, r: l.e };
        }
      }
      return { k: 'bin', op, l, r };
    }
    // Small unsigned (`unsigned __int8`/`unsigned __int16`) cast to `(unsigned int)` in comparison with non-negative literal < 2^31
    if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
      const stripSmallU = (side, other) => {
        if (side.k !== 'cast') return side;
        const ct = parseType(side.type);
        const et = typeOf(side.e, env);
        if (!isInt(ct) || ct.w !== 32 || ct.s || !isInt(et) || et.s || et.w >= 32) return side;
        const ov = numVal(other);
        const ot = typeOf(other, env);
        if ((ov && ov.val < 2n ** 31n) || (isInt(ot) && !ot.s && ot.w < 32)) return side.e;
        return side;
      };
      l = stripSmallU(l, r);
      r = stripSmallU(r, l);
    }
    // Relational comparisons with a 64-bit var/expr known to hold a 32-bit unsigned or signed value
    if (['<', '>', '<=', '>='].includes(op)) {
      const stripCurRel = (side, other) => {
        if (side.k !== 'cast') return side;
        const ct = parseType(side.type);
        const et = typeOf(side.e, env);
        if (!isInt(ct) || !isInt(et) || ct.w !== 32) return side;
        const ot = typeOf(other, env);
        const ov = numVal(other);
        if (!ct.s && fits32Now(side.e)) {
          if ((isInt(ot) && !ot.s) || (ov && ov.val < 2n ** 32n)) return side.e;
        }
        if (ct.s && et.s && isCurI32(side.e)) {
          if ((isInt(ot) && ot.s) || (ov && ov.val < 2n ** 31n)) return side.e;
        }
        return side;
      };
      l = stripCurRel(l, r);
      r = stripCurRel(r, l);
    }
    // Float/double usual arithmetic conversions: `(double)f32 op d64` -> `f32 op d64`
    if (['+', '-', '*', '/', '==', '!=', '<', '>', '<=', '>='].includes(op)) {
      const stripF64Cast = (side, other) => {
        if (side.k !== 'cast') return side;
        const ct = parseType(side.type);
        const et = typeOf(side.e, env);
        const ot = typeOf(other, env);
        if (ct.k === 'float' && ct.w === 64 && et.k === 'float' && et.w === 32 && ot.k === 'float' && ot.w === 64) return side.e;
        return side;
      };
      l = stripF64Cast(l, r);
      r = stripF64Cast(r, l);
    }
    // Usual arithmetic conversions: drop a non-narrowing cast when the other operand already sets the same common type
    if (UAC_OPS.has(op)) {
      const stripUac = (side, other, isLeft) => {
        if (side.k !== 'cast') return side;
        if (reexecutable && (isPtrIntType(side.type) || side.type.trim() === 'size_t')) return side;
        if (isLeft && op === '*' && other.k === 'num' && /^0x[0-9A-Fa-f]+ull$/i.test(other.text)) return side;
        const t = parseType(side.type);
        const et = typeOf(side.e, env);
        const ot = typeOf(other, env);
        if (!isInt(t) || !isInt(et) || !isInt(ot) || t.w < et.w) return side;
        const beforeC = arith(t, ot);
        const afterC = arith(et, ot);
        if (!isInt(beforeC) || !sameType(beforeC, afterC)) return side;
        if (!(sameType(t, beforeC) || sameType(t, et) || (t.w > et.w && (!et.s || t.s)))) return side;
        return side.e;
      };
      r = stripUac(r, l, false);
      l = stripUac(l, r, true);
    }
    // `(((unsigned __int64)u32 >> k) & M)` with k in 0..31 and M < 2^32 -> `((u32 >> k) & M)`
    // `(((unsigned int)x >> k) & M)` with k in 0..31 and M < 2^(32-k) -> `((x >> k) & M)`
    // `((unsigned __int128)u64 & 0xFFFFFFFFFFFFFFFFULL)` -> `(unsigned __int128)u64`
    // `((T)e & M)` when M < 2^min(T.w, 31) and UAC type is unchanged -> `(e & M)`
    if (op === '&') {
      const stripU64Rsh = (shSide, maskSide) => {
        const mv = numVal(maskSide);
        if (!mv || mv.val >= 2n ** 32n) return shSide;
        if (shSide.k !== 'bin' || shSide.op !== '>>' || shSide.l.k !== 'cast') return shSide;
        const ct = parseType(shSide.l.type);
        const et = typeOf(shSide.l.e, env);
        const kv = numVal(shSide.r);
        if (isInt(ct) && ct.w === 64 && !ct.s && isInt(et) && !et.s && et.w <= 32 && kv && kv.val >= 0n && kv.val < 32n) {
          return { ...shSide, l: shSide.l.e };
        }
        if (isInt(ct) && ct.w === 32 && !ct.s && !isFloatWrap(shSide.l.e) && (isInt(et) || (et.k === 'unknown' && shSide.l.e.k === 'call')) && kv && kv.val >= 0n && kv.val < 32n && mv.val < (1n << (32n - kv.val))) {
          return { ...shSide, l: shSide.l.e };
        }
        return shSide;
      };
      l = stripU64Rsh(l, r);
      r = stripU64Rsh(r, l);
      const stripU128Mask = (castSide, maskSide) => {
        const mv = numVal(maskSide);
        if (!mv || mv.val !== 0xFFFFFFFFFFFFFFFFn || castSide.k !== 'cast') return null;
        const ct = parseType(castSide.type);
        const et = typeOf(castSide.e, env);
        if (isInt(ct) && ct.w === 128 && !ct.s && isInt(et) && !et.s && et.w <= 64) return castSide;
        return null;
      };
      const u128Keep = stripU128Mask(l, r) ?? stripU128Mask(r, l);
      if (u128Keep) return u128Keep;
      const stripMaskedNarrow = (castSide, maskSide) => {
        if (castSide.k !== 'cast') return castSide;
        const mv = numVal(maskSide);
        if (!mv || mv.val < 0n) return castSide;
        const ct = parseType(castSide.type);
        const et = typeOf(castSide.e, env);
        const ot = typeOf(maskSide, env);
        if (isInt(ct) && isInt(et) && isInt(ot) && ct.w < 32 && mv.val < (1n << BigInt(ct.w)) && sameType(arith(ct, ot), arith(et, ot))) {
          return castSide.e;
        }
        return castSide;
      };
      l = stripMaskedNarrow(l, r);
      r = stripMaskedNarrow(r, l);
    }
    // `(unsigned __int64)e * C` / `(__int64)e * C` -> `CULL * e` / `CLL * e`
    if (op === '*') {
      const widenMul = (castSide, numSide, castFirst) => {
        if (castSide.k !== 'cast') return null;
        const ct = parseType(castSide.type);
        const et = typeOf(castSide.e, env);
        const nv = numVal(numSide);
        if (!nv || nv.suf || nv.val >= 2n ** 31n || !isInt(ct) || !isInt(et)) return null;
        if (ct.w === 64 && et.w <= 32) {
          const lit = { k: 'num', text: `${nv.raw}${ct.s ? 'LL' : 'ULL'}` };
          return { k: 'bin', op: '*', l: lit, r: castSide.e };
        }
        if (ct.w === 32 && !ct.s && et.w === 32 && et.s) {
          const lit = { k: 'num', text: `${nv.raw}u` };
          return castFirst ? { k: 'bin', op: '*', l: castSide.e, r: lit } : { k: 'bin', op: '*', l: lit, r: castSide.e };
        }
        return null;
      };
      const m1 = widenMul(l, r, true) ?? widenMul(r, l, false);
      if (m1) return m1;
    }
    // `0 & pure` -> `0`, `0 | e` / `e | 0` -> `e` when the type does not widen
    if (op === '&') {
      const lv = numVal(l);
      const rv = numVal(r);
      const lt = typeOf(l, env);
      const rt = typeOf(r, env);
      if (lv && lv.val === 0n && pure(r) && isInt(lt) && isInt(rt) && sameType(arith(lt, rt), lt)) return l;
      if (rv && rv.val === 0n && pure(l) && isInt(lt) && isInt(rt) && sameType(arith(lt, rt), rt)) return r;
      if (lv && lv.val === 0n && pure(r) && isInt(lt) && isInt(rt) && rt.w <= 64) return { k: 'num', text: rt.w === 64 ? (rt.s ? '0LL' : '0ULL') : (rt.s ? '0' : '0u') };
      if (rv && rv.val === 0n && pure(l) && isInt(lt) && isInt(rt) && lt.w <= 64) return { k: 'num', text: lt.w === 64 ? (lt.s ? '0LL' : '0ULL') : (lt.s ? '0' : '0u') };
      if ((lv && lv.val === 0n && pure(r) && isInt(rt) && rt.w === 128) || (rv && rv.val === 0n && pure(l) && isInt(lt) && lt.w === 128)) return { k: 'num', text: '0' };
    }
    if (op === '|') {
      const lv = numVal(l);
      const rv = numVal(r);
      const lt = typeOf(l, env);
      const rt = typeOf(r, env);
      if (lv && lv.val === 0n && isInt(lt) && isInt(rt) && sameType(arith(lt, rt), rt)) return r;
      if (rv && rv.val === 0n && isInt(lt) && isInt(rt) && sameType(arith(lt, rt), lt)) return l;
    }
    // `ptr + (unsigned __int64)u32` -> `ptr + u32` and `ptr + (__int64)i32` -> `ptr + i32`
    if (op === '+' || op === '-') {
      const lt0 = typeOf(l, env);
      const rt0 = typeOf(r, env);
      if (lt0.k === 'ptr' && r.k === 'cast') {
        const ct = parseType(r.type);
        const et = typeOf(r.e, env);
        if (isInt(ct) && ct.w === 64 && isInt(et) && et.w <= 32 && ct.s === et.s) r = r.e;
      } else if (op === '+' && rt0.k === 'ptr' && l.k === 'cast') {
        const ct = parseType(l.type);
        const et = typeOf(l.e, env);
        if (isInt(ct) && ct.w === 64 && isInt(et) && et.w <= 32 && ct.s === et.s) l = l.e;
      }
    }
    // `(T)&X - (T)&X` -> `0` (same symbol address subtracted from itself)
    if (op === '-' && l.k === 'cast' && r.k === 'cast' && l.type === r.type
        && l.e.k === 'un' && l.e.op === '&' && r.e.k === 'un' && r.e.op === '&'
        && l.e.e.k === 'id' && r.e.e.k === 'id' && l.e.e.name === r.e.e.name) {
      const ct = parseType(l.type);
      if (isInt(ct) && ct.w === 64) return { k: 'num', text: ct.s ? '0LL' : '0ULL' };
    }
    // `e + 0` / `e - 0` / `0 + e` when the type does not widen
    if (op === '+' || op === '-') {
      const rv = numVal(r);
      const lt = typeOf(l, env);
      const rt = typeOf(r, env);
      if (rv && rv.val === 0n && (lt.k === 'ptr' || (isInt(lt) && isInt(rt) && sameType(arith(lt, rt), lt)))) return l;
      if (op === '+') {
        const lv = numVal(l);
        if (lv && lv.val === 0n && (rt.k === 'ptr' || (isInt(rt) && isInt(lt) && sameType(arith(lt, rt), rt)))) return r;
      }
    }
    // `(unsigned int)e op C` / `C op (unsigned int)e` (32-bit signed e, plain literal C < 2^31) -> `e op Cu` / `Cu op e`
    if (op === '+' || op === '-') {
      if (l.k === 'cast') {
        const ct = parseType(l.type);
        const et = typeOf(l.e, env);
        const nv = numVal(r);
        if (isInt(ct) && ct.w === 32 && !ct.s && isInt(et) && et.w === 32 && et.s && nv && !nv.suf && nv.val < 2n ** 31n) {
          return { k: 'bin', op, l: l.e, r: { k: 'num', text: `${nv.raw}u` } };
        }
      }
      if (r.k === 'cast') {
        const ct = parseType(r.type);
        const et = typeOf(r.e, env);
        const nv = numVal(l);
        if (isInt(ct) && ct.w === 32 && !ct.s && isInt(et) && et.w === 32 && et.s && nv && !nv.suf && nv.val < 2n ** 31n) {
          return { k: 'bin', op, l: { k: 'num', text: `${nv.raw}u` }, r: r.e };
        }
      }
    }
    return { k: 'bin', op, l, r };
  };
  const isGlobalAddr = (n) => n?.k === 'un' && n.op === '&' && n.e?.k === 'id' && /^global_[0-9A-Fa-f]+$/.test(n.e.name);
  const isBytePtr = (n) => {
    const t = typeOf(n, env);
    if (t.k !== 'ptr') return false;
    const elem = parseType(t.to);
    return (isInt(elem) && elem.w === 8) || t.to === 'char' || t.to === 'void';
  };
  const isByteArrayBase = (n) => {
    if (n?.k === 'id' && isBytePtr(n)) return true;
    if (n?.k === 'bin' && (n.op === '+' || n.op === '-')) {
      if (isByteArrayBase(n.l) && isInt(typeOf(n.r, env))) return true;
      if (n.op === '+' && isInt(typeOf(n.l, env)) && isByteArrayBase(n.r)) return true;
    }
    return false;
  };
  // Strip `(unsigned __int64)p` for ANY pointer `p` in direct sink/eq/arg positions (never inside arithmetic)
  const stripDirectPtrU64 = (n) => {
    if (!n || reexecutable) return n;
    if (n.k === 'cast') {
      const ct = parseType(n.type);
      if (isInt(ct) && ct.w === 64 && !ct.s && typeOf(n.e, env).k === 'ptr') return n.e;
    }
    return stripSafePtrU64(n);
  };
  // Strip `(unsigned __int64)p` for non-call pointers in direct 64-bit unsigned sink positions
  const stripSinkPtrU64 = (n) => {
    if (!n || reexecutable) return n;
    if (n.k === 'cast') {
      const ct = parseType(n.type);
      if (isInt(ct) && ct.w === 64 && !ct.s && typeOf(n.e, env).k === 'ptr' && n.e.k !== 'call') return n.e;
    }
    return stripSafePtrU64(n);
  };
  // Strip `(unsigned __int64)` on `&global_XXXX` or 1-byte `stack_buf` (and `stack_buf + int`) in pointer/64-bit-int contexts
  // where no pointer subtraction or non-byte-scaled pointer arithmetic is introduced.
  const stripSafePtrU64 = (n) => {
    if (!n || reexecutable) return n;
    if (n.k === 'tern') {
      const a = stripSafePtrU64(n.a);
      const b = stripSafePtrU64(n.b);
      return a === n.a && b === n.b ? n : { ...n, a, b };
    }
    if (n.k === 'bin' && (n.op === '+' || n.op === '-')) {
      if (n.l.k === 'cast' && isInt(parseType(n.l.type)) && parseType(n.l.type).w === 64 && isByteArrayBase(n.l.e) && isInt(typeOf(n.r, env))) {
        return { ...n, l: n.l.e };
      }
      if (n.op === '+' && n.r.k === 'cast' && isInt(parseType(n.r.type)) && parseType(n.r.type).w === 64 && isByteArrayBase(n.r.e) && isInt(typeOf(n.l, env))) {
        return { ...n, r: n.r.e };
      }
      const nl = stripSafePtrU64(n.l);
      if (nl !== n.l && isByteArrayBase(nl) && isInt(typeOf(n.r, env))) return { ...n, l: nl };
      return n;
    }
    if (n.k === 'cast') {
      const ct = parseType(n.type);
      if (isInt(ct) && ct.w === 64 && !ct.s) {
        if (isGlobalAddr(n.e)) return n.e;
        if (isByteArrayBase(n.e)) return n.e;
        if (n.e.k === 'bin' && (n.e.op === '+' || n.e.op === '-')) {
          const inner = stripSafePtrU64(n.e);
          if (isByteArrayBase(inner)) return inner;
        }
      }
    }
    return n;
  };
  const MASK32 = 0xFFFFFFFFn;
  const MASK64 = 0xFFFFFFFFFFFFFFFFn;
  const evalConstInt = (node, depth = 0) => {
    if (!node || depth > 16) return null;
    if (node.k === 'num') {
      const nv = numVal(node);
      if (!nv || nv.val > MASK64) return null;
      const t = literalType(node.text);
      if (!isInt(t) || (t.w !== 32 && t.w !== 64)) return null;
      return { bits: t.w === 32 ? (nv.val & MASK32) : nv.val, t };
    }
    if (node.k === 'un' && node.op === '-') {
      const inner = evalConstInt(node.e, depth + 1);
      if (!inner) return null;
      const pt = promote(inner.t);
      const neg = (0n - inner.bits) & (pt.w === 32 ? MASK32 : MASK64);
      return { bits: neg, t: pt };
    }
    if (node.k === 'cast') {
      const ct = parseType(node.type);
      if (!isInt(ct) || (ct.w !== 32 && ct.w !== 64)) return null;
      const inner = evalConstInt(node.e, depth + 1);
      if (!inner) return null;
      let bits = inner.bits;
      if (ct.w === 32) {
        bits &= MASK32;
      } else if (inner.t.w === 32) {
        bits = (inner.t.s && (bits & 0x80000000n)) ? (bits | 0xFFFFFFFF00000000n) : (bits & MASK32);
      }
      return { bits, t: ct };
    }
    return null;
  };
  const extendConstToCommon = (v, common) => {
    if (common.w === 32) return v.bits & MASK32;
    if (v.t.w === 32) {
      return (v.t.s && (v.bits & 0x80000000n)) ? (v.bits | 0xFFFFFFFF00000000n) : (v.bits & MASK32);
    }
    return v.bits;
  };
  const evalConstBool = (node, depth = 0) => {
    if (!node || depth > 16) return -1;
    if (node.k === 'un' && node.op === '!') {
      const iv = evalConstBool(node.e, depth + 1);
      return iv < 0 ? -1 : (iv === 0 ? 1 : 0);
    }
    if (node.k === 'bin') {
      if (node.op === '&&') {
        const lv = evalConstBool(node.l, depth + 1);
        if (lv === 0) return 0;
        const rv = evalConstBool(node.r, depth + 1);
        if (rv === 0 && pure(node.l)) return 0;
        if (lv === 1 && rv === 1) return 1;
        return -1;
      }
      if (node.op === '||') {
        const lv = evalConstBool(node.l, depth + 1);
        if (lv === 1) return 1;
        const rv = evalConstBool(node.r, depth + 1);
        if (rv === 1 && pure(node.l)) return 1;
        if (lv === 0 && rv === 0) return 0;
        return -1;
      }
      if (node.op === '==' || node.op === '!=') {
        const lv = evalConstInt(node.l, depth + 1);
        const rv = evalConstInt(node.r, depth + 1);
        if (lv && rv) {
          const common = arith(lv.t, rv.t);
          if (!isInt(common) || (/** @type {any} */ (common).w !== 32 && /** @type {any} */ (common).w !== 64)) return -1;
          const eq = extendConstToCommon(lv, common) === extendConstToCommon(rv, common);
          return node.op === '==' ? (eq ? 1 : 0) : (eq ? 0 : 1);
        }
        return -1;
      }
    }
    const ci = evalConstInt(node, depth + 1);
    if (ci) {
      const val = ci.t.w === 32 ? (ci.bits & MASK32) : ci.bits;
      return val !== 0n ? 1 : 0;
    }
    return -1;
  };
  const isZeroIntConst = (node) => {
    if (!node || node.k !== 'num') return false;
    if (ZERO_LIT_RE.test(node.text)) return true;
    const nv = numVal(node);
    return Boolean(nv && nv.val === 0n);
  };
  const isSafePtrCastInner = (node) => {
    if (!node) return false;
    if (isZeroIntConst(node)) return true;
    const iet = typeOf(node, env);
    return iet.k === 'ptr' || (isInt(iet) && iet.w === 64);
  };
  // under a cut of `w` bits only the low bits of these operands matter
  const tidy = (n, w) => {
    if (!n) return n;
    if (n.k === 'cast') {
      const t = parseType(n.type);
      const inner = n.e;
      // (T *)(uintptr_t)x -> (T *)x when x is 0, pointer, or 64-bit int (fn-ptr allowed only for literal 0 in reexecutable)
      if (t.k === 'ptr' && inner.k === 'cast' && (!reexecutable || t.to !== 'fn' || isZeroIntConst(inner.e)) && isInt(parseType(inner.type)) && parseType(inner.type).w === 64) {
        const iet = typeOf(inner.e, env);
        if (isSafePtrCastInner(inner.e) || (!reexecutable && isInt(iet) && iet.w >= 32)) {
          return tidy({ ...n, e: inner.e }, w);
        }
      }
      // (T *)((unsigned __int64)stack_buf + off) -> (T *)(stack_buf + off)
      if (!reexecutable && t.k === 'ptr') {
        const stripped = stripSafePtrU64(inner);
        if (stripped !== inner) return tidy({ ...n, e: stripped }, w);
      }
      // (T)(T)e -> (T)e for any e (including (uint64)(uintptr_t)p -> (uintptr_t)p keeping inner);
      // (T1)(T2)e -> (T1)e when T2 is at least as wide as T1 (preserving keepUintptr).
      if (inner.k === 'cast') {
        const t2 = parseType(inner.type);
        const keepUintptr = reexecutable && isPtrIntType(inner.type) && !isPtrIntType(n.type);
        if (sameType(t, t2)) return tidy(inner, w);
        const et2 = typeOf(inner.e, env);
        if (!keepUintptr && !(reexecutable && isPtrIntType(inner.type)) && isInt(t) && isInt(t2) && ((isInt(et2) && t2.w >= t.w) || isBoolExpr(inner.e))) return tidy({ ...n, e: inner.e }, w);
      }
      const innerW = isInt(t) ? Math.min(t.w, w ?? t.w) : null;
      let e = tidy(inner, isInt(t) && isInt(typeOf(inner, env)) ? innerW : null);
      if (t.k === 'ptr') {
        if (e.k === 'cast' && (!reexecutable || t.to !== 'fn' || isZeroIntConst(e.e)) && isInt(parseType(e.type)) && parseType(e.type).w === 64 && isSafePtrCastInner(e.e)) {
          e = e.e;
        } else {
          const stripped = stripSafePtrU64(e);
          if (stripped !== e) e = stripped;
        }
      }
      if (e.k === 'cast') {
        const t2 = parseType(e.type);
        const keepUintptr = reexecutable && isPtrIntType(e.type) && !isPtrIntType(n.type);
        if (sameType(t, t2)) return e;
        const et2 = typeOf(e.e, env);
        if (t.k === 'float' && t.w === 32 && t2.k === 'float' && t2.w === 64 && et2.k === 'float' && et2.w === 32) {
          return e.e;
        }
        if (!keepUintptr && !(reexecutable && isPtrIntType(e.type)) && isInt(t) && isInt(t2) && !(e.e.k === 'cast' && !isInt(typeOf(e.e.e, env))) && ((isInt(et2) && t2.w >= t.w) || isBoolExpr(e.e))) {
          e = e.e;
        }
      }
      if (isInt(t) && e.k === 'bin' && (e.op === '+' || e.op === '-')) {
        const rv = numVal(e.r);
        const lv = numVal(e.l);
        if (rv && rv.val === 0n && isInt(typeOf(e.l, env)) && typeOf(e.l, env).w >= t.w) e = e.l;
        else if (e.op === '+' && lv && lv.val === 0n && isInt(typeOf(e.r, env)) && typeOf(e.r, env).w >= t.w) e = e.r;
      }
      const out = { ...n, e };
      if (sameValueCast(out, w)) {
        return e;
      }
      return out;
    }
    if (isModular(n) && w != null) {
      const out = n.k === 'bin'
        ? { ...n, l: tidy(n.l, w), r: n.op === '<<' ? tidy(n.r, null) : tidy(n.r, w) }
        : { ...n, e: tidy(n.e, w) };
      const tb = typeOf(n, env);
      const ta = typeOf(out, env);
      if (n.k === 'bin' && n.op === '<<' && isInt(tb) && isInt(ta) && ta.w < tb.w &&
          (ta.s || !shiftFits(n.r, BigInt(ta.w)))) {
        return tidyBin(n.op, tidy(n.l, null), out.r);
      }
      // keep the operation unsigned when it was (signed overflow is undefined)
      const isBoolNode = (x) => (x?.k === 'bin' && ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(x.op)) || (x?.k === 'un' && x.op === '!');
      const safeBoolAdd = n.k === 'bin' && (n.op === '+' || n.op === '-') && ((isBoolNode(out.l) && numVal(out.r) && numVal(out.r).val < 2n ** 30n) || (n.op === '+' && isBoolNode(out.r) && numVal(out.l) && numVal(out.l).val < 2n ** 30n));
      if (!safeBoolAdd && isInt(tb) && !tb.s && isInt(ta) && ta.s && n.op !== '&' && n.op !== '|' && n.op !== '^' && n.op !== '~') {
        if (n.k === 'bin') return tidyBin(n.op, tidy(n.l, null), tidy(n.r, null));
        return { ...n, e: tidy(n.e, null) };
      }
      return n.k === 'bin' ? tidyBin(out.op, out.l, out.r) : out;
    }
    if (n.k === 'tern') {
      const tcNode = stripBoolCondCast(tidy(n.c, null));
      let taNode = tidy(n.a, w);
      let tbNode = tidy(n.b, w);
      const stripU64TernBranch = (br, other) => {
        if (br.k !== 'cast') return br;
        const bt = br.type.trim();
        if (reexecutable && (bt === 'uintptr_t' || bt === 'size_t')) return br;
        const ct = parseType(br.type);
        if (!(isInt(ct) && ct.w === 64 && !ct.s)) return br;
        const ot = typeOf(other, env);
        if (!(isInt(ot) && ot.w === 64 && !ot.s)) return br;
        const inner = br.e;
        if (isFloatWrap(inner)) return br;
        const et = typeOf(inner, env);
        if (!isInt(et) || et.w > 64) return br;
        if (reexecutable && inner.k === 'cast' && isPtrIntType(inner.type)) return br;
        return inner;
      };
      taNode = stripU64TernBranch(taNode, tbNode);
      tbNode = stripU64TernBranch(tbNode, taNode);
      const cv = evalConstBool(tcNode);
      if (cv >= 0) {
        const chosen = cv === 1 ? taNode : tbNode;
        const ta = typeOf(taNode, env);
        const tb = typeOf(tbNode, env);
        const tch = typeOf(chosen, env);
        const tt = (ta.k === 'ptr' && tb.k === 'ptr') ? (sameType(ta, tb) ? ta : UNKNOWN_PTR) : arith(ta, tb);
        if (sameType(tch, tt) || (w != null && isInt(tch) && isInt(tt) && tch.w >= w && tt.w >= w)) {
          return chosen;
        }
        if (isInt(tt) && tt.w === 32 && !tt.s && isInt(tch) && tch.w === 32 && tch.s) {
          return { k: 'cast', type: reexecutable ? 'uint32_t' : 'unsigned int', e: chosen };
        }
      }
      return { ...n, c: tcNode, a: taNode, b: tbNode };
    }
    if (n.k === 'bin' && (n.op === '==' || n.op === '!=')) {
      // `(unsigned int)x == 0` and `((unsigned int)x & 1) == 0` with a 32-bit x: equality only compares the bits
      const strip = (side, other) => {
        const ot = typeOf(other, env);
        const lit = other.k === 'num' && /^\d+$/.test(other.text) && BigInt(other.text) < 2n ** 31n;
        if (side.k === 'bin' && side.op === '&' && (lit || (isInt(ot) && ot.w === 32))) {
          const stripMaskCast = (a, b) => {
            if (a.k !== 'cast') return a;
            const ct0 = parseType(a.type);
            if (isInt(ct0) && ct0.w === 32 && !ct0.s && isCurU32(a.e) && fits32Now(b) && other.k === 'num' && /^0[uUlL]*$/.test(other.text)) return a.e;
            const bv = numVal(b);
            if (!bv || bv.val >= 2n ** 31n) return a;
            const t = parseType(a.type);
            const et = typeOf(a.e, env);
            if (isInt(t) && t.w === 32 && !t.s && isInt(et) && et.w === 32 && et.s) return a.e;
            if (isInt(t) && t.w === 32 && !t.s && isCurU32(a.e)) return a.e;
            if (isInt(t) && t.w === 64 && isInt(et) && et.w >= 32) return a.e;
            return a;
          };
          const sl = stripMaskCast(side.l, side.r);
          const sr = stripMaskCast(side.r, sl);
          if (sl !== side.l || sr !== side.r) return { ...side, l: sl, r: sr };
        }
        if (side.k !== 'cast') return side;
        const t = parseType(side.type);
        const et = typeOf(side.e, env);
        if (isInt(t) && t.w === 32 && !t.s && et.k === 'unknown' && side.e.k === 'call'
            && side.e.f.k === 'id' && !vars.has(side.e.f.name)
            && (knownCallSignature(side.e.f.name)?.retType === 'int' || ZERO_EQ_INT_CALLS.has(side.e.f.name))
            && other.k === 'num' && ZERO_LIT_RE.test(other.text)) {
          return side.e;
        }
        if (!isInt(t) || !isInt(et) || t.w < 32) return side;
        if (t.w === et.w && (lit || (isInt(ot) && ot.w === t.w))) return side.e;
        if (t.w > et.w && et.w >= 32 && lit) return side.e;
        if (t.w === 32 && !t.s && (isCurU32(side.e) || fits32Now(side.e)) && ((isInt(ot) && !ot.s) || (numVal(other) && numVal(other).val < 2n ** 32n))) return side.e;
        if (t.w === 32 && !t.s && isCurI32(side.e) && other.k === 'num' && /^0[uUlL]*$/.test(other.text)) return side.e;
        if (t.w === 32 && t.s && et.s && isCurI32(side.e) && ((isInt(ot) && ot.s) || lit)) return side.e;
        return side;
      };
      const l = tidy(n.l, null);
      const r = tidy(n.r, null);
      let l2 = strip(l, r);
      let r2 = strip(r, l2);
      const isZero = (x) => x.k === 'num' && /^0[uUlL]*$/.test(x.text);
      const stripVoidPtrCast = (x) => (x.k === 'cast' && parseType(x.type).k === 'ptr' && parseType(x.type).to === 'void' && (typeOf(x.e, env).k === 'ptr' || isZero(x.e))) ? x.e : x;
      const lt2 = typeOf(l2, env);
      const rt2 = typeOf(r2, env);
      if ((isInt(rt2) && rt2.w === 64) || rt2.k === 'ptr' || isZero(r2)) l2 = stripVoidPtrCast(stripDirectPtrU64(l2));
      if ((isInt(lt2) && lt2.w === 64) || lt2.k === 'ptr' || isZero(l2)) r2 = stripVoidPtrCast(stripDirectPtrU64(r2));
      return tidyBin(n.op, l2, r2);
    }
    if (n.k === 'asg' && n.op === '=' && n.l.k === 'id' && ptrText.has(n.l.name) && n.r.k === 'cast' && isInt(parseType(n.r.type)) && parseType(n.r.type).w === 64) {
      // the variable is a pointer now: it takes the pointer itself
      return { ...n, r: tidy(n.r.e, null) };
    }
    if (n.k === 'asg') {
      const lt = typeOf(n.l, env);
      const cut = isInt(lt) && ['=', '+=', '-=', '*=', '&=', '|=', '^='].includes(n.op) ? lt.w : null;
      let rhs = tidy(n.r, cut);
      if (n.op === '=') {
        if (sameType(lt, U32)) rhs = stripAssignedMaskShift(n.l, rhs);
        rhs = stripSinkCast(rhs, lt);
        if (lt.k === 'ptr') rhs = stripDirectPtrU64(rhs);
        else if (isInt(lt) && lt.w === 64) rhs = lt.s ? stripSafePtrU64(rhs) : stripSinkPtrU64(rhs);
      } else if (COMPOUND_MOD_OPS.has(n.op) && isInt(lt) && rhs.k === 'cast') {
        const ct = parseType(rhs.type);
        const et = typeOf(rhs.e, env);
        if (isInt(ct) && !isFloatWrap(rhs.e)) {
          if (isInt(et)) {
            if (sameType(ct, lt)) rhs = rhs.e;
            else if (lt.w <= 32 && ct.w >= lt.w) rhs = rhs.e;
            else if (lt.w === 64 && ct.w === 32 && !ct.s && fits32Now(rhs.e)) rhs = rhs.e;
          } else if (et.k === 'unknown' && rhs.e.k === 'call' && lt.w <= 32 && ct.w >= lt.w) {
            rhs = rhs.e;
          }
        }
      }
      return { ...n, l: tidy(n.l, null), r: rhs };
    }
    switch (n.k) {
      case 'un': {
        let inner = tidy(n.e, null);
        if (n.op === '!') inner = stripBoolCondCast(inner);
        return { ...n, e: inner };
      }
      case 'post': return { ...n, e: tidy(n.e, null) };
      case 'bin': {
        let tl = tidy(n.l, null);
        let tr = tidy(n.r, null);
        if (n.op === '&&' || n.op === '||') {
          tl = stripBoolCondCast(tl);
          tr = stripBoolCondCast(tr);
        }
        return tidyBin(n.op, tl, tr);
      }
      case 'call': {
        const args = n.args.map((a) => stripDirectPtrU64(tidy(a, null)));
        // a known, fixed-arity C library or helper call converts each argument to its parameter type
        const fname = n.f.k === 'id' && !vars.has(n.f.name) ? n.f.name : null;
        const callee = fname ? knownCallSignature(fname) : null;
        if (callee && !callee.variadic && Array.isArray(callee.paramTypes) && callee.paramTypes.length === args.length) {
          args.forEach((a, k) => {
            const pt = callee.paramTypes[k];
            if (a.k === 'cast' && pt === 'ptr' && parseType(a.type).k === 'ptr') {
              if (a.e.k === 'num' && /^0[uUlL]*$/.test(a.e.text)) { args[k] = a.e; return; }
              const ct = parseType(a.type);
              const et = typeOf(a.e, env);
              if (VOID_PTR_CALLS.has(fname) && ct.to === 'void' && (et.k === 'ptr' || (!reexecutable && isInt(et) && et.w === 64 && a.e.k !== 'num'))) { args[k] = a.e; return; }
              if (CHAR_PTR_CALLS.has(fname) && ct.to === 'char' && ((et.k === 'ptr' && (!reexecutable || et.to === 'char')) || (!reexecutable && isInt(et) && et.w === 64 && a.e.k !== 'num'))) { args[k] = a.e; return; }
            }
            if (a.k !== 'cast' || !(pt === 'int' || pt === 'size')) return;
            if (reexecutable && a.type.trim() === 'size_t') return;
            const t = parseType(a.type);
            const et = typeOf(a.e, env);
            const want = pt === 'int' ? I32 : U64;
            if (isInt(t) && t.w === want.w && t.s === want.s && (isInt(et) || a.e.k === 'num')) args[k] = a.e;
          });
        } else if (fname && selfName && fname === selfName && paramNames.length === args.length) {
          args.forEach((a, k) => {
            const want = env.get(paramNames[k]);
            if (want) args[k] = stripSinkCast(a, want);
          });
        } else if (fname && HELPER_SIGS.has(fname)) {
          const hs = HELPER_SIGS.get(fname);
          if (hs.params && hs.params.length === args.length) {
            args.forEach((a, k) => {
              const want = hs.params[k];
              if (!want || a.k !== 'cast') return;
              const t = parseType(a.type);
              const et = typeOf(a.e, env);
              if (want.k === 'ptr' && t.k === 'ptr') {
                if (a.e.k === 'num' && /^0[uUlL]*$/.test(a.e.text)) { args[k] = a.e; return; }
                if (want.to === 'void' && t.to === 'void' && et.k === 'ptr') { args[k] = a.e; return; }
                return;
              }
              if (!isInt(want)) return;
              if (isInt(t) && t.w === want.w && t.s === want.s && (isInt(et) || a.e.k === 'num')) args[k] = a.e;
            });
          }
        }
        // Non-variadic calls: `(void *)p` when `p` is already a pointer, and `(T *)0` null pointer cast
        if (!fname || !VARARGS.has(fname)) {
          args.forEach((a, k) => {
            if (a.k !== 'cast') return;
            const ct = parseType(a.type);
            if (ct.k !== 'ptr') return;
            const et = typeOf(a.e, env);
            if (ct.to === 'void' && et.k === 'ptr') { args[k] = a.e; return; }
            if (ct.to === '_BYTE' && et.k === 'ptr' && (et.to === 'unsigned __int8' || et.to === 'uint8_t' || et.to === '_BYTE')) { args[k] = a.e; return; }
            if (a.e.k === 'num' && ZERO_LIT_RE.test(a.e.text) && !/^void\s*\*\s*\(\*\)/.test(a.type)) { args[k] = a.e; }
          });
        } else if (fname && FIXED_VARIADIC_PARAMS.has(fname)) {
          const fp = FIXED_VARIADIC_PARAMS.get(fname);
          for (let k = 0; k < Math.min(fp.length, args.length); k++) {
            const want = fp[k];
            const a = args[k];
            if (!want || a.k !== 'cast' || !isInt(want)) continue;
            const t = parseType(a.type);
            const nv = numVal(a.e);
            if (isInt(t) && nv && nv.val < 2n ** BigInt(want.w - (want.s ? 1 : 0))) args[k] = a.e;
            else if (isInt(t) && sameType(t, want) && isInt(typeOf(a.e, env))) args[k] = a.e;
          }
        }
        if (fname && VARARGS.has(fname)) {
          args.forEach((a, k) => {
            if (a.k === 'cast') {
              const ct = parseType(a.type);
              const et = typeOf(a.e, env);
              if (ct.k === 'ptr' && (ct.to === 'void' || ct.to === 'char') && ((et.k === 'ptr' && (!reexecutable || ct.to === 'void' || et.to === 'char')) || (!reexecutable && isInt(et) && et.w === 64 && a.e.k !== 'num'))) {
                args[k] = a.e;
              } else if (isInt(ct) && ct.w === 64 && !isFloatWrap(a.e) && ((isInt(et) && et.w === 64) || (et.k === 'unknown' && isSubCall(a.e)))) {
                args[k] = a.e;
              } else if (isInt(ct) && ct.w === 32 && !isFloatWrap(a.e) && ((isInt(et) && (et.w === 32 || (ct.s && et.w < 32))) || (et.k === 'unknown' && a.e.k === 'call') || (!ct.s && isCurU32(a.e)) || (ct.s && isCurI32(a.e)))) {
                args[k] = a.e;
              } else if (isInt(ct) && ct.w === 32 && isInt(et) && !isFloatWrap(a.e) && PRINTF_VARARGS.has(fname)) {
                let fmtIdx = -1;
                let fmtText = null;
                for (let fi = 0; fi < args.length; fi++) {
                  const ax = args[fi];
                  if (ax.k === 'str') { fmtIdx = fi; fmtText = ax.text; break; }
                  if (ax.k === 'id' && HEXLIT_RE.test(ax.name) && curRec?.lits) {
                    const resolved = curRec.lits[Number(ax.name.slice(8, -2))];
                    if (typeof resolved === 'string' && resolved.startsWith('"')) { fmtIdx = fi; fmtText = resolved; break; }
                  }
                }
                if (fmtIdx >= 0 && fmtText && k > fmtIdx) {
                  const specs = [];
                  for (const m of fmtText.matchAll(/%(%|[-+ #0-9.*]*(?:hh|h|ll|l|j|z|t|q|L)?[diuoxXfFeEgGaAcspn])/g)) {
                    if (m[1] !== '%') specs.push(m[1]);
                  }
                  const spec = specs[k - fmtIdx - 1];
                  if (spec && !/^(?:[-+ #0-9.*]*)(?:ll|l|j|z|t|q|L)/.test(spec) && /[diuoxXc]$/.test(spec)) {
                    args[k] = a.e;
                  }
                }
              }
            }
          });
        }
        return { ...n, f: tidy(n.f, null), args };
      }
      case 'idx': {
        // `p[(unsigned __int64)i]`: the index converts the same way without the cast
        let i = tidy(n.i, null);
        while (i.k === 'cast' && !(reexecutable && isPtrIntType(i.type)) && isInt(parseType(i.type)) && parseType(i.type).w === 64 && isInt(typeOf(i.e, env)) && typeOf(i.e, env).w <= 64) i = i.e;
        return { ...n, e: tidy(n.e, null), i };
      }
      case 'mem': return { ...n, e: tidy(n.e, null) };
      default: return n;
    }
  };

  const rewriteLitCasts = (node) => {
    if (!node) return node;
    if (node.k === 'cast') {
      const inner = rewriteLitCasts(node.e);
      return literalCastToSuffix({ ...node, e: inner });
    }
    switch (node.k) {
      case 'un': case 'post': case 'mem': return { ...node, e: rewriteLitCasts(node.e) };
      case 'bin': case 'asg': return { ...node, l: rewriteLitCasts(node.l), r: rewriteLitCasts(node.r) };
      case 'tern': return { ...node, c: rewriteLitCasts(node.c), a: rewriteLitCasts(node.a), b: rewriteLitCasts(node.b) };
      case 'call': return { ...node, f: rewriteLitCasts(node.f), args: node.args.map(rewriteLitCasts) };
      case 'idx': return { ...node, e: rewriteLitCasts(node.e), i: rewriteLitCasts(node.i) };
      default: return node;
    }
  };
  // Guard REG-UAC-SIGN-CHANGE-CAST: below 32 bits a sign change survives the
  // promotion to int: `(uint8_t)i8 == other_i8` with i8 = other_i8 = -1 is
  // 255 == -1, false, while the bare compare is true. The cast must stay.
  // Mirrors can_drop_same_width_eq_cast in ida_expr_tidy.cpp.
  // Regression: tests/decompiler/uac-sign-cast.test.mjs
  const canDropSameWidthEqCast = (ct, it, other) => ct.w === it.w &&
    (ct.s === it.s || (ct.w >= 32 && isInt(other) && other.w <= ct.w));
  const stripSameWidthEqCasts = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (node.k === 'bin') {
      const l = stripSameWidthEqCasts(node.l);
      const r = stripSameWidthEqCasts(node.r);
      let nl = l, nr = r;
      if (node.op === '==' || node.op === '!=') {
        if (nl.k === 'cast' && !(reexecutable && isPtrIntType(nl.type))) {
          const ct = parseType(nl.type), it = typeOf(nl.e, env), rt = typeOf(nr, env);
          if (isInt(ct) && isInt(it) && canDropSameWidthEqCast(ct, it, rt)) nl = nl.e;
        }
        if (nr.k === 'cast' && !(reexecutable && isPtrIntType(nr.type))) {
          const ct = parseType(nr.type), it = typeOf(nr.e, env), lt = typeOf(nl, env);
          if (isInt(ct) && isInt(it) && canDropSameWidthEqCast(ct, it, lt)) nr = nr.e;
        }
      }
      return (nl === node.l && nr === node.r) ? node : { ...node, l: nl, r: nr };
    }
    if (node.k === 'tern') {
      const c = stripSameWidthEqCasts(node.c);
      const a = stripSameWidthEqCasts(node.a);
      const b = stripSameWidthEqCasts(node.b);
      return (c === node.c && a === node.a && b === node.b) ? node : { ...node, c, a, b };
    }
    if (node.k === 'asg') {
      const r = stripSameWidthEqCasts(node.r);
      return r === node.r ? node : { ...node, r };
    }
    if (node.k === 'un') {
      const inner = stripSameWidthEqCasts(node.e);
      return inner === node.e ? node : { ...node, e: inner };
    }
    if (node.k === 'cast') {
      const inner = stripSameWidthEqCasts(node.e);
      return inner === node.e ? node : { ...node, e: inner };
    }
    if (node.k === 'call') {
      const args = node.args.map(stripSameWidthEqCasts);
      return args.every((a, i) => a === node.args[i]) ? node : { ...node, args };
    }
    return node;
  };
  const polishExpr = (node) => {
    if (!node) return node;
    let x = tidy(node, null);
    if (x.k === 'asg' && x.op === '=' && literalCastAtRoot(x.r, isInt(typeOf(x.l, env)) ? typeOf(x.l, env).w : null)) {
      const nv = numVal(x.r.e);
      x = { ...x, r: (nv && nv.val < 2n ** 31n) ? { k: 'num', text: nv.raw } : x.r.e };
    }
    x = stripSameWidthEqCasts(rewriteLitCasts(x));
    if (x.k === 'asg' && x.op === '=' && x.r.k === 'cast' && !(reexecutable && isPtrIntType(x.r.type)) && !(reexecutable && x.r.e.k === 'cast' && isPtrIntType(x.r.e.type))) {
      const lt = typeOf(x.l, env);
      const ct = parseType(x.r.type);
      const rt = typeOf(x.r.e, env);
      if (isInt(lt) && isInt(ct) && (isInt(rt) || (rt.k === 'unknown' && x.r.e.k === 'call' && (sameType(lt, ct) || isSubCall(x.r.e)))) && !(x.r.e.k === 'cast' && !isInt(typeOf(x.r.e.e, env))) && (lt.w === ct.w || (isSubCall(x.r.e) && ct.w >= lt.w)) && (lt.w === 32 || (lt.w === 64 && (rt.w === 64 || rt.k === 'unknown')))) {
        x = { ...x, r: x.r.e };
      }
    }
    if (x.k === 'asg' && x.op === '=' && x.l.k === 'id' && vars.has(x.l.name) && x.r.k === 'bin') {
      const { l, r: rhs } = x;
      const op = rhs.op;
      const same = (n) => n.k === 'id' && n.name === l.name;
      const lt = typeOf(l, env);
      const keep = isInt(lt) && sameType(typeOf(rhs, env), lt);
      if (keep && ['+', '-', '*', '&', '|', '^', '<<', '>>', '/', '%'].includes(op)) {
        let other = null;
        if (same(rhs.l)) other = rhs.r;
        else if (same(rhs.r) && ['+', '*', '&', '|', '^'].includes(op)) other = rhs.l;
        if (other) {
          if ((op === '+' || op === '-') && other.k === 'num' && /^1(?:[uUlL]*)$/.test(other.text)) x = { k: 'un', op: op === '+' ? '++' : '--', e: l };
          else x = { k: 'asg', op: `${op}=`, l, r: other };
        }
      }
    }
    return x;
  };
  /* itemByRec and addrTakenVars already built above */
  const collectModified = (node, out) => {
    if (!node) return;
    if (node.k === 'asg' && node.l.k === 'id') out.add(node.l.name);
    if ((node.k === 'un' || node.k === 'post') && (node.op === '++' || node.op === '--') && node.e.k === 'id') out.add(node.e.name);
    for (const c of kids(node)) collectModified(c, out);
  };
  const activeForLoops = []; // [{ indent, name }]
  const resetCurState = () => {
    curU32.clear();
    curI32.clear();
    zeroVars.clear();
    for (const fl of activeForLoops) curU32.add(fl.name);
  };
  const updateCurAfterAssign = (lhsName, rhsNode) => {
    const vt = env.get(lhsName);
    if (!vt || !isInt(vt) || vt.w !== 64 || addrTakenVars.has(lhsName) || /^(?:sp|stack_ptr|__)/.test(lhsName)) {
      curU32.delete(lhsName);
      curI32.delete(lhsName);
      zeroVars.delete(lhsName);
      return;
    }
    if (numVal(rhsNode)?.val === 0n) zeroVars.add(lhsName);
    else zeroVars.delete(lhsName);
    if (fits32Now(rhsNode)) {
      curU32.add(lhsName);
      curI32.delete(lhsName);
    } else if (fitsSigned32Now(rhsNode)) {
      curI32.add(lhsName);
      curU32.delete(lhsName);
    } else {
      curU32.delete(lhsName);
      curI32.delete(lhsName);
    }
  };
  let changed = arrayPromoted + splitChanged;
  let curRec = null;
  const ifStack = [];
  const MAX_IF_DEPTH = 16;
  const taintIfStack = () => { for (const f of ifStack) f.tainted = true; };
  const markIfModVar = (vn) => { if (ifStack.length) ifStack[ifStack.length - 1].modified.add(vn); };
  const markIfModSet = (s) => {
    if (!ifStack.length) return;
    const dst = ifStack[ifStack.length - 1].modified;
    for (const vn of s) dst.add(vn);
  };
  const restorePreIf = (f) => {
    curU32.clear();
    curI32.clear();
    zeroVars.clear();
    for (const vn of f.preU32) if (!addrTakenVars.has(vn)) curU32.add(vn);
    for (const vn of f.preI32) if (!addrTakenVars.has(vn)) curI32.add(vn);
    for (const vn of f.preZero) if (!addrTakenVars.has(vn)) zeroVars.add(vn);
  };
  for (let ri = 0; ri < recs.length; ri++) {
    const r = recs[ri];
    curRec = r;
    if (r.blank || r.removed) continue;
    const rIndent = r.indent ?? 0;
    while (activeForLoops.length && rIndent <= activeForLoops[activeForLoops.length - 1].indent && /^}/.test(r.code)) {
      activeForLoops.pop();
    }
    const it = itemByRec.get(r);
    if (!it) {
      if (!arrayDeclRecs.has(r) && !declOf.has(r)) {
        const rc = (r.code ?? '').trim();
        if (rc === '} else {' || rc === 'else {') {
          const top = ifStack[ifStack.length - 1];
          if (top && top.indent === rIndent && !top.tainted) {
            top.inElse = true;
            restorePreIf(top);
          } else {
            resetCurState();
            taintIfStack();
            ifStack.length = 0;
          }
        } else if (rc === '}') {
          const top = ifStack[ifStack.length - 1];
          if (top && top.indent === rIndent) {
            ifStack.pop();
            if (!top.tainted) {
              restorePreIf(top);
              for (const vn of top.modified) { curU32.delete(vn); curI32.delete(vn); zeroVars.delete(vn); }
              if (ifStack.length) markIfModSet(top.modified);
            } else {
              resetCurState();
              taintIfStack();
            }
          } else {
            resetCurState();
            ifStack.length = 0;
          }
        } else {
          resetCurState();
          taintIfStack();
        }
      }
      continue;
    }
    const { st } = it;
    const isElseIf = st.kind === 'if' && (st.head ?? '').startsWith('}');
    if (st.kind === 'while' || st.kind === 'switch' || st.kind === 'case-expr' || st.kind === 'case-return') {
      resetCurState();
      taintIfStack();
    } else if (isElseIf) {
      const elseIfHasBrace = (r.code ?? '').trim().endsWith('{');
      const top = ifStack[ifStack.length - 1];
      if (elseIfHasBrace && top && top.indent === rIndent && !top.tainted) {
        top.inElse = true;
        restorePreIf(top);
      } else {
        resetCurState();
        taintIfStack();
        ifStack.length = 0;
      }
    }
    if (st.kind === 'for') {
      resetCurState();
      taintIfStack();
      // Detect bounded `for (v = 0; v != K / < K / <= K; ++v)` and `for (v = init32; (uint32_t)v < K / != K; v = (uint32_t)(v + K))`
      let loopU32Var = null;
      if (st.init?.k === 'asg' && st.init.op === '=' && st.init.l.k === 'id') {
        const vn = st.init.l.name;
        const vt = env.get(vn);
        const initZero = numVal(st.init.r)?.val === 0n;
        const initFits32 = initZero || fits32Now(st.init.r);
        const stepInc = (st.step?.k === 'un' && st.step.op === '++' && st.step.e.k === 'id' && st.step.e.name === vn)
          || (st.step?.k === 'post' && st.step.op === '++' && st.step.e.k === 'id' && st.step.e.name === vn)
          || (st.step?.k === 'asg' && st.step.op === '+=' && st.step.l.k === 'id' && st.step.l.name === vn && numVal(st.step.r)?.val === 1n);
        let stepU32Add = false;
        if (!stepInc && st.step?.k === 'asg' && st.step.op === '=' && st.step.l.k === 'id' && st.step.l.name === vn && st.step.r?.k === 'cast') {
          const sct = parseType(st.step.r.type);
          const sinner = st.step.r.e;
          if (isInt(sct) && sct.w === 32 && !sct.s && sinner?.k === 'bin' && sinner.op === '+') {
            const kvNode = sinner.l?.k === 'id' && sinner.l.name === vn ? sinner.r
              : (sinner.r?.k === 'id' && sinner.r.name === vn ? sinner.l : null);
            const skv = kvNode ? numVal(kvNode) : null;
            if (skv && skv.val < 2n ** 32n) stepU32Add = true;
          }
        }
        const stepOk = (initZero && stepInc) || stepU32Add;
        let condLhsOk = st.cond?.l?.k === 'id' && st.cond.l.name === vn;
        if (!condLhsOk && (st.cond?.op === '!=' || st.cond?.op === '<') && st.cond.l?.k === 'cast') {
          const cct = parseType(st.cond.l.type);
          if (isInt(cct) && cct.w === 32 && !cct.s && st.cond.l.e?.k === 'id' && st.cond.l.e.name === vn) condLhsOk = true;
        }
        const condOk = st.cond?.k === 'bin' && ['!=', '<', '<='].includes(st.cond.op)
          && condLhsOk && numVal(st.cond.r) && numVal(st.cond.r).val < 2n ** 32n;
        if (initFits32 && vt && isInt(vt) && vt.w === 64 && !vt.s && !addrTakenVars.has(vn) && stepOk && condOk) {
          let modifiedInBody = false;
          for (let k = ri + 1; k < recs.length; k++) {
            const br = recs[k];
            if (br.blank || br.removed) continue;
            if ((br.indent ?? 0) <= rIndent && /^}/.test(br.code)) break;
            const bit = itemByRec.get(br);
            if (!bit) {
              if (hasIdent(br.code, vn)) { modifiedInBody = true; break; }
              continue;
            }
            const mods = new Set();
            if (bit.st.kind === 'for') { collectModified(bit.st.init, mods); collectModified(bit.st.cond, mods); collectModified(bit.st.step, mods); }
            else collectModified(bit.st.e, mods);
            if (mods.has(vn)) { modifiedInBody = true; break; }
          }
          if (!modifiedInBody) loopU32Var = vn;
        }
      }
      if (loopU32Var) {
        activeForLoops.push({ indent: rIndent, name: loopU32Var });
        curU32.add(loopU32Var);
      }
      const nextSt = { kind: 'for', init: polishExpr(st.init), cond: stripBoolCondCast(polishExpr(st.cond)), step: polishExpr(st.step) };
      const text = printStatement(nextSt);
      if (text != null && text !== r.code) {
        try {
          const again = parseStatement(text, isVar);
          if (again && printStatement(again) === text) { r.code = text; changed++; }
        } catch { /* keep the original text */ }
      }
      continue;
    }
    const root = st.e;
    let w = null;
    if ((st.kind === 'return' || st.kind === 'case-return') && isInt(retType)) w = retType.w;
    if (st.kind === 'decl') {
      const t = env.get(st.name);
      w = isInt(t) ? t.w : null;
    }
    let e = tidy(root, w);
    if (literalCastAtRoot(e, w)) {
      const nv = numVal(e.e);
      e = (nv && nv.val < 2n ** 31n) ? { k: 'num', text: nv.raw } : e.e;
    }
    if (e.k === 'asg' && e.op === '=' && literalCastAtRoot(e.r, isInt(typeOf(e.l, env)) ? typeOf(e.l, env).w : null)) {
      const nv = numVal(e.r.e);
      e = { ...e, r: (nv && nv.val < 2n ** 31n) ? { k: 'num', text: nv.raw } : e.r.e };
    }
    if (st.kind === 'decl') {
      const dt = env.get(st.name);
      e = stripSinkCast(e, dt);
      if (dt && dt.k === 'ptr') e = stripDirectPtrU64(e);
      else if (dt && isInt(dt) && dt.w === 64) e = dt.s ? stripSafePtrU64(e) : stripSinkPtrU64(e);
    }
    if (st.kind === 'return' || st.kind === 'case-return') {
      e = stripSinkCast(e, retType);
      if (retType.k === 'other' && retType.name === 'char' && e.k === 'tern') {
        const stripCharB = (b) => {
          if (b.k !== 'cast' || isFloatWrap(b.e)) return b;
          const ct = parseType(b.type);
          const et = typeOf(b.e, env);
          return isInt(ct) && ct.w >= 8 && (isInt(et) || (et.k === 'other' && et.name === 'char')) ? b.e : b;
        };
        const na = stripCharB(e.a);
        const nb = stripCharB(e.b);
        if (na !== e.a || nb !== e.b) e = { ...e, a: na, b: nb };
      }
      if (retType.k === 'ptr') e = stripDirectPtrU64(e);
      else if (isInt(retType) && retType.w === 64) e = retType.s ? stripSafePtrU64(e) : stripSinkPtrU64(e);
      else if (retType.k === 'float' && e.k === 'cast' && sameType(parseType(e.type), retType) && typeOf(e.e, env).k === 'float') {
        e = e.e;
      } else if (retType.k === 'other' && e.k === 'cast' && !isFloatWrap(e.e)) {
        const ct = parseType(e.type);
        const et = typeOf(e.e, env);
        if (retType.name === 'char' && isInt(ct) && ct.w >= 8 && (isInt(et) || (et.k === 'other' && et.name === 'char'))) e = e.e;
        else if ((retType.name === '_Bool' || retType.name === 'bool') && isInt(ct) && isInt(et) && ct.w >= et.w) e = e.e;
        else if (retType.name === 'void' && isInt(ct) && ct.w === 32 && isInt(et) && et.w === 32) e = e.e;
      }
    }
    // `switch ((unsigned __int64)v)` -> `switch (v)` when all case labels fit in v's range
    if (st.kind === 'switch' && e.k === 'cast') {
      const t = parseType(e.type);
      const et = typeOf(e.e, env);
      if (isInt(t) && isInt(et) && et.w >= 32 && t.w >= et.w && (t.s === et.s || !et.s)) {
        const idx = recIndexByRec.get(r) ?? -1;
        let ok = idx >= 0;
        let seenCase = 0;
        const lo = et.s && t.s ? -(2n ** 31n) : 0n;
        const hi = !et.s ? 2n ** 32n : 2n ** 31n;
        for (let k = idx + 1; ok && k < recs.length; k++) {
          const cr = recs[k];
          if (cr.blank || cr.removed) continue;
          if ((cr.indent ?? 0) <= (r.indent ?? 0) && /^\}/.test(cr.code)) break;
          if ((cr.indent ?? 0) !== (r.indent ?? 0) && (cr.indent ?? 0) !== (r.indent ?? 0) + 1) continue;
          if (!cr.code.startsWith('case ')) continue;
          const cm = /^case\s+(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*\s*:/.exec(cr.code);
          if (!cm) { ok = false; break; }
          const cv = BigInt(cm[1]);
          if (cv < lo || cv >= hi) { ok = false; break; }
          seenCase++;
        }
        if (ok && seenCase > 0) e = e.e;
      }
    }
    if (st.kind === 'if' || st.kind === 'while' || st.kind === 'dowhile') {
      e = stripBoolCondCast(e);
    }
    // replace remaining safe literal casts like `(unsigned int)1` with `1u`
    e = rewriteLitCasts(e);
    // Recursively strip same-width sign-only casts in ==/!=
    e = stripSameWidthEqCasts(e);
    // Recursively strip redundant (uint32_t)(u32_expr) and (int32_t)/(int)(i32_expr) casts (1:1 with C++ strip_redundant_int32_casts)
    const stripRedundantInt32Casts = (node) => {
      if (!node) return node;
      switch (node.k) {
        case 'cast': {
          const inner = stripRedundantInt32Casts(node.e);
          const cur = inner === node.e ? node : { ...node, e: inner };
          const tn = cur.type.trim();
          if (reexecutable && (tn === 'uintptr_t' || tn === 'size_t')) return cur;
          if (reexecutable && inner.k === 'cast' && inner.type.trim() === 'uintptr_t') return cur;
          if (isFloatWrap(inner)) return cur;
          const ct = parseType(cur.type);
          const it = typeOf(inner, env);
          if (!isInt(ct) || !isInt(it) || ct.w !== 32 || it.w !== 32) return cur;
          if (!ct.s && !it.s) return inner;
          if (ct.s && it.s) {
            if (reexecutable && inner.k === 'call') return cur;
            if (inner.k === 'num') {
              const nv = numVal(inner);
              if (nv && nv.val > 2n ** 31n && nv.val < 2n ** 32n) return cur;
            }
            return inner;
          }
          return cur;
        }
        case 'un': case 'post': case 'mem': {
          const ne = stripRedundantInt32Casts(node.e);
          return ne === node.e ? node : { ...node, e: ne };
        }
        case 'bin': case 'asg': {
          const nl = stripRedundantInt32Casts(node.l);
          const nr = stripRedundantInt32Casts(node.r);
          return (nl === node.l && nr === node.r) ? node : { ...node, l: nl, r: nr };
        }
        case 'idx': {
          const ne = stripRedundantInt32Casts(node.e);
          const ni = stripRedundantInt32Casts(node.i);
          return (ne === node.e && ni === node.i) ? node : { ...node, e: ne, i: ni };
        }
        case 'tern': {
          const nc = stripRedundantInt32Casts(node.c);
          const na = stripRedundantInt32Casts(node.a);
          const nb = stripRedundantInt32Casts(node.b);
          return (nc === node.c && na === node.a && nb === node.b) ? node : { ...node, c: nc, a: na, b: nb };
        }
        case 'call': {
          const nf = stripRedundantInt32Casts(node.f);
          let ch = nf !== node.f;
          const nargs = node.args.map((a) => {
            const na = stripRedundantInt32Casts(a);
            if (na !== a) ch = true;
            return na;
          });
          return ch ? { ...node, f: nf, args: nargs } : node;
        }
        default: return node;
      }
    };
    e = stripRedundantInt32Casts(e);
    // Outermost redundant integer cast on assignment to same-width 32/64-bit integer variable
    if (st.kind === 'expr' && e.k === 'asg' && e.op === '=' && e.r.k === 'cast' && !(reexecutable && isPtrIntType(e.r.type)) && !(reexecutable && e.r.e.k === 'cast' && isPtrIntType(e.r.e.type))) {
      const lt = typeOf(e.l, env);
      const ct = parseType(e.r.type);
      const rt = typeOf(e.r.e, env);
      const callGuard = !(reexecutable && e.r.e.k === 'call' && lt.w <= 32 && lt.s);
      const innerOk = isInt(rt) || (rt.k === 'unknown' && ((e.r.e.k === 'call' && (sameType(lt, ct) || isSubCall(e.r.e))) || (lt.w === 32 && ct.w === 32 && isIntOrCallModular(e.r.e))));
      if (isInt(lt) && isInt(ct) && callGuard && innerOk && !(e.r.e.k === 'cast' && !isInt(typeOf(e.r.e.e, env))) && (lt.w === ct.w || (isSubCall(e.r.e) && ct.w >= lt.w)) && (lt.w === 32 || (lt.w === 64 && (rt.w === 64 || rt.k === 'unknown')))) {
        e = { ...e, r: e.r.e };
      }
    }
    // Outermost redundant integer cast on return matching 32-bit or 64-bit integer return type
    if ((st.kind === 'return' || st.kind === 'case-return') && e.k === 'cast' && !(reexecutable && isPtrIntType(e.type)) && retType && isInt(retType)) {
      const ct = parseType(e.type);
      const rt = typeOf(e.e, env);
      const callGuard = !(reexecutable && e.e.k === 'call' && retType.w <= 32 && retType.s);
      const innerOk = isInt(rt) || (rt.k === 'unknown' && ((e.e.k === 'call' && (sameType(retType, ct) || isSubCall(e.e))) || (retType.w === 32 && ct.w === 32 && isIntOrCallModular(e.e))));
      if (isInt(ct) && callGuard && innerOk && !(e.e.k === 'cast' && !isInt(typeOf(e.e.e, env))) && (retType.w === ct.w || (isSubCall(e.e) && ct.w >= retType.w)) && (retType.w === 32 || (retType.w === 64 && (rt.w === 64 || rt.k === 'unknown')))) {
        e = e.e;
      }
    }
    // In varargs (printf/etc.), (unsigned int)x or (int)x when x is already 32-bit int is identical on AArch64
    if (e.k === 'call' && e.f?.k === 'id' && VARARGS.has(e.f.name)) {
      e = {
        ...e,
        args: e.args.map((a) => {
          if (a.k === 'cast') {
            const ct = parseType(a.type);
            const at = typeOf(a.e, env);
            if (isInt(ct) && isInt(at) && ct.w === 32 && (at.w === 32 || (ct.s && at.w < 32))) return a.e;
          }
          return a;
        }),
      };
    }
    // `x = x;` and `(void)x;` do nothing
    if (st.kind === 'expr' && ((e.k === 'asg' && e.op === '=' && e.l.k === 'id' && e.r.k === 'id' && e.l.name === e.r.name && vars.has(e.l.name))
        || (e.k === 'cast' && e.type === 'void' && pure(e.e)))) {
      r.removed = true;
      changed++;
      continue;
    }
    // `x = x + 1;` -> `++x;`, `x = x op e;` -> `x op= e;` (x is a plain variable)
    if (st.kind === 'expr' && e.k === 'asg' && e.op === '=' && e.l.k === 'id' && vars.has(e.l.name) && e.r.k === 'bin') {
      const { l, r: rhs } = e;
      const op = rhs.op;
      const same = (n) => n.k === 'id' && n.name === l.name;
      const lt = typeOf(l, env);
      const keep = isInt(lt) && sameType(typeOf(rhs, env), lt);
      if (keep && ['+', '-', '*', '&', '|', '^', '<<', '>>', '/', '%'].includes(op)) {
        let other = null;
        if (same(rhs.l)) other = rhs.r;
        else if (same(rhs.r) && ['+', '*', '&', '|', '^'].includes(op)) other = rhs.l;
        if (other) {
          if ((op === '+' || op === '-') && other.k === 'num' && /^1(?:[uUlL]*)$/.test(other.text)) e = { k: 'un', op: op === '+' ? '++' : '--', e: l };
          else e = { k: 'asg', op: `${op}=`, l, r: other };
        }
      }
    }
    if (st.kind === 'decl') {
      const text = print(e);
      if (text !== it.decl.init) {
        const nl = r.code.indexOf('\n');
        const head = nl >= 0 ? r.code.slice(0, nl) : r.code;
        const tail = nl >= 0 ? r.code.slice(nl) : '';
        r.code = head.replace(/=\s*[^\r\n]+;$/, () => `= ${text};`) + tail;
        changed++;
      }
      markIfModVar(st.name);
      updateCurAfterAssign(st.name, e);
      continue;
    }
    const text = printStatement({ ...st, e });
    if (text != null && text !== r.code) {
      // the printed text must read back as the same tree
      try {
        const again = parseStatement(text, isVar);
        if (again && print(again.e) === print(e)) { r.code = text; changed++; }
      } catch { /* keep the original text */ }
    }
    if (st.kind === 'dowhile' || st.kind === 'while' || st.kind === 'switch') {
      resetCurState();
      taintIfStack();
    } else if (st.kind === 'expr' && e.k === 'asg' && e.op === '=' && e.l.k === 'id') {
      const mods = new Set();
      collectModified(e.r, mods);
      markIfModSet(mods);
      for (const m of mods) { curU32.delete(m); curI32.delete(m); zeroVars.delete(m); }
      markIfModVar(e.l.name);
      updateCurAfterAssign(e.l.name, e.r);
    } else {
      const mods = new Set();
      collectModified(e, mods);
      markIfModSet(mods);
      for (const m of mods) { curU32.delete(m); curI32.delete(m); zeroVars.delete(m); }
      if (st.kind === 'if' && !isElseIf && (r.code ?? '').trim().endsWith('{')) {
        if (ifStack.length < MAX_IF_DEPTH) {
          ifStack.push({
            indent: rIndent,
            tainted: false,
            inElse: false,
            preU32: new Set(curU32),
            preI32: new Set(curI32),
            preZero: new Set(zeroVars),
            modified: new Set(),
          });
        } else {
          resetCurState();
          taintIfStack();
        }
      }
    }
  }

  // narrowed declarations
  for (const [name, t] of narrowed) {
    const v = vars.get(name);
    const spelled = ptrText.has(name)
      ? ptrText.get(name).replace(/\s*\*$/, ' *')
      : t.w === 64
        ? (reexecutable ? (t.s ? 'long long' : 'uint64') : (t.s ? '__int64' : 'unsigned __int64'))
        : (t.s ? 'int' : (reexecutable ? 'uint32_t' : 'unsigned int'));
    if (v.param) {
      sigRec.code = sigRec.code.replace(new RegExp(String.raw`([(,]\s*)[^,()]*?\b${name}\s*(?=[,)])`), ptrText.has(name) ? `$1${spelled}${name}` : `$1${spelled} ${name}`);
    } else {
      const nl = v.rec.code.indexOf('\n');
      const head = nl >= 0 ? v.rec.code.slice(0, nl) : v.rec.code;
      const tail = nl >= 0 ? v.rec.code.slice(nl) : '';
      v.rec.code = head.replace(/^[^\r\n]*?(?=\b[A-Za-z_][A-Za-z0-9_]*(?:\s*=[^\r\n]*)?;$)/, ptrText.has(name) ? spelled : `${spelled} `) + tail;
      if (!ptrText.has(name) && t.w === 32 && /^\/\/ x\d+$/.test(v.rec.cmt ?? '')) v.rec.cmt = v.rec.cmt.replace('// x', '// w');
      changed++;
    }
  }
  // Safe strip of provably redundant casts inside synthetic `{ ... }` flag/NEON inline blocks
  const stripIntegerAssignmentCast = (all, lhs, rhs) => {
    if (/^(?:0[xX]|\d)/.test(rhs)) return `${lhs} = ${rhs}`;
    const rt = env.get(rhs);
    return rt && isInt(rt) ? `${lhs} = ${rhs}` : all;
  };
  for (const r of recs) {
    if (r.blank || r.removed) continue;
    const c = r.code;
    if (!c || !c.startsWith('{ ')) continue;
    let next = c;
    next = next.replace(/\b(__ca|__cb|__el)\s*=\s*\((?:unsigned int|uint32_t)\)\s*([A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+[uUlL]*|\d+[uUlL]*)\b/g, stripIntegerAssignmentCast);
    next = next.replace(/\b(__ca|__cb)\s*=\s*\((?:unsigned __int64|uint64_t)\)\s*([A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+[uUlL]*|\d+[uUlL]*)\b/g, stripIntegerAssignmentCast);
    next = next.replace(/\b__cin\s*=\s*\(unsigned __int64\)\s*\(\(__hex_nzcv >> 1u\) & 1u\)/g, '__cin = ((__hex_nzcv >> 1u) & 1u)');
    next = next.replace(/\b(int|unsigned int|int32_t|uint32_t) (__a) = \(\1\)\(/g, '$1 $2 = (');
    next = next.replace(/\(\(unsigned int\)\(\(__cr >> 63\) & 1u\) << 3\)/g, '(((__cr >> 63) & 1u) << 3)');
    next = next.replace(/\| \(unsigned int\)(\(\(\(~?\(__ca \^ __cb\) & \(__ca \^ __cr\)\) >> 63\) & 1u\));/g, '| $1;');
    next = next.replace(/\b(unsigned __int8|unsigned __int16|unsigned int|int) (__a) = \(\1\)\(/g, '$1 $2 = (');
    if (next.includes('unsigned int __a =')) {
      next = next.replace(/\(unsigned __int128\)\(unsigned int\)\(__a << /g, '(unsigned __int128)(__a << ');
      next = next.replace(/, __b = \(unsigned int\)\(unsigned __int16\)\(/g, ', __b = (unsigned __int16)(');
      next = next.replace(/\(unsigned __int128\)\(unsigned int\)\(__a \+ __b\)/g, '(unsigned __int128)(__a + __b)');
    }
    if (next.includes('unsigned __int8 __a =') || next.includes('unsigned __int16 __a =')) {
      next = next.replace(/\(unsigned __int128\)\(unsigned __int16\)\(\(unsigned __int16\)__a << 0\)/g, '(unsigned __int128)__a');
    }
    next = next.replace(/\(unsigned __int128\)\(unsigned int\)~0\b/g, '(unsigned __int128)0xFFFFFFFFu');
    if (next !== c) { r.code = next; changed++; }
  }
  // Safe strip of (unsigned __int64) before &global_XXXX when global_XXXX is 1-byte uint8_t
  if (globalTypes && globalTypes.size) {
    const stripByteAddressCast = (all, pre, addr, gname) => {
      const gt = globalTypes.get(gname);
      return gt === 'unsigned __int8' || gt === 'uint8_t' ? `${pre}${addr}` : all;
    };
    for (const r of recs) {
      if (r.blank || r.removed || !r.code.includes('&global_')) continue;
      let next = r.code.replace(
        /(\*\(\s*(?:_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|unsigned int|__int64|unsigned __int64|char|unsigned char|short|float|double)\s*\*\)\s*\()\(unsigned __int64\)\s*(&\s*(global_[0-9A-Fa-f]+))\b/g,
        stripByteAddressCast,
      );
      next = next.replace(
        /([(,]\s*)\(unsigned __int64\)\s*(&\s*(global_[0-9A-Fa-f]+))\s*(?=[,)])/g,
        stripByteAddressCast,
      );
      if (next !== r.code) { r.code = next; changed++; }
    }
  }
  return changed;
}

function pure(n) {
  if (n.k === 'call' || n.k === 'asg' || n.k === 'post' || (n.k === 'un' && (n.op === '++' || n.op === '--'))) return false;
  if (n.k === 'un' && n.op === '*') return false; // a load may fault or be volatile
  const parts = n.k === 'cast' || n.k === 'un' ? [n.e] : n.k === 'bin' ? [n.l, n.r] : n.k === 'tern' ? [n.c, n.a, n.b] : n.k === 'idx' || n.k === 'mem' ? [null] : [];
  return parts.every((p) => p && pure(p));
}

const VOID_PTR_CALLS = new Set(['free', 'memcpy', 'memmove', 'memset', 'memcmp', 'memchr', 'bzero', 'bcopy', 'realloc', 'qsort', 'bsearch', 'munmap', 'mprotect', 'pthread_setspecific', 'fread', 'fwrite', 'read', 'write', 'send', 'recv', 'sendto', 'recvfrom', 'shmdt']);
const CHAR_PTR_CALLS = new Set(['puts', 'fputs', 'perror', 'strlen', 'strnlen', 'strcmp', 'strncmp', 'strcasecmp', 'strncasecmp', 'strcoll', 'strcpy', 'stpcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strrchr', 'strstr', 'strpbrk', 'strspn', 'strcspn', 'strtok', 'strtok_r', 'strdup', 'strndup', 'strxfrm', 'fopen', 'remove', 'rename', 'getenv', 'system', 'atoi', 'atol', 'atoll', 'atof', 'strtol', 'strtoll', 'strtoul', 'strtoull', 'strtod', 'strtof', 'strtold']);
const VARARGS = new Set(['printf', 'fprintf', 'sprintf', 'snprintf', 'dprintf', 'scanf', 'fscanf', 'sscanf', 'syslog', 'open', 'openat', 'fcntl', 'ioctl', 'execl', 'execlp', 'execle', 'prctl', 'syscall', 'err', 'errx', 'warn', 'warnx', 'NSLog', 'objc_msgSend', '__printf_chk', '__fprintf_chk', '__sprintf_chk', '__snprintf_chk']);
const PRINTF_VARARGS = new Set(['printf', 'fprintf', 'sprintf', 'snprintf', 'dprintf', 'syslog', 'err', 'errx', 'warn', 'warnx', 'NSLog', '__printf_chk', '__fprintf_chk', '__sprintf_chk', '__snprintf_chk']);

export const __test = { parseExpr, print, parseType };
