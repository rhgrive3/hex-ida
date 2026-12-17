// @ts-check
/*
 * Ledger of global identifiers a C renderer spelled under a symbol name.
 *
 * REG-NAMED-GLOBAL-STORAGE / REG-NAMED-GLOBAL-ADDRESS (found by using the app
 * on static ARM64 ELFs). An unnamed global is spelled `global_X` (its value) or
 * `&global_X` (its address), and the public C closure recognises both. Under a
 * symbol name both spellings collapse to a bare identifier, so the closure
 * could not tell the name from an undeclared temporary and declared it as an
 * uninitialised function local: `g_counter++` became a dead local write (the
 * IDA view then dropped it) and `((uint32_t *)garr)[i] = v` stored through
 * garbage. The renderer is the only authority that knows what the identifier
 * denotes, so every renderer records it here and the result publishes the
 * ledger in `result.ctx` (an internal field) for `closeFunctionOutput`.
 *
 * REG-GLOBAL-WINDOW-ALIAS: value spellings are recorded for unnamed
 * `global_X` too, so the closure knows the access width of a global that lies
 * inside another global's storage window (`garr[3]` read as `global_22018C`
 * while `garr` is stored through) and can alias it instead of inventing
 * separate storage.
 *
 * Regression: tests/reg-named-global-storage.test.mjs.
 */

import {
  C_STANDARD_MACRO_NAMES,
  RESERVED_C_POSIX_GLOBAL_NAMES,
} from '../core/standard-c-headers.js';

export { C_STANDARD_MACRO_NAMES };

/**
 * Tightest power-of-two integer storage width (in bytes) covering all observed
 * access sizes of a mixed-width global (REG-NAMED-GLOBAL-STORAGE / A-R2-1).
 * Prevents widening a 1+4 or 2+4 byte global to 8 bytes (which causes an ASan
 * global-buffer-overflow when linked against a real 4-byte global).
 */
export function mixedWidthStorageBytes(maxSize) {
  const n = Number(maxSize);
  if (!Number.isFinite(n) || n <= 0) return 8;
  if (n <= 1) return 1;
  if (n <= 2) return 2;
  if (n <= 4) return 4;
  if (n <= 8) return 8;
  return 16;
}

function toAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

/** Records `name` as the spelling of the global value stored at `address`. */
export function recordRenderedGlobalValue(ledger, name, address, size) {
  const addr = toAddress(address);
  if (!(ledger?.values instanceof Map) || !name || addr == null) return;
  const bytes = (typeof size === 'number' && Number.isSafeInteger(size) && size > 0) ? size : 0;
  const prior = ledger.values.get(name);
  if (!prior) ledger.values.set(name, { address: addr, addresses: new Set([addr]), sizes: new Set(bytes > 0 ? [bytes] : []), conflict: false });
  else if (prior.address === addr) { if (bytes > 0) prior.sizes.add(bytes); }
  else { prior.conflict = true; prior.addresses.add(addr); }
}

/** Records `name` as the spelling of the address `address` (not its value). */
export function recordRenderedGlobalAddress(ledger, name, address) {
  const addr = toAddress(address);
  if (!(ledger?.addresses instanceof Map) || !name || addr == null) return;
  if (!ledger.addresses.has(name)) {
    ledger.addresses.set(name, addr);
    return;
  }
  const prev = ledger.addresses.get(name);
  if (prev !== addr) {
    ledger.addresses.set(name, null);
    if (ledger.conflictAddresses instanceof Set) {
      if (prev != null) ledger.conflictAddresses.add(prev);
      ledger.conflictAddresses.add(addr);
    }
  }
}

/** Records `name` as the spelling of a function/code address `address` (N5). */
export function recordRenderedFunctionAddress(ledger, name, address) {
  const addr = toAddress(address);
  if (!(ledger?.functions instanceof Map) || !name || addr == null) return;
  if (!ledger.functions.has(name)) {
    ledger.functions.set(name, addr);
    return;
  }
  const prev = ledger.functions.get(name);
  if (prev !== addr) {
    ledger.functions.set(name, null);
    if (ledger.conflictAddresses instanceof Set) {
      if (prev != null) ledger.conflictAddresses.add(prev);
      ledger.conflictAddresses.add(addr);
    }
  }
}

/** Merges all entries from `src` ledger into `dst` ledger (used for scoped/emitted tracking). */
export function mergeRenderedGlobalLedger(dst, src) {
  if (!dst || !src) return;
  for (const [name, entry] of src.values || []) {
    if (entry.conflict) {
      for (const a of entry.addresses || []) recordRenderedGlobalValue(dst, name, a, 0);
    } else if (entry.sizes && entry.sizes.size) {
      for (const s of entry.sizes) recordRenderedGlobalValue(dst, name, entry.address, s);
    } else {
      recordRenderedGlobalValue(dst, name, entry.address, 0);
    }
  }
  for (const [name, addr] of src.addresses || []) {
    if (addr != null) {
      recordRenderedGlobalAddress(dst, name, addr);
    } else if (dst.addresses instanceof Map) {
      dst.addresses.set(name, null);
    }
  }
  for (const [name, addr] of src.functions || []) {
    if (addr != null) {
      recordRenderedFunctionAddress(dst, name, addr);
    } else if (dst.functions instanceof Map) {
      dst.functions.set(name, null);
    }
  }
  if (dst.conflictAddresses instanceof Set && src.conflictAddresses instanceof Set) {
    for (const a of src.conflictAddresses) dst.conflictAddresses.add(a);
  }
}

export const RESERVED_GLOBAL_SYMBOL_NAMES = RESERVED_C_POSIX_GLOBAL_NAMES;

// C keywords, fixed-width types, and preprocessor macros (excluding `main`)
// that can never be valid function-address identifiers (N5).
const C_KEYWORDS_AND_TYPE_NAMES = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  '_Alignas', '_Alignof', '_Atomic', '_Bool', '_Complex', '_Generic', '_Imaginary',
  '_Noreturn', '_Static_assert', '_Thread_local', 'alignas', 'alignof', 'bool',
  'constexpr', 'false', 'nullptr', 'static_assert', 'thread_local', 'true',
  'typeof', 'typeof_unqual', '__asm', '__asm__', 'asm', 'id', 'unknown',
  'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'uint64', 'int64', 'uint128', 'int128', 'vector128',
  'uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'int32_t', 'uint64_t', 'int64_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', 'intmax_t', 'uintmax_t', 'wchar_t',
  'FILE', 'va_list', 'jmp_buf', 'sigjmp_buf', 'time_t', 'pthread_t', 'pthread_mutex_t', 'pthread_cond_t',
  'stack_chk_guard', '__stack_chk_guard', '__HEX_ANY_ARGS',
]);

// REG-NAMED-GLOBAL-STORAGE / A-R2-4: only anonymize synthetic hex-address
// names (`global_220438`, `sub_1000`, `func_400`, `fn_10`, `loc_20`) and
// compiler-reserved `__*` identifiers — never real user globals such as
// `global_config`, `global_state`, `func_table`, `sub_total`, `fn_ptr`, `loc_count`.
export function isReservedGlobalSymbolName(name) {
  if (typeof name !== 'string' || !name) return true;
  if (RESERVED_GLOBAL_SYMBOL_NAMES.has(name)) return true;
  if (/^(?:(?:global|sub|func|fn|loc)_[0-9A-Fa-f]+$|__)/.test(name)) return true;
  return false;
}

/**
 * REG-NAMED-GLOBAL-ADDRESS / N5: reserved-name check for verified function/code
 * symbol addresses (e.g. `main`, `free`, `malloc`, `index` passed to
 * `__libc_start_main(main, ...)` or callbacks). Rejects only C keywords, type
 * names, preprocessor macros (excluding `main`), and synthetic hex names.
 */
export function isReservedFunctionAddressName(name) {
  if (typeof name !== 'string' || !name) return true;
  if (C_KEYWORDS_AND_TYPE_NAMES.has(name)) return true;
  if (name !== 'main' && C_STANDARD_MACRO_NAMES.has(name)) return true;
  if (/^(?:(?:global|sub|func|fn|loc)_[0-9A-Fa-f]+$|__)/.test(name)) return true;
  return false;
}

/**
 * True when `addr` is proven to denote a function/code address via
 * `opts.symbols.isFunction`, compact `opts.symbols.funcs` (`BigUint64Array`),
 * `opts.isFunctionAddress`, `opts.addr` (self), or an executable region/section.
 * When no function table / exec region metadata is supplied, `renderedName === 'main'`
 * is still recognized as C's `main` entry point at address-forming sites (N5).
 */
export function isFunctionAddressTarget(addr, opts, renderedName = null) {
  const target = toAddress(addr);
  if (target == null) return false;
  if (opts?.addr != null) {
    const selfAddr = toAddress(opts.addr);
    if (selfAddr != null && selfAddr === target) return true;
  }
  let hasAuthoritativeFuncMeta = false;
  if (typeof opts?.isFunctionAddress === 'function') {
    hasAuthoritativeFuncMeta = true;
    if (opts.isFunctionAddress(target)) return true;
  }
  if (typeof opts?.isFunction === 'function') {
    hasAuthoritativeFuncMeta = true;
    if (opts.isFunction(target)) return true;
  }
  if (typeof opts?.symbols?.isFunction === 'function') {
    hasAuthoritativeFuncMeta = true;
    if (opts.symbols.isFunction(target)) return true;
  }
  const fnAddrs = opts?.symbols?.funcs ?? opts?.symbols?.fnAddrs ?? null;
  if (fnAddrs && typeof fnAddrs.length === 'number' && (fnAddrs instanceof BigUint64Array || Array.isArray(fnAddrs))) {
    hasAuthoritativeFuncMeta = true;
    let lo = 0;
    let hi = fnAddrs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = typeof fnAddrs[mid] === 'bigint' ? fnAddrs[mid] : toAddress(fnAddrs[mid]);
      if (v == null) break;
      if (v === target) return true;
      if (v < target) lo = mid + 1;
      else hi = mid - 1;
    }
  }
  const regions = opts?.regions || opts?.sections || opts?.binary?.sections || null;
  if (Array.isArray(regions) && regions.length > 0) {
    let sawExecRegion = false;
    for (const r of regions) {
      if (!r || r.exec !== true) continue;
      sawExecRegion = true;
      const lo = toAddress(r.vmAddr ?? r.vaddr ?? r.start);
      const sz = toAddress(r.size ?? r.declaredSize);
      if (lo != null && sz != null && sz > 0n && target >= lo && target < lo + sz) return true;
    }
    if (sawExecRegion) hasAuthoritativeFuncMeta = true;
  }
  if (!hasAuthoritativeFuncMeta && renderedName === 'main') return true;
  return false;
}

export function createRenderedGlobalLedger() {
  return { values: new Map(), addresses: new Map(), functions: new Map(), conflictAddresses: new Set() };
}

/*
 * Frozen publication merged with an earlier renderer's publication (`prior`
 * is a previous `result.ctx`). Conflicting addresses for one name publish a
 * null address. `mixedSize` is tracked explicitly so an unobserved size
 * (`size: null, mixedSize: false`) does not clobber a concrete size observed
 * by a later renderer. `maxSize` preserves the widest observed access width
 * so mixed-width declarations (e.g. 8 + 16 bytes) widen to `uint128` rather
 * than truncating to `uint64`.
 */
export function publishRenderedGlobals(ledger, prior = null) {
  const values = new Map();
  const addValue = (name, address, sizes, conflict, mixedSize, maxSize = 0) => {
    const cur = values.get(name);
    if (!cur) {
      values.set(name, { address, sizes: new Set(sizes), conflict, mixedSize, maxSize: Math.max(maxSize || 0, ...sizes, 0) });
      return;
    }
    if (cur.address !== address) cur.conflict = true;
    for (const s of sizes) {
      cur.sizes.add(s);
      if (s > cur.maxSize) cur.maxSize = s;
    }
    if (maxSize > cur.maxSize) cur.maxSize = maxSize;
    cur.conflict ||= conflict;
    cur.mixedSize ||= mixedSize;
  };
  for (const entry of prior?.renderedGlobals || []) {
    const entryMixed = entry.mixedSize === true;
    const entryMax = Number.isInteger(entry.maxSize) && entry.maxSize > 0 ? entry.maxSize : (entry.size ?? 0);
    addValue(entry.name, entry.address, entry.size != null ? [entry.size] : [], entry.address == null, entryMixed, entryMax);
  }
  for (const [name, entry] of ledger?.values || []) {
    addValue(name, entry.address, entry.sizes, entry.conflict, entry.sizes.size > 1);
  }
  const addresses = new Map();
  const addAddress = (name, address) => {
    if (!addresses.has(name)) addresses.set(name, address);
    else if (addresses.get(name) !== address) addresses.set(name, null);
  };
  for (const entry of prior?.renderedGlobalAddresses || []) addAddress(entry.name, entry.address);
  for (const [name, address] of ledger?.addresses || []) addAddress(name, address);
  const functions = new Map();
  const addFunction = (name, address) => {
    if (!functions.has(name)) functions.set(name, address);
    else if (functions.get(name) !== address) functions.set(name, null);
  };
  for (const entry of prior?.renderedFunctionAddresses || []) addFunction(entry.name, entry.address);
  for (const [name, address] of ledger?.functions || []) addFunction(name, address);
  return {
    renderedGlobals: Object.freeze([...values].map(([name, entry]) => {
      const mixedSize = !entry.conflict && (entry.mixedSize || entry.sizes.size > 1);
      const size = !entry.conflict && !mixedSize && entry.sizes.size === 1 ? [...entry.sizes][0] : null;
      const maxSize = !entry.conflict && entry.maxSize > 0 ? entry.maxSize : null;
      return Object.freeze({
        name,
        address: entry.conflict ? null : entry.address,
        size,
        mixedSize,
        ...(maxSize != null ? { maxSize } : {}),
      });
    })),
    renderedGlobalAddresses: Object.freeze([...addresses].map(([name, address]) => Object.freeze({ name, address }))),
    renderedFunctionAddresses: Object.freeze([...functions].map(([name, address]) => Object.freeze({ name, address }))),
  };
}

const POINTER_CALL_ARG_INDICES = {
  memset: [0],
  strlen: [0],
  strnlen: [0],
  free: [0],
  puts: [0],
  perror: [0],
  memcpy: [0, 1],
  memmove: [0, 1],
  memcmp: [0, 1],
  strcpy: [0, 1],
  strncpy: [0, 1],
  strcat: [0, 1],
  strncat: [0, 1],
  strcmp: [0, 1],
  strncmp: [0, 1],
  printf: [0],
  fprintf: [0, 1],
  sprintf: [0, 1],
  snprintf: [0, 2],
  dprintf: [1],
  asprintf: [0, 1],
  scanf: [0],
  fscanf: [0, 1],
  sscanf: [0, 1],
  read: [1],
  write: [1],
  send: [1],
  recv: [1],
};
const VARIADIC_FORMAT_ARG_SPEC = {
  printf: { fmtIdx: 0, kind: 'printf' },
  fprintf: { fmtIdx: 1, kind: 'printf' },
  sprintf: { fmtIdx: 1, kind: 'printf' },
  snprintf: { fmtIdx: 2, kind: 'printf' },
  dprintf: { fmtIdx: 1, kind: 'printf' },
  asprintf: { fmtIdx: 1, kind: 'printf' },
  scanf: { fmtIdx: 0, kind: 'scanf' },
  fscanf: { fmtIdx: 1, kind: 'scanf' },
  sscanf: { fmtIdx: 1, kind: 'scanf' },
};
const POINTER_CALL_RE = /\b(memcpy|memmove|memset|memcmp|strcpy|strncpy|strcat|strncat|strcmp|strncmp|strlen|strnlen|puts|perror|printf|fprintf|sprintf|snprintf|dprintf|asprintf|scanf|fscanf|sscanf|free|read|write|send|recv)\s*\(/g;

function decodeSimpleCString(argText) {
  const trimmed = String(argText ?? '').trim();
  if (trimmed.length < 2 || trimmed[0] !== '"' || trimmed[trimmed.length - 1] !== '"') return null;
  let out = '';
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length - 1) {
      const nxt = trimmed[++i];
      if (nxt === 'n') out += '\n';
      else if (nxt === 't') out += '\t';
      else if (nxt === 'r') out += '\r';
      else if (nxt === '\\' || nxt === '"' || nxt === "'") out += nxt;
      else out += nxt;
    } else if (ch === '"') {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Parses a C/POSIX printf or scanf format string (including POSIX positional
 * specifiers like `%2$s`, `%1$d`, `%3$*2$.*1$s` — A-R2-7) and returns the
 * 0-based variadic argument offsets (relative to the first vararg after the
 * format string) whose corresponding argument is a pointer (`%s`, `%p`, `%n`
 * for printf; every non-assignment-suppressed conversion for scanf).
 */
function variadicPointerArgOffsets(fmtStr, kind) {
  const offsets = new Set();
  let argPos = 0;
  const readPositional = (startIdx) => {
    let j = startIdx;
    while (j < fmtStr.length && fmtStr[j] >= '0' && fmtStr[j] <= '9') j++;
    if (j > startIdx && j < fmtStr.length && fmtStr[j] === '$') {
      const n = Number(fmtStr.slice(startIdx, j));
      if (Number.isSafeInteger(n) && n >= 1) return { pos: n - 1, next: j + 1 };
    }
    return null;
  };
  for (let i = 0; i < fmtStr.length; i++) {
    if (fmtStr[i] !== '%') continue;
    i++;
    if (i >= fmtStr.length) break;
    if (fmtStr[i] === '%') continue;
    const explicitPos = readPositional(i);
    if (explicitPos) i = explicitPos.next;
    if (kind === 'scanf') {
      let suppressed = false;
      if (fmtStr[i] === '*') { suppressed = true; i++; }
      while (i < fmtStr.length && /[0-9]/.test(fmtStr[i])) i++;
      if (fmtStr.startsWith('hh', i) || fmtStr.startsWith('ll', i)) i += 2;
      else if (i < fmtStr.length && 'hljztL'.includes(fmtStr[i])) i++;
      if (i >= fmtStr.length) break;
      if (fmtStr[i] === '[') {
        i++;
        if (i < fmtStr.length && fmtStr[i] === '^') i++;
        if (i < fmtStr.length && fmtStr[i] === ']') i++;
        while (i < fmtStr.length && fmtStr[i] !== ']') i++;
      }
      if (!suppressed) {
        if (explicitPos) offsets.add(explicitPos.pos);
        else { offsets.add(argPos); argPos++; }
      }
      continue;
    }
    // printf flags
    while (i < fmtStr.length && "-+ #0'".includes(fmtStr[i])) i++;
    // width (may be `*` or `*m$`)
    if (i < fmtStr.length && fmtStr[i] === '*') {
      i++;
      const wPos = readPositional(i);
      if (wPos) i = wPos.next;
      else argPos++;
    } else {
      while (i < fmtStr.length && /[0-9]/.test(fmtStr[i])) i++;
    }
    // precision (may be `.*` or `.*m$`)
    if (i < fmtStr.length && fmtStr[i] === '.') {
      i++;
      if (i < fmtStr.length && fmtStr[i] === '*') {
        i++;
        const pPos = readPositional(i);
        if (pPos) i = pPos.next;
        else argPos++;
      } else {
        while (i < fmtStr.length && /[0-9]/.test(fmtStr[i])) i++;
      }
    }
    // length modifier
    if (fmtStr.startsWith('hh', i) || fmtStr.startsWith('ll', i)) i += 2;
    else if (i < fmtStr.length && 'hljztL'.includes(fmtStr[i])) i++;
    if (i >= fmtStr.length) break;
    const conv = fmtStr[i];
    const targetPos = explicitPos ? explicitPos.pos : argPos;
    if (conv === 's' || conv === 'p' || conv === 'n') offsets.add(targetPos);
    if (!explicitPos && 'diuoxXfFeEgGaAcspn'.includes(conv)) argPos++;
  }
  return [...offsets];
}

function hasPointerCallArg(cText, name, nameWordRe) {
  POINTER_CALL_RE.lastIndex = 0;
  let m;
  while ((m = POINTER_CALL_RE.exec(cText)) !== null) {
    const callee = m[1];
    const basePtrIndices = POINTER_CALL_ARG_INDICES[callee];
    if (!basePtrIndices) continue;
    const args = [];
    let depth = 1;
    let start = POINTER_CALL_RE.lastIndex;
    let inStr = null;
    for (let i = start; i < cText.length && depth > 0; i++) {
      const ch = cText[i];
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) args.push(cText.slice(start, i));
      } else if (ch === ',' && depth === 1) {
        args.push(cText.slice(start, i));
        start = i + 1;
      }
    }
    const ptrIndices = [...basePtrIndices];
    const fmtSpec = VARIADIC_FORMAT_ARG_SPEC[callee];
    if (fmtSpec && args.length > fmtSpec.fmtIdx + 1) {
      const fmtStr = decodeSimpleCString(args[fmtSpec.fmtIdx]);
      if (fmtStr != null) {
        for (const off of variadicPointerArgOffsets(fmtStr, fmtSpec.kind)) {
          ptrIndices.push(fmtSpec.fmtIdx + 1 + off);
        }
      }
    }
    for (const idx of ptrIndices) {
      const arg = args[idx];
      if (!arg || !nameWordRe.test(arg)) continue;
      // Ignore dereferenced scalar loads like `*g_ptr` (only bare/cast/offset address uses).
      if (new RegExp(`\\*\\s*\\(?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(arg)) continue;
      return true;
    }
  }
  return false;
}

export function isRenderedGlobalUsedAsAddress(cText, name) {
  if (typeof cText !== 'string' || !cText || typeof name !== 'string' || !name) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Pointer/uintptr_t casts (including multi-word types like `const void *`, `unsigned int *`, `struct S *`),
  // array subscripting, or passing as a pointer argument to memory/string/format calls.
  const re = new RegExp(
    `\\(\\s*(?:u?intptr_t|(?:(?:const|volatile|restrict|unsigned|signed|struct|union|enum)\\s+)*[A-Za-z_][A-Za-z0-9_]*\\s*\\*+)\\s*\\)\\s*\\(?\\s*${esc}\\b` +
    `|\\b${esc}\\s*\\[`,
  );
  if (re.test(cText)) return true;
  if (hasPointerCallArg(cText, name, new RegExp(`\\b${esc}\\b`))) return true;
  // Bare `return name;` is only an address use when the function itself returns a pointer;
  // otherwise a scalar load folded from `adr` + `ldr` (`return garr;`) would false-positive.
  const braceIdx = cText.indexOf('{');
  const sigHead = braceIdx >= 0 ? cText.slice(0, braceIdx) : cText;
  const sigTail = sigHead.slice(sigHead.lastIndexOf(';') + 1);
  const hasPointerReturn = /^[A-Za-z_][A-Za-z0-9_ \t]*\*[ \t*]*[A-Za-z_][A-Za-z0-9_]*[ \t]*\(/m.test(sigTail);
  if (hasPointerReturn && new RegExp(`\\breturn\\s+\\(?\\s*${esc}\\s*\\)?\\s*;`).test(cText)) return true;
  return false;
}
