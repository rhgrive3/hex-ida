import { frameSlotRefMatchesWasm } from './ida-stages-wasm-bridge.js';
import { dropStackProtectorWasm, promoteStackSlotsWasm } from './ida-frame-wasm-bridge.js';
/**
 * IDA-style view: stack slots of the emulated frame become local variables.
 *
 * The faithful output keeps the machine stack as memory:
 *
 *     uint8_t __hex_stack_frame[4096] = {0};
 *     uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
 *     sp = sp - 32;
 *     *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;
 *     x8 = *(uint32_t *)((uintptr_t)(sp) + 12);
 *
 * Hex-Rays shows such a slot as a local (`int v3; // [sp+Ch]`). This pass does
 * the same where it keeps the meaning: a slot that is read and written only at
 * one known offset and width, never overlaps another access and is never
 * reachable through an address that leaves the function, becomes a variable
 * that starts at 0 (the frame starts zeroed). A slot that only saves a
 * callee-saved register for the epilogue is a variable even next to an escaped
 * buffer: no C object reaches it.
 *
 * When part of the frame escapes only through provably bounded calls (e.g.
 * `pthread_join`, `pipe`, `waitpid`, constant-size `memcpy`/`memset`/`read`),
 * independent non-overlapping scalar slots outside the escaped byte ranges are
 * still promoted to locals. When the remaining `stack_buf` is accessed only at
 * a single aligned element width and never as a byte buffer, it is promoted to
 * a typed array (`uint32_t stack_buf[N]`, `uint64 stack_buf[N]`, etc.).
 *
 * The frame pointer (`x29 = sp + 16;`) is followed as a second base. Anything
 * unexpected leaves the function unchanged.
 */

const LIT = String.raw`(0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})`;
const OFF_CHAIN = String.raw`(?:\s*([+-])\s*${LIT})+`;
const TYPE_WIDTH = new Map([
  ['uint64', 8], ['uint64_t', 8], ['int64_t', 8], ['int64', 8], ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4],
  ['uint16_t', 2], ['int16_t', 2], ['uint8_t', 1], ['int8_t', 1], ['uint128', 16], ['double', 8], ['float', 4],
]);
const FLOATS = new Set(['double', 'float']);
const CALLEE_SAVED_RE = /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/;
const U64_MOD = 1n << 64n;
const U64_NEG_FLOOR = U64_MOD - 65536n;
const num = (s) => {
  const v = BigInt(s);
  return v >= U64_NEG_FLOOR && v < U64_MOD ? Number(v - U64_MOD) : Number(v);
};
const hex = (n) => (n < 0 ? `m${(-n).toString(16).toUpperCase()}` : n.toString(16).toUpperCase());

const spRegexCache = new Map();
function getSpRegexes(spName) {
  return cachedRe(spRegexCache, spName, (name) => ({
    adj: new RegExp(String.raw`^${name}\s*(?:=\s*${name}\s*([+-])|([+-])=)\s*${LIT};$`),
    mut: new RegExp(String.raw`\b${name}\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)`),
    fpDef: new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*${name}(?:\s*\+\s*${LIT})?;$`),
    reload: new RegExp(String.raw`^[A-Za-z_][A-Za-z0-9_]*\s*=\s*\*\((?:uint64|uint64_t|int64_t|int64|uint32_t|int32_t|uint32|int32|double|float|uint128) \*\)\s*(?:\(\s*(?:\(uintptr_t\)\s*)?(?:\(\s*${name}\s*\)|${name})\s*\+\s*(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*\)|(?:\(uintptr_t\)\s*)?${name});$`),
    pop: new RegExp(String.raw`^${name}\s*(?:=\s*${name}\s*\+|\+=)\s*(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*;$`),
    saveReg: new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*${name};$`),
    restoreReg: new RegExp(String.raw`^${name}\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$`),
    deref: derefRe(name),
    word: new RegExp(String.raw`\b${name}\b`),
  }));
}

/** Extract register-comment aliases (e.g. `uint64 v2 = 0; // x29`) from decl records. */
function collectRegCommentAliases(recs, isDecl) {
  const fpAliasNames = new Set();
  const calleeSavedAliases = new Set();
  for (const r of recs) {
    if (!isDecl(r) || !r.cmt) continue;
    const cmt = String(r.cmt).replace(/^\s*\/\//, '').trim();
    if (!cmt) continue;
    const regs = cmt.split(',').map((s) => s.trim()).filter(Boolean);
    if (!regs.length) continue;
    const code = r.code.replace(/;\s*$/, '').trim();
    const parts = code.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length !== regs.length) continue;
    const vars = [];
    for (let i = 0; i < parts.length; i++) {
      const lhs = parts[i].split('=')[0].trim().replace(/\[[^\]]*\]$/, '').trim();
      const vm = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(lhs);
      if (!vm) { vars.length = 0; break; }
      vars.push(vm[1]);
    }
    if (vars.length !== regs.length) continue;
    for (let i = 0; i < vars.length; i++) {
      const reg = regs[i];
      if (reg === 'x29' || reg === 'fp') fpAliasNames.add(vars[i]);
      if (CALLEE_SAVED_RE.test(reg) || /^w(?:19|2[0-9]|30)$/.test(reg)) calleeSavedAliases.add(vars[i]);
    }
  }
  return { fpAliasNames, calleeSavedAliases };
}
const CTRL_OR_LABEL_RE = /^(?:if|else|while|for|do|switch|case|default|goto)\b|[{}]|^[A-Za-z_]\w*:$/;
const OFF_TERM_RE = new RegExp(String.raw`([+-])\s*${LIT}`, 'g');
const WORD_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const NEG_PTR_DEREF_RE = /\(uintptr_t\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*-/g;
const CALL_STMT_RE = /^(?:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\([^;()]*\)\s*)*)?([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*;$/;
const CONST_SIZE_RE = new RegExp(String.raw`^${LIT}$`);
const LEADING_CAST_RE = /^\(\s*(?:(?:const|unsigned|signed|struct)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\**\s*\)\s*/;

const VOID_MEM_FNS = new Set([
  'memcpy', 'memset', 'memmove', 'memcmp',
  '__memcpy_chk', '__memmove_chk', '__memset_chk',
  'bzero', 'bcopy', 'setsockopt', 'getsockopt',
]);
const BYTE_ORIENTED_FNS = new Set([
  ...VOID_MEM_FNS, 'memchr',
  'strncpy', '__strncpy_chk', 'strcpy', 'strlen', 'strcmp', 'strncmp', 'strcat', 'strncat', 'strchr', 'strrchr', 'strstr',
  'snprintf', '__snprintf_chk', 'sprintf', 'vsnprintf', 'vsprintf',
  'sscanf', '__isoc99_sscanf', 'fscanf', '__isoc99_fscanf', 'scanf', '__isoc99_scanf',
  'asprintf', 'vasprintf', 'fgets', 'fputs', 'puts',
  'strtol', 'strtoul', 'strtoll', 'strtoull', 'strtod', 'strtof', 'strtold',
  'read', 'write', 'pread', 'pwrite', 'fread', 'fwrite',
  'printf', '__printf_chk', 'fprintf',
  'stat', 'lstat', 'fstat', 'open', 'fopen',
  'bind', 'connect', 'accept', 'getsockname', 'getpeername', 'send', 'recv', 'sendto', 'recvfrom', 'setsockopt', 'getsockopt',
  'gettimeofday', 'clock_gettime',
]);
const BYTE_ORIENTED_ARG_IDXS = new Map([
  ['sscanf', new Set([0, 1])],
  ['__isoc99_sscanf', new Set([0, 1])],
  ['fscanf', new Set([1])],
  ['__isoc99_fscanf', new Set([1])],
  ['scanf', new Set([0])],
  ['__isoc99_scanf', new Set([0])],
  ['asprintf', new Set([1])],
  ['vasprintf', new Set([1])],
  ['stat', new Set([0])],
  ['lstat', new Set([0])],
  ['fstat', new Set()],
  ['accept', new Set([1])],
  ['getsockname', new Set([1])],
  ['getpeername', new Set([1])],
  ['getsockopt', new Set([3])],
  ['strtol', new Set([0])],
  ['strtoul', new Set([0])],
  ['strtoll', new Set([0])],
  ['strtoull', new Set([0])],
  ['strtod', new Set([0])],
  ['strtof', new Set([0])],
  ['strtold', new Set([0])],
  ['printf', new Set([0])],
  ['__printf_chk', new Set([1])],
  ['fprintf', new Set([1])],
  ['sprintf', new Set([0, 1])],
  ['snprintf', new Set([0, 2])],
  ['vsprintf', new Set([0, 1])],
  ['vsnprintf', new Set([0, 2])],
  ['__memcpy_chk', new Set([0, 1])],
  ['__memmove_chk', new Set([0, 1])],
  ['__memset_chk', new Set([0])],
  ['__strncpy_chk', new Set([0, 1])],
  ['__snprintf_chk', new Set([0])],
]);
const KNOWN_PTR_ARG_CALL_FNS = new Set([
  'memcpy', 'memmove', 'memset', 'memcmp', 'bzero', 'bcopy', 'memchr',
  'strncpy', 'strcpy', 'strlen', 'strcmp', 'strncmp', 'strcat', 'strncat',
  'strchr', 'strrchr', 'strstr', 'sscanf', '__isoc99_sscanf', 'scanf', '__isoc99_scanf',
  'fscanf', '__isoc99_fscanf', 'sprintf', 'snprintf', 'vsprintf', 'vsnprintf',
  'fgets', 'fputs', 'puts', 'fread', 'fwrite', 'read', 'write', 'pread', 'pwrite',
  'pthread_create', 'pthread_join', 'pthread_mutex_init', 'pthread_mutex_lock',
  'pthread_mutex_unlock', 'pthread_mutex_destroy', 'pthread_mutex_trylock',
  'pthread_attr_init', 'pthread_attr_destroy', 'pipe', 'pipe2', 'wait', 'waitpid',
  'stat', 'lstat', 'fstat', 'gettimeofday', 'clock_gettime', 'time', 'localtime_r', 'gmtime_r',
  'bind', 'connect', 'accept', 'getsockname', 'getpeername', 'setsockopt', 'getsockopt',
  'send', 'recv', 'sendto', 'recvfrom', 'strtol', 'strtoul', 'strtoll', 'strtoull',
  'strtod', 'strtof', 'strtold', 'asprintf', 'vasprintf', 'getline', 'getdelim',
]);
const VOID_PTR_CALL_FNS = new Set([
  'memcpy', 'memmove', 'memset', 'memcmp', 'bzero', 'bcopy', 'memchr',
  'read', 'write', 'pread', 'pwrite', 'send', 'recv', 'sendto', 'recvfrom',
  'fread', 'fwrite',
]);

function canOmitUintptrOnCallArg(code, amStart, amEnd, isReexec) {
  const cm = CALL_STMT_RE.exec(code);
  if (!cm) return false;
  const fnName = cm[2];
  if (isReexec ? !VOID_PTR_CALL_FNS.has(fnName) : !KNOWN_PTR_ARG_CALL_FNS.has(fnName)) return false;
  const argsStart = code.indexOf('(', code.indexOf(fnName)) + 1;
  const argsEnd = code.lastIndexOf(')');
  if (amStart < argsStart || amEnd > argsEnd) return false;
  let q = amStart;
  while (q > 0 && /\s/.test(code[q - 1])) q--;
  if (q === 0 || (code[q - 1] !== ',' && code[q - 1] !== '(')) return false;
  let r = amEnd;
  while (r < code.length && /\s/.test(code[r])) r++;
  if (r >= code.length || (code[r] !== ',' && code[r] !== ')')) return false;
  return true;
}

class Bail extends Error {}
const bail = () => { throw new Bail(); };

const MAX_RE_CACHE = 512;
function cachedRe(cache, key, factory) {
  let re = cache.get(key);
  if (!re) {
    if (cache.size >= MAX_RE_CACHE) cache.clear();
    re = factory(key);
    cache.set(key, re);
  }
  return re;
}

/** Cached whole-identifier regexes to avoid repeated compilation inside loops. */
const identReCache = new Map();
const identRe = (v) => cachedRe(identReCache, v, (k) => new RegExp(String.raw`(?<![A-Za-z0-9_])${k}(?![A-Za-z0-9_])`));

const belowReCache = new Map();
const belowRe = (v) => cachedRe(belowReCache, v, (k) => new RegExp(String.raw`\(uintptr_t\)\s*\(\s*${k}\s*\)\s*-|\b${k}\s*-\s*[A-Za-z0-9_(]|\b${k}\s*-=`));

const defReCache = new Map();
const defRe = (v) => cachedRe(defReCache, v, (k) => new RegExp(String.raw`^${k}\s*=(?!=)`));

const defAssignReCache = new Map();
const defAssignRe = (v) => cachedRe(defAssignReCache, v, (k) => new RegExp(String.raw`^${k}\s*=(?!=)(.*)$`));

const defValReCache = new Map();
const defValRe = (v) => cachedRe(defValReCache, v, (k) => new RegExp(String.raw`^${k}\s*=\s*(.*);$`));

const mutReCache = new Map();
const mutRe = (v) => cachedRe(mutReCache, v, (k) => new RegExp(String.raw`\b${k}\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)`));

const wordReCache = new Map();
const wordRe = (v) => cachedRe(wordReCache, v, (k) => new RegExp(String.raw`\b${k}\b`));

const byteCastReCache = new Map();
const byteCastRe = (v) => cachedRe(
  byteCastReCache,
  v,
  (k) => new RegExp(String.raw`\(\s*(?:const\s+)?(?:unsigned\s+|signed\s+)?(?:char|uint8_t|int8_t|_BYTE)\s*\*\s*\)\s*(?:\([^()]*\)\s*)*\(?\s*${k}(?![A-Za-z0-9_])`),
);

const directArgReCache = new Map();
const directArgRe = (v) => cachedRe(directArgReCache, v, (k) => new RegExp(String.raw`^${k}(?![A-Za-z0-9_])(?:\s*[+-]\s*${LIT_NC})*$`));

const slotRefReCache = new Map();
const slotRefRe = (base) => cachedRe(
  slotRefReCache,
  base,
  (b) => new RegExp(String.raw`(?:\(\(uintptr_t\)\(${b}\)\s*\+\s*${LIT}\)|\(uintptr_t\)${b}\b(?!\s*[-+]))`, 'g'),
);

const ASSIGN_STMT_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)(.*);$/;
const SIMPLE_COPY_RE = /^(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)$/;
const ADD_EXPR_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*(.+)$/;
const DEREF_CAST_GLOBAL_RE = /\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*\(?([^;]*)/g;
const UNSTRUCTURED_RE = /^(?:goto|switch|case|default)\b|^[A-Za-z_]\w*:$/;
const COMPOUND_AFTER_RE = /^\s*(?:[-+*/%&|^]=|\+\+|--)/;
const INC_BEFORE_RE = /(?:\+\+|--)\s*$/;
const STORE_AFTER_RE = /^\s*=(?!=)/;
const RETURN_ANY_RE = /(?:^|;\s*)return\b/;
const SP_WORD_RE = /\bsp\b/;
const bitwisePtrReCache = new Map();
const bitwisePtrRe = (v) => cachedRe(bitwisePtrReCache, v, (k) => new RegExp(String.raw`(?:\b${k}\b\s*[|&]|[|&]\s*\b${k}\b)`));
const BASE_ADD_C_RE = new RegExp(String.raw`^[A-Za-z_][A-Za-z0-9_]*\s*\+\s*${LIT}$`);
const NEG_CONST_DEREF_RE = new RegExp(String.raw`\(uintptr_t\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*-\s*${LIT}?`, 'g');
const IDENT_ONLY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CALL_EXPR_RE = /[A-Za-z_][A-Za-z0-9_]*\s*\(/;

const countName = (code, v) => identRe(v).test(code);

/** Sum a chain of `± C` terms such as ` + 88 - 48`. */
function sumOffsetChain(chain) {
  if (!chain) return 0;
  let total = 0;
  OFF_TERM_RE.lastIndex = 0;
  let m;
  while ((m = OFF_TERM_RE.exec(chain)) !== null) {
    const v = num(m[2]);
    total += m[1] === '-' ? -v : v;
  }
  return total;
}

/**
 * Match constant-offset stack dereferences:
 *   - `*(T *)((uintptr_t)(B) ± C ...)`
 *   - `*(T *)(uintptr_t)(B ± C ...)`
 *   - `*(T *)(uintptr_t)((B ± C ...) ± C ...)`
 *   - `*(T *)(uintptr_t)B`
 */
const LIT_NC = String.raw`(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})`;
const derefReCache = new Map();
function derefRe(base) {
  return cachedRe(
    derefReCache,
    base,
    (b) => new RegExp(
      String.raw`(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*(?:\(\s*(?:\(uintptr_t\)\s*)?(?:\(\s*${b}\s*\)|${b})\s*((?:\s*[+-]\s*${LIT_NC})+)\s*\)|\(uintptr_t\)\s*\(\s*\(\s*${b}\s*((?:\s*[+-]\s*${LIT_NC})+)\s*\)\s*((?:\s*[+-]\s*${LIT_NC})+)\s*\)|\(uintptr_t\)\s*\(\s*${b}\s*((?:\s*[+-]\s*${LIT_NC})+)\s*\)|(?:\(uintptr_t\)\s*)?${b}\b(?!\s*[-+*/%&|^<>[(.]))`,
      'g',
    ),
  );
}

/** Split top-level comma-separated call arguments, respecting parens/brackets/quotes. */
function splitCallArgs(str) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return null;
      depth--;
      continue;
    }
    if (ch === ',' && depth === 0) {
      out.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0 || quote) return null;
  const tail = str.slice(start).trim();
  if (tail || out.length) out.push(tail);
  return out;
}

/** Unwrap outer parentheses and leading C type casts from an expression. */
function stripCastsAndParens(expr) {
  let s = expr.trim();
  for (let guard = 0; guard < 8; guard++) {
    const prev = s;
    if (s.startsWith('(') && s.endsWith(')')) {
      let depth = 0;
      let wraps = true;
      for (let i = 0; i < s.length - 1; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')') {
          depth--;
          if (depth === 0) { wraps = false; break; }
        }
      }
      if (wraps) s = s.slice(1, -1).trim();
    }
    const cm = LEADING_CAST_RE.exec(s);
    if (cm && cm[0].length < s.length) s = s.slice(cm[0].length).trim();
    if (s === prev) break;
  }
  return s;
}

/** Parse a positive constant byte size expression (up to 64 KiB). */
function parseConstSize(expr) {
  if (!expr) return null;
  const s = stripCastsAndParens(expr);
  const m = CONST_SIZE_RE.exec(s);
  if (!m) return null;
  const v = num(m[1]);
  return v > 0 && v <= 65536 ? v : null;
}

/**
 * Resolve a positive constant byte size from either a literal expression or a
 * register assigned a constant earlier in the same basic block.
 */
function resolveConstSize(expr, recs, callIdx, stopIndent) {
  const direct = parseConstSize(expr);
  if (direct != null) return direct;
  if (!expr || !recs) return null;
  const reg = stripCastsAndParens(expr);
  if (!IDENT_ONLY_RE.test(reg)) return null;
  const dRe = defValRe(reg);
  const mRe = mutRe(reg);
  for (let k = callIdx - 1; k >= 0 && k >= callIdx - 24; k--) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent !== stopIndent || CTRL_OR_LABEL_RE.test(x.code)) break;
    if (x.code.includes(reg)) {
      const dm = dRe.exec(x.code);
      if (dm) return parseConstSize(dm[1]);
      if (mRe.test(x.code)) break;
    }
    // Calls can clobber caller-saved registers
    if (CALL_STMT_RE.test(x.code) && !CALLEE_SAVED_RE.test(reg)) break;
  }
  return null;
}

/**
 * Return the provably accessed byte size `[ptr, ptr + size)` for argument
 * `argIdx` of a known ABI-fixed / explicit-size C/POSIX function, or `null`
 * if the call may access beyond a statically known bound or retain/return the
 * pointer.
 */
/** Resolve a quoted string literal from an argument (supporting masked `__hexlitN__` tokens). */
function resolveStringLiteralArg(expr, callRec) {
  if (!expr) return null;
  let s = stripCastsAndParens(expr);
  const lm = /^__hexlit(\d+)__$/.exec(s);
  if (lm && Array.isArray(callRec?.lits)) {
    const idx = Number(lm[1]);
    if (idx >= 0 && idx < callRec.lits.length) s = String(callRec.lits[idx]).trim();
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1);
  }
  return null;
}

/**
 * Parse a `scanf`/`sscanf`/`fscanf` format string and return the provably accessed
 * byte size for the `specIdx`-th output pointer argument, or `null` if unbounded/unknown.
 */
function parseScanfFormatArgSize(fmtExpr, specIdx, callRec) {
  if (specIdx < 0) return null;
  const fmt = resolveStringLiteralArg(fmtExpr, callRec);
  if (fmt == null) return null;
  let curArg = 0;
  for (let i = 0; i < fmt.length; i++) {
    if (fmt[i] === '\\') { i++; continue; }
    if (fmt[i] !== '%') continue;
    i++;
    if (i >= fmt.length) break;
    if (fmt[i] === '%') continue;
    let suppressed = false;
    if (fmt[i] === '*') { suppressed = true; i++; }
    let width = 0;
    while (i < fmt.length && fmt[i] >= '0' && fmt[i] <= '9') {
      width = width * 10 + (fmt.charCodeAt(i) - 48);
      i++;
    }
    let lenMod = '';
    if (i + 1 < fmt.length && ((fmt[i] === 'h' && fmt[i + 1] === 'h') || (fmt[i] === 'l' && fmt[i + 1] === 'l'))) {
      lenMod = fmt.slice(i, i + 2);
      i += 2;
    } else if (i < fmt.length && 'hlztjL'.includes(fmt[i])) {
      lenMod = fmt[i];
      i++;
    }
    if (i >= fmt.length) break;
    const conv = fmt[i];
    let sz = null;
    if (conv === '[') {
      i++;
      if (i < fmt.length && fmt[i] === '^') i++;
      if (i < fmt.length && fmt[i] === ']') i++;
      while (i < fmt.length && fmt[i] !== ']') i++;
      if (width > 0 && width <= 65535) sz = width + 1;
    } else if (conv === 's') {
      if (width > 0 && width <= 65535) sz = width + 1;
    } else if (conv === 'c') {
      sz = width > 0 ? (width <= 65536 ? width : null) : 1;
    } else if ('diuoxXn'.includes(conv)) {
      if (lenMod === 'hh') sz = 1;
      else if (lenMod === 'h') sz = 2;
      else if (lenMod === 'l' || lenMod === 'll' || lenMod === 'z' || lenMod === 't' || lenMod === 'j') sz = 8;
      else sz = 4;
    } else if ('eEfFgGaA'.includes(conv)) {
      if (lenMod === 'l') sz = 8;
      else if (lenMod === 'L') sz = 16;
      else sz = 4;
    } else if (conv === 'p') {
      sz = 8;
    }
    if (!suppressed) {
      if (curArg === specIdx) return sz;
      curArg++;
    }
  }
  return null;
}

function getBoundedCallArgSize(fnName, args, argIdx, retDead, sizeOf, callRec = null) {
  switch (fnName) {
    case 'pthread_join': return argIdx === 1 ? 8 : null;
    case 'pthread_create': return argIdx === 0 ? 8 : null;
    case 'pthread_mutex_init': return argIdx === 0 ? 48 : argIdx === 1 ? 4 : null;
    case 'pthread_mutex_destroy':
    case 'pthread_mutex_lock':
    case 'pthread_mutex_unlock':
    case 'pthread_mutex_trylock': return argIdx === 0 ? 48 : null;
    case 'pthread_mutexattr_init':
    case 'pthread_mutexattr_destroy':
    case 'pthread_mutexattr_settype':
    case 'pthread_mutexattr_gettype': return argIdx === 0 ? 4 : null;
    case 'pthread_attr_init':
    case 'pthread_attr_destroy':
    case 'pthread_attr_setdetachstate':
    case 'pthread_attr_getdetachstate':
    case 'pthread_attr_setstacksize':
    case 'pthread_attr_getstacksize': return argIdx === 0 ? 64 : null;
    case 'pthread_cond_init':
    case 'pthread_cond_destroy':
    case 'pthread_cond_signal':
    case 'pthread_cond_broadcast': return argIdx === 0 ? 48 : null;
    case 'pthread_cond_wait': return (argIdx === 0 || argIdx === 1) ? 48 : null;
    case 'pipe':
    case 'pipe2': return argIdx === 0 ? 8 : null;
    case 'wait': return argIdx === 0 ? 4 : null;
    case 'waitpid': return argIdx === 1 ? 4 : null;
    case 'stat':
    case 'lstat':
    case 'fstat': return argIdx === 1 ? 128 : null;
    case 'time': return argIdx === 0 ? 8 : null;
    case 'localtime_r':
    case 'gmtime_r': return argIdx === 0 ? 8 : argIdx === 1 ? 56 : null;
    case 'strtol':
    case 'strtoul':
    case 'strtoll':
    case 'strtoull':
    case 'strtod':
    case 'strtof':
    case 'strtold': return argIdx === 1 ? 8 : null;
    case 'asprintf':
    case 'vasprintf': return argIdx === 0 ? 8 : null;
    case 'getline':
    case 'getdelim': return (argIdx === 0 || argIdx === 1) ? 8 : null;
    case 'accept':
    case 'getsockname':
    case 'getpeername': return argIdx === 2 ? 4 : null;
    case 'getsockopt': return argIdx === 4 ? 4 : null;
    case 'scanf':
    case '__isoc99_scanf': return argIdx >= 1 ? parseScanfFormatArgSize(args[0], argIdx - 1, callRec) : null;
    case 'sscanf':
    case '__isoc99_sscanf':
    case 'fscanf':
    case '__isoc99_fscanf': return argIdx >= 2 ? parseScanfFormatArgSize(args[1], argIdx - 2, callRec) : null;
    case 'gettimeofday': return argIdx === 0 ? 16 : argIdx === 1 ? 8 : null;
    case 'clock_gettime': return argIdx === 1 ? 16 : null;
    case 'nanosleep': return (argIdx === 0 || argIdx === 1) ? 16 : null;
    case 'posix_memalign': return argIdx === 0 ? 8 : null;
    case 'bzero': return argIdx === 0 ? sizeOf(args[1]) : null;
    case 'bcopy': return (argIdx === 0 || argIdx === 1) ? sizeOf(args[2]) : null;
    case 'memcmp':
    case 'strncmp': return (argIdx === 0 || argIdx === 1) ? sizeOf(args[2]) : null;
    case 'read':
    case 'write':
    case 'pread':
    case 'pwrite':
    case 'send':
    case 'recv':
    case 'sendto':
    case 'recvfrom': return argIdx === 1 ? sizeOf(args[2]) : null;
    case 'snprintf':
    case 'vsnprintf':
    case '__snprintf_chk': return argIdx === 0 ? sizeOf(args[1]) : null;
    case 'setsockopt': return argIdx === 3 ? sizeOf(args[4]) : null;
    case 'bind':
    case 'connect': return argIdx === 1 ? sizeOf(args[2]) : null;
    case 'fread':
    case 'fwrite': {
      if (argIdx !== 0) return null;
      const a = sizeOf(args[1]);
      const b = sizeOf(args[2]);
      return a && b && a * b <= 65536 ? a * b : null;
    }
    case 'memcpy':
    case 'memmove':
    case 'strncpy':
    case '__memcpy_chk':
    case '__memmove_chk':
    case '__strncpy_chk': {
      if (argIdx === 1) return sizeOf(args[2]);
      if (argIdx === 0 && retDead) return sizeOf(args[2]);
      return null;
    }
    case 'memset':
    case '__memset_chk': return argIdx === 0 && retDead ? sizeOf(args[2]) : null;
    case 'fgets': return argIdx === 0 && retDead ? sizeOf(args[1]) : null;
    default: return null;
  }
}

/**
 * True if `reg` is definitely dead starting at `fromIdx` within the enclosing
 * block at `stopIndent` (overwritten at `stopIndent`, reaches `return` without
 * being read, or reaches end of top-level function without being read).
 */
function isRegDeadAfterInBlock(recs, fromIdx, reg, stopIndent, bodyIndent, defIdx = -1) {
  const useRe = identRe(reg);
  const dRe = defRe(reg);
  let killedIndent = Infinity;
  for (let k = fromIdx; k < recs.length; k++) {
    const x = recs[k];
    if (x.removed || x._noopSpRestore) continue;
    if (x.indent < stopIndent) {
      if (defIdx >= 0 && stopIndent > bodyIndent) {
        for (let b = defIdx - 1; b >= 0; b--) {
          const prev = recs[b];
          if (prev.removed) continue;
          if (prev.indent < stopIndent) break;
          if (prev.code.includes(reg) && useRe.test(prev.code)) return false;
        }
      }
      return !isRegLiveAfter(recs, k, reg, null);
    }
    if (x.indent < killedIndent) killedIndent = Infinity;
    if (UNSTRUCTURED_RE.test(x.code)) return false;
    if (x.indent >= killedIndent) continue;
    if (x.indent === stopIndent && x.code.startsWith('return') && /^return\b/.test(x.code)) {
      return !(x.code.includes(reg) && useRe.test(x.code));
    }
    if (!x.code.includes(reg) || !useRe.test(x.code)) continue;
    if (dRe.test(x.code)) {
      const rhs = x.code.slice(x.code.indexOf('=') + 1);
      if (!useRe.test(rhs)) {
        if (x.indent === stopIndent) return true;
        killedIndent = Math.min(killedIndent, x.indent);
        continue;
      }
    }
    return false;
  }
  return stopIndent === bodyIndent || !isRegLiveAfter(recs, recs.length, reg, null);
}

/**
 * True if `code` casts `ident` (or `ident ± C`) directly to a byte pointer
 * (`char *`, `uint8_t *`, `int8_t *`, `_BYTE *`).
 */
function hasByteCastOn(code, ident) {
  if (!code.includes('*') || !code.includes(ident) || !identRe(ident).test(code)) return false;
  return byteCastRe(ident).test(code);
}

/**
 * Classify a call statement where `ident` is passed as a direct top-level
 * argument (not merely nested inside an inner call like `printf("%d", helper(ident))`).
 * Returns `{ kind: 'strict' }`, `{ kind: 'voidMem', sizeExpr }`, or `null`.
 */
function classifyDirectByteCallArg(code, ident) {
  if (!code.includes('(')) return null;
  const cm = CALL_STMT_RE.exec(code);
  if (!cm || !BYTE_ORIENTED_FNS.has(cm[2])) return null;
  const fnName = cm[2];
  const useRe = identRe(ident);
  if (!cm[3].includes(ident) || !useRe.test(cm[3])) return null;
  const args = splitCallArgs(cm[3]);
  const isVoidMem = VOID_MEM_FNS.has(fnName);
  const sizeExpr = isVoidMem && args
    ? (fnName === 'bzero' ? args[1] : (fnName === 'setsockopt' || fnName === 'getsockopt') ? args[4] : args[2])
    : null;
  if (!args) return isVoidMem ? { kind: 'voidMem', sizeExpr: null } : { kind: 'strict' };
  const dArgRe = directArgRe(ident);
  const argFilter = BYTE_ORIENTED_ARG_IDXS.get(fnName);
  for (let a = 0; a < args.length; a++) {
    if (argFilter && !argFilter.has(a)) continue;
    const arg = args[a];
    if (!arg.includes(ident) || !useRe.test(arg)) continue;
    const stripped = stripCastsAndParens(arg);
    if (dArgRe.test(stripped) || !CALL_EXPR_RE.test(stripped)) {
      return isVoidMem ? { kind: 'voidMem', sizeExpr } : { kind: 'strict' };
    }
  }
  return null;
}

/**
 * True if a negative-offset dereference `(uintptr_t)(reg) - negOff` at `recIdx`
 * is provably an ARM64 post-incremented loop pointer (e.g. `i = 1; do { p = base + (i << 2); *(p - 4); i = i + 1; }`
 * or `p = p + 4; *(p - 4);`) that never accesses below the base pointer.
 */
function isSafePostIncNegDeref(recs, recIdx, reg, negOff) {
  if (!(negOff > 0 && negOff <= 64)) return false;
  const r = recs[recIdx];
  const regMutRe = defAssignRe(reg);
  const regUseRe = identRe(reg);
  // Look back within the same basic block (at most 6 records) for definition of `reg`
  let defIdx = -1;
  let defRhs = null;
  for (let k = recIdx - 1; k >= 0 && k >= recIdx - 6; k--) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent !== r.indent || CTRL_OR_LABEL_RE.test(x.code)) break;
    const dm = regMutRe.exec(x.code);
    if (dm) {
      defIdx = k;
      defRhs = dm[1].trim().replace(/;$/, '').trim();
      break;
    }
    if (regUseRe.test(x.code)) break;
  }
  if (defIdx < 0 || !defRhs) return false;

  // Case 1: `reg = base + C` where `C >= negOff` (includes `reg = reg + negOff`)
  const baseAddC = BASE_ADD_C_RE.exec(defRhs);
  if (baseAddC && num(baseAddC[1]) >= negOff) return true;

  // Case 2: `reg = base + ((cast)idx << shift)` or `reg = base + idx * W` or `reg = base + idx`
  let idxVar = null;
  let minInit = 0;
  const shiftM = /^[A-Za-z_][A-Za-z0-9_]*\s*\+\s*\(?\s*(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*<<\s*(\d+)[uUlL]*\s*\)?$/.exec(defRhs);
  if (shiftM && (1 << Number(shiftM[2])) === negOff) {
    idxVar = shiftM[1];
    minInit = 1;
  } else {
    const mulM = /^[A-Za-z_][A-Za-z0-9_]*\s*\+\s*\(?\s*(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*\s*\)?$/.exec(defRhs);
    if (mulM && Number(mulM[2]) === negOff) {
      idxVar = mulM[1];
      minInit = 1;
    } else {
      const addM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(defRhs);
      if (addM) {
        // Either operand could be the loop counter initialized >= negOff,
        // or a pre-shifted register `cand = idx << shift` / `cand = idx * negOff`.
        for (const cand of [addM[1], addM[2]]) {
          if (isLoopCounterAtLeast(recs, defIdx, r.indent, cand, negOff)) return true;
          const candDefRe = defAssignRe(cand);
          for (let k = defIdx - 1; k >= 0 && k >= defIdx - 6; k--) {
            const x = recs[k];
            if (x.removed) continue;
            if (x.indent !== r.indent || CTRL_OR_LABEL_RE.test(x.code)) break;
            const cdm = candDefRe.exec(x.code);
            if (!cdm) continue;
            const crhs = cdm[1].trim().replace(/;$/, '').trim();
            const cShift = /^(?:\([^()]*\)\s*)*\(?\s*(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*<<\s*(\d+)[uUlL]*\s*\)?$/.exec(crhs);
            if (cShift && (1 << Number(cShift[2])) === negOff && isLoopCounterAtLeast(recs, k, r.indent, cShift[1], 1)) return true;
            const cMul = /^(?:\([^()]*\)\s*)*\(?\s*(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*\s*\)?$/.exec(crhs);
            if (cMul && Number(cMul[2]) === negOff && isLoopCounterAtLeast(recs, k, r.indent, cMul[1], 1)) return true;
            break;
          }
        }
        return false;
      }
    }
  }
  if (!idxVar) return false;
  return isLoopCounterAtLeast(recs, defIdx, r.indent, idxVar, minInit);
}

/**
 * True if `idxVar` is initialized to a constant `>= minVal` immediately before
 * the enclosing `do {` / `while` loop at `loopBodyIndent - 1` and is only
 * incremented by a positive constant inside the loop body.
 */
function isLoopCounterAtLeast(recs, refIdx, loopBodyIndent, idxVar, minVal) {
  if (loopBodyIndent <= 0) return false;
  const loopHeadIndent = loopBodyIndent - 1;
  let loopStart = -1;
  for (let k = refIdx - 1; k >= 0 && k >= refIdx - 24; k--) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent < loopHeadIndent) return false;
    if (x.indent === loopHeadIndent) {
      if (/^(?:do\s*\{|while\s*\()/.test(x.code)) {
        loopStart = k;
        break;
      }
      return false;
    }
  }
  if (loopStart < 0) return false;

  // Check initialization before `loopStart` at `loopHeadIndent`
  const initRe = new RegExp(String.raw`^${idxVar}\s*=\s*(?:\([^()]*\)\s*)*${LIT};$`);
  const mRe = mutRe(idxVar);
  let initOk = false;
  for (let k = loopStart - 1; k >= 0 && k >= loopStart - 12; k--) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent !== loopHeadIndent || CTRL_OR_LABEL_RE.test(x.code)) break;
    if (!x.code.includes(idxVar)) continue;
    const im = initRe.exec(x.code);
    if (im) {
      initOk = num(im[1]) >= minVal;
      break;
    }
    if (mRe.test(x.code)) break;
  }
  if (!initOk) return false;

  // Verify inside the loop body `idxVar` is only modified by positive constant increments
  const incRe = new RegExp(String.raw`^${idxVar}\s*=\s*(?:\([^()]*\)\s*)*${idxVar}\s*\+\s*${LIT};$`);
  for (let k = loopStart + 1; k < recs.length && k <= loopStart + 40; k++) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent <= loopHeadIndent) break;
    if (!x.code.includes(idxVar) || !mRe.test(x.code)) continue;
    const incM = incRe.exec(x.code);
    if (!incM || num(incM[1]) <= 0) return false;
  }
  return true;
}

/**
 * Check if a call statement `callRec` passes `exprMatch` (either a register or
 * direct `base + C`) solely to a bounded-size argument of a known C/POSIX call.
 * Returns `{ size, byteOriented, fnName }` or `null`.
 */
function matchBoundedCall(callRec, callIdx, recs, bodyIndent, matchArg) {
  const cm = CALL_STMT_RE.exec(callRec.code);
  if (!cm) return null;
  const [, dst, fnName, rawArgs] = cm;
  const args = splitCallArgs(rawArgs);
  if (!args) return null;
  const retDead = !dst || isRegDeadAfterInBlock(recs, callIdx + 1, dst, callRec.indent, bodyIndent);
  const sizeOf = (expr) => resolveConstSize(expr, recs, callIdx, callRec.indent);
  let matchedSize = null;
  let argByteOriented = false;
  const isByteFn = BYTE_ORIENTED_FNS.has(fnName);
  const byteArgFilter = BYTE_ORIENTED_ARG_IDXS.get(fnName);
  for (let a = 0; a < args.length; a++) {
    const hit = matchArg(args[a]);
    if (hit === 'partial') return null; // used in an arithmetic/complex sub-expression
    if (hit === 'exact') {
      const sz = getBoundedCallArgSize(fnName, args, a, retDead, sizeOf, callRec);
      if (!sz) return null;
      matchedSize = matchedSize == null ? sz : Math.max(matchedSize, sz);
      if (isByteFn && (!byteArgFilter || byteArgFilter.has(a))) argByteOriented = true;
    }
  }
  if (matchedSize == null) return null;
  return { size: matchedSize, byteOriented: argByteOriented, voidMem: VOID_MEM_FNS.has(fnName), fnName };
}

const CHK_FAIL_CALL_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*|return\s+(?:\([^;()]*\)\s*)?))?__stack_chk_fail\s*\([^;]*\);$/;
const SPILL_BEFORE_CHK_RE = /^\*\([^=]*\)\s*=\s*x(?:19|2\d)\s*;$/;
const AFTER_CHK_DEAD_RE = /^(?:\(void\)\s*\([^;]*\);|return(?:\s+[^;]*)?;|goto\s+[A-Za-z_][A-Za-z0-9_]*;)$/;
const CANARY_LOAD_RE = new RegExp(
  String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*${LIT}\)|\(uintptr_t\)(sp|x29));$`,
);
const CANARY_STORE_RE = new RegExp(
  String.raw`^\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*${LIT}\)|\(uintptr_t\)(sp|x29))\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$`,
);

/** True if `reg` is read before being overwritten anywhere in `live[from..]`. */
function isRegLiveAfter(live, from, reg, skip) {
  const useRe = identRe(reg);
  const dRe = defValRe(reg);
  for (let k = from; k < live.length; k++) {
    const r = live[k];
    if (skip && skip.has(r)) continue;
    if (r.removed) continue;
    if (!r.code.includes(reg) || !useRe.test(r.code)) continue;
    const dm = dRe.exec(r.code);
    if (dm && !useRe.test(dm[1])) return false;
    return true;
  }
  return false;
}

/**
 * Walk backwards from a stack-protector branch at `branchIdx` to collect the
 * canary load (and optional compare/subtract/xor into the tested variable).
 */
function collectCanaryPrefix(live, branchIdx, candRegs, afterIdx, drop) {
  const baseIndent = live[branchIdx].indent;
  const targets = new Set(candRegs);
  const found = [];
  const slotKeys = [];
  for (let k = branchIdx - 1; k >= 0 && k >= branchIdx - 12; k--) {
    const r = live[k];
    if (drop.has(r)) continue;
    if (r.indent !== baseIndent) break;
    if (/^(?:if|else|while|for|do|switch|case|default|goto|return|break|continue)\b|[{}]|^[A-Za-z_]\w*:$/.test(r.code)) break;

    const lm = CANARY_LOAD_RE.exec(r.code);
    if (lm && targets.has(lm[1])) {
      const reg = lm[1];
      const base = lm[2] || lm[4];
      const off = lm[3] ? num(lm[3]) : 0;
      slotKeys.push(`${base}:${off}`);
      if (!isRegLiveAfter(live, afterIdx, reg, drop)) found.push(r);
      targets.delete(reg);
      if (!targets.size) break;
      continue;
    }

    // e.g. `x3 = x3 - x2;`, `x3 = x3 ^ x2;`, `x3 = (uint64)(x3 - x2);`
    const cm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\([^()]*\)\s*)*\(?([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\)?;$/.exec(r.code);
    if (cm && targets.has(cm[1])) {
      const dst = cm[1];
      if (!isRegLiveAfter(live, afterIdx, dst, drop)) found.push(r);
      targets.delete(dst);
      targets.add(cm[2]);
      targets.add(cm[3]);
      continue;
    }
  }
  return { found, slotKeys };
}

/** Match a stack-protector guard slot reference `(sp|x29) + off` (normalising hex/dec). */
function slotRefMatches(code, base, off) {
  const wasmHit = frameSlotRefMatchesWasm(code, base, off);
  if (wasmHit !== null) return wasmHit;
  const re = slotRefRe(base);
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    const o = m[1] ? num(m[1]) : 0;
    if (o === off) return true;
  }
  return false;
}

/**
 * Stack-protector checks (`if (canary != guard) __stack_chk_fail();`) are left
 * out, as Hex-Rays does: they only fire when memory is already corrupted. The
 * canary slot's store and loads go with them; the guard reads become dead code.
 */
export function dropStackProtector(body, opts = null) {
  let hasChk = false;
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && !r.removed && r.code.includes('__stack_chk_fail')) { hasChk = true; break; }
  }
  if (!hasChk) return null;
  const wasmRes = dropStackProtectorWasm(body, opts);
  if (wasmRes !== undefined) return wasmRes;
  const live = body.filter((r) => !r.blank && !r.removed);
  const drop = new Set();
  const dedent = new Set();
  const slotKeys = new Set();

  const findBlockEnd = (startIdx) => {
    const h = live[startIdx];
    for (let k = startIdx + 1; k < live.length; k++) {
      if (live[k].indent < h.indent) return -1;
      if (live[k].indent === h.indent) return live[k].code === '}' ? k : -1;
    }
    return -1;
  };

  for (let i = 0; i < live.length; i++) {
    const h = live[i];
    if (drop.has(h)) continue;
    if (!h.code.startsWith('if')) continue;

    // Pattern A: `if (v != 0) { [spills] __stack_chk_fail(...); [return ...] }`
    //            or `if (v != g) { ... }` or `if ((v ^ g) != 0) { ... }`
    const neqBlock = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)\s*\{$/.exec(h.code);
    if (neqBlock) {
      const end = findBlockEnd(i);
      if (end > i) {
        let call = -1;
        let innerOk = true;
        const innerInd = h.indent + 1;
        for (let k = i + 1; k < end; k++) {
          const r = live[k];
          if (r.indent !== innerInd) { innerOk = false; break; }
          if (call < 0) {
            if (CHK_FAIL_CALL_RE.test(r.code)) call = k;
            else if (!SPILL_BEFORE_CHK_RE.test(r.code)) { innerOk = false; break; }
          } else if (!AFTER_CHK_DEAD_RE.test(r.code)) {
            innerOk = false; break;
          }
        }
        if (call >= 0 && innerOk) {
          for (let k = i; k <= end; k++) drop.add(live[k]);
          const cands = [neqBlock[1], neqBlock[2], neqBlock[3], neqBlock[4]].filter((v) => v && v !== '0');
          const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, end + 1, drop);
          for (const r of found) drop.add(r);
          for (const key of keys) slotKeys.add(key);
          continue;
        }
      }
    }

    // Pattern B: braceless `if (v != 0)` followed by single `__stack_chk_fail(...);`
    const neqSingle = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)$/.exec(h.code);
    if (neqSingle && i + 1 < live.length && live[i + 1].indent === h.indent + 1 && CHK_FAIL_CALL_RE.test(live[i + 1].code)) {
      drop.add(h);
      drop.add(live[i + 1]);
      const cands = [neqSingle[1], neqSingle[2], neqSingle[3], neqSingle[4]].filter((v) => v && v !== '0');
      const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 2, drop);
      for (const r of found) drop.add(r);
      for (const key of keys) slotKeys.add(key);
      continue;
    }

    // Pattern C: inverted `if (v == 0) { <normal epilogue> } [spills] __stack_chk_fail(...); [return ...]`
    const eqBlock = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*==\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*==\s*0)\s*\)\s*\{$/.exec(h.code);
    if (eqBlock) {
      const end = findBlockEnd(i);
      if (end > i + 1) {
        let k = end + 1;
        while (k < live.length && live[k].indent === h.indent && SPILL_BEFORE_CHK_RE.test(live[k].code)) k++;
        if (k < live.length && live[k].indent === h.indent && CHK_FAIL_CALL_RE.test(live[k].code)) {
          let failEnd = k;
          while (failEnd + 1 < live.length && live[failEnd + 1].indent === h.indent && AFTER_CHK_DEAD_RE.test(live[failEnd + 1].code)) {
            failEnd++;
          }
          const nextIdx = failEnd + 1;
          const atBlockEnd = nextIdx >= live.length || live[nextIdx].indent < h.indent || (live[nextIdx].indent === h.indent && live[nextIdx].code === '}');
          if (atBlockEnd) {
            drop.add(h);
            drop.add(live[end]);
            for (let m = i + 1; m < end; m++) dedent.add(live[m]);
            for (let m = end + 1; m <= failEnd; m++) drop.add(live[m]);
            const cands = [eqBlock[1], eqBlock[2], eqBlock[3], eqBlock[4]].filter((v) => v && v !== '0');
            const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 1, drop);
            for (const r of found) drop.add(r);
            for (const key of keys) slotKeys.add(key);
            continue;
          }
        }
      }
    }
  }

  // Pattern D: `if (v != 0) goto L_chk;` where `L_chk:` goes directly to `__stack_chk_fail(...)`
  const chkFailLabels = new Map(); // label -> { labelIdx, endIdx }
  for (let i = 0; i < live.length; i++) {
    const lm = /^([A-Za-z_]\w*):$/.exec(live[i].code);
    if (!lm) continue;
    let k = i + 1;
    const lblBodyIndent = k < live.length && (live[k].indent === live[i].indent || live[k].indent === live[i].indent + 1) ? live[k].indent : -1;
    if (lblBodyIndent < 0) continue;
    while (k < live.length && live[k].indent === lblBodyIndent && SPILL_BEFORE_CHK_RE.test(live[k].code)) k++;
    if (k < live.length && live[k].indent === lblBodyIndent && CHK_FAIL_CALL_RE.test(live[k].code)) {
      let failEnd = k;
      while (failEnd + 1 < live.length && live[failEnd + 1].indent === lblBodyIndent && AFTER_CHK_DEAD_RE.test(live[failEnd + 1].code)) {
        failEnd++;
      }
      chkFailLabels.set(lm[1], { labelIdx: i, endIdx: failEnd });
    }
  }
  if (chkFailLabels.size) {
    for (let i = 0; i < live.length; i++) {
      const h = live[i];
      if (drop.has(h) || !h.code.startsWith('if')) continue;
      // Single-line `if (v != 0) goto L;` or two-line `if (v != 0) / goto L;`
      const gm1 = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)\s*goto\s+([A-Za-z_]\w*)\s*;$/.exec(h.code);
      if (gm1 && chkFailLabels.has(gm1[5])) {
        drop.add(h);
        const cands = [gm1[1], gm1[2], gm1[3], gm1[4]].filter((v) => v && v !== '0');
        const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 1, drop);
        for (const r of found) drop.add(r);
        for (const key of keys) slotKeys.add(key);
        continue;
      }
      const gm2 = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)$/.exec(h.code);
      if (gm2 && i + 1 < live.length && live[i + 1].indent === h.indent + 1) {
        const gt = /^goto\s+([A-Za-z_]\w*)\s*;$/.exec(live[i + 1].code);
        if (gt && chkFailLabels.has(gt[1])) {
          drop.add(h);
          drop.add(live[i + 1]);
          const cands = [gm2[1], gm2[2], gm2[3], gm2[4]].filter((v) => v && v !== '0');
          const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 2, drop);
          for (const r of found) drop.add(r);
          for (const key of keys) slotKeys.add(key);
          continue;
        }
      }
      // `if (v == 0) return ...;` immediately before `L_chk:`
      const eqRet = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*==\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*==\s*0)\s*\)$/.exec(h.code);
      if (eqRet && i + 2 < live.length && live[i + 1].indent === h.indent + 1 && /^return\b/.test(live[i + 1].code)) {
        const nextLbl = /^([A-Za-z_]\w*):$/.exec(live[i + 2].code);
        if (nextLbl && chkFailLabels.has(nextLbl[1])) {
          drop.add(h);
          dedent.add(live[i + 1]);
          const cands = [eqRet[1], eqRet[2], eqRet[3], eqRet[4]].filter((v) => v && v !== '0');
          const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 1, drop);
          for (const r of found) drop.add(r);
          for (const key of keys) slotKeys.add(key);
          continue;
        }
      }
    }
    // Drop any `L_chk:` block that is no longer targeted by any remaining goto and unreachable by fallthrough
    for (const [lbl, { labelIdx, endIdx }] of chkFailLabels) {
      const gotoRe = new RegExp(String.raw`\bgoto\s+${lbl}\b`);
      const stillTargeted = live.some((r) => !drop.has(r) && gotoRe.test(r.code));
      if (stillTargeted) continue;
      let prevIdx = labelIdx - 1;
      while (prevIdx >= 0 && drop.has(live[prevIdx])) prevIdx--;
      const prevTerminates = prevIdx < 0 || /^(?:return|goto)\b/.test(live[prevIdx].code);
      if (prevTerminates) {
        for (let k = labelIdx; k <= endIdx; k++) drop.add(live[k]);
      }
    }
  }

  // Pattern E: `if (v == 0) { ... return ...; }` or `if (v == 0) / return ...;` at the tail of
  // an `if`/`else` branch whose enclosing `if`/`else` falls directly into `__stack_chk_fail();` at end of function.
  const tailChkIdx = (() => {
    for (let k = live.length - 1; k >= 0; k--) {
      if (drop.has(live[k])) continue;
      if (AFTER_CHK_DEAD_RE.test(live[k].code)) continue;
      if (CHK_FAIL_CALL_RE.test(live[k].code)) return k;
      return -1;
    }
    return -1;
  })();
  if (tailChkIdx >= 0) {
    const chkIndent = live[tailChkIdx].indent;
    const eqMatches = [];
    for (let i = 0; i < tailChkIdx; i++) {
      const h = live[i];
      if (drop.has(h) || h.indent <= chkIndent || !h.code.startsWith('if')) continue;
      const eqB = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*==\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*==\s*0)\s*\)\s*\{$/.exec(h.code);
      if (eqB) {
        const end = findBlockEnd(i);
        if (end > i + 1 && end < tailChkIdx) {
          // Verify `end + 1` closes the enclosing branch (`}` at `h.indent - 1`)
          let nx = end + 1;
          while (nx < tailChkIdx && drop.has(live[nx])) nx++;
          if (nx < tailChkIdx && live[nx].indent === h.indent - 1 && live[nx].code === '}') {
            const cands = [eqB[1], eqB[2], eqB[3], eqB[4]].filter((v) => v && v !== '0');
            eqMatches.push({ kind: 'block', i, end, cands });
          }
        }
        continue;
      }
      const eqS = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*==\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*==\s*0)\s*\)$/.exec(h.code);
      if (eqS && i + 1 < tailChkIdx && live[i + 1].indent === h.indent + 1 && /^return\b/.test(live[i + 1].code)) {
        let nx = i + 2;
        while (nx < tailChkIdx && drop.has(live[nx])) nx++;
        if (nx < tailChkIdx && live[nx].indent === h.indent - 1 && live[nx].code === '}') {
          const cands = [eqS[1], eqS[2], eqS[3], eqS[4]].filter((v) => v && v !== '0');
          eqMatches.push({ kind: 'single', i, end: i + 1, cands });
        }
      }
    }
    if (eqMatches.length > 0) {
      // Only fire if the block immediately before `tailChkIdx` is an `else` block ending in one of our matches
      let prevB = tailChkIdx - 1;
      while (prevB >= 0 && (drop.has(live[prevB]) || (live[prevB].indent === chkIndent && SPILL_BEFORE_CHK_RE.test(live[prevB].code)))) prevB--;
      const lastMatch = eqMatches[eqMatches.length - 1];
      if (prevB > lastMatch.end && live[prevB].indent === chkIndent && live[prevB].code === '}') {
        for (const m of eqMatches) {
          drop.add(live[m.i]);
          if (m.kind === 'block') {
            drop.add(live[m.end]);
            for (let k = m.i + 1; k < m.end; k++) dedent.add(live[k]);
          } else {
            dedent.add(live[m.end]);
          }
          const { found, slotKeys: keys } = collectCanaryPrefix(live, m.i, m.cands, m.i + 1, drop);
          for (const r of found) drop.add(r);
          for (const key of keys) slotKeys.add(key);
        }
        // Drop spills + `__stack_chk_fail()` + trailing dead lines
        for (let k = prevB + 1; k < live.length; k++) {
          if (live[k].indent === chkIndent && (k === tailChkIdx || SPILL_BEFORE_CHK_RE.test(live[k].code) || AFTER_CHK_DEAD_RE.test(live[k].code))) {
            drop.add(live[k]);
          }
        }
      }
    }
  }

  if (!drop.size) return null;

  // The prologue store of the canary into its slot
  for (const key of slotKeys) {
    const [base, offStr] = key.split(':');
    const off = Number(offStr);
    const uses = live.filter((r) => !drop.has(r) && r.code.includes(base) && slotRefMatches(r.code, base, off));
    if (uses.length === 1 && uses[0].indent === live[0].indent) {
      const sm = CANARY_STORE_RE.exec(uses[0].code);
      if (sm && (sm[1] || sm[3]) === base && (sm[2] ? num(sm[2]) : 0) === off) {
        drop.add(uses[0]);
      }
    }
  }

  return body
    .filter((r) => !drop.has(r))
    .map((r) => (dedent.has(r) ? { ...r, indent: Math.max(0, r.indent - 1) } : r));
}

const FRAME_DECL_RE = /^(?:uint8_t|unsigned\s+__int8|unsigned\s+char)\s+__hex_stack_frame\[(\d+)\]\s*=\s*\{\s*0\s*\};$/;

export function promoteStackSlots(body, bodyIndent, opts = null) {
  // REG-IDA-DEAD-FRAME (ida-frame.test.mjs): when the SP initializer has
  // already gone, neither engine can find its base. Only discard the exact
  // zero-filled declaration if no other record mentions the buffer at all.
  const frame = body.findIndex(r => !r.blank && !r.removed && r.code.includes('__hex_stack_frame'));
  if (frame >= 0 && body[frame].indent === bodyIndent && FRAME_DECL_RE.test(body[frame].code)
      && !body.some((r, i) => i !== frame && !r.blank && !r.removed && r.code.includes('__hex_stack_frame'))) {
    return body.filter((_, i) => i !== frame);
  }

  const wasmRes = promoteStackSlotsWasm(body, bodyIndent, opts);
  if (wasmRes !== undefined) return wasmRes;
  try {
    return run(body, bodyIndent, opts);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

/**
 * Compute per-record `sp` deltas for functions containing `goto`, labels, or
 * `switch`/`case`, ONLY when the frame size is provably constant across the
 * entire body (a single prologue before any control flow, or a single entry
 * `case 0u:` in a state machine that is never re-entered, and every `sp += C`
 * immediately precedes a `return`).
 */
function isInlineScopedStmt(code) {
  const tr = code.trim();
  if (tr.length < 2 || tr[0] !== '{' || tr[tr.length - 1] !== '}') return false;
  let depth = 0;
  for (let p = 0; p < tr.length; p++) {
    if (tr[p] === '{') depth++;
    else if (tr[p] === '}') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && p + 1 < tr.length) return false;
    }
  }
  if (depth !== 0) return false;
  if (/\b(?:if|else|for|while|do|switch|case|default|goto|break|continue|return)\b/.test(tr)) return false;
  return true;
}

function isCleanTailEpilogue(recs, from, bodyIndent, remD, spName, spRe) {
  if (remD < 0) return false;
  const ind = recs[from].indent;
  if (ind !== bodyIndent) return false;
  for (let k = from + 1; k < recs.length; k++) {
    const n = recs[k];
    if (n.indent !== ind) return false;
    if (/^[A-Za-z_]\w*:|^case\b|^default:|^goto\b/.test(n.code)) return false;
    if (/[{}]/.test(n.code) && !isInlineScopedStmt(n.code)) return false;
    if (n.code.includes(spName) && spRe.word.test(n.code)) {
      if (!spRe.reload.test(n.code) && !spRe.pop.test(n.code)) return false;
    }
  }
  return true;
}

function matchInlineSpEpilogue(code, expectedD, spName, spRe, nextCode = null) {
  const tr = code.trim();
  if (tr.length < 12) return null;
  let scan = 0;
  if (tr[0] === '}') {
    scan = 1;
    while (scan < tr.length && /\s/.test(tr[scan])) scan++;
    if (tr.slice(scan, scan + 4) === 'else' && (scan + 4 === tr.length || !/[A-Za-z0-9_]/.test(tr[scan + 4]))) {
      scan += 4;
      while (scan < tr.length && /\s/.test(tr[scan])) scan++;
    }
  }
  if (!(tr.slice(scan, scan + 2) === 'if' && (scan + 2 === tr.length || /[\s(]/.test(tr[scan + 2])))) return null;

  let depth = 0;
  let openPos = -1;
  let closePos = -1;
  for (let p = scan; p < tr.length; p++) {
    if (tr[p] === '{') {
      if (depth === 0 && openPos < 0) openPos = p;
      depth++;
    } else if (tr[p] === '}') {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) closePos = p;
    }
  }

  let twoLine = false;
  let nextTr = '';
  if (tr[tr.length - 1] === '}') {
    if (depth !== 0 || openPos < 0 || closePos !== tr.length - 1) return null;
  } else {
    if (depth !== 1 || openPos < 0 || closePos >= 0 || !nextCode) return null;
    nextTr = nextCode.trim();
    if (!nextTr || nextTr[nextTr.length - 1] !== '}') return null;
    let nd = 1;
    for (let p = 0; p < nextTr.length; p++) {
      if (nextTr[p] === '{') nd++;
      else if (nextTr[p] === '}') {
        nd--;
        if (nd < 0) return null;
        if (nd === 0 && p + 1 < nextTr.length) return null;
      }
    }
    if (nd !== 0) return null;
    twoLine = true;
  }

  const bodyLo = openPos + 1;
  const bodyHi = twoLine ? tr.length : closePos;
  let spStmtLo = -1;
  let spStmtHi = -1;
  let spStmtIdx = 0;
  let semiCount = 0;
  let spC = 0;
  let stStart = bodyLo;
  let pdepth = 0;
  let bdepth = 0;
  let hasTailAfter = false;
  let lastAfter = '';

  for (let p = bodyLo; p <= bodyHi; p++) {
    if (p < bodyHi) {
      const ch = tr[p];
      if (ch === '(') { pdepth++; continue; }
      if (ch === ')') { pdepth--; if (pdepth < 0) return null; continue; }
      if (ch === '{') { bdepth++; continue; }
      if (ch === '}') { bdepth--; if (bdepth < 0) return null; continue; }
      if (ch !== ';' || pdepth !== 0 || bdepth !== 0) continue;
    } else {
      if (tr.slice(stStart, bodyHi).trim()) return null;
      break;
    }
    const stEnd = p + 1;
    const stmt = tr.slice(stStart, stEnd).trim();
    if (stmt) {
      const adj = stmt.includes(spName) ? spRe.adj.exec(stmt) : null;
      if (adj) {
        const sign = adj[1] || adj[2];
        const c = num(adj[3]);
        if (sign !== '+' || c <= 0 || spStmtLo >= 0) return null;
        if (expectedD >= 0 && c !== expectedD) return null;
        spStmtLo = stStart;
        spStmtHi = stEnd;
        spStmtIdx = semiCount;
        spC = c;
      } else if (spStmtLo >= 0) {
        if (stmt.includes(spName) && spRe.word.test(stmt)) return null;
        hasTailAfter = true;
        lastAfter = stmt;
      } else if (stmt.includes(spName) && spRe.mut.test(stmt.replace(spRe.deref, ' '))) {
        return null;
      }
    }
    semiCount++;
    stStart = stEnd;
  }

  if (spStmtLo < 0) return null;
  if (twoLine) {
    const nHi = nextTr.length - 1;
    let nStart = 0;
    let npd = 0;
    let nbd = 0;
    for (let p = 0; p <= nHi; p++) {
      if (p < nHi) {
        const ch = nextTr[p];
        if (ch === '(') { npd++; continue; }
        if (ch === ')') { npd--; if (npd < 0) return null; continue; }
        if (ch === '{') { nbd++; continue; }
        if (ch === '}') { nbd--; if (nbd < 0) return null; continue; }
        if (ch !== ';' || npd !== 0 || nbd !== 0) continue;
      } else {
        if (nextTr.slice(nStart, nHi).trim()) return null;
        break;
      }
      const nEnd = p + 1;
      const stmt = nextTr.slice(nStart, nEnd).trim();
      if (stmt) {
        if (stmt.includes(spName) && spRe.word.test(stmt)) return null;
        hasTailAfter = true;
        lastAfter = stmt;
      }
      nStart = nEnd;
    }
  }
  if (!hasTailAfter) return null;
  if (!/(?:^|;\s*)return\b/.test(lastAfter) && !/[A-Za-z_]\w*\s*\(/.test(lastAfter)) return null;
  const lead = code.indexOf(tr);
  const spStmt = tr.slice(spStmtLo, spStmtHi);
  const stripped = code.slice(0, lead + spStmtLo) + code.slice(lead + spStmtHi);
  return { c: spC, stripped, stmtIdx: spStmtIdx, spStmt, consumedNext: twoLine };
}

function reinsertInlineSpStmt(code, stmtIdx, spStmt) {
  let scan = 0;
  while (scan < code.length && /\s/.test(code[scan])) scan++;
  if (scan < code.length && code[scan] === '}') scan++;
  const openPos = code.indexOf('{', scan);
  if (openPos < 0) return code;
  let insPos = openPos + 1;
  if (stmtIdx > 0) {
    let seen = 0;
    let pdepth = 0;
    let bdepth = 0;
    let found = false;
    for (let p = openPos + 1; p < code.length; p++) {
      const ch = code[p];
      if (ch === '(') pdepth++;
      else if (ch === ')') pdepth--;
      else if (ch === '{') bdepth++;
      else if (ch === '}') { if (bdepth === 0) break; bdepth--; }
      else if (ch === ';' && pdepth === 0 && bdepth === 0) {
        seen++;
        if (seen === stmtIdx) { insPos = p + 1; found = true; break; }
      }
    }
    if (!found) return code;
  }
  return code.slice(0, insPos) + spStmt + code.slice(insPos);
}

function isPureDerefExpr(rhs) {
  const r = rhs.trim();
  if (r.length < 6 || r[0] !== '*' || r[1] !== '(') return false;
  let p = 2;
  let depth = 1;
  while (p < r.length && depth > 0) {
    if (r[p] === '(') depth++;
    else if (r[p] === ')') depth--;
    p++;
  }
  if (depth !== 0) return false;
  while (p < r.length && /\s/.test(r[p])) p++;
  if (p >= r.length || r[p] !== '(') return false;
  depth = 0;
  for (let k = p; k < r.length; k++) {
    if (r[k] === '(') depth++;
    else if (r[k] === ')') {
      depth--;
      if (depth === 0) return k === r.length - 1;
      if (depth < 0) return false;
    }
  }
  return false;
}

function checkInframeConstNegOffsets(code, v, key, mainD) {
  let maxK = 0;
  const n = code.length;
  const vn = v.length;
  for (let i = 0; i <= n - vn; i++) {
    if (code.slice(i, i + vn) !== v) continue;
    if (i > 0 && /[A-Za-z0-9_]/.test(code[i - 1])) continue;
    const p = i + vn;
    if (p < n && /[A-Za-z0-9_]/.test(code[p])) continue;
    let q = p;
    while (q < n && /\s/.test(code[q])) q++;
    let minusPos = -1;
    if (q < n && code[q] === '-') {
      if (q + 1 < n && code[q + 1] === '=') return null;
      if (q + 1 < n && code[q + 1] === '>') continue;
      if (q + 1 < n && code[q + 1] === '-') return null;
      minusPos = q;
    } else if (q < n && code[q] === ')') {
      let r = q + 1;
      while (r < n && /\s/.test(code[r])) r++;
      if (r < n && code[r] === '-') {
        if (r + 1 < n && (code[r + 1] === '=' || code[r + 1] === '-')) return null;
        if (r + 1 < n && code[r + 1] === '>') continue;
        minusPos = r;
      }
    }
    if (minusPos < 0) continue;
    let litS = minusPos + 1;
    while (litS < n && /\s/.test(code[litS])) litS++;
    if (litS >= n) return null;
    const lm = /^(0[xX][0-9A-Fa-f]+|[0-9]+)[uUlL]*/.exec(code.slice(litS));
    if (!lm) return null;
    const kVal = num(lm[1]);
    if (!(kVal > 0)) return null;
    const litE = litS + lm[0].length;
    if (litE < n && /[A-Za-z0-9_]/.test(code[litE])) return null;
    let aft = litE;
    while (aft < n && /\s/.test(code[aft])) aft++;
    if (aft < n && /[*/%<>-]/.test(code[aft])) return null;
    while (aft < n && (code[aft] === ')' || /\s/.test(code[aft]))) aft++;
    if (aft < n && code[aft] === '-' && code[aft + 1] !== '>') return null;
    if (key - kVal < -mainD) return null;
    if (kVal > maxK) maxK = kVal;
  }
  return maxK;
}

function computeConstantFrameDeltas(recs, bodyIndent, endsWithReturn, spName, spRe, fpAliasNames, inlineSpStrips) {
  const subIndices = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r.code.includes(spName)) continue;
    const adj = spRe.adj.exec(r.code);
    if (adj) {
      const sign = adj[1] || adj[2];
      if (sign === '-') subIndices.push({ i, c: num(adj[3]) });
      continue;
    }
    const rm = spRe.restoreReg.exec(r.code);
    if (rm && (rm[1] === 'x29' || fpAliasNames.has(rm[1])) && endsWithReturn(i)) continue;
    if (spRe.mut.test(r.code.replace(spRe.deref, ' ')) && !spRe.adj.test(r.code)) {
      const nextCode = i + 1 < recs.length ? recs[i + 1].code : null;
      const inl = matchInlineSpEpilogue(r.code, -1, spName, spRe, nextCode);
      if (!inl) bail();
      if (inl.consumedNext) i++;
    }
  }
  if (!subIndices.length) {
    // No sp adjustments at all (e.g. direct `sp - C` frame accesses): constant delta 0 everywhere.
    const delta = new Map();
    for (const r of recs) delta.set(r, 0);
    return { delta, mainD: 0 };
  }

  const firstSub = subIndices[0].i;
  const lastSub = subIndices[subIndices.length - 1].i;
  let mode = null;

  const allTopLevel = subIndices.every(({ i }) => recs[i].indent === bodyIndent);
  const prePrologueOk = allTopLevel && (() => {
    // Allow loop-free, label-free early-exit if/else guards before firstSub (shrink-wrapping),
    // with no control flow between firstSub and lastSub.
    let depth = 0;
    for (let i = 0; i < lastSub; i++) {
      const code = recs[i].code;
      if (i >= firstSub) {
        if (CTRL_OR_LABEL_RE.test(code)) return false;
        continue;
      }
      if (/^(?:while|for|do|switch|case|default|goto)\b|^[A-Za-z_]\w*:$/.test(code)) return false;
      if (code.includes(spName) && spRe.word.test(code)) return false;
      if (code.charCodeAt(0) === 125 /* '}' */) {
        depth--;
        if (depth < 0) return false;
      }
      if (code.charCodeAt(code.length - 1) === 123 /* '{' */) depth++;
    }
    return depth === 0;
  })();
  if (prePrologueOk) {
    mode = 'top';
  } else {
    const swIdx = recs.findIndex((r) => /^switch\s*\(\s*__hex_state\s*\)(?:\s*\{)?$/.test(r.code));
    if (swIdx >= 0 && swIdx < firstSub) {
      const case0Idx = recs.findIndex((r, idx) => idx > swIdx && /^case\s+0u?:\s*(?:__hexlit\d+__|\/\*.*\*\/)?$/.test(r.code));
      if (case0Idx >= 0 && case0Idx < firstSub) {
        const nextCaseIdx = recs.findIndex((r, idx) => idx > case0Idx && /^(?:case\s+|default:)/.test(r.code));
        const endCase0 = nextCaseIdx > 0 ? nextCaseIdx : recs.length;
        const caseIndent = recs[case0Idx].indent + 1;
        const allInCase0 = subIndices.every(({ i }) => i > case0Idx && i < endCase0 && recs[i].indent === caseIndent);
        let noCtrlInCase0Prologue = allInCase0;
        for (let k = case0Idx + 1; k < lastSub && noCtrlInCase0Prologue; k++) {
          if (CTRL_OR_LABEL_RE.test(recs[k].code)) noCtrlInCase0Prologue = false;
        }
        const noReenter0 = !recs.some((r, idx) => idx > swIdx && /\b__hex_state\s*=\s*0u?\s*;/.test(r.code));
        if (noCtrlInCase0Prologue && noReenter0) mode = 'state0';
      }
    }
  }
  if (!mode) bail();

  const mainD = subIndices.reduce((s, x) => s + x.c, 0);

  const delta = new Map();
  const fpDelta = new Map();
  let curD = 0;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (i <= lastSub) {
      delta.set(r, curD);
      const adj = spRe.adj.exec(r.code);
      if (adj && (adj[1] || adj[2]) === '-') {
        curD += num(adj[3]);
        r._frameAdjust = true;
      } else if (r.code.includes(spName)) {
        const fm = spRe.fpDef.exec(r.code);
        if (fm && (fm[1] === 'x29' || fpAliasNames.has(fm[1]))) {
          fpDelta.set(fm[1], curD - (fm[2] ? num(fm[2]) : 0));
        }
      }
      continue;
    }
    if (r.code.includes(spName)) {
      const adj = spRe.adj.exec(r.code);
      if (adj) {
        const sign = adj[1] || adj[2];
        const c = num(adj[3]);
        if (sign !== '+' || curD - c < 0) bail();
        const tailClean = isCleanTailEpilogue(recs, i, bodyIndent, curD - c, spName, spRe);
        if (!endsWithReturn(i) && !tailClean) bail();
        delta.set(r, curD);
        curD -= c;
        r._frameAdjust = true;
        continue;
      }
      const rm = spRe.restoreReg.exec(r.code);
      if (rm) {
        if (!fpDelta.has(rm[1]) || !endsWithReturn(i)) bail();
        delta.set(r, curD);
        curD = fpDelta.get(rm[1]);
        r._frameAdjust = true;
        continue;
      }
      if (spRe.mut.test(r.code.replace(spRe.deref, ' ')) && !spRe.adj.test(r.code)) {
        const nextCode = i + 1 < recs.length ? recs[i + 1].code : null;
        const inl = matchInlineSpEpilogue(r.code, curD, spName, spRe, nextCode);
        if (!inl) bail();
        if (inlineSpStrips) inlineSpStrips.set(r, inl);
        if (inl.consumedNext) {
          delta.set(r, curD);
          delta.set(recs[i + 1], curD);
          i++;
          continue;
        }
      }
      const fm = spRe.fpDef.exec(r.code);
      if (fm && (fm[1] === 'x29' || fpAliasNames.has(fm[1])) && !fpDelta.has(fm[1])) {
        fpDelta.set(fm[1], curD - (fm[2] ? num(fm[2]) : 0));
      }
    }
    delta.set(r, curD);
    if (/(?:^|;\s*)return\b/.test(r.code)) {
      curD = mainD;
    }
  }
  return { delta, mainD };
}

/** Format a constant-offset dereference `*(T *)((uintptr_t)(base) ± off)`. */
function formatDeref(type, base, off) {
  if (off === 0) return `*(${type} *)(uintptr_t)${base}`;
  if (off > 0) return `*(${type} *)((uintptr_t)(${base}) + ${off})`;
  return `*(${type} *)((uintptr_t)(${base}) - ${-off})`;
}

/**
 * Resolve strictly local, non-escaping frame offset aliases within a structured
 * region:
 *     x2 = sp + 32;
 *     *(uint64 *)(uintptr_t)x2 = x0;
 *     *(uint64 *)((uintptr_t)(x2) + 8) = x1;
 *     x2 = ...; // or return / dead before next read
 * Rewrites those dereferences directly onto `sp` (or `x29`) and removes the
 * alias definition, keeping semantics identical.
 */
const aliasDefReCache = new Map();
const getAliasDefRe = (basePat) => cachedRe(aliasDefReCache, basePat, (p) => new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(${p})(${OFF_CHAIN})?;$`));

function isLoopHeaderCode(code) {
  const tr = code.trim();
  return /^(?:while|for)(?:$|[\s(])|^do(?:$|[\s{])/.test(tr);
}

function loopBodyMutatesVar(recs, loopIdx, varName, dRe, mRe) {
  const hdr = recs[loopIdx];
  if (hdr.code.includes(varName) && (dRe.test(hdr.code) || mRe.test(hdr.code))) return true;
  const loopInd = hdr.indent;
  for (let k = loopIdx + 1; k < recs.length; k++) {
    const x = recs[k];
    if (x.removed) continue;
    if (x.indent < loopInd) break;
    if (x.indent === loopInd) {
      if (x.code.startsWith('}') && x.code.includes(varName) && (dRe.test(x.code) || mRe.test(x.code))) {
        return true;
      }
      break;
    }
    if (x.code.includes(varName) && (dRe.test(x.code) || mRe.test(x.code))) return true;
  }
  return false;
}

function resolveLocalFrameAliases(recs, fps, delta, isDecl, foldedRemoved, bodyIndent, spName = 'sp') {
  const baseNames = [spName, ...fps.keys()];
  const basePat = baseNames.join('|');
  const aliasDefRe = getAliasDefRe(basePat);

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.removed || isDecl(r) || r._frameAdjust) continue;
    if (!r.code.includes('=')) continue;
    if (fps.size === 0 && !r.code.includes(spName)) continue;
    const m = aliasDefRe.exec(r.code);
    if (!m) continue;
    const [, reg, base, chain] = m;
    if (reg === spName || fps.has(reg)) continue;
    const baseOff = sumOffsetChain(chain);
    const dre = derefRe(reg);
    const useRe = identRe(reg);
    const dRe = defRe(reg);
    const baseMutRe = defRe(base);

    let ok = true;
    let killed = false;
    let allowPartial = true;
    let endIdx = recs.length;
    const isSpBase = base === spName;
    const regMutRe = mutRe(reg);
    const edits = []; // { rec, newCode }
    const partialEdits = []; // { rec, newCode }
    for (let j = i + 1; j < recs.length; j++) {
      const x = recs[j];
      if (x.removed) continue;
      if (x.indent < r.indent) {
        endIdx = j;
        break;
      }
      if (x._frameAdjust || baseMutRe.test(x.code)) {
        allowPartial = false;
        if (x.indent === r.indent && !useRe.test(x.code)) {
          endIdx = j;
          break;
        }
        ok = false;
        break;
      }
      if (UNSTRUCTURED_RE.test(x.code)) {
        allowPartial = false;
        ok = false;
        break;
      }
      if (isLoopHeaderCode(x.code) && loopBodyMutatesVar(recs, j, reg, dRe, regMutRe)) {
        allowPartial = false;
        ok = false;
        break;
      }
      if (isSpBase && delta && delta.get(x) !== delta.get(r)) {
        allowPartial = false;
      }
      if (x.indent === r.indent && /^return\b/.test(x.code)) {
        if (!useRe.test(x.code)) {
          killed = true;
          break;
        }
        // Try rewriting derefs inside the return expression itself
        let badDeref = false;
        let hitCount = 0;
        dre.lastIndex = 0;
        const rewritten = x.code.replace(dre, (full, amp, type, c1, c2a, c2b, c3, ...tail) => {
          const offset = tail[tail.length - 2];
          const str = tail[tail.length - 1];
          if (amp || !TYPE_WIDTH.has(type)) { badDeref = true; return full; }
          const after = str.slice(offset + full.length);
          if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(str.slice(0, offset))) {
            badDeref = true;
            return full;
          }
          const subOff = sumOffsetChain(c1) + sumOffsetChain(c2a) + sumOffsetChain(c2b) + sumOffsetChain(c3);
          if (subOff < 0) { badDeref = true; return full; }
          hitCount++;
          return formatDeref(type, base, baseOff + subOff);
        });
        if (hitCount > 0 && !badDeref && allowPartial) {
          partialEdits.push({ rec: x, newCode: rewritten });
        }
        if (badDeref || useRe.test(rewritten)) { ok = false; break; }
        if (hitCount > 0) edits.push({ rec: x, newCode: rewritten });
        killed = true;
        break;
      }
      if (x.indent === r.indent && /^(?:break|continue)\b/.test(x.code)) {
        ok = false;
        break;
      }
      if (!x.code.includes(reg) || !useRe.test(x.code)) continue;

      let badDeref = false;
      let hitCount = 0;
      dre.lastIndex = 0;
      const rewritten = x.code.replace(dre, (full, amp, type, c1, c2a, c2b, c3, ...tail) => {
        const offset = tail[tail.length - 2];
        const str = tail[tail.length - 1];
        if (amp || !TYPE_WIDTH.has(type)) { badDeref = true; return full; }
        const after = str.slice(offset + full.length);
        if (COMPOUND_AFTER_RE.test(after) || INC_BEFORE_RE.test(str.slice(0, offset))) {
          badDeref = true;
          return full;
        }
        const subOff = sumOffsetChain(c1) + sumOffsetChain(c2a) + sumOffsetChain(c2b) + sumOffsetChain(c3);
        if (subOff < 0) { badDeref = true; return full; }
        hitCount++;
        return formatDeref(type, base, baseOff + subOff);
      });
      if (badDeref) { allowPartial = false; ok = false; break; }

      if (dRe.test(rewritten)) {
        const rhs = rewritten.slice(rewritten.indexOf('=') + 1);
        if (hitCount > 0 && allowPartial && x.indent === r.indent) {
          partialEdits.push({ rec: x, newCode: rewritten });
        }
        allowPartial = false;
        if (useRe.test(rhs)) { ok = false; break; }
        if (x.indent === r.indent) {
          if (hitCount > 0) edits.push({ rec: x, newCode: rewritten });
          killed = true;
          break;
        }
        // Clean overwrite in a nested block: safe if reg is dead from here onward
        if (hitCount === 0 && edits.length > 0 && isRegDeadAfterInBlock(recs, j, reg, r.indent, bodyIndent, i)) {
          killed = true;
          break;
        }
        ok = false;
        break;
      }
      if (hitCount > 0 && allowPartial) {
        partialEdits.push({ rec: x, newCode: rewritten });
      }
      if (useRe.test(rewritten)) {
        // Non-deref use (e.g. passed to a call): alias def `r` must remain alive,
        // stop immediately if `reg` is mutated at any indent.
        ok = false;
        if (regMutRe.test(rewritten)) { allowPartial = false; break; }
        continue;
      }
      if (hitCount > 0) edits.push({ rec: x, newCode: rewritten });
    }

    // If we reached the end of the enclosing block without an explicit kill,
    // check whether `reg` is provably dead after `endIdx` AND not read earlier
    // in an enclosing loop body.
    if (ok && !killed && edits.length > 0) {
      let readEarlierInEnclosingBlock = false;
      if (r.indent > bodyIndent) {
        for (let k = i - 1; k >= 0; k--) {
          const prev = recs[k];
          if (prev.removed) continue;
          if (prev.indent < r.indent) break;
          if (useRe.test(prev.code)) { readEarlierInEnclosingBlock = true; break; }
        }
      }
      if (!readEarlierInEnclosingBlock && !isRegLiveAfter(recs, endIdx, reg, null)) {
        killed = true;
      }
    }

    if (ok && killed && edits.length > 0) {
      for (const e of edits) e.rec.code = e.newCode;
      foldedRemoved.add(r);
      r.removed = true;
    } else if (partialEdits.length > 0) {
      // Partial-deref folding: rewrite constant-offset derefs onto `base` while keeping `r` alive
      for (const e of partialEdits) e.rec.code = e.newCode;
    }
  }
}

/**
 * Rewrite scaled dynamic dereferences on a typed `stack_buf` (`W` in {2,4,8,16})
 * such as `*(uint32_t *)((uintptr_t)(stack_buf) + (i << 2))` -> `stack_buf[i]`,
 * and fold single-use `reg = (uintptr_t)(stack_buf); *(T *)((uintptr_t)(reg) + (i << log2W))`
 * into `stack_buf[i]`.
 */
function rewriteTypedDynamicAccesses(recs, bufName, typed, bodyIndent) {
  const { w, elemType } = typed;
  const shift = w === 2 ? 1 : w === 4 ? 2 : w === 8 ? 3 : w === 16 ? 4 : 0;
  if (!shift) return;

  const isCompat = (type) => {
    if (TYPE_WIDTH.get(type) !== w) return false;
    return FLOATS.has(type) === FLOATS.has(elemType);
  };
  const sameElem = (type) => type === elemType || (type === 'uint64_t' && elemType === 'uint64');
  const castPat = String.raw`(?:\(\s*(?:uint64_t|uint64|int64_t|int64|uint32_t|int32_t|size_t|uintptr_t)\s*\)\s*)*`;

  const makeScaledRe = (ptrPat) => new RegExp(
    String.raw`(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*\(\s*(?:\(uintptr_t\)\s*)?(?:\(\s*)*(?:\(uintptr_t\)\s*\(\s*)?${ptrPat}(?:\s*\+\s*(\d+))?(?:\s*\))*\s*\+\s*\(?\s*(?:(${castPat}[A-Za-z_][A-Za-z0-9_]*)\s*<<\s*${shift}[uUlL]*|(${castPat}[A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*|(\d+)[uUlL]*\s*\*\s*(${castPat}[A-Za-z_][A-Za-z0-9_]*))\s*\)?\s*\)`,
    'g',
  );

  const formatIdx = (baseOff, rawIdx, scale = 1) => {
    const cleanIdx = rawIdx.trim().replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
    const scaled = scale > 1 ? `${cleanIdx} * ${scale}` : cleanIdx;
    return baseOff ? `${scaled} + ${baseOff}` : scaled;
  };

  const stripOuterParens = (s) => {
    let t = s.trim();
    while (t.startsWith('(') && t.endsWith(')')) {
      let depth = 0;
      let wraps = true;
      for (let i = 0; i < t.length - 1; i++) {
        if (t[i] === '(') depth++;
        else if (t[i] === ')') {
          depth--;
          if (depth === 0) { wraps = false; break; }
        }
      }
      if (!wraps) break;
      t = t.slice(1, -1).trim();
    }
    return t;
  };
  const splitTopPlus = (expr) => {
    const terms = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') {
        if (depth === 0) return null;
        depth--;
      } else if (ch === '+' && depth === 0) {
        const part = expr.slice(start, i).trim();
        if (!part) return null;
        terms.push(part);
        start = i + 1;
      }
    }
    if (depth !== 0) return null;
    const tail = expr.slice(start).trim();
    if (!tail) return null;
    terms.push(tail);
    return terms;
  };
  const divideScaledTerm = (rawTerm) => {
    const t = stripOuterParens(rawTerm);
    if (/^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(t)) {
      const v = num(t.replace(/[uUlL]+$/, ''));
      if (v >= 0 && v % w === 0) return v === 0 ? '' : String(v / w);
      return null;
    }
    let depth = 0;
    let shiftAt = -1;
    let mulAt = -1;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (depth === 0) {
        if (ch === '<' && t[i + 1] === '<') { shiftAt = i; i++; }
        else if (ch === '*') { mulAt = i; }
      }
    }
    if (shiftAt > 0) {
      const lhs = t.slice(0, shiftAt).trim();
      const rhs = t.slice(shiftAt + 2).trim();
      const sm = /^(\d+)[uUlL]*$/.exec(rhs);
      if (!sm) return null;
      const k = Number(sm[1]);
      if (k < shift) return null;
      const cleanLhs = lhs.replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
      if (!cleanLhs || /[;,]/.test(cleanLhs)) return null;
      return k === shift ? cleanLhs : `(${cleanLhs} << ${k - shift})`;
    }
    if (mulAt > 0) {
      const lhs = t.slice(0, mulAt).trim();
      const rhs = t.slice(mulAt + 1).trim();
      const rm = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(rhs);
      if (rm) {
        const c = num(rm[1]);
        if (c >= w && c % w === 0) {
          const cleanLhs = lhs.replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
          if (!cleanLhs || /[;,]/.test(cleanLhs)) return null;
          return c === w ? cleanLhs : `${cleanLhs} * ${c / w}`;
        }
      }
      const lm = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(lhs);
      if (lm) {
        const c = num(lm[1]);
        if (c >= w && c % w === 0) {
          const cleanRhs = rhs.replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
          if (!cleanRhs || /[;,]/.test(cleanRhs)) return null;
          return c === w ? cleanRhs : `${cleanRhs} * ${c / w}`;
        }
      }
    }
    return null;
  };
  const basePtrRe = new RegExp(String.raw`^\(uintptr_t\)\s*\(?\s*${bufName}(?:\s*\+\s*(\d+))?\s*\)?$`);
  const rewriteGeneralDirectScaled = (code) => {
    const startRe = /(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*\(/g;
    let out = '';
    let cursor = 0;
    let m;
    while ((m = startRe.exec(code)) !== null) {
      const [full, amp, type] = m;
      if (amp || !isCompat(type)) continue;
      const openIdx = m.index + full.length - 1;
      let depth = 1;
      let closeIdx = -1;
      for (let k = openIdx + 1; k < code.length; k++) {
        if (code[k] === '(') depth++;
        else if (code[k] === ')') {
          depth--;
          if (depth === 0) { closeIdx = k; break; }
        }
      }
      if (closeIdx < 0) continue;
      const after = code.slice(closeIdx + 1);
      if (COMPOUND_AFTER_RE.test(after) || INC_BEFORE_RE.test(code.slice(0, m.index))) continue;
      const inner = code.slice(openIdx + 1, closeIdx);
      if (!inner.includes(bufName) || !inner.includes('(uintptr_t)')) continue;
      const flatTerms = [];
      const queue = [inner];
      let okSplit = true;
      while (queue.length && okSplit) {
        const cur = stripOuterParens(queue.shift());
        const parts = splitTopPlus(cur);
        if (!parts) { okSplit = false; break; }
        if (parts.length === 1) {
          flatTerms.push(parts[0]);
        } else {
          const p0 = stripOuterParens(parts[0]);
          if (p0.includes(bufName) && p0.includes('(uintptr_t)') && p0.includes('+')) {
            queue.unshift(p0, ...parts.slice(1));
          } else {
            flatTerms.push(...parts);
          }
        }
      }
      if (!okSplit || flatTerms.length < 2) continue;
      const bm = basePtrRe.exec(stripOuterParens(flatTerms[0]));
      if (!bm) continue;
      const baseOff = bm[1] ? Number(bm[1]) : 0;
      const idxParts = [];
      let allDiv = true;
      for (let ti = 1; ti < flatTerms.length; ti++) {
        const d = divideScaledTerm(flatTerms[ti]);
        if (d == null) { allDiv = false; break; }
        if (d) idxParts.push(d);
      }
      if (!allDiv || !idxParts.length) continue;
      if (baseOff) idxParts.push(String(baseOff));
      const isStore = STORE_AFTER_RE.test(after);
      const expr = `${bufName}[${idxParts.join(' + ')}]`;
      const repl = isStore || sameElem(type) ? expr : `((${type})${expr})`;
      out += code.slice(cursor, m.index) + repl;
      cursor = closeIdx + 1;
      startRe.lastIndex = cursor;
    }
    return cursor === 0 ? code : out + code.slice(cursor);
  };

  const directScaledRe = makeScaledRe(bufName);
  const aliasAssignRe = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uintptr_t\)\s*\(?\s*${bufName}(?:\s*\+\s*(\d+))?\s*\)?;$`);

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.removed || !r.code.includes(bufName)) continue;

    // 1. Direct scaled dereference on `stack_buf` (with optional constant element offset)
    if (r.code.includes('*(') && r.code.includes('(uintptr_t)')) {
      directScaledRe.lastIndex = 0;
      r.code = r.code.replace(directScaledRe, (full, amp, type, offStr, iShift, iMulL, mConstL, mConstR, iMulR, ...tail) => {
        if (amp || !isCompat(type)) return full;
        const mulConst = mConstL ? Number(mConstL) : mConstR ? Number(mConstR) : w;
        if (mulConst < w || mulConst % w !== 0) return full;
        const offset = tail[tail.length - 2];
        const str = tail[tail.length - 1];
        const after = str.slice(offset + full.length);
        if (COMPOUND_AFTER_RE.test(after) || INC_BEFORE_RE.test(str.slice(0, offset))) return full;
        const isStore = STORE_AFTER_RE.test(after);
        const idx = formatIdx(offStr ? Number(offStr) : 0, iShift || iMulL || iMulR, mulConst / w);
        const expr = `${bufName}[${idx}]`;
        return isStore || sameElem(type) ? expr : `((${type})${expr})`;
      });
      if (r.code.includes('*(') && r.code.includes('(uintptr_t)')) {
        r.code = rewriteGeneralDirectScaled(r.code);
      }
    }

    // 2. Local alias: `reg = (uintptr_t)(stack_buf [+ K]); ... *(T *)((uintptr_t)(reg) + (idx << shift))`
    const am = aliasAssignRe.exec(r.code);
    if (!am) continue;
    const reg = am[1];
    const baseOff = am[2] ? Number(am[2]) : 0;
    const useRe = identRe(reg);
    const lhsDefRe = defAssignRe(reg);
    const regScaledRe = makeScaledRe(reg);

    let nextIdx = -1;
    for (let j = i + 1; j < recs.length && j <= i + 4; j++) {
      const cand = recs[j];
      if (cand.removed) continue;
      if (cand.indent !== r.indent || CTRL_OR_LABEL_RE.test(cand.code)) break;
      if (useRe.test(cand.code)) { nextIdx = j; break; }
    }
    if (nextIdx < 0) continue;
    const next = recs[nextIdx];
    let hits = 0;
    let rewritten = next.code.replace(regScaledRe, (full, amp, type, offStr, iShift, iMulL, mConstL, mConstR, iMulR, ...tail) => {
      if (amp || !isCompat(type)) return full;
      const mulConst = mConstL ? Number(mConstL) : mConstR ? Number(mConstR) : w;
      if (mulConst < w || mulConst % w !== 0) return full;
      const offset = tail[tail.length - 2];
      const str = tail[tail.length - 1];
      const after = str.slice(offset + full.length);
      if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(str.slice(0, offset))) return full;
      const isStore = /^\s*=(?!=)/.test(after);
      const totalOff = baseOff + (offStr ? Number(offStr) : 0);
      const idx = formatIdx(totalOff, iShift || iMulL || iMulR, mulConst / w);
      const expr = `${bufName}[${idx}]`;
      hits++;
      return isStore || sameElem(type) ? expr : `((${type})${expr})`;
    });
    let dropShiftRec = null;
    let usedSrcIsReg = false;
    let rw2NoSelf = '';
    if (hits === 0) {
      // 2b. Two-step pre-shifted index: `idx = src << shift; reg = (uintptr_t)(stack_buf); *(T *)((uintptr_t)(reg) + idx)`
      const simpleVarRe = new RegExp(
        String.raw`(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*\(\s*\(uintptr_t\)\s*\(\s*${reg}\s*\)\s*\+\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)`,
        'g',
      );
      const rw2 = next.code.replace(simpleVarRe, (full, amp, type, idxVar, ...tail) => {
        if (amp || !isCompat(type) || idxVar === reg) return full;
        const offset = tail[tail.length - 2];
        const str = tail[tail.length - 1];
        const after = str.slice(offset + full.length);
        if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(str.slice(0, offset))) return full;
        const idxDefRe = defValRe(idxVar);
        const idxUseRe = identRe(idxVar);
        let shiftRec = null;
        let srcVar = null;
        let scale = 1;
        for (let k = nextIdx - 1; k >= 0 && k >= nextIdx - 4; k--) {
          const x = recs[k];
          if (x.removed) continue;
          if (x.indent !== r.indent || CTRL_OR_LABEL_RE.test(x.code)) break;
          const dm = idxDefRe.exec(x.code);
          if (dm) {
            const rhs = dm[1].trim();
            const sm = new RegExp(String.raw`^(?:\([^()]*\)\s*)*\(?\s*(${castPat}[A-Za-z_][A-Za-z0-9_]*)\s*<<\s*${shift}[uUlL]*\s*\)?$`).exec(rhs);
            if (sm) {
              shiftRec = x;
              srcVar = sm[1].trim().replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
              scale = 1;
            } else {
              const mm = new RegExp(String.raw`^(?:\([^()]*\)\s*)*\(?\s*(${castPat}[A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*\s*\)?$`).exec(rhs);
              if (mm && Number(mm[2]) >= w && Number(mm[2]) % w === 0) {
                shiftRec = x;
                srcVar = mm[1].trim().replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
                scale = Number(mm[2]) / w;
              } else {
                const mr = new RegExp(String.raw`^(?:\([^()]*\)\s*)*\(?\s*(${castPat}[A-Za-z_][A-Za-z0-9_]*)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)?$`).exec(rhs);
                if (mr) {
                  const csz = resolveConstSize(mr[2], recs, k, r.indent);
                  if (csz != null && csz >= w && csz % w === 0) {
                    shiftRec = x;
                    srcVar = mr[1].trim().replace(/^(?:\(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*\)\s*)+/, '');
                    scale = csz / w;
                  }
                }
              }
            }
            break;
          }
          if (idxUseRe.test(x.code)) break;
        }
        if (!shiftRec || !srcVar) return full;
        const srcIdent = srcVar.replace(/^\([^()]*\)\s*/, '');
        if (srcIdent === idxVar) {
          // Self-shift (`x0 = x0 << 2;`): only safe to drop if `idxVar` is dead after `nextIdx`
          if (!isRegDeadAfterInBlock(recs, nextIdx + 1, idxVar, r.indent, bodyIndent)) return full;
          dropShiftRec = shiftRec;
        } else {
          // Ensure `srcIdent` was not modified between `shiftRec` and `nextIdx`
          const srcMutRe = defRe(srcIdent);
          const shiftIdx = recs.indexOf(shiftRec);
          for (let k = shiftIdx + 1; k < nextIdx; k++) {
            if (recs[k] === r) continue;
            if (!recs[k].removed && srcMutRe.test(recs[k].code)) return full;
          }
        }
        if (srcIdent === reg) usedSrcIsReg = true;
        const isStore = /^\s*=(?!=)/.test(after);
        const idx = formatIdx(baseOff, srcVar, scale);
        const expr = `${bufName}[${idx}]`;
        hits++;
        return isStore || sameElem(type) ? expr : `((${type})${expr})`;
      });
      if (hits > 0) {
        rewritten = rw2;
        if (usedSrcIsReg) {
          rw2NoSelf = next.code.replace(simpleVarRe, ' ');
        }
      }
    }
    if (hits > 0) {
      const lhsM = lhsDefRe.exec(rewritten);
      const overwrittenCleanly = lhsM && !useRe.test(lhsM[1]);
      const noOtherRegUse = usedSrcIsReg ? !useRe.test(rw2NoSelf) : !useRe.test(rewritten);
      if (overwrittenCleanly || (noOtherRegUse && isRegDeadAfterInBlock(recs, nextIdx + 1, reg, r.indent, bodyIndent))) {
        next.code = rewritten;
        r.removed = true;
        if (dropShiftRec) dropShiftRec.removed = true;
      }
    }
  }
}

const nestedBaseOffReCache = new Map();
const OFF_CHAIN_NC = String.raw`(?:\s*[+-]\s*${LIT_NC})+`;
const getNestedBaseOffRe = (basePat) => cachedRe(
  nestedBaseOffReCache,
  basePat,
  (p) => new RegExp(String.raw`\(\s*(${p})(${OFF_CHAIN_NC})\s*\)(${OFF_CHAIN_NC})`, 'g'),
);

const adjOffReCache = new Map();
const getAdjOffRe = (reg) => cachedRe(adjOffReCache, reg, (r) => new RegExp(String.raw`^${r}\s*=\s*${r}(${OFF_CHAIN});$`));

const baseSpecCache = new Map();
function getBaseSpec(base) {
  return cachedRe(baseSpecCache, base, (b) => ({
    base: b,
    deref: derefRe(b),
    addr: new RegExp(String.raw`\b${b}\b(${OFF_CHAIN})?`, 'g'),
    addrReplace: new RegExp(String.raw`(?<![A-Za-z0-9_])${b}(?![A-Za-z0-9_])(${OFF_CHAIN})?`, 'g'),
    restore: new RegExp(String.raw`^${b}\s*=`),
    entrySave: new RegExp(String.raw`=\s*${b};$`),
    targetAssign: new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*${b}\b`),
    word: wordRe(b),
    exactBaseArgRe: new RegExp(String.raw`^(?:\(uintptr_t\)\s*)?(?:\(\s*${b}\s*\)|${b})(${OFF_CHAIN})?$`),
    dynDerefRe: new RegExp(String.raw`\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*\(\s*(?:\(uintptr_t\)\s*)?(?:\(\s*${b}\s*\)|${b})\s*\+\s*([^;]+)\)`),
  }));
}

const SCALED_IDX_RE = new Map([
  [2, /^\(?\s*(?:(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*<<\s*1[uUlL]*|(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*\*\s*2[uUlL]*|2[uUlL]*\s*\*\s*(?:\([^()]*\)\s*)*[A-Za-z_]\w*)\s*\)?$/],
  [4, /^\(?\s*(?:(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*<<\s*2[uUlL]*|(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*\*\s*4[uUlL]*|4[uUlL]*\s*\*\s*(?:\([^()]*\)\s*)*[A-Za-z_]\w*)\s*\)?$/],
  [8, /^\(?\s*(?:(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*<<\s*3[uUlL]*|(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*\*\s*8[uUlL]*|8[uUlL]*\s*\*\s*(?:\([^()]*\)\s*)*[A-Za-z_]\w*)\s*\)?$/],
  [16, /^\(?\s*(?:(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*<<\s*4[uUlL]*|(?:\([^()]*\)\s*)*[A-Za-z_]\w*\s*\*\s*16[uUlL]*|16[uUlL]*\s*\*\s*(?:\([^()]*\)\s*)*[A-Za-z_]\w*)\s*\)?$/],
]);

// REG-IDA-GROUPED-SP (ida-frame.test.mjs): *(uint32_t *)(sp) and
// *(uint32_t *)((uintptr_t)(sp + 12)) were classified as escaping addresses
// by the JS fallback. Canonicalize only whole scalar loads/stores in a fixed
// frame. An outer "+ 1" changes the loaded value, never the slot offset.
function normalizeGroupedSp(recs, delta, spRe, capacity) {
  const edits = [];
  for (const r of recs) {
    if (!spRe.word.test(r.code)) continue;
    if (r._frameAdjust) {
      const adj = spRe.adj.exec(r.code);
      if (!adj || /^0\d/.test(adj[3]) || Number(adj[3]) > capacity) return false;
      continue;
    }
    const slot = /^([A-Za-z_]\w*\s*=\s*|return\s+)?\*\(\s*(\w+)\s*\*\)\s*([^;=]+?)(\s*=\s*\w+)?;$/.exec(r.code);
    if (!slot) return false;
    const [, lhs = '', type, addr, rhs = ''] = slot;
    if (!!lhs === !!rhs || spRe.word.test(lhs + rhs)) return false;
    const grouped = /^\(\(uintptr_t\)\s*\(sp(?:\s*\+\s*(0[xX][\da-fA-F]+|0|[1-9]\d*))?\)\)$/.exec(addr);
    // Already-recognized siblings still need the same bounds check.
    const ordinary = /^\((?:\(uintptr_t\)\s*)?(?:sp|\(sp\))\s*\+\s*(0[xX][\da-fA-F]+|0|[1-9]\d*)\)$/.exec(addr);
    if (!grouped && !ordinary && addr !== '(sp)' && addr !== '(uintptr_t)(sp)') return false;
    const width = TYPE_WIDTH.get(type);
    const offset = Number(grouped?.[1] ?? ordinary?.[1] ?? 0);
    const depth = delta.get(r);
    if (!width || !Number.isSafeInteger(offset) || !Number.isSafeInteger(depth)
        || offset + width > depth || depth > capacity) return false;
    if (!ordinary) edits.push([r, `${lhs}*(${type} *)(sp + ${offset})${rhs};`]);
  }
  for (const [r, code] of edits) r.code = code;
  return edits.length > 0;
}

function run(body, bodyIndent, opts = null) {
  const frameAt = body.findIndex((r) => !r.blank && !r.removed && FRAME_DECL_RE.test(r.code));
  const spDeclRe = /^(?:uint64|uint64_t|unsigned\s+__int64)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uintptr_t\)\(__hex_stack_frame\s*\+\s*(?:sizeof\(__hex_stack_frame\)|\d+)\);$/;
  let spAt = -1;
  let spName = 'sp';
  for (let i = 0; i < body.length; i++) {
    if (body[i].blank) continue;
    const sm = spDeclRe.exec(body[i].code);
    if (sm) { spAt = i; spName = sm[1]; break; }
  }
  if (frameAt < 0 || spAt < 0) return null;
  const spRe = getSpRegexes(spName);
  const recs = body.filter((r, i) => !r.blank && !r.removed && i !== frameAt && i !== spAt);
  if (recs.some((r) => r.code.includes('__hex_stack_frame'))) return null;
  const declStmtRe = /^(?:(?:const|unsigned|signed|struct|static|register|volatile)\s+)*(?:uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64)(?:_t)?|__int(?:8|16|32|64)|uintptr_t|intptr_t|size_t|ssize_t|char|short|int|long|float|double|bool|_Bool|void)\b(?:\s+\*+|\s+[A-Za-z_])/;
  const isDecl = (r) => r.indent === bodyIndent && (r.kind === 'decl' || ((!r.kind || r.kind === 'stmt') && declStmtRe.test(r.code))) && !r.code.includes('*(') && !(r.code.includes(spName) && spRe.word.test(r.code));
  const { fpAliasNames, calleeSavedAliases } = collectRegCommentAliases(recs, isDecl);
  const isCalleeSaved = (name) => CALLEE_SAVED_RE.test(name) || calleeSavedAliases.has(name);
  const hasUnstructured = recs.some((r) => /^[A-Za-z_]\w*:$|^goto\b|\bswitch\s*\(|^case\b/.test(r.code));

  /* 1. the stack pointer's distance from its entry value at every record */
  const endsWithReturn = (from) => {
    const ind = recs[from].indent;
    for (let j = from + 1; j < recs.length; j++) {
      const n = recs[j];
      if (n.indent !== ind) return false;
      if (/^[A-Za-z_]\w*:$|^case\b|^default:|^goto\b/.test(n.code)) return false;
      if (n.code.includes(spName) && spRe.word.test(n.code) && !spRe.reload.test(n.code) && !spRe.pop.test(n.code)) return false;
      if (/(?:^|;\s*)return\b/.test(n.code)) return true;
      if (/[{}]/.test(n.code) && !isInlineScopedStmt(n.code)) return false;
    }
    return ind === bodyIndent;
  };

  let delta;
  let mainD = 0;
  const inlineSpStrips = new Map();
  if (hasUnstructured) {
    ({ delta, mainD } = computeConstantFrameDeltas(recs, bodyIndent, endsWithReturn, spName, spRe, fpAliasNames, inlineSpStrips));
  } else {
    delta = new Map();
    let D = 0;
    const stack = [];
    const spSaveDelta = new Map(); // reg -> { D, depth }
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (r.code.charCodeAt(0) === 125 /* '}' */) {
        const top = stack.pop();
        if (!top) bail();
        if (D !== top.D && !top.returned) bail();
        D = top.D;
        for (const [k, v] of spSaveDelta) {
          if (v.depth > stack.length) spSaveDelta.delete(k);
        }
        if (r.code.charCodeAt(r.code.length - 1) === 123 /* '{' */) stack.push({ D, returned: false });
      }
      delta.set(r, D);
      if (r.code.includes(spName)) {
        const adj = spRe.adj.exec(r.code);
        if (adj) {
          const sign = adj[1] || adj[2];
          const c = num(adj[3]);
          if (sign === '-') {
            if (r.indent !== bodyIndent || stack.length) bail();
            D += c;
            mainD = Math.max(mainD, D);
          } else {
            if (D - c < 0) bail();
            const tailClean = !stack.length && isCleanTailEpilogue(recs, i, bodyIndent, D - c, spName, spRe);
            if (!endsWithReturn(i) && !tailClean) bail();
            D -= c;
            if (stack.length) stack[stack.length - 1].returned = true;
          }
          r._frameAdjust = true;
          continue;
        }
        const rm = spRe.restoreReg.exec(r.code);
        if (rm) {
          const saved = spSaveDelta.get(rm[1]);
          if (saved && saved.D === D && saved.depth === stack.length) {
            r._frameAdjust = true;
            r._noopSpRestore = true;
            continue;
          }
          if (saved && saved.depth === 0 && (rm[1] === 'x29' || fpAliasNames.has(rm[1])) && endsWithReturn(i)) {
            D = saved.D;
            r._frameAdjust = true;
            if (stack.length) stack[stack.length - 1].returned = true;
            continue;
          }
        }
        if (spRe.mut.test(r.code.replace(spRe.deref, ' ')) && !spRe.adj.test(r.code)) {
          const nextCode = i + 1 < recs.length ? recs[i + 1].code : null;
          const inl = matchInlineSpEpilogue(r.code, D, spName, spRe, nextCode);
          if (!inl) bail();
          inlineSpStrips.set(r, inl);
          if (inl.consumedNext) {
            delta.set(recs[i + 1], D);
            i++;
          }
          continue;
        }
        const sm = spRe.saveReg.exec(r.code);
        if (sm && sm[1] !== spName) {
          spSaveDelta.set(sm[1], { D, depth: stack.length });
        }
      }
      // Invalidate any saved sp alias if that register is modified or has its address taken anywhere on the line
      if (spSaveDelta.size && !isDecl(r) && !(r.code.includes(spName) && spRe.saveReg.test(r.code))) {
        for (const reg of [...spSaveDelta.keys()]) {
          if (!r.code.includes(reg)) continue;
          if (mutRe(reg).test(r.code) ||
              new RegExp(String.raw`(?:(?<![&])&|\+\+|--)\s*\b${reg}\b|\b${reg}\s*(?:<<|>>)=`).test(r.code)) {
            spSaveDelta.delete(reg);
          }
        }
      }
      if (r.code.startsWith('return') && /^return\b/.test(r.code) && stack.length) stack[stack.length - 1].returned = true;
      if (r.code.charCodeAt(r.code.length - 1) === 123 /* '{' */ && r.code.charCodeAt(0) !== 125 /* '}' */) stack.push({ D, returned: false });
    }
    if (stack.length) bail();
  }

  const recIndex = new Map();
  for (let i = 0; i < recs.length; i++) recIndex.set(recs[i], i);

  /* 2. frame pointers: `F = sp + K;` once at the top level (or in state0 prologue) */
  const fps = new Map();
  for (const r of recs) {
    if (!r.code.includes(spName)) continue;
    const m = spRe.fpDef.exec(r.code);
    if (!m || m[1] === spName) continue;
    if (!hasUnstructured && r.indent !== bodyIndent) continue;
    const name = m[1];
    if (name !== 'x29' && !fpAliasNames.has(name)) continue;
    if (fps.has(name)) { fps.set(name, null); continue; }
    fps.set(name, { key: (m[2] ? num(m[2]) : 0) - delta.get(r), def: r });
  }
  for (const [name, fp] of fps) if (!fp) fps.delete(name);
  for (const [name, fp] of fps) {
    const defAt = recIndex.get(fp.def);
    const fpWordRe = new RegExp(String.raw`\b${name}\b`);
    const fpRestoreRe = new RegExp(String.raw`^${name}\s*=\s*[^;]*;$`);
    const fpSaveRe = new RegExp(String.raw`^\*[^=]*=\s*${name};$|^local_sp_[0-9A-Fa-f]+\s*=\s*${name};$`);
    const fpCopyRe = new RegExp(String.raw`=\s*${name};$`);
    let ok = true;
    for (let i = 0; i < recs.length && ok; i++) {
      const r = recs[i];
      if (r === fp.def || r._frameAdjust || isDecl(r)) continue;
      if (!r.code.includes(name) || !fpWordRe.test(r.code)) continue;
      if (fpRestoreRe.test(r.code)) {
        if (i < defAt) { ok = false; break; }
        for (let j = i + 1; j < recs.length; j++) {
          const n = recs[j];
          if (n.indent !== r.indent) { ok = false; break; }
          if (n.code.includes(name) && fpWordRe.test(n.code)) { ok = false; break; }
          if (/(?:^|;\s*)return\b/.test(n.code)) break;
        }
        continue;
      }
      if (i < defAt) {
        if (!fpSaveRe.test(r.code)) ok = false;
        continue;
      }
      if (fpCopyRe.test(r.code)) ok = false;
    }
    if (!ok) bail();
  }

  /* 2.4. normalize nested constant base offset chains: `(((sp - 64) + 48) - 8)` -> `(sp - 24)` */
  const before = new Map(recs.map((r) => [r, r.code]));
  for (const [r, inl] of inlineSpStrips) r.code = inl.stripped;
  const frameSize = FRAME_DECL_RE.exec(body[frameAt].code)[1];
  const groupedSp = spName === 'sp' && !hasUnstructured && !fps.size && !inlineSpStrips.size
    && body[spAt].code.includes('sizeof(__hex_stack_frame)') && /^[1-9]\d{0,4}$/.test(frameSize)
    && normalizeGroupedSp(recs, delta, spRe, Number(frameSize));
  const foldedRemoved = new Set();
  const baseNames = [spName, ...fps.keys()];
  const basePat = baseNames.join('|');
  const nestedBaseOffRe = getNestedBaseOffRe(basePat);
  for (const r of recs) {
    if (isDecl(r) || r._frameAdjust || r.removed) continue;
    if (!r.code.includes('(')) continue;
    if (baseNames.length === 1 ? !r.code.includes(spName) : !baseNames.some((bn) => r.code.includes(bn))) continue;
    for (let pass = 0; pass < 3; pass++) {
      nestedBaseOffRe.lastIndex = 0;
      const next = r.code.replace(nestedBaseOffRe, (match, b, c1, c2, at, text) => {
        // REG-FRAME-VALUE-OFFSET (wasm-phase12-ida-frame-full-parity):
        // *(T *)(uintptr_t)(sp - 52) + 1 increments a load. Only combine
        // groups in operand position, never across a cast, call or unary op.
        const prev = text.slice(0, at).trimEnd().slice(-1);
        if (prev && !'(=[,?:'.includes(prev)) return match;
        if (/^\s*[*/%]/.test(text.slice(at + match.length))) return match;
        const tot = sumOffsetChain(c1) + sumOffsetChain(c2);
        return tot === 0 ? b : tot > 0 ? `${b} + ${tot}` : `${b} - ${-tot}`;
      });
      if (next === r.code) break;
      r.code = next;
    }
  }

  /* 2.5. fold adjacent constant base offset pairs: `r = sp + 88; r = r - 48;` -> `r = sp + 40;` */
  const baseDefRe = getAliasDefRe(basePat);
  for (let i = 0; i + 1 < recs.length; i++) {
    const r1 = recs[i];
    const r2 = recs[i + 1];
    if (isDecl(r1) || r1._frameAdjust || r1.indent !== r2.indent) continue;
    if (!r1.code.includes('=')) continue;
    if (baseNames.length === 1 && !r1.code.includes(spName)) continue;
    const m1 = baseDefRe.exec(r1.code);
    if (!m1) continue;
    const [, reg, base, chain1] = m1;
    if (reg === spName || fps.has(reg)) continue;
    if (!r2.code.includes(reg)) continue;
    const adjRe = getAdjOffRe(reg);
    const m2 = adjRe.exec(r2.code);
    if (!m2) continue;
    const off = sumOffsetChain(chain1) + sumOffsetChain(m2[1]);
    r1.code = off === 0 ? `${reg} = ${base};` : off > 0 ? `${reg} = ${base} + ${off};` : `${reg} = ${base} - ${-off};`;
    foldedRemoved.add(r2);
    r2.removed = true;
    i++;
  }

  /* 2.6. fold non-escaping local frame offset aliases (`x2 = sp + 32; *x2 = ...; x2 = ...;`) */
  resolveLocalFrameAliases(recs, fps, delta, isDecl, foldedRemoved, bodyIndent, spName);

  const rollback = () => {
    for (const [r, code] of before) r.code = code;
    for (const r of foldedRemoved) r.removed = false;
    for (const r of recs) { delete r._frameAdjust; delete r._noopSpRestore; }
  };

  /* 3. every use of the frame: direct slot accesses and escaping addresses */
  const accesses = [];
  const escapes = []; // { key, hi, bounded, byteOriented }
  const indirectAccesses = []; // { w, type } from pointers derived from frame addresses
  let hasBytePointerUse = false;
  let hasBitwisePtrOp = false;
  const voidMemSizes = [];
  let hasUnscaledDynamicAccess = false;
  const bases = [[spName, null], ...[...fps].map(([n, fp]) => [n, fp])].map(([base, fp]) => ({
    ...getBaseSpec(base),
    fp,
  }));
  const fpDefs = new Set([...fps.values()].map((f) => f.def));

  try {
    for (let idx = 0; idx < recs.length; idx++) {
      const r = recs[idx];
      if (isDecl(r) || r._frameAdjust || r.removed) continue;
      if (!bases.some((b) => r.code.includes(b.base))) continue;

      let rest = r.code;
      for (const b of bases) {
        if (!r.code.includes(b.base)) continue;
        b.deref.lastIndex = 0;
        let m;
        while ((m = b.deref.exec(r.code)) !== null) {
          const [, amp, type, c1, c2a, c2b, c3] = m;
          const w = TYPE_WIDTH.get(type);
          if (!w || amp) bail();
          const c = sumOffsetChain(c1) + sumOffsetChain(c2a) + sumOffsetChain(c2b) + sumOffsetChain(c3);
          const key = b.fp ? b.fp.key + c : c - delta.get(r);
          const after = r.code.slice(m.index + m[0].length);
          const isStore = /^\s*=(?!=)/.test(after);
          if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(r.code.slice(0, m.index))) bail();
          accesses.push({ r, at: m.index, len: m[0].length, text: m[0], type, w, key, isStore });
        }
        b.deref.lastIndex = 0;
        rest = rest.replace(b.deref, ' ');
      }

      // what is left is an address of the frame
      for (const b of bases) {
        if (!rest.includes(b.base)) continue;
        b.addr.lastIndex = 0;
        let m;
        while ((m = b.addr.exec(rest)) !== null) {
          if (b.fp && r === b.fp.def) continue;
          if (b.fp && b.restore.test(r.code)) continue;
          if (b.fp && inlineSpStrips.has(r) && /^\s*=(?!=)/.test(rest.slice(m.index + m[0].length))) continue;
          if (b.fp && b.entrySave.test(r.code)) continue;
          if (!b.fp && fpDefs.has(r)) continue;
          const c = sumOffsetChain(m[1]);
          const key = b.fp ? b.fp.key + c : c - delta.get(r);
          let negShiftK = 0;

          // Check for bitwise alignment arithmetic on this frame base (e.g. `sp | 4`)
          if (/[|&]/.test(r.code) && bitwisePtrRe(b.base).test(r.code)) {
            hasBitwisePtrOp = true;
          }
          // Check for direct byte-oriented cast applied to this frame base
          const lineHasByteCast = hasByteCastOn(r.code, b.base);
          if (lineHasByteCast) {
            hasBytePointerUse = true;
          }

          // Check if `r` is a direct bounded call passing `base ± C`
          const directCall = matchBoundedCall(r, idx, recs, bodyIndent, (arg) => {
            if (!arg.includes(b.base) || !b.word.test(arg)) return 'none';
            const em = b.exactBaseArgRe.exec(stripCastsAndParens(arg));
            if (!em) return 'partial';
            return sumOffsetChain(em[1]) === c ? 'exact' : 'none';
          });
          if (directCall) {
            if (directCall.voidMem) {
              voidMemSizes.push(directCall.size);
            } else if (directCall.byteOriented) {
              hasBytePointerUse = true;
            }
            escapes.push({
              key,
              hi: key + directCall.size,
              bounded: true,
              byteOriented: directCall.byteOriented && !directCall.voidMem,
              voidMemSize: directCall.voidMem ? directCall.size : 0,
            });
            continue;
          }

          // Check if `r` is a direct call to a byte-oriented function passing `base` directly
          const directByteKind = classifyDirectByteCallArg(r.code, b.base);
          if (directByteKind) {
            if (directByteKind.kind === 'voidMem') {
              const vsz = resolveConstSize(directByteKind.sizeExpr, recs, idx, r.indent);
              if (vsz != null) voidMemSizes.push(vsz);
              else hasBytePointerUse = true;
            } else {
              hasBytePointerUse = true;
            }
          }

          // Check if `r` is a direct dynamic dereference on `base` (e.g. `*(uint32_t *)((uintptr_t)(sp) + a2)`)
          const dynM = r.code.includes('*(') ? b.dynDerefRe.exec(r.code) : null;
          if (dynM) {
            const dw = TYPE_WIDTH.get(dynM[1]);
            if (dw) {
              indirectAccesses.push({ w: dw, type: dynM[1] });
              const scaledRe = SCALED_IDX_RE.get(dw);
              const scaled = scaledRe ? scaledRe.test(dynM[2].trim()) : false;
              if (!scaled) hasUnscaledDynamicAccess = true;
            } else {
              hasBytePointerUse = true;
            }
          }

          const target = b.targetAssign.exec(r.code);
          if (target) {
            const targetReg = target[1];
            // Dead pure address assignment (e.g. dead SSA phi `phi_304 = sp - 64;`): drop without escaping
            const targetEqIdx = r.code.indexOf('=');
            const rhsClean = targetEqIdx >= 0 && r.code.endsWith(';') ? stripCastsAndParens(r.code.slice(targetEqIdx + 1, -1)) : '';
            if (rhsClean && b.exactBaseArgRe.test(rhsClean) && isRegDeadAfterInBlock(recs, idx + 1, targetReg, r.indent, bodyIndent, idx)) {
              r.removed = true;
              foldedRemoved.add(r);
              continue;
            }
            // Fast path: check if `targetReg` (and any simple register copies of it)
            // is used solely as bounded call argument(s) in the same basic block.
            let boundedRegCall = null;
            let maxSz = 0;
            let anyStrictByte = false;
            const localVoidMemSizes = [];
            let allBounded = true;
            let lastUseIdx = -1;
            const bHolding = new Set([targetReg]);
            for (let j = idx + 1; j < recs.length; j++) {
              const x = recs[j];
              if (x.removed) continue;
              if (x.indent !== r.indent || x._frameAdjust || CTRL_OR_LABEL_RE.test(x.code)) break;
              let hitAny = false;
              for (const v of bHolding) {
                if (x.code.includes(v) && identRe(v).test(x.code)) { hitAny = true; break; }
              }
              if (!hitAny) continue;
              const xAssign = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)(.*);$/.exec(x.code);
              if (!xAssign) {
                let mutHeld = false;
                for (const hv of bHolding) {
                  if (mutRe(hv).test(x.code)) { mutHeld = true; break; }
                }
                if (mutHeld) { allBounded = false; break; }
              }
              if (xAssign) {
                const dst = xAssign[1];
                const rhs = xAssign[2].trim();
                const copyM = /^(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)$/.exec(rhs);
                if (copyM && bHolding.has(copyM[1]) && dst !== spName && !fps.has(dst)) {
                  bHolding.add(dst);
                  continue;
                }
                if (bHolding.has(dst)) {
                  let rhsUsesHeld = false;
                  for (const v of bHolding) {
                    if (rhs.includes(v) && identRe(v).test(rhs)) { rhsUsesHeld = true; break; }
                  }
                  if (!rhsUsesHeld) {
                    bHolding.delete(dst);
                    if (bHolding.size === 0) break;
                    continue;
                  }
                }
              }
              const matched = matchBoundedCall(x, j, recs, bodyIndent, (arg) => {
                let any = false;
                for (const v of bHolding) {
                  if (arg.includes(v) && identRe(v).test(arg)) {
                    any = true;
                    if (stripCastsAndParens(arg) === v) return 'exact';
                  }
                }
                return any ? 'partial' : 'none';
              });
              if (matched) {
                maxSz = Math.max(maxSz, matched.size);
                if (matched.voidMem) localVoidMemSizes.push(matched.size);
                else if (matched.byteOriented) anyStrictByte = true;
                lastUseIdx = j;
                if (xAssign && bHolding.has(xAssign[1])) {
                  bHolding.delete(xAssign[1]);
                  if (bHolding.size === 0) break;
                }
                continue;
              }
              // Also allow constant-offset direct dereferences through any held alias register
              if (x.code.includes('*(')) {
                let derefOnly = true;
                let derefMax = 0;
                let stripped = x.code;
                for (const v of bHolding) {
                  if (!stripped.includes(v) || !identRe(v).test(stripped)) continue;
                  const vDre = derefRe(v);
                  vDre.lastIndex = 0;
                  stripped = stripped.replace(vDre, (full, amp, type, c1, c2a, c2b, c3) => {
                    const dw = TYPE_WIDTH.get(type);
                    const subOff = sumOffsetChain(c1) + sumOffsetChain(c2a) + sumOffsetChain(c2b) + sumOffsetChain(c3);
                    if (amp || !dw || subOff < 0) { derefOnly = false; return full; }
                    derefMax = Math.max(derefMax, subOff + dw);
                    return ' ';
                  });
                  if (!derefOnly) break;
                  if (xAssign && xAssign[1] === v) {
                    const rhsPart = stripped.slice(stripped.indexOf('=') + 1);
                    if (identRe(v).test(rhsPart)) { derefOnly = false; break; }
                  } else if (identRe(v).test(stripped)) {
                    derefOnly = false;
                    break;
                  }
                }
                if (derefOnly && derefMax > 0) {
                  maxSz = Math.max(maxSz, derefMax);
                  lastUseIdx = j;
                  if (xAssign && bHolding.has(xAssign[1])) {
                    bHolding.delete(xAssign[1]);
                    if (bHolding.size === 0) break;
                  }
                  continue;
                }
              }
              allBounded = false;
              break;
            }
            if (allBounded && lastUseIdx >= 0) {
              let allDead = true;
              for (const v of bHolding) {
                if (!isRegDeadAfterInBlock(recs, lastUseIdx + 1, v, r.indent, bodyIndent, idx)) {
                  allDead = false;
                  break;
                }
              }
              if (allDead) {
                boundedRegCall = { size: maxSz, byteOriented: anyStrictByte, voidMemSizes: localVoidMemSizes };
              }
            }
            if (boundedRegCall) {
              if (boundedRegCall.byteOriented) hasBytePointerUse = true;
              for (const vsz of boundedRegCall.voidMemSizes) voidMemSizes.push(vsz);
              escapes.push({ key, hi: key + boundedRegCall.size, bounded: true, byteOriented: boundedRegCall.byteOriented });
              continue;
            }

            // Full 2-pass tracking for downward arithmetic check + indirect access width inspection
            const holding = new Set();
            const derived = new Set();
            for (let pass = 0; pass < 2; pass++) {
              for (let k = pass ? 0 : idx; k < recs.length; k++) {
                const x = recs[k];
                if (x.removed) continue;
                if (x === r) { holding.add(targetReg); continue; }
                if (!holding.size && !derived.size) continue;
                const xAssign = x.code.includes('=') ? ASSIGN_STMT_RE.exec(x.code) : null;
                const xRhs = xAssign ? xAssign[2] : x.code;
                let hitHolding = false;
                const hasDeref = x.code.includes('*(');
                for (const v of holding) {
                  const usedCode = xAssign && xAssign[1] === v ? xRhs : x.code;
                  if (!usedCode.includes(v) || !countName(usedCode, v)) continue;
                  hitHolding = true;
                  if (belowRe(v).test(usedCode)) {
                    if (v === spName || (xAssign && !isPureDerefExpr(xRhs))) bail();
                    const mk = checkInframeConstNegOffsets(usedCode, v, key, mainD);
                    if (mk == null) bail();
                    if (mk > negShiftK) negShiftK = mk;
                  }
                  if (pass === 0) {
                    if (/[|&]/.test(usedCode) && bitwisePtrRe(v).test(usedCode)) {
                      hasBitwisePtrOp = true;
                    }
                    if (hasByteCastOn(usedCode, v)) {
                      hasBytePointerUse = true;
                    }
                    const xByteKind = classifyDirectByteCallArg(x.code, v);
                    if (xByteKind) {
                      if (xByteKind.kind === 'voidMem') {
                        const vsz = resolveConstSize(xByteKind.sizeExpr, recs, k, x.indent);
                        if (vsz != null) voidMemSizes.push(vsz);
                        else hasBytePointerUse = true;
                      } else {
                        hasBytePointerUse = true;
                      }
                    }
                    if (hasDeref) {
                      DEREF_CAST_GLOBAL_RE.lastIndex = 0;
                      let dm;
                      while ((dm = DEREF_CAST_GLOBAL_RE.exec(x.code)) !== null) {
                        const dw = TYPE_WIDTH.get(dm[1]);
                        if (dw && dm[2].includes(v) && countName(dm[2], v)) {
                          indirectAccesses.push({ w: dw, type: dm[1] });
                        }
                      }
                    }
                  }
                }
                if (pass === 0 && derived.size && hasDeref) {
                  for (const dv of derived) {
                    if (!x.code.includes(dv) || !countName(x.code, dv)) continue;
                    DEREF_CAST_GLOBAL_RE.lastIndex = 0;
                    let dm;
                    while ((dm = DEREF_CAST_GLOBAL_RE.exec(x.code)) !== null) {
                      const dw = TYPE_WIDTH.get(dm[1]);
                      if (dw && dm[2].includes(dv) && countName(dm[2], dv)) {
                        indirectAccesses.push({ w: dw, type: dm[1] });
                      }
                    }
                  }
                }
                if (!xAssign) {
                  for (const hv of [...holding]) {
                    if (x.code.includes(hv) && mutRe(hv).test(x.code)) {
                      holding.delete(hv);
                      if (pass === 0) derived.add(hv);
                    }
                  }
                  continue;
                }
                const rhs = xAssign[2].trim();
                const cm = SIMPLE_COPY_RE.exec(rhs);
                if (cm && holding.has(cm[1])) {
                  holding.add(xAssign[1]);
                  derived.delete(xAssign[1]);
                } else {
                  holding.delete(xAssign[1]);
                  if (pass === 0 && hitHolding) {
                    const addM = ADD_EXPR_RE.exec(rhs);
                    if (addM && (holding.has(addM[1]) || holding.has(addM[2].trim()))) {
                      derived.add(xAssign[1]);
                    } else {
                      derived.delete(xAssign[1]);
                    }
                  } else {
                    derived.delete(xAssign[1]);
                  }
                }
              }
            }
          }
          if (negShiftK > 0) hasBytePointerUse = true;
          escapes.push({ key: key - negShiftK, hi: Infinity, bounded: false, byteOriented: hasBytePointerUse });
        }
      }
    }
  } catch (e) {
    rollback();
    throw e;
  }

  if (!accesses.length && !escapes.length) {
    return body.filter((r, i) => i !== frameAt && i !== spAt && !r._frameAdjust && !r.removed).map((r) => { delete r._frameAdjust; delete r._noopSpRestore; return r; });
  }
  if (!accesses.length) {
    rollback();
    return null;
  }

  // Lane 4: mainD === 0 negative-offset (sp - K) frame support.
  // Keep delta[i] === 0 and real mainD === 0 for all key math, fpCfaOff, and DWARF sp_post;
  // use separate virtualD = align16(maxNeg) strictly for non-negative naming, frameSlot,
  // DWARF lower-bound filtering, and alignment bounds.
  let virtualD = mainD;
  if (mainD === 0) {
    const MAX_NEG_FRAME_BYTES = 4096;
    let maxNeg = 0;
    for (const acc of accesses) {
      if (acc.key < -MAX_NEG_FRAME_BYTES || acc.key >= 0 || acc.key + acc.w > 0) {
        rollback();
        return null;
      }
      if (-acc.key > maxNeg) maxNeg = -acc.key;
    }
    for (const esc of escapes) {
      if (esc.key < -MAX_NEG_FRAME_BYTES || esc.key >= 0) {
        rollback();
        return null;
      }
      if (esc.bounded && esc.hi > 0) {
        rollback();
        return null;
      }
      if (-esc.key > maxNeg) maxNeg = -esc.key;
    }
    if (maxNeg <= 0 || maxNeg > MAX_NEG_FRAME_BYTES) {
      rollback();
      return null;
    }
    virtualD = (maxNeg + 15) & ~15;
  }

  // an escaped address can come back through memory or a call: if any non-frame
  // pointer is dereferenced below its base, it could reach below `minEscape`,
  // so keep every non-spill slot inside the contiguous `stack_buf` region.
  let hasNegPtrDeref = false;
  if (escapes.length) {
    const fpNames = new Set(fps.keys());
    for (let ri = 0; ri < recs.length; ri++) {
      const r = recs[ri];
      if (r.removed || !r.code.includes('(uintptr_t)')) continue;
      NEG_CONST_DEREF_RE.lastIndex = 0;
      let nm;
      while ((nm = NEG_CONST_DEREF_RE.exec(r.code)) !== null) {
        if (nm[1] === spName || fpNames.has(nm[1])) continue;
        const negOff = nm[2] ? num(nm[2]) : -1;
        if (negOff > 0 && isSafePostIncNegDeref(recs, ri, nm[1], negOff)) continue;
        hasNegPtrDeref = true;
        break;
      }
      if (hasNegPtrDeref) break;
    }
  }

  /* 4. which slots become variables */
  const slots = new Map();
  for (const a of accesses) {
    const s = slots.get(a.key) ?? { key: a.key, w: a.w, types: new Set(), list: [], ok: true };
    if (s.w !== a.w) s.ok = false;
    s.types.add(a.type);
    s.list.push(a);
    slots.set(a.key, s);
  }
  const all = [...slots.values()].sort((a, b) => a.key - b.key);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length && all[j].key < all[i].key + all[i].w; j++) { all[i].ok = false; all[j].ok = false; }
    const ts = [...all[i].types];
    if (ts.length > 1 && ts.some((t) => FLOATS.has(t))) all[i].ok = false;
  }

  // REG-IDA-GROUPED-SP: overlapping uint32 at +0 and uint16 at +2
  // must keep the original storage. Reuse the slot overlap check above.
  // #10216 (ida-frame.test.mjs): display copy propagation can replace
  // a uint8_t store/reload with return a1 (256 instead of 0). Only the
  // re-executable pipeline retains the typed local for narrow stores.
  if (groupedSp) {
    const unsafe = all.some(s => {
      if (!s.ok || s.types.size !== 1) return true;
      return opts?.reexecutable !== true && !s.types.has('uint64') && !s.types.has('uint64_t');
    });
    if (escapes.length || unsafe) {
      rollback();
      return null;
    }
  }

  const unboundedEscapes = hasNegPtrDeref ? escapes : escapes.filter((e) => !e.bounded);
  const boundedEscapes = hasNegPtrDeref ? [] : escapes.filter((e) => e.bounded);
  const unboundedMin = hasNegPtrDeref
    ? -Infinity
    : unboundedEscapes.length
      ? Math.min(...unboundedEscapes.map((e) => e.key))
      : Infinity;

  const isSlotEscaped = (s) => {
    if (s.key + s.w > unboundedMin) return true;
    for (const e of boundedEscapes) {
      if (s.key < e.hi && e.key < s.key + s.w) return true;
    }
    return false;
  };

  // Precompute first assignment index for callee-saved registers in a single pass
  const firstWriteOf = new Map();
  for (let i = 0; i < recs.length; i++) {
    const x = recs[i];
    if (isDecl(x) || x.removed) continue;
    const wm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(x.code);
    if (wm && isCalleeSaved(wm[1]) && !firstWriteOf.has(wm[1])) {
      firstWriteOf.set(wm[1], i);
    }
  }

  const isSpill = (s) => {
    const stores = s.list.filter((a) => a.isStore);
    if (stores.length !== 1) return false;
    const sm = /=\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(stores[0].r.code);
    if (!sm || !isCalleeSaved(sm[1])) return false;
    if (!hasUnstructured && stores[0].r.indent !== bodyIndent) return false;
    const reg = sm[1];
    const storeAt = recIndex.get(stores[0].r);
    const firstW = firstWriteOf.get(reg);
    if (firstW !== undefined && firstW < storeAt) return false;
    const loadRe = new RegExp(String.raw`^${reg}\s*=\s*\*`);
    return s.list.every((a) => a.isStore || loadRe.test(a.r.code));
  };

  const chosen = all.filter((s) => s.ok && (!isSlotEscaped(s) || isSpill(s)));
  const chosenKeys = new Set(chosen.map((s) => s.key));
  let rest = accesses.filter((a) => !chosenKeys.has(a.key));

  // Normalize optional DWARF stackVars into validated non-overlapping CFA-relative intervals
  const rawDwarfVars = opts?.dwarfStackVars ?? opts?.functionDwarfTypes?.stackVars ?? null;
  const fpCfaOff = fps.size === 1 ? [...fps.values()][0].key : null;
  const dwarfVars = [];
  if (Array.isArray(rawDwarfVars) && rawDwarfVars.length > 0 && virtualD > 0) {
    const rawNorm = [];
    for (const dv of rawDwarfVars) {
      if (!dv || typeof dv !== 'object') continue;
      const off = Number(dv.offset);
      const bsz = Number(dv.byteSize);
      if (!Number.isFinite(off) || !Number.isFinite(bsz) || bsz <= 0 || bsz > 65536) continue;
      let lo;
      if (dv.base === 'sp_post' || dv.baseKind === 1) {
        lo = off - mainD;
      } else if (dv.base === 'fp' || dv.baseKind === 2) {
        if (fpCfaOff === null) continue;
        lo = fpCfaOff + off;
      } else {
        lo = off;
      }
      const hi = lo + bsz;
      if (lo < -virtualD || hi > 0 || hi <= lo) continue;
      const cleanName = typeof dv.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(dv.name) ? dv.name : null;
      rawNorm.push({
        lo,
        hi,
        byteSize: bsz,
        elemSize: Number.isFinite(Number(dv.elemSize)) && Number(dv.elemSize) > 0 ? Number(dv.elemSize) : bsz,
        name: cleanName,
        cType: typeof dv.cType === 'string' && dv.cType ? dv.cType : (typeof dv.type === 'string' ? dv.type : ''),
        kind: dv.kind || (dv.isArray ? 'array' : dv.isStruct ? 'struct' : dv.isPtr ? 'pointer' : 'scalar'),
        isSigned: Boolean(dv.isSigned),
      });
    }
    // Drop overlapping sibling lexical-block DWARF slots back to heuristic splitting
    for (let i = 0; i < rawNorm.length; i++) {
      let overlaps = false;
      for (let j = 0; j < rawNorm.length; j++) {
        if (i !== j && rawNorm[i].lo < rawNorm[j].hi && rawNorm[j].lo < rawNorm[i].hi) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) dwarfVars.push(rawNorm[i]);
    }
  }
  const dwarfByLo = new Map(dwarfVars.map((dv) => [dv.lo, dv]));

  // Helper: pick canonical scalar C99 type for width `w` and observed types (+ optional DWARF hint)
  const pickScalarType = (w, ts, dvHint = null) => {
    if (ts.some((t) => FLOATS.has(t))) {
      return ts.length === 1 ? ts[0] : null;
    }
    if (w === 1) return (dvHint?.isSigned || (ts.length > 0 && ts.every((t) => t === 'int8_t'))) ? 'int8_t' : 'uint8_t';
    if (w === 2) return (dvHint?.isSigned || (ts.length > 0 && ts.every((t) => t === 'int16_t'))) ? 'int16_t' : 'uint16_t';
    if (w === 4) return (dvHint?.isSigned || (ts.length > 0 && ts.every((t) => t === 'int32_t' || t === 'int32'))) ? 'int32_t' : 'uint32_t';
    if (w === 8) return (dvHint?.isSigned || (ts.length > 0 && ts.every((t) => t === 'int64_t' || t === 'int64'))) ? 'int64_t' : 'uint64';
    if (w === 16) return 'uint128';
    return null;
  };

  // Split disjoint bounded escape intervals into per-range typed `BYREF` locals:
  //   - scalar `BYREF` (`int v = 0; // [sp+...] BYREF`)
  //   - uniform typed array `BYREF` (`uint32_t arr[N] = {0}; // [sp+...] BYREF`)
  //   - ABI-aligned anonymous struct `BYREF` (`struct { ... } s = {0}; // [sp+...] BYREF`)
  //   - localized overlapping byte/word array `BYREF` (isolating conflicting-width clusters)
  const subRegions = []; // { kind: 'scalar'|'array'|'struct', lo, hi, size, elemType, w, count, fields, accesses, dwarfName, name, at }
  let mainEscapes = escapes;
  if (!hasNegPtrDeref && escapes.length > 0) {
    const intervals = [];
    // (a) Merge overlapping bounded escapes into disjoint intervals
    if (boundedEscapes.length > 0) {
      const sortedB = [...boundedEscapes].sort((a, b) => a.key - b.key || a.hi - b.hi);
      for (const e of sortedB) {
        const last = intervals[intervals.length - 1];
        if (last && e.key < last.hi) {
          last.hi = Math.max(last.hi, e.hi);
          last.byteOriented = last.byteOriented || e.byteOriented;
          last.escs.push(e);
        } else {
          intervals.push({ lo: e.key, hi: e.hi, byteOriented: e.byteOriented, fromUnbounded: false, escs: [e] });
        }
      }
    }
    // (b) Isolate disjoint unbounded escapes when there are no dynamic/indirect accesses
    if (!hasUnscaledDynamicAccess && indirectAccesses.length === 0 && unboundedEscapes.length >= 2) {
      const ukeys = [...new Set(unboundedEscapes.map((e) => e.key).filter((k) => k < 0))].sort((a, b) => a - b);
      for (let ui = 0; ui + 1 < ukeys.length; ui++) {
        const lo = ukeys[ui];
        const hi = ukeys[ui + 1];
        if (lo >= 0 || hi > 0 || hi <= lo) continue;
        let straddles = false;
        for (const acc of rest) {
          const aHi = acc.key + acc.w;
          if ((acc.key < lo && aHi > lo) || (acc.key < hi && aHi > hi)) { straddles = true; break; }
        }
        if (!straddles) {
          for (const be of boundedEscapes) {
            if (be.key < hi && be.hi > lo) { straddles = true; break; }
          }
        }
        if (straddles) continue;
        const matchedEscs = unboundedEscapes.filter((e) => e.key === lo);
        if (matchedEscs.length > 0) {
          intervals.push({
            lo,
            hi,
            byteOriented: matchedEscs.some((e) => e.byteOriented),
            fromUnbounded: true,
            escs: matchedEscs,
          });
        }
      }
    }

    const splitEscSet = new Set();
    const splitAccSet = new Set();
    for (const iv of intervals) {
      if (!iv.fromUnbounded && iv.hi > unboundedMin) continue;
      if (iv.lo >= 0 || iv.hi > 0 || iv.hi <= iv.lo) continue;
      const touching = rest.filter((a) => !splitAccSet.has(a) && a.key < iv.hi && iv.lo < a.key + a.w);
      if (!touching.length) {
        const sz0 = iv.hi - iv.lo;
        const allAtLo0 = !iv.byteOriented && !iv.fromUnbounded && (sz0 === 4 || sz0 === 8) &&
          iv.escs.every((e) => e.key === iv.lo);
        if (allAtLo0) {
          const dvHint0 = dwarfByLo.get(iv.lo);
          const dv0 = dvHint0 && dvHint0.hi === iv.hi ? dvHint0 : null;
          if (!dv0 || (dv0.kind !== 'array' && dv0.kind !== 'struct')) {
            const sign0 = Boolean(dv0?.signed);
            subRegions.push({
              kind: 'scalar',
              lo: iv.lo,
              hi: iv.hi,
              size: sz0,
              elemType: sz0 === 4 ? (sign0 ? 'int32_t' : 'uint32_t') : (sign0 ? 'int64_t' : 'uint64'),
              w: sz0,
              count: 1,
              accesses: [],
              dwarfName: dv0?.name || null,
            });
            for (const e of iv.escs) splitEscSet.add(e);
          }
        }
        continue;
      }
      if (!touching.every((a) => a.key >= iv.lo && a.key + a.w <= iv.hi)) continue;
      const size = iv.hi - iv.lo;
      const dvHint = dwarfByLo.get(iv.lo);
      const dvMatch = dvHint && dvHint.hi === iv.hi ? dvHint : null;
      const hasOtherEscsOrRest = (escapes.length > iv.escs.length) || (rest.length > touching.length);

      const ws = new Set(touching.map((a) => a.w));
      const singleW = ws.size === 1;
      const w0 = touching[0].w;
      let accepted = false;

      if (!iv.byteOriented && singleW && (w0 === 1 || w0 === 2 || w0 === 4 || w0 === 8 || w0 === 16)) {
        const ts = [...new Set(touching.map((a) => a.type))];
        const elemType = pickScalarType(w0, ts, dvMatch);
        // Case 1: Scalar BYREF (exact single slot of width w0, all accesses & escapes at iv.lo)
        const allAtLo = size === w0 &&
          touching.every((a) => a.key === iv.lo) &&
          iv.escs.every((e) => e.key === iv.lo);
        if (allAtLo && elemType && (!dvMatch || (dvMatch.kind !== 'array' && dvMatch.kind !== 'struct'))) {
          subRegions.push({
            kind: 'scalar',
            lo: iv.lo,
            hi: iv.hi,
            size,
            elemType,
            w: w0,
            count: 1,
            accesses: touching,
            dwarfName: dvMatch?.name || null,
          });
          accepted = true;
        }
        // Case 2: Typed Array BYREF (uniform width w0, aligned accesses & escapes)
        if (!accepted && elemType && size >= w0 && size % w0 === 0 &&
            touching.every((a) => (a.key - iv.lo) % w0 === 0) &&
            iv.escs.every((e) => (e.key - iv.lo) % w0 === 0) &&
            (w0 >= 2 || hasOtherEscsOrRest)) {
          subRegions.push({
            kind: 'array',
            lo: iv.lo,
            hi: iv.hi,
            size,
            elemType,
            w: w0,
            count: size / w0,
            accesses: touching,
            dwarfName: dvMatch?.name || null,
          });
          accepted = true;
        }
      }

      // Case 3: ABI-aligned Struct BYREF (disjoint non-overlapping mixed-width fields inside iv)
      if (!accepted && !iv.byteOriented && touching.length >= 2) {
        const fieldMap = new Map();
        let fieldsOk = true;
        for (const a of touching) {
          const relOff = a.key - iv.lo;
          if (relOff % Math.min(a.w, 16) !== 0) { fieldsOk = false; break; }
          const prev = fieldMap.get(relOff);
          if (prev) {
            if (prev.w !== a.w) { fieldsOk = false; break; }
            prev.types.add(a.type);
            prev.accesses.push(a);
          } else {
            fieldMap.set(relOff, { relOff, w: a.w, types: new Set([a.type]), accesses: [a] });
          }
        }
        if (fieldsOk && fieldMap.size >= 2 && fieldMap.size <= 16) {
          const fields = [...fieldMap.values()].sort((a, b) => a.relOff - b.relOff);
          for (let fi = 0; fi + 1 < fields.length; fi++) {
            if (fields[fi].relOff + fields[fi].w > fields[fi + 1].relOff) { fieldsOk = false; break; }
          }
          // Every escape in iv must point to offset 0 or an exact field offset
          if (fieldsOk) {
            for (const e of iv.escs) {
              const erel = e.key - iv.lo;
              if (erel !== 0 && !fieldMap.has(erel)) { fieldsOk = false; break; }
            }
          }
          if (fieldsOk) {
            let curOff = 0;
            let padNo = 0;
            const declMembers = [];
            for (const f of fields) {
              const fType = pickScalarType(f.w, [...f.types]);
              if (!fType) { fieldsOk = false; break; }
              if (curOff < f.relOff) {
                declMembers.push(`uint8_t _pad_${padNo++}[${f.relOff - curOff}];`);
                curOff = f.relOff;
              }
              f.cType = fType;
              f.fname = `f${f.relOff}`;
              declMembers.push(`${fType === 'uint64_t' ? 'uint64' : fType} ${f.fname};`);
              curOff = f.relOff + f.w;
            }
            if (fieldsOk && curOff < size) {
              declMembers.push(`uint8_t _pad_end[${size - curOff}];`);
            }
            if (fieldsOk) {
              subRegions.push({
                kind: 'struct',
                lo: iv.lo,
                hi: iv.hi,
                size,
                w: 1,
                count: 1,
                fields,
                fieldByRel: new Map(fields.map((f) => [f.relOff, f])),
                declMembers,
                accesses: touching,
                dwarfName: dvMatch?.name || null,
              });
              accepted = true;
            }
          }
        }
      }

      // Case 4: Localized raw byte array ONLY for genuinely conflicting/byte-oriented bounded cluster
      if (!accepted && !iv.fromUnbounded && hasOtherEscsOrRest && size > 0 && size <= 4096) {
        subRegions.push({
          kind: 'raw',
          lo: iv.lo,
          hi: iv.hi,
          size,
          elemType: 'uint8_t',
          w: 1,
          count: size,
          accesses: touching,
          dwarfName: dvMatch?.name || null,
        });
        accepted = true;
      }

      if (accepted) {
        for (const e of iv.escs) splitEscSet.add(e);
        for (const a of touching) splitAccSet.add(a);
      }
    }
    if (subRegions.length) {
      rest = rest.filter((a) => !splitAccSet.has(a));
      mainEscapes = escapes.filter((e) => !splitEscSet.has(e));
    }
  }

  let region = null;
  if (rest.length || mainEscapes.length) {
    const hasUnbounded = hasNegPtrDeref || unboundedEscapes.length > 0;
    const lo = Math.min(...rest.map((a) => a.key), ...mainEscapes.map((e) => e.key));
    const hi = Math.max(
      ...rest.map((a) => a.key + a.w),
      ...mainEscapes.map((e) => (e.bounded ? e.hi : e.key)),
    );
    if (lo < 0 && hi <= 0) {
      const alignedLo = hasBitwisePtrOp ? Math.floor(lo / 16) * 16 : lo;
      const size = hasUnbounded ? -alignedLo : hi - alignedLo;
      if (size > 0) region = { lo: alignedLo, size, hasUnbounded };
    }
  }
  if (!chosen.length && !region && !subRegions.length) { rollback(); return null; }

  /* 4.5. check whether `stack_buf` can be promoted to a typed array (`uint32_t stack_buf[N]`, etc.).
   * Supports:
   *  (a) Single-width aligned frames (w in {2, 4, 8, 16}) with no byte-pointer use.
   *  (b) Multi-width aligned frames whose accesses and escapes all align to w in {4, 8}
   *      (promoting to the aligned element width that eliminates the most pointer casts;
   *      unaligned overlaps like sp+16 u32 / sp+18 u16 fail `canAlignTo`).
   */
  let typed = null;
  if (region && !hasBitwisePtrOp && !hasBytePointerUse && !hasUnscaledDynamicAccess && (rest.length > 0 || indirectAccesses.length > 0)) {
    const allWidths = new Set(rest.map((a) => a.w));
    const allTypes = new Set(rest.map((a) => a.type));
    for (const ia of indirectAccesses) {
      allWidths.add(ia.w);
      allTypes.add(ia.type);
    }
    const pickElemType = (w, typesArr, matchingList = null) => {
      const hasFloat = typesArr.some((t) => FLOATS.has(t));
      if (hasFloat && typesArr.length > 1) {
        // Never bit-pun a single-element slot; for multi-element arrays with disjoint
        // float/int slots, pick whichever category has more accesses at width `w`.
        if (region.size <= w || !matchingList) return null;
        const byKey = new Map();
        let floatCnt = 0;
        let intCnt = 0;
        for (const a of matchingList) {
          const isF = FLOATS.has(a.type);
          const prev = byKey.get(a.key);
          if (prev !== undefined && prev !== isF) return null;
          byKey.set(a.key, isF);
          if (isF) floatCnt++;
          else intCnt++;
        }
        if (floatCnt > intCnt) {
          return matchingList.find((a) => FLOATS.has(a.type)).type;
        }
        const intTypes = typesArr.filter((t) => !FLOATS.has(t));
        if (w === 4) return intTypes.every((t) => t === 'int32_t' || t === 'int32') ? 'int32_t' : 'uint32_t';
        if (w === 8) return intTypes.every((t) => t === 'int64_t' || t === 'int64') ? 'int64_t' : 'uint64';
        return null;
      }
      if (hasFloat) return typesArr[0];
      if (w === 2) return typesArr.every((t) => t === 'int16_t') ? 'int16_t' : 'uint16_t';
      if (w === 4) return typesArr.every((t) => t === 'int32_t' || t === 'int32') ? 'int32_t' : 'uint32_t';
      if (w === 8) return typesArr.every((t) => t === 'int64_t' || t === 'int64') ? 'int64_t' : 'uint64';
      if (w === 16) return 'uint128';
      return null;
    };
    const hasVoidMem = voidMemSizes.length > 0;
    const canAlignTo = (w) =>
      w >= 2 &&
      region.size >= w &&
      region.size % w === 0 &&
      voidMemSizes.every((sz) => sz % w === 0) &&
      rest.every((a) => (a.key - region.lo) % w === 0) &&
      mainEscapes.every((e) => (e.key - region.lo) % w === 0 && !e.byteOriented);

    if (allWidths.size === 1) {
      const w = [...allWidths][0];
      if (canAlignTo(w) && (!hasVoidMem || rest.length >= 2)) {
        const elemType = pickElemType(w, [...allTypes], rest.length > 0 ? rest : null);
        if (elemType) typed = { elemType, w, count: region.size / w, lo: region.lo, size: region.size, mixed: false };
      }
    }
    if (!typed) {
      // Unified candidate evaluation across w in {4, 8} (both strictly aligned and
      // padded/non-overlapping-unaligned) so a strict w=4 candidate never shadows a
      // w=8 candidate that eliminates strictly more casts.
      const onlyWide = [...allWidths].every((w) => w >= 4);
      const regionEnd = region.hasUnbounded ? 0 : region.lo + region.size;
      const cands = [];
      for (const w of [4, 8]) {
        if (!voidMemSizes.every((sz) => sz % w === 0)) continue;
        if (!mainEscapes.every((e) => !e.byteOriented)) continue;
        const loPad = ((region.lo % w) + w) % w;
        const loAligned = region.lo - loPad;
        if (loPad > 0 && (virtualD === 0 || loAligned < -virtualD)) continue;
        if (loPad > 0 && chosen.some((s) => s.key < region.lo && s.key + s.w > loAligned)) continue;
        const hiRem = (regionEnd - loAligned) % w;
        const hiPad = hiRem === 0 ? 0 : w - hiRem;
        const hiAligned = regionEnd + hiPad;
        if (hiAligned > 0) continue;
        if (hiPad > 0 && chosen.some((s) => s.key < hiAligned && s.key + s.w > regionEnd)) continue;
        const sizeAligned = hiAligned - loAligned;
        if (sizeAligned < w || sizeAligned % w !== 0) continue;

        const matching = rest.filter((a) => a.w === w && (a.key - loAligned) % w === 0);
        const mismatchedIndirect = indirectAccesses.filter((ia) => ia.w !== w).length;
        const minNeeded = onlyWide ? ((hasVoidMem || mismatchedIndirect > 0) ? 2 : 1) : Math.max(2, Math.ceil(rest.length / 2));
        if (matching.length < minNeeded) continue;

        const unalignedRest = rest.filter((a) => (a.key - loAligned) % w !== 0);
        const unalignedEscapes = mainEscapes.filter((e) => (e.key - loAligned) % w !== 0);
        const isStrict = loPad === 0 && hiPad === 0 && unalignedRest.length === 0 && unalignedEscapes.length === 0;
        // Never type-promote when an unaligned access overlaps any aligned w-byte access
        let overlapsMatching = false;
        if (unalignedRest.length > 0) {
          for (const u of unalignedRest) {
            if (matching.some((a) => u.key < a.key + a.w && a.key < u.key + u.w)) {
              overlapsMatching = true;
              break;
            }
          }
        }
        if (overlapsMatching) continue;

        const typesAtW = [...new Set(matching.map((a) => a.type))];
        const elemType = pickElemType(w, typesAtW, matching);
        if (!elemType) continue;
        const matchScore = matching.filter((a) => FLOATS.has(a.type) === FLOATS.has(elemType)).length;
        const hardUnalignedRest = unalignedRest.filter((a) => (a.key - loAligned) % a.w !== 0).length;
        const penalty = hardUnalignedRest + (unalignedRest.length > 0 ? 1 : 0) + unalignedEscapes.length * 2 + mismatchedIndirect;
        const netScore = matchScore - penalty;
        if (!isStrict && netScore < 2) continue;
        cands.push({
          elemType,
          w,
          count: sizeAligned / w,
          lo: loAligned,
          size: sizeAligned,
          score: netScore,
          strict: isStrict ? 0 : 1,
          padded: loPad > 0 || hiPad > 0 ? 1 : 0,
          mixed: true,
        });
      }
      cands.sort((a, b) => b.score - a.score || a.strict - b.strict || a.padded - b.padded || a.w - b.w);
      if (cands.length) typed = cands[0];
    }
  }

  /* 5. rewrite */
  const used = new Set();
  for (const r of body) {
    const s = String(r.code ?? '');
    WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = WORD_RE.exec(s)) !== null) used.add(wm[0]);
  }
  const nameOf = new Map();
  for (const s of chosen) {
    const dvSlot = dwarfByLo.get(s.key);
    const dvOk = dvSlot && dvSlot.byteSize === s.w && dvSlot.name;
    let n = dvOk ? dvSlot.name : `local_frame_${hex(s.key + virtualD)}`;
    while (used.has(n)) n += '_';
    used.add(n);
    nameOf.set(s.key, n);
    const ts = [...s.types];
    if (dvOk && dvSlot.isSigned && !ts.some((t) => FLOATS.has(t))) {
      s.type = s.w === 4 ? 'int32_t' : s.w === 8 ? 'int64_t' : s.w === 2 ? 'int16_t' : s.w === 1 ? 'int8_t' : ts[0];
    } else {
      s.type = ts[0];
    }
  }
  const byRec = new Map();
  for (const s of chosen) {
    for (const a of s.list) {
      if (!byRec.has(a.r)) byRec.set(a.r, []);
      byRec.get(a.r).push({ ...a, name: nameOf.get(s.key), slotType: s.type });
    }
  }
  for (let si = 0; si < subRegions.length; si++) {
    const sr = subRegions[si];
    let sn = sr.dwarfName && !used.has(sr.dwarfName)
      ? sr.dwarfName
      : sr.kind === 'scalar'
        ? `local_var_${hex(sr.lo + virtualD)}`
        : sr.kind === 'struct'
          ? `local_s_${hex(sr.lo + virtualD)}`
          : `stack_buf_${si + 1}`;
    while (used.has(sn)) sn += '_';
    used.add(sn);
    sr.name = sn;
    if (sr.kind === 'scalar') {
      sr.at = (key) => (key === sr.lo ? `&${sn}` : null);
      for (const a of sr.accesses) {
        if (!byRec.has(a.r)) byRec.set(a.r, []);
        const same = a.isStore || a.type === sr.elemType || (a.type === 'uint64_t' && sr.elemType === 'uint64');
        const text = same ? sn : `((${a.type})${sn})`;
        byRec.get(a.r).push({ ...a, text, raw: true });
      }
    } else if (sr.kind === 'struct') {
      sr.at = (key) => {
        const deltaB = key - sr.lo;
        if (deltaB === 0) return `&${sn}`;
        const f = sr.fieldByRel.get(deltaB);
        return f ? `&${sn}.${f.fname}` : null;
      };
      for (const a of sr.accesses) {
        if (!byRec.has(a.r)) byRec.set(a.r, []);
        const f = sr.fieldByRel.get(a.key - sr.lo);
        const fieldExpr = `${sn}.${f.fname}`;
        const same = a.isStore || a.type === f.cType || (a.type === 'uint64_t' && f.cType === 'uint64');
        const text = same ? fieldExpr : `((${a.type})${fieldExpr})`;
        byRec.get(a.r).push({ ...a, text, raw: true });
      }
    } else if (sr.kind === 'raw') {
      sr.at = (key) => {
        const bo = key - sr.lo;
        return bo === 0 ? sn : `${sn} + ${bo}`;
      };
      for (const a of sr.accesses) {
        if (!byRec.has(a.r)) byRec.set(a.r, []);
        const bo = a.key - sr.lo;
        const text = a.w === 1 ? `${sn}[${bo}]` : `*(${a.type} *)(${bo === 0 ? sn : `${sn} + ${bo}`})`;
        byRec.get(a.r).push({ ...a, text, raw: true });
      }
    } else {
      sr.at = (key) => {
        const byteOff = key - sr.lo;
        if (sr.w > 1 && byteOff % sr.w !== 0) return `(uint8_t *)${sn} + ${byteOff}`;
        const idx = byteOff / sr.w;
        return idx === 0 ? sn : `${sn} + ${idx}`;
      };
      for (const a of sr.accesses) {
        if (!byRec.has(a.r)) byRec.set(a.r, []);
        const byteOff = a.key - sr.lo;
        let text;
        if (byteOff % sr.w === 0 && a.w === sr.w && FLOATS.has(a.type) === FLOATS.has(sr.elemType)) {
          const idx = byteOff / sr.w;
          const elemExpr = `${sn}[${idx}]`;
          const same = a.isStore || a.type === sr.elemType || (a.type === 'uint64_t' && sr.elemType === 'uint64');
          text = same ? elemExpr : `((${a.type})${elemExpr})`;
        } else {
          text = `*(${a.type} *)(${sr.at(a.key)})`;
        }
        byRec.get(a.r).push({ ...a, text, raw: true });
      }
    }
  }
  let bufName = null;
  if (region) {
    if (typed) {
      region.lo = typed.lo;
      region.size = typed.size;
    }
    bufName = 'stack_buf';
    while (used.has(bufName)) bufName += '_';
    used.add(bufName);
    const at = typed
      ? (key) => {
          const byteOff = key - region.lo;
          if (byteOff % typed.w !== 0) {
            return `(uint8_t *)${bufName} + ${byteOff}`;
          }
          const idx = byteOff / typed.w;
          return idx === 0 ? bufName : `${bufName} + ${idx}`;
        }
      : (key) => (key - region.lo ? `${bufName} + ${key - region.lo}` : bufName);
    for (const a of rest) {
      if (!byRec.has(a.r)) byRec.set(a.r, []);
      let text;
      const byteOff = a.key - region.lo;
      if (typed && byteOff % typed.w === 0 && a.w === typed.w && FLOATS.has(a.type) === FLOATS.has(typed.elemType)) {
        const idx = byteOff / typed.w;
        const elemExpr = `${bufName}[${idx}]`;
        const same = a.isStore || a.type === typed.elemType || (a.type === 'uint64_t' && typed.elemType === 'uint64');
        text = same ? elemExpr : `((${a.type})${elemExpr})`;
      } else if (typed && byteOff % typed.w !== 0 && byteOff % a.w === 0) {
        const subIdx = byteOff / a.w;
        text = `((${a.type} *)${bufName})[${subIdx}]`;
      } else {
        text = `*(${a.type} *)(${at(a.key)})`;
      }
      byRec.get(a.r).push({ ...a, text, raw: true });
    }
    region.at = at;
  }
  for (const [r, list] of byRec) {
    list.sort((a, b) => b.at - a.at);
    let code = r.code;
    for (const a of list) {
      const repl = a.raw ? a.text : a.isStore || a.type === a.slotType ? a.name : `((${a.type})${a.name})`;
      code = code.slice(0, a.at) + repl + code.slice(a.at + a.len);
    }
    r.code = code;
  }
  const decls = chosen.map((s) => {
    const ref = body[spAt];
    return { ...ref, code: `${s.type === 'uint64_t' ? 'uint64' : s.type} ${nameOf.get(s.key)} = 0;`, lits: [], cmt: '', kind: 'decl', indent: bodyIndent, blank: false, frameSlot: s.key + virtualD };
  });

  // addresses inside the array(s)
  if (region || subRegions.length) {
    let ok = true;
    const regionEnd = region ? (region.hasUnbounded ? 0 : region.lo + region.size) : -Infinity;
    for (const r of recs) {
      if (isDecl(r) || r._frameAdjust || r.removed || !ok) continue;
      if (fpDefs.has(r)) continue;
      if (!bases.some((b) => r.code.includes(b.base))) continue;
      for (const b of bases) {
        if (!r.code.includes(b.base)) continue;
        if (b.fp && (b.restore.test(r.code) || b.entrySave.test(r.code))) continue;
        b.addrReplace.lastIndex = 0;
        const isReexec = Boolean(opts?.reexecutable);
        r.code = r.code.replace(b.addrReplace, (allMatch, chain, ...tail) => {
          const amStart = tail[tail.length - 2];
          const fullStr = tail[tail.length - 1];
          const amEnd = amStart + allMatch.length;
          if (b.fp && inlineSpStrips.has(r) && /^\s*=(?!=)/.test(fullStr.slice(amEnd))) return allMatch;
          const c = sumOffsetChain(chain);
          const key = b.fp ? b.fp.key + c : c - delta.get(r);
          for (const sr of subRegions) {
            if (key >= sr.lo && key < sr.hi) {
              if (sr.kind === 'array' && (key - sr.lo) % sr.w !== 0) { ok = false; return allMatch; }
              const sExpr = sr.at(key);
              if (!sExpr) { ok = false; return allMatch; }
              return canOmitUintptrOnCallArg(fullStr, amStart, amEnd, isReexec) ? sExpr : `(uintptr_t)(${sExpr})`;
            }
          }
          if (!region || key < region.lo || key > regionEnd) { ok = false; return allMatch; }
          const addrExpr = region.at(key);
          if (!addrExpr) { ok = false; return allMatch; }
          return `(uintptr_t)(${addrExpr})`;
        });
      }
    }
    if (!ok) {
      rollback();
      return null;
    }
    if (region && typed) {
      rewriteTypedDynamicAccesses(recs, bufName, typed, bodyIndent);
    }
    const ref = body[spAt];
    if (region) {
      const alignPrefix = hasBitwisePtrOp ? '_Alignas(16) ' : '';
      const declCode = typed
        ? `${alignPrefix}${typed.elemType} ${bufName}[${typed.count}] = {0};`
        : `${alignPrefix}uint8_t ${bufName}[${region.size}] = {0};`;
      decls.unshift({ ...ref, code: declCode, lits: [], cmt: `// [sp+0x${hex(region.lo + virtualD)}]`, kind: 'decl', indent: bodyIndent, blank: false });
    }
    for (let si = subRegions.length - 1; si >= 0; si--) {
      const sr = subRegions[si];
      let srDecl;
      if (sr.kind === 'scalar') {
        srDecl = `${sr.elemType === 'uint64_t' ? 'uint64' : sr.elemType} ${sr.name} = 0;`;
      } else if (sr.kind === 'struct') {
        srDecl = `struct { ${sr.declMembers.join(' ')} } ${sr.name} = {0};`;
      } else if (sr.kind === 'raw') {
        srDecl = `_Alignas(16) uint8_t ${sr.name}[${sr.size}] = {0};`;
      } else {
        srDecl = `${sr.elemType} ${sr.name}[${sr.count}] = {0};`;
      }
      decls.unshift({ ...ref, code: srDecl, lits: [], cmt: `// [sp+0x${hex(sr.lo + virtualD)}] BYREF`, kind: 'decl', indent: bodyIndent, blank: false });
    }
  }

  // the frame itself goes when nothing reaches it any more
  const otherSpLeft = recs.some((x) => !x.removed && !x._frameAdjust && !isDecl(x) && !fpDefs.has(x) && x.code.includes(spName) && spRe.word.test(x.code));
  const fpDead = (name, fp) => {
    const spec = getBaseSpec(name);
    const wRe = spec.word;
    const rRe = spec.restore;
    const sRe = spec.entrySave;
    for (const x of recs) {
      if (x === fp.def || isDecl(x) || x.removed) continue;
      if (!x.code.includes(name) || !wRe.test(x.code)) continue;
      if (x._frameAdjust) {
        if (otherSpLeft) return false;
        continue;
      }
      if (!rRe.test(x.code) && !sRe.test(x.code)) {
        if (inlineSpStrips.has(x)) {
          const allLhs = [...x.code.matchAll(new RegExp(String.raw`\b${name}\b`, 'g'))]
            .every((mm) => /^\s*=(?!=)/.test(x.code.slice(mm.index + mm[0].length)));
          if (allLhs) continue;
        }
        return false;
      }
    }
    return true;
  };
  for (const [name, fp] of fps) if (fpDead(name, fp)) fp.def.removed = true;
  const spLeft = recs.some((x) => !x.removed && !x._frameAdjust && !isDecl(x) && x.code.includes(spName) && spRe.word.test(x.code));
  if (spLeft) {
    for (const [r, inl] of inlineSpStrips) r.code = reinsertInlineSpStmt(r.code, inl.stmtIdx, inl.spStmt);
  }
  const out = [];
  body.forEach((r, i) => {
    if (i === spAt) {
      if (spLeft) out.push(r);
      out.push(...decls);
      return;
    }
    if (i === frameAt) { if (spLeft) out.push(r); return; }
    if (r.removed) return;
    if (r._frameAdjust && !spLeft) return;
    out.push(r);
  });
  for (const r of out) { delete r._frameAdjust; delete r._noopSpRestore; }
  return out;
}
