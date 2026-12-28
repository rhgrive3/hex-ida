import { hasMessageSend } from './ida-style-lex.js';
import { ptrScanSpansWasm } from './ida-stages-wasm-bridge.js';
import { rewritePointersWasm } from './ida-pointers-wasm-bridge.js';
/*
 * Standalone pointer retyping and array indexing pass for IDA-style pseudocode.
 *
 * Contract:
 *   export function rewritePointers(recs, options = {})
 *   - Input:  array of function records `{ src, indent, code, lits, cmt, blank, kind, removed }`
 *             starting at the function signature followed by `{ ... }`.
 *   - Output: new record array when at least one meaning-preserving rewrite is applied,
 *             or `null` when unchanged or when the function shape is unrecognised.
 *
 * Independent of `ida-expr.js` and `ida-style.js`.
 */

const ELEM_SIZE = new Map([
  ['_BYTE', 1], ['char', 1], ['signed char', 1], ['unsigned char', 1],
  ['__int8', 1], ['unsigned __int8', 1], ['int8_t', 1], ['uint8_t', 1], ['uint8', 1],
  ['_WORD', 2], ['short', 2], ['unsigned short', 2],
  ['__int16', 2], ['unsigned __int16', 2], ['int16_t', 2], ['uint16_t', 2], ['uint16', 2],
  ['_DWORD', 4], ['int', 4], ['unsigned int', 4],
  ['__int32', 4], ['unsigned __int32', 4], ['int32_t', 4], ['uint32_t', 4], ['uint32', 4],
  ['float', 4],
  ['_QWORD', 8], ['__int64', 8], ['unsigned __int64', 8],
  ['int64_t', 8], ['uint64_t', 8], ['uint64', 8],
  ['long', 8], ['unsigned long', 8], ['long long', 8], ['unsigned long long', 8],
  ['double', 8], ['size_t', 8], ['uintptr_t', 8],
  ['_OWORD', 16], ['__int128', 16], ['unsigned __int128', 16], ['uint128', 16], ['int128', 16], ['uint128_t', 16], ['int128_t', 16], ['__uint128_t', 16], ['__int128_t', 16],
]);

const SAFE_STRUCT_CAST_INT64_TYPES = new Set([
  'uint64', 'uint64_t', 'int64', 'int64_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t',
  'unsigned __int64', '__int64',
  'long', 'unsigned long', 'long long', 'unsigned long long',
]);

function isSafeStructCastSource(typeStr) {
  if (typeof typeStr !== 'string') return false;
  let t = typeStr.trim();
  while (/^(?:const|volatile|restrict)\s+/.test(t)) {
    t = t.replace(/^(?:const|volatile|restrict)\s+/, '').trim();
  }
  if (!t || t.includes('(')) return false;
  if (t.includes('*')) return true;
  return SAFE_STRUCT_CAST_INT64_TYPES.has(t);
}

const INT64_TYPE_RE = /^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)$/;
const SIGNED32_TYPE_RE = /^(?:int|int32_t|int32|__int32)$/;
const UNSIGNED32_TYPE_RE = /^(?:unsigned\s+int|uint32_t|uint32|unsigned\s+__int32)$/;
const INT_RET_RE = /^(?:(?:unsigned|signed)\s+)?(?:__int(?:8|16|32|64)|int|char|short|long(?:\s+long)?|uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|__u?int128_t|size_t|uintptr_t|_BYTE|_WORD|_DWORD|_QWORD)$/;

const DEREF_TYPE_SRC = String.raw`(?:const\s+)?(?:unsigned\s+__int(?:8|16|32|64|128)|signed\s+char|unsigned\s+(?:char|short|int|long(?:\s+long)?)|long\s+long|__int(?:8|16|32|64|128)|__u?int128_t|uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|size_t|uintptr_t|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|char|short|long|float|double)`;
const CAST_PTR_TYPE_SRC = String.raw`(?:const\s+)?(?:void|${DEREF_TYPE_SRC})`;

const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return',
  'break', 'continue', 'goto', 'sizeof', 'typedef', 'struct', 'union', 'enum',
]);

// Known libc functions with pointer parameters:
// kind: 'char' (const char* / char*), 'void' (void*), 'cvoid' (const void*)
const LIBC_PTR_ARGS = new Map([
  ['strlen', { 0: 'char' }],
  ['strcmp', { 0: 'char', 1: 'char' }],
  ['strncmp', { 0: 'char', 1: 'char' }],
  ['strcasecmp', { 0: 'char', 1: 'char' }],
  ['strncasecmp', { 0: 'char', 1: 'char' }],
  ['strcpy', { 0: 'char', 1: 'char' }],
  ['strncpy', { 0: 'char', 1: 'char' }],
  ['strcat', { 0: 'char', 1: 'char' }],
  ['strncat', { 0: 'char', 1: 'char' }],
  ['strchr', { 0: 'char' }],
  ['strrchr', { 0: 'char' }],
  ['strstr', { 0: 'char', 1: 'char' }],
  ['strdup', { 0: 'char' }],
  ['strndup', { 0: 'char' }],
  ['strspn', { 0: 'char', 1: 'char' }],
  ['strcspn', { 0: 'char', 1: 'char' }],
  ['strpbrk', { 0: 'char', 1: 'char' }],
  ['strtok', { 0: 'char', 1: 'char' }],
  ['puts', { 0: 'char' }],
  ['atoi', { 0: 'char' }],
  ['atol', { 0: 'char' }],
  ['atoll', { 0: 'char' }],
  ['atof', { 0: 'char' }],
  ['strtol', { 0: 'char', 1: 'void' }],
  ['strtoul', { 0: 'char', 1: 'void' }],
  ['strtoll', { 0: 'char', 1: 'void' }],
  ['strtoull', { 0: 'char', 1: 'void' }],
  ['strtod', { 0: 'char', 1: 'void' }],
  ['free', { 0: 'void' }],
  ['memcpy', { 0: 'void', 1: 'cvoid' }],
  ['memmove', { 0: 'void', 1: 'cvoid' }],
  ['memset', { 0: 'void' }],
  ['memcmp', { 0: 'cvoid', 1: 'cvoid' }],
  ['memchr', { 0: 'cvoid' }],
  ['realloc', { 0: 'void' }],
  ['qsort', { 0: 'void', 3: 'void' }],
  ['bsearch', { 0: 'cvoid', 1: 'cvoid', 4: 'void' }],
  ['fread', { 0: 'void', 3: 'void' }],
  ['fwrite', { 0: 'cvoid', 3: 'void' }],
  ['fopen', { 0: 'char', 1: 'char' }],
  ['fclose', { 0: 'void' }],
  ['fgets', { 0: 'char', 2: 'void' }],
  ['fputs', { 0: 'char', 1: 'void' }],
  ['fprintf', { 0: 'void', 1: 'char' }],
  ['sprintf', { 0: 'char', 1: 'char' }],
  ['snprintf', { 0: 'char', 2: 'char' }],
  ['sscanf', { 0: 'char', 1: 'char' }],
  ['printf', { 0: 'char' }],
  ['__printf_chk', { 1: 'char' }],
  ['perror', { 0: 'char' }],
  ['stat', { 0: 'char', 1: 'void' }],
  ['lstat', { 0: 'char', 1: 'void' }],
  ['fstat', { 1: 'void' }],
  ['open', { 0: 'char' }],
  ['read', { 1: 'void' }],
  ['write', { 1: 'cvoid' }],
  ['pthread_mutex_lock', { 0: 'void' }],
  ['pthread_mutex_unlock', { 0: 'void' }],
  ['pthread_mutex_init', { 0: 'void', 1: 'void' }],
  ['pthread_mutex_destroy', { 0: 'void' }],
  ['pthread_create', { 0: 'void', 1: 'void', 2: 'void', 3: 'void' }],
  ['pthread_join', { 1: 'void' }],
  ['pthread_cond_wait', { 0: 'void', 1: 'void' }],
  ['pthread_cond_signal', { 0: 'void' }],
  ['pthread_cond_broadcast', { 0: 'void' }],
  ['sem_wait', { 0: 'void' }],
  ['sem_post', { 0: 'void' }],
  ['dlopen', { 0: 'char' }],
  ['dlsym', { 0: 'void', 1: 'char' }],
  ['munmap', { 0: 'void' }],
  ['mprotect', { 0: 'void' }],
  ['realpath', { 0: 'char', 1: 'char' }],
  ['access', { 0: 'char' }],
  ['unlink', { 0: 'char' }],
  ['remove', { 0: 'char' }],
  ['rename', { 0: 'char', 1: 'char' }],
  ['mkdir', { 0: 'char' }],
  ['rmdir', { 0: 'char' }],
  ['chdir', { 0: 'char' }],
  ['opendir', { 0: 'char' }],
  ['readdir', { 0: 'void' }],
  ['closedir', { 0: 'void' }],
  ['getenv', { 0: 'char' }],
  ['system', { 0: 'char' }],
  ['popen', { 0: 'char', 1: 'char' }],
  ['bzero', { 0: 'void' }],
  ['explicit_bzero', { 0: 'void' }],
  ['bcopy', { 0: 'cvoid', 1: 'void' }],
  ['memrchr', { 0: 'cvoid' }],
  ['strnlen', { 0: 'char' }],
  ['strtok_r', { 0: 'char', 1: 'char', 2: 'void' }],
  ['stpcpy', { 0: 'char', 1: 'char' }],
  ['stpncpy', { 0: 'char', 1: 'char' }],
  ['execl', { 0: 'char', 1: 'char' }],
  ['execlp', { 0: 'char', 1: 'char' }],
  ['execle', { 0: 'char', 1: 'char' }],
  ['execv', { 0: 'char', 1: 'void' }],
  ['execvp', { 0: 'char', 1: 'void' }],
  ['execve', { 0: 'char', 1: 'void', 2: 'void' }],
  ['scanf', { 0: 'char' }],
  ['fscanf', { 0: 'void', 1: 'char' }],
  ['vprintf', { 0: 'char' }],
  ['vfprintf', { 0: 'void', 1: 'char' }],
  ['vsprintf', { 0: 'char', 1: 'char' }],
  ['vsnprintf', { 0: 'char', 2: 'char' }],
  ['pthread_attr_init', { 0: 'void' }],
  ['pthread_attr_destroy', { 0: 'void' }],
  ['sem_init', { 0: 'void' }],
  ['sem_destroy', { 0: 'void' }],
  ['pipe', { 0: 'void' }],
  ['socketpair', { 3: 'void' }],
  ['waitpid', { 1: 'void' }],
  ['wait', { 0: 'void' }],
  ['gettimeofday', { 0: 'void', 1: 'void' }],
  ['clock_gettime', { 1: 'void' }],
  ['sigaction', { 1: 'cvoid', 2: 'void' }],
  ['sigemptyset', { 0: 'void' }],
  ['sigaddset', { 0: 'void' }],
  ['_ZdlPv', { 0: 'void' }],
  ['_ZdlPvm', { 0: 'void' }],
  ['_ZdaPv', { 0: 'void' }],
  ['_ZdaPvm', { 0: 'void' }],
  ['ZdlPv', { 0: 'void' }],
  ['ZdlPvm', { 0: 'void' }],
  ['ZdaPv', { 0: 'void' }],
  ['ZdaPvm', { 0: 'void' }],
  ['delete', { 0: 'void' }],
  ['rewind', { 0: 'void' }],
  ['fflush', { 0: 'void' }],
  ['fseek', { 0: 'void' }],
  ['ftell', { 0: 'void' }],
  ['feof', { 0: 'void' }],
  ['ferror', { 0: 'void' }],
  ['clearerr', { 0: 'void' }],
  ['fileno', { 0: 'void' }],
  ['__fprintf_chk', { 0: 'void', 2: 'char' }],
  ['__sprintf_chk', { 0: 'char', 3: 'char' }],
  ['__snprintf_chk', { 0: 'char', 4: 'char' }],
  ['__strcpy_chk', { 0: 'char', 1: 'char' }],
  ['__strncpy_chk', { 0: 'char', 1: 'char' }],
  ['__strcat_chk', { 0: 'char', 1: 'char' }],
  ['__memcpy_chk', { 0: 'void', 1: 'cvoid' }],
  ['__memmove_chk', { 0: 'void', 1: 'cvoid' }],
  ['__memset_chk', { 0: 'void' }],
  ['pthread_mutexattr_init', { 0: 'void' }],
  ['pthread_mutexattr_destroy', { 0: 'void' }],
  ['pthread_cond_init', { 0: 'void', 1: 'void' }],
  ['pthread_cond_destroy', { 0: 'void' }],
  ['sem_trywait', { 0: 'void' }],
  ['sem_getvalue', { 0: 'void', 1: 'void' }],
  ['__xstat', { 1: 'char', 2: 'void' }],
  ['__lxstat', { 1: 'char', 2: 'void' }],
  ['__fxstat', { 2: 'void' }],
  ['stat64', { 0: 'char', 1: 'void' }],
  ['lstat64', { 0: 'char', 1: 'void' }],
  ['send', { 1: 'cvoid' }],
  ['recv', { 1: 'void' }],
  ['sendto', { 1: 'cvoid', 4: 'cvoid' }],
  ['recvfrom', { 1: 'void', 4: 'void', 5: 'void' }],
  ['connect', { 1: 'cvoid' }],
  ['bind', { 1: 'cvoid' }],
  ['accept', { 1: 'void', 2: 'void' }],
  ['getsockname', { 1: 'void', 2: 'void' }],
  ['getpeername', { 1: 'void', 2: 'void' }],
  ['poll', { 0: 'void' }],
  ['nanosleep', { 0: 'cvoid', 1: 'void' }],
  ['localtime_r', { 0: 'cvoid', 1: 'void' }],
  ['gmtime_r', { 0: 'cvoid', 1: 'void' }],
  ['strftime', { 0: 'char', 2: 'char', 3: 'cvoid' }],
  ['regcomp', { 0: 'void', 1: 'char' }],
  ['regexec', { 0: 'cvoid', 1: 'char', 3: 'void' }],
  ['regfree', { 0: 'void' }],
  ['getcwd', { 0: 'char' }],
  ['readlink', { 0: 'char', 1: 'char' }],
  ['symlink', { 0: 'char', 1: 'char' }],
  ['link', { 0: 'char', 1: 'char' }],
  ['chmod', { 0: 'char' }],
  ['chown', { 0: 'char' }],
  ['dlclose', { 0: 'void' }],
  ['setjmp', { 0: 'void' }],
  ['_setjmp', { 0: 'void' }],
  ['sigsetjmp', { 0: 'void' }],
  ['longjmp', { 0: 'void' }],
  ['_longjmp', { 0: 'void' }],
  ['siglongjmp', { 0: 'void' }],
  ['mkstemp', { 0: 'char' }],
  ['mkdtemp', { 0: 'char' }],
  ['getline', { 0: 'void', 1: 'void', 2: 'void' }],
  ['getdelim', { 0: 'void', 1: 'void', 3: 'void' }],
  ['sigprocmask', { 1: 'cvoid', 2: 'void' }],
  ['sigdelset', { 0: 'void' }],
  ['sigismember', { 0: 'cvoid' }],
  ['sigfillset', { 0: 'void' }],
  ['pthread_mutex_trylock', { 0: 'void' }],
  ['pthread_mutex_timedlock', { 0: 'void', 1: 'cvoid' }],
  ['pthread_cond_timedwait', { 0: 'void', 1: 'void', 2: 'cvoid' }],
  ['pthread_condattr_init', { 0: 'void' }],
  ['pthread_condattr_destroy', { 0: 'void' }],
  ['pthread_rwlock_init', { 0: 'void', 1: 'cvoid' }],
  ['pthread_rwlock_destroy', { 0: 'void' }],
  ['pthread_rwlock_rdlock', { 0: 'void' }],
  ['pthread_rwlock_wrlock', { 0: 'void' }],
  ['pthread_rwlock_unlock', { 0: 'void' }],
  ['pthread_key_create', { 0: 'void' }],
  ['pthread_setspecific', { 1: 'cvoid' }],
  ['pthread_once', { 0: 'void', 1: 'void' }],
  ['sem_timedwait', { 0: 'void', 1: 'cvoid' }],
  ['shmat', { 1: 'cvoid' }],
  ['shmdt', { 0: 'cvoid' }],
  ['shmctl', { 2: 'void' }],
  ['getsockopt', { 3: 'void', 4: 'void' }],
  ['setsockopt', { 3: 'cvoid' }],
  ['select', { 1: 'void', 2: 'void', 3: 'void', 4: 'void' }],
  ['epoll_ctl', { 3: 'void' }],
  ['epoll_wait', { 1: 'void' }],
  ['fstat64', { 1: 'void' }],
  ['openat', { 1: 'char' }],
  ['pread', { 1: 'void' }],
  ['pwrite', { 1: 'cvoid' }],
  ['readv', { 1: 'cvoid' }],
  ['writev', { 1: 'cvoid' }],
  ['strtof', { 0: 'char', 1: 'void' }],
  ['strtold', { 0: 'char', 1: 'void' }],
  ['atexit', { 0: 'void' }],
  ['signal', { 1: 'void' }],
  ['regerror', { 1: 'cvoid', 2: 'char' }],
  ['statvfs', { 0: 'char', 1: 'void' }],
  ['fstatvfs', { 1: 'void' }],
  ['mkfifo', { 0: 'char' }],
  ['truncate', { 0: 'char' }],
  ['inet_pton', { 1: 'char', 2: 'void' }],
  ['inet_ntop', { 1: 'cvoid', 2: 'char' }],
  ['inet_aton', { 0: 'char', 1: 'void' }],
  ['getaddrinfo', { 0: 'char', 1: 'char', 2: 'cvoid', 3: 'void' }],
  ['freeaddrinfo', { 0: 'void' }],
  ['asprintf', { 0: 'void', 1: 'char' }],
  ['vasprintf', { 0: 'void', 1: 'char' }],
  ['strlcpy', { 0: 'char', 1: 'char' }],
  ['strlcat', { 0: 'char', 1: 'char' }],
  ['strchrnul', { 0: 'char' }],
  ['strcasestr', { 0: 'char', 1: 'char' }],
  ['strsep', { 0: 'void', 1: 'char' }],
  ['fgetpos', { 0: 'void', 1: 'void' }],
  ['fsetpos', { 0: 'void', 1: 'cvoid' }],
  ['setvbuf', { 0: 'void', 1: 'char' }],
  ['fgetc', { 0: 'void' }],
  ['fputc', { 1: 'void' }],
]);

// Format-string functions: fn -> index of format string argument
const PRINTF_FMT_ARG = new Map([
  ['printf', 0],
  ['__printf_chk', 1],
  ['fprintf', 1],
  ['__fprintf_chk', 2],
  ['sprintf', 1],
  ['__sprintf_chk', 3],
  ['snprintf', 2],
  ['__snprintf_chk', 4],
  ['sscanf', 1],
  ['scanf', 0],
  ['fscanf', 1],
]);

// Precompiled module-level regexes (avoid per-line RegExp construction)
const DEREF_CAST_RE = new RegExp(String.raw`(\*)?\(\s*(${CAST_PTR_TYPE_SRC})\s*\*\s*\)\s*`, 'g');
const SIMPLE_PTR_CAST_RE = new RegExp(String.raw`^\(\s*(${CAST_PTR_TYPE_SRC})\s*\*\s*\)\s*(.+)$`);
const U64_CAST_PREFIX_RE = /^\(\s*(?:unsigned\s+__int64|__int64|uintptr_t|uint64_t|uint64|int64_t)\s*\)\s*/;
const ANY_INT_CAST_RE = /^\(\s*(?:unsigned\s+__int(?:8|16|32|64)|__int(?:8|16|32|64)|(?:unsigned|signed)\s+(?:char|short|int|long(?:\s+long)?)|long\s+long|int|char|short|long|uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)_t|size_t|uintptr_t|_BYTE|_WORD|_DWORD|_QWORD)\s*\)/;
const LIT_64_SUFFIX_RE = /(?:ULL|LLU|LL|UL|LU|L)$/i;
const ADDR_GLOBAL_RE = /^&[A-Za-z_][A-Za-z0-9_]*$/;

const ALLOC_FUNCS = new Set(['malloc', 'calloc', 'realloc', 'aligned_alloc', 'mmap', 'mmap64', 'shmat', '_Znwm', '_Znam', 'Znwm', 'Znam']);
const CHAR_PTR_RET_FUNCS = new Set(['strchr', 'strrchr', 'strstr', 'strpbrk', 'memchr', 'memrchr', 'strdup', 'strndup', 'stpcpy', 'stpncpy', 'fgets', 'getenv', 'getcwd']);

// Bounded module-level cache for per-variable RegExps (avoids repeated RegExp compilation in hot loops)
const VAR_RE_CACHE = new Map();
const VAR_RE_CACHE_LIMIT = 1024;
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function varRe(kind, name, build) {
  const key = `${kind}:${name}`;
  let re = VAR_RE_CACHE.get(key);
  if (re) return re;
  if (VAR_RE_CACHE.size >= VAR_RE_CACHE_LIMIT) VAR_RE_CACHE.clear();
  re = build(escapeRe(name));
  VAR_RE_CACHE.set(key, re);
  return re;
}

function findSigParamParens(code) {
  const close = code.lastIndexOf(')');
  if (close < 0) return null;
  let depth = 0;
  let open = -1;
  for (let i = close; i >= 0; i--) {
    if (code[i] === ')') depth++;
    else if (code[i] === '(' && --depth === 0) { open = i; break; }
  }
  return open >= 0 ? { open, close } : null;
}

// Returns true for demangled C++ member functions inside std:: (e.g. `std::unique_ptr<...>::get`),
// while returning false for free std:: functions (e.g. `std::min`, `std::max`, `std::move`).
function isStdMemberName(fnName) {
  if (!fnName || !fnName.startsWith('std::')) return false;
  let angle = 0;
  let paren = 0;
  for (let i = 5; i < fnName.length - 1; i++) {
    const ch = fnName[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (angle === 0 && paren === 0 && ch === ':' && fnName[i + 1] === ':') return true;
  }
  return false;
}

/* ── string & syntax helpers ────────────────────────────────────────── */

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function normType(t) {
  return String(t).replace(/\s+/g, ' ').replace(/\s*\*\s*/g, ' *').trim();
}

function elemType(t) {
  return String(t).replace(/^const\s+/, '').replace(/\s+/g, ' ').trim();
}

const CANON_ELEM_TYPE = new Map([
  // B7-001: plain char may be unsigned and cannot alias signed char here.
  ['__int8', 's8'], ['int8_t', 's8'], ['signed char', 's8'],
  ['_BYTE', 'u8'], ['unsigned __int8', 'u8'], ['uint8_t', 'u8'], ['uint8', 'u8'], ['unsigned char', 'u8'],
  ['_WORD', 'u16'], ['unsigned __int16', 'u16'], ['uint16_t', 'u16'], ['uint16', 'u16'], ['unsigned short', 'u16'],
  ['_DWORD', 'u32'], ['unsigned __int32', 'u32'], ['uint32_t', 'u32'], ['uint32', 'u32'], ['unsigned int', 'u32'],
  ['_QWORD', 'u64'], ['unsigned __int64', 'u64'], ['uint64_t', 'u64'], ['uint64', 'u64'], ['uintptr_t', 'u64'], ['size_t', 'u64'],
  ['_OWORD', 'u128'], ['unsigned __int128', 'u128'], ['uint128', 'u128'], ['uint128_t', 'u128'], ['__uint128_t', 'u128'],
  ['__int32', 's32'], ['int32_t', 's32'], ['int32', 's32'], ['int', 's32'],
  ['__int64', 's64'], ['int64_t', 's64'], ['long', 's64'], ['long long', 's64'],
  ['__int16', 's16'], ['int16_t', 's16'], ['short', 's16'],
]);

// `((T *)p)[i]` whose cast folds to the plain name `p` is `p[i]`, not `(p)[i]`.
function indexBaseEdit(code, edit) {
  if (!/^\w+$/.test(edit.text)) return edit;
  const before = /\(\s*$/.exec(code.slice(0, edit.start));
  const after = /^\s*\)(?=\[)/.exec(code.slice(edit.end));
  if (!before || !after) return edit;
  // Only known expression boundaries prove this isn't a call delimiter. C
  // permits whitespace, comments and even a line break before that delimiter.
  const prefix = code.slice(0, before.index).trimStart();
  if (!/^return\s+$/.test(prefix) && !/^(?!operator\b)[A-Za-z_]\w*\s*=\s*$/.test(prefix)) return edit;
  return { start: before.index, end: edit.end + after[0].length, text: edit.text };
}

function sameElemType(a, b) {
  const ea = elemType(a);
  const eb = elemType(b);
  if (ea === eb) return true;
  const ca = CANON_ELEM_TYPE.get(ea);
  return ca !== undefined && ca === CANON_ELEM_TYPE.get(eb);
}

// #10197: mirror deref_int_width_of so _OWORD recognizes both int128_t
// spellings while same-size float/double accesses retain their casts.
const DEREF_INT_WIDTH = new Map(ELEM_SIZE);
DEREF_INT_WIDTH.delete('float');
DEREF_INT_WIDTH.delete('double');

// #10197, OUT-R9-002 (wasm-phase13-ida-pointers-full-parity.test.mjs):
// As in compatible_deref, only a display marker like _DWORD may inherit
// signedness. ((int32_t *)p)[1] >> 2 must stay signed on uint32_t *p.
function compatibleDeref(cast, declared, reexecutable) {
  if (sameElemType(cast, declared)) return true;
  if (reexecutable || !/^_(?:BYTE|WORD|DWORD|QWORD|OWORD)$/.test(cast)) return false;
  return DEREF_INT_WIDTH.get(cast) === DEREF_INT_WIDTH.get(declared);
}

function isByteElem(t) {
  return DEREF_INT_WIDTH.get(elemType(t)) === 1;
}

function matchParen(s, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let start = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === sep) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function stripOuterParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && matchParen(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

function parseIntLiteral(s) {
  const m = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(s.trim());
  if (!m) return null;
  try {
    return BigInt(m[1]);
  } catch {
    return null;
  }
}

function findIdentPositions(code, name) {
  const out = [];
  let quote = null;
  const len = name.length;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (code.startsWith(name, i) && !isIdentChar(code[i - 1]) && !isIdentChar(code[i + len])) {
      // Do not treat struct member names `.name` or `->name` as variable references.
      let p = i - 1;
      while (p >= 0 && code[p] === ' ') p--;
      if (p >= 0 && (code[p] === '.' || (code[p] === '>' && code[p - 1] === '-'))) continue;
      out.push(i);
      i += len - 1;
    }
  }
  return out;
}

function containsIdent(code, name) {
  return findIdentPositions(code, name).length > 0;
}

function isSimpleAtom(s) {
  return /^(?:[A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+[uUlL]*|\d+[uUlL]*)$/.test(s.trim());
}

function isUnaryExpr(s) {
  const t = s.trim();
  if (!t) return false;
  if (isSimpleAtom(t)) return true;
  if (t.startsWith('(')) {
    const close = matchParen(t, 0);
    if (close === t.length - 1) return true;
    // Cast expression `(type)unary`
    const inner = t.slice(1, close).trim();
    if (/^[A-Za-z_][\w\s*]*$/.test(inner)) return isUnaryExpr(t.slice(close + 1));
    return false;
  }
  if (/^(?:\*|&|!|~|\+\+|--|-|\+)/.test(t)) return isUnaryExpr(t.replace(/^(?:\+\+|--|[*&!~+-])\s*/, ''));
  // Call or subscript or member access
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(t);
  if (m) {
    let i = m[0].length;
    while (i < t.length) {
      if (t[i] === '(' || t[i] === '[') {
        const openCh = t[i];
        const closeCh = openCh === '(' ? ')' : ']';
        let d = 0;
        let q = null;
        let j = i;
        for (; j < t.length; j++) {
          const c = t[j];
          if (q) { if (c === '\\') { j++; continue; } if (c === q) q = null; continue; }
          if (c === '"' || c === "'") { q = c; continue; }
          if (c === openCh) d++;
          else if (c === closeCh && --d === 0) break;
        }
        if (j >= t.length) return false;
        i = j + 1;
      } else if (t[i] === '.' || t.startsWith('->', i)) {
        i += t[i] === '.' ? 1 : 2;
        const f = /^[A-Za-z_][A-Za-z0-9_]*/.exec(t.slice(i));
        if (!f) return false;
        i += f[0].length;
      } else {
        return false;
      }
    }
    return true;
  }
  return false;
}

/* ── signature & declaration parsing ────────────────────────────────── */

function findFunctionSpan(recs) {
  let sigIdx = -1;
  let openIdx = -1;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    const code = (r.code ?? '').trim();
    const isKrInlineBrace = /\)\s*\{$/.test(code);
    const sigPart = isKrInlineBrace ? code.replace(/\s*\{$/, '').trim() : code;
    const isSig = r.kind === 'sig'
      || (/^[A-Za-z_][\w\s*:<>,~()&'\[\]-]*\s*\(.*\)$/.test(sigPart)
          && !KEYWORDS.has(sigPart.split(/[\s(]/)[0])
          && !sigPart.endsWith(';'));
    if (!isSig) continue;
    if (isKrInlineBrace) {
      sigIdx = i;
      openIdx = i;
      break;
    }
    let j = i + 1;
    while (j < recs.length && (recs[j].removed || recs[j].blank)) j++;
    if (j < recs.length && recs[j].code === '{') {
      sigIdx = i;
      openIdx = j;
      break;
    }
    if (r.kind === 'sig') return null;
  }
  if (sigIdx < 0 || openIdx < 0) return null;

  let closeIdx = -1;
  for (let i = recs.length - 1; i > openIdx; i--) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    if (r.code === '}') { closeIdx = i; break; }
  }
  if (closeIdx < 0) return null;
  return { sigIdx, openIdx, closeIdx };
}

function parseSignature(rawCode) {
  const code = String(rawCode ?? '').replace(/\s*\{\s*$/, '');
  const parens = findSigParamParens(code);
  if (!parens) return null;
  const { open, close } = parens;
  const head = code.slice(0, open).trim();
  let ret;
  let name;
  const thunkM = /^(.*?)((?:non-)?virtual\s+thunk\s+to\s+.+)$/.exec(head);
  if (thunkM) {
    ret = normType(thunkM[1].replace(/\b(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s*/g, ''));
    name = thunkM[2].trim();
  } else {
    const tmplM = /^((?:(?:static|inline|extern|const|unsigned|signed|struct|class|enum)\s+)*(?:long\s+long|__int(?:8|16|32|64|128)|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\*+\s*|\s+))([A-Za-z_][\w:~<>\s,()*&'\[\]]*::(?:operator(?:\(\)|\[\]|->|==|!=|<=|>=|[+\-*/%=<>!&|^~]+)|[A-Za-z_~][\w~<>\s,*&'\[\]]*)|[A-Za-z_][\w:~<>]*)$/.exec(head);
    const m = tmplM || /^(.*?)([A-Za-z_][A-Za-z0-9_:~<>]*)$/.exec(head);
    if (!m) return null;
    ret = normType(m[1].replace(/\b(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s*/g, ''));
    name = m[2].trim();
  }
  const params = [];
  const inner = code.slice(open + 1, close).trim();
  if (inner && inner !== 'void') {
    for (const raw of splitTop(inner, ',')) {
      const p = raw.trim();
      if (p === '...') return null; // variadic: bail
      const arrPtrM = /^(.*?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*((?:\[\s*\d+\s*\])+)$/.exec(p);
      if (arrPtrM) {
        const elemType = normType(arrPtrM[1]);
        const dims = [...arrPtrM[3].matchAll(/\[\s*(\d+)\s*\]/g)].map((d) => Number(d[1]));
        params.push({ name: arrPtrM[2], type: normType(`${elemType} *`), raw: p, arrayPtr: { elemType, dims } });
        continue;
      }
      const fnPtrM = /^(.*?)\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\([^)]*\)$/.exec(p);
      if (fnPtrM) {
        params.push({ name: fnPtrM[2], type: 'void *', raw: p, isFuncPtr: true });
        continue;
      }
      const arrParamM = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)\s*((?:\[\s*\d*\s*\])+)$/.exec(p);
      if (arrParamM) {
        const elemType = normType(arrParamM[1]);
        const dims = [...arrParamM[3].matchAll(/\[\s*(\d*)\s*\]/g)].map((d) => (d[1] ? Number(d[1]) : 0));
        const fixedDims = dims.slice(1).filter((d) => d > 0);
        params.push({
          name: arrParamM[2],
          type: normType(`${elemType} *`),
          raw: p,
          arrayPtr: fixedDims.length > 0 ? { elemType, dims: fixedDims } : undefined,
        });
        continue;
      }
      const pm = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/.exec(p);
      if (!pm) return null;
      params.push({ name: pm[2], type: normType(pm[1]), raw: p });
    }
  }
  return { ret, name, params, open, close };
}

function parseLocalDecl(code) {
  // Single-variable declaration: `TYPE NAME;` or `TYPE NAME = INIT;`
  // Also recognizes array declarations like `unsigned __int8 stack_buf[32] = {0};`
  const arrM = /^((?:const\s+)?[A-Za-z_][\w\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\](?:\s*=\s*.*)?;$/.exec(code);
  if (arrM && !KEYWORDS.has(arrM[1].trim().split(/\s+/)[0])) {
    return { kind: 'array', type: normType(arrM[1]), name: arrM[2], init: null };
  }
  const m = /^((?:const\s+)?(?:(?:unsigned|signed)\s+)?(?:long\s+long|[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+char|\s+short|\s+long)?)(?:\s*\*+\s*|\s+))([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?;$/.exec(code);
  if (!m) return null;
  const firstWord = m[1].trim().split(/[\s*]/)[0];
  if (KEYWORDS.has(firstWord)) return null;
  const type = normType(m[1]);
  const name = m[2];
  const init = m[3] !== undefined ? m[3].trim() : null;
  // Reject multi-declarator lines (top-level comma in init)
  if (init && splitTop(init, ',').length > 1) return null;
  return { kind: type.endsWith('*') ? 'ptr' : 'scalar', type, name, init };
}

/* ── additive expression & divisibility algebra ─────────────────────── */

/**
 * Splits a top-level additive expression into signed terms:
 *   `a + b - c` -> [{ sign: '+', expr: 'a' }, { sign: '+', expr: 'b' }, { sign: '-', expr: 'c' }]
 * Respects parentheses and never splits unary +/- or operators inside parens.
 * If the entire expression is wrapped in parens, unwraps them first.
 */
function splitAdditiveTerms(rawExpr) {
  const s = stripOuterParens(rawExpr);
  if (!s) return null;
  const terms = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  let curSign = '+';

  // Leading unary +/-
  let i = 0;
  if (s[0] === '+' || s[0] === '-') {
    curSign = s[0];
    i = 1;
    while (i < s.length && s[i] === ' ') i++;
    start = i;
  }

  for (; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth === 0 && (c === '+' || c === '-')) {
      // Skip ++, --, ->
      if (s[i + 1] === c || (c === '-' && s[i + 1] === '>')) { i++; continue; }
      // Check if this is binary (preceded by an operand end, not another operator)
      const prev = s.slice(start, i).trim();
      if (!prev) continue;
      if (/[+\-*/%&|^!<>=?:,(~]$/.test(prev)) continue;
      terms.push({ sign: curSign, expr: prev });
      curSign = c;
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (!tail) return null;
  terms.push({ sign: curSign, expr: tail });

  // Flatten any parenthesized additive sub-term `(a + b)` with `+` sign
  const flat = [];
  for (const t of terms) {
    const inner = stripOuterParens(t.expr);
    if (inner !== t.expr && t.sign === '+') {
      const sub = splitAdditiveTerms(inner);
      if (sub && sub.length > 1) {
        flat.push(...sub);
        continue;
      }
    }
    flat.push(t);
  }
  return flat;
}

/**
 * Splits a top-level expression around a binary operator (like `*` or `<<`),
 * returning `[lhs, rhs]` if that operator is the ONLY top-level low-precedence op.
 */
function hasLowerPrecThanMul(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth === 0) {
      if (c === '?' || c === ':' || c === ',' || c === '|' || c === '&' || c === '^' || c === '=' || c === '<' || c === '>') {
        // Allow unary `&` at start
        if (c === '&' && i === 0) continue;
        return true;
      }
      if ((c === '+' || c === '-') && i > 0) {
        if (s[i + 1] === c || (c === '-' && s[i + 1] === '>')) { i++; continue; }
        const prev = s.slice(0, i).trim();
        if (prev && !/[+\-*/%&|^!<>=?:,(~]$/.test(prev)) return true;
      }
    }
  }
  return false;
}

function splitTopBinaryOp(rawExpr, op) {
  const s = stripOuterParens(rawExpr);
  let depth = 0;
  let quote = null;
  let found = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth === 0 && s.startsWith(op, i)) {
      // Avoid matching `<=` for `<`, or `*` as unary deref
      if (op === '*') {
        const prev = s.slice(0, i).trim();
        if (!prev || /[+\-*/%&|^!<>=?:,(~]$/.test(prev)) continue;
      }
      if (op === '<<' && s[i + 2] === '=') continue;
      found = i;
      break;
    }
  }
  if (found < 0) return null;
  const lhs = s.slice(0, found).trim();
  const rhs = s.slice(found + op.length).trim();
  if (!lhs || !rhs) return null;
  return [lhs, rhs];
}

function hasLowerPrecThanShift(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth === 0) {
      if (c === '?' || c === ':' || c === ',' || c === '|' || c === '&' || c === '^' || c === '=') return true;
      if ((c === '<' || c === '>') && s[i + 1] !== c && s[i - 1] !== c && !(c === '>' && s[i - 1] === '-')) return true;
    }
  }
  return false;
}

function isSafe64OrSignedExpr(expr, varTypes, depth = 0) {
  if (depth > 6) return false;
  const t = stripOuterParens(expr);
  const castM = /^\(\s*(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t|uintptr_t|ptrdiff_t|ssize_t|unsigned\s+long(?:\s+long)?|long(?:\s+long)?|signed(?:\s+int)?|int|int32_t|__int32)\s*\)\s*(.+)$/.exec(t);
  if (castM && isUnaryExpr(castM[1].trim())) {
    return true;
  }
  if (/^\*\(\s*(?:const\s+)?(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t|uintptr_t|ptrdiff_t|ssize_t|unsigned\s+long(?:\s+long)?|long(?:\s+long)?|signed(?:\s+int)?|int|int32_t|__int32|_QWORD)\s*\*\s*\)/.test(t)) {
    return true;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
    const ty = varTypes.get(t);
    if (!ty) return false;
    return INT64_TYPE_RE.test(ty)
      || SIGNED32_TYPE_RE.test(ty)
      || /^(?:signed(?:\s+int)?|long(?:\s+long)?|unsigned\s+long(?:\s+long)?|size_t|ptrdiff_t|ssize_t)$/.test(ty);
  }
  if (parseIntLiteral(t) !== null) return true;
  if (/^sizeof\s*\([^()]+\)$/.test(t)) return true;
  const addTerms = splitAdditiveTerms(t);
  if (addTerms && addTerms.length > 1) {
    return addTerms.every((term) => isSafe64OrSignedExpr(term.expr, varTypes, depth + 1));
  }
  const sh = splitTopBinaryOp(t, '<<');
  if (sh) {
    const k = parseIntLiteral(sh[1]);
    if (k !== null && k >= 0n && k < 64n) return isSafe64OrSignedExpr(sh[0], varTypes, depth + 1);
  }
  if (!hasLowerPrecThanMul(t)) {
    const mul = splitTopBinaryOp(t, '*');
    if (mul) {
      return isSafe64OrSignedExpr(mul[0], varTypes, depth + 1)
        && isSafe64OrSignedExpr(mul[1], varTypes, depth + 1);
    }
  }
  return false;
}

function isSafeAnyIntExpr(expr, varTypes) {
  if (isSafe64OrSignedExpr(expr, varTypes)) return true;
  const t = stripOuterParens(expr);
  if (ANY_INT_CAST_RE.test(t)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
    const ty = varTypes.get(t);
    if (!ty) return false;
    return UNSIGNED32_TYPE_RE.test(ty) || INT_RET_RE.test(ty);
  }
  return false;
}

function stripRedundantU64Cast(expr, varTypes) {
  const t = stripOuterParens(expr);
  const m = /^\(\s*(?:unsigned\s+__int64|uint64_t|uint64|size_t)\s*\)\s*(.+)$/.exec(t);
  if (!m) return t;
  const inner = stripOuterParens(m[1]);
  if (!isUnaryExpr(m[1].trim())) return t;
  if (/^\(\s*(?:int|unsigned\s+int|int32_t|uint32_t|short|unsigned\s+short)\s*\)\s*[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
    return inner;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
    const ty = varTypes.get(inner);
    if (ty && (INT64_TYPE_RE.test(ty) || SIGNED32_TYPE_RE.test(ty) || UNSIGNED32_TYPE_RE.test(ty))) {
      return inner;
    }
  }
  return t;
}

function log2BigInt(n) {
  if (n <= 0n || (n & (n - 1n)) !== 0n) return -1n;
  let k = 0n;
  let v = n;
  while (v > 1n) { v >>= 1n; k++; }
  return k;
}

function needsParensInAdd(expr) {
  const t = expr.trim();
  if (isUnaryExpr(t)) return false;
  // Multiplicative expressions bind tighter than +/-
  if (!hasLowerPrecThanMul(t)) return false;
  return true;
}

/**
 * Divides a single byte-offset term by `D` (BigInt, element size in bytes).
 * Returns `{ expr, isZero }` on exact semantic divisibility, or `null` if not provably divisible.
 */
function parseScaleConstOrSizeof(rawExpr) {
  const t = stripOuterParens(rawExpr);
  const lit = parseIntLiteral(t);
  if (lit !== null) {
    return { val: lit, is64: LIT_64_SUFFIX_RE.test(t) };
  }
  const sm = /^sizeof\s*\(\s*([^()]+)\s*\)$/.exec(t);
  if (sm) {
    const inner = sm[1].trim().replace(/\s+/g, ' ');
    if (!inner || inner.endsWith('*')) return null;
    const elem = elemType(inner);
    const sz = ELEM_SIZE.get(elem) ?? ELEM_SIZE.get(inner);
    if (sz) return { val: BigInt(sz), is64: true };
  }
  return null;
}

function divideTermBySize(rawTerm, D, varTypes) {
  const term = stripOuterParens(rawTerm);
  if (D === 1n) {
    const lit = parseIntLiteral(term);
    if (lit === 0n) return { expr: '0', isZero: true };
    return { expr: term, isZero: false };
  }

  // 1. Constant literal or standalone `sizeof(T)` (1:1 with C++ divide_scaled_term_an/_rw)
  const cVal = parseScaleConstOrSizeof(term);
  if (cVal !== null) {
    if (cVal.val % D !== 0n) return null;
    const q = cVal.val / D;
    return { expr: q.toString(), isZero: q === 0n };
  }

  // 2. Left shift: `E << s` (only if no lower-precedence op outside)
  const sh = !hasLowerPrecThanShift(term) ? splitTopBinaryOp(term, '<<') : null;
  if (sh) {
    const [lhs, rhs] = sh;
    const shiftAmt = parseIntLiteral(rhs);
    if (shiftAmt !== null && shiftAmt >= 0n && shiftAmt < 64n && isSafe64OrSignedExpr(lhs, varTypes)) {
      const logD = log2BigInt(D);
      if (logD >= 0n && shiftAmt >= logD) {
        const rem = shiftAmt - logD;
        if (rem === 0n) {
          return { expr: stripRedundantU64Cast(lhs, varTypes), isZero: false };
        }
        const lhsStr = isUnaryExpr(lhs) ? lhs : `(${lhs})`;
        return { expr: `(${lhsStr} << ${rem})`, isZero: false };
      }
    }
  }

  // 3. Product: `E * K`, `K * E`, `E * sizeof(T)`, or `sizeof(T) * E` (only if no lower-precedence op)
  if (!hasLowerPrecThanMul(term)) {
    const mul = splitTopBinaryOp(term, '*');
    if (mul) {
      const [lhs, rhs] = mul;
      const rhsC = parseScaleConstOrSizeof(rhs);
      if (rhsC !== null && rhsC.val > 0n && rhsC.val % D === 0n
          && (isSafe64OrSignedExpr(lhs, varTypes) || (rhsC.is64 && isSafeAnyIntExpr(lhs, varTypes)))) {
        const q = rhsC.val / D;
        if (q === 1n) return { expr: stripRedundantU64Cast(lhs, varTypes), isZero: false };
        const lhsStr = isUnaryExpr(lhs) ? lhs : `(${lhs})`;
        return { expr: `${lhsStr} * ${rhsC.is64 ? `${q}ULL` : q}`, isZero: false };
      }
      const lhsC = parseScaleConstOrSizeof(lhs);
      if (lhsC !== null && lhsC.val > 0n && lhsC.val % D === 0n
          && (isSafe64OrSignedExpr(rhs, varTypes) || (lhsC.is64 && isSafeAnyIntExpr(rhs, varTypes)))) {
        const q = lhsC.val / D;
        if (q === 1n) return { expr: stripRedundantU64Cast(rhs, varTypes), isZero: false };
        const rhsStr = isUnaryExpr(rhs) ? rhs : `(${rhs})`;
        return { expr: `${rhsStr} * ${lhsC.is64 ? `${q}ULL` : q}`, isZero: false };
      }
    }
  }

  return null;
}

/**
 * Divides a list of signed offset terms `[{ sign, expr }]` by `D` (BigInt).
 * Returns `{ text, isZero, termCount }` or `null` if any term is not cleanly divisible.
 */
const SAFE_SCALED_VAR_TYPE_RE = /^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t|int|int32_t|int32|__int32|signed|signed\s+int|long|long\s+long|unsigned\s+long|unsigned\s+long\s+long|size_t|ptrdiff_t|ssize_t)$/;
const ANY_INT_VAR_TYPE_RE = /^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t|int|int32_t|int32|__int32|signed|signed\s+int|long|long\s+long|unsigned\s+long|unsigned\s+long\s+long|size_t|ptrdiff_t|ssize_t|uint32_t|uint32|unsigned\s+int|unsigned|_DWORD|uint16_t|uint16|unsigned\s+short|short|int16_t|int16|uint8_t|uint8|unsigned\s+char|int8_t|int8|signed\s+char|char)$/;
const SAFE_SCALED_CAST_RE = /^(?:int64_t|uint64_t|uint64|size_t|uintptr_t|ptrdiff_t|long|long\s+long|unsigned\s+long|unsigned\s+long\s+long|int|int32_t)$/;

function isSafeScaledIdx(expr, varTypes, allowU32With64Scale = false, depth = 0) {
  if (depth > 8) return false;
  let t = stripOuterParens(expr);
  if (!t) return false;
  let hasSafeCast = false;
  while (t.length >= 5 && t.startsWith('(')) {
    const cl = matchParen(t, 0);
    if (cl < 2 || cl + 1 >= t.length) break;
    const cty = t.slice(1, cl).trim();
    const okCty = SAFE_SCALED_CAST_RE.test(cty) || (allowU32With64Scale && ANY_INT_VAR_TYPE_RE.test(cty));
    if (!okCty) return false;
    hasSafeCast = true;
    t = stripOuterParens(t.slice(cl + 1));
  }
  if (!t) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
    if (hasSafeCast) return true;
    const ty = varTypes.get(t);
    if (!ty) return false;
    return allowU32With64Scale ? ANY_INT_VAR_TYPE_RE.test(ty) : SAFE_SCALED_VAR_TYPE_RE.test(ty);
  }
  if (!allowU32With64Scale) return false;
  if (depth > 0 && parseIntLiteral(t) !== null) return true;
  // Reject calls, derefs, subscripts, member access, side effects, strings, ternary, comparisons
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '[' || c === ']' || c === '.' || c === '?' || c === ':' || c === ',' ||
        c === '"' || c === '\'' || c === '=' || c === '!') return false;
    if (c === '(' && i > 0) {
      let q = i;
      while (q > 0 && /\s/.test(t[q - 1])) q--;
      if (q > 0 && isIdentChar(t[q - 1])) return false;
    }
    if (c === '+' && i + 1 < t.length && t[i + 1] === '+') return false;
    if (c === '-' && i + 1 < t.length && (t[i + 1] === '-' || t[i + 1] === '>')) return false;
  }
  const splitLowest = (op1, op2) => {
    let dp = 0;
    let found = -1;
    let flen = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (c === '(') { dp++; continue; }
      if (c === ')') { dp--; continue; }
      if (dp !== 0 || i === 0) continue;
      let q = i;
      while (q > 0 && /\s/.test(t[q - 1])) q--;
      if (q === 0 || (!isIdentChar(t[q - 1]) && t[q - 1] !== ')')) continue;
      const matchOp = (op) => {
        if (!op) return 0;
        if (i + op.length > t.length || !t.startsWith(op, i)) return 0;
        if (op.length === 1 && i + 1 < t.length && t[i + 1] === op[0]) return 0;
        return op.length;
      };
      const l1 = matchOp(op1);
      const l2 = l1 ? 0 : matchOp(op2);
      const ml = l1 || l2;
      if (ml > 0) { found = i; flen = ml; i += ml - 1; }
    }
    if (found <= 0) return null;
    const ol = t.slice(0, found).trim();
    const orhs = t.slice(found + flen).trim();
    return (ol && orhs) ? [ol, orhs] : null;
  };
  const sp = splitLowest('|', null) || splitLowest('^', null) ||
             splitLowest('&', null) || splitLowest('<<', '>>') ||
             splitLowest('+', '-') || splitLowest('*', '/') ||
             splitLowest('%', null);
  if (sp) {
    return isSafeScaledIdx(sp[0], varTypes, true, depth + 1) &&
           isSafeScaledIdx(sp[1], varTypes, true, depth + 1);
  }
  if ((t[0] === '-' || t[0] === '+' || t[0] === '~') && t.length > 1) {
    return isSafeScaledIdx(t.slice(1), varTypes, true, depth + 1);
  }
  return false;
}

function divideScaledTerm(rawTerm, D, varTypes) {
  const baseDiv = divideTermBySize(rawTerm, D, varTypes);
  if (baseDiv) return baseDiv;
  if (D <= 1n) return null;
  const term = stripOuterParens(rawTerm);
  if (!hasLowerPrecThanMul(term)) {
    const mul = splitTopBinaryOp(term, '*');
    if (mul) {
      const [lhs, rhs] = mul;
      const lClean = stripOuterParens(lhs);
      const rClean = stripOuterParens(rhs);
      const emitScaled = (idxExpr, k, is64Scale) => {
        if (k <= 0n || k % D !== 0n) return null;
        if (!isSafeScaledIdx(idxExpr, varTypes, is64Scale)) return null;
        const cleanIdx = stripRedundantU64Cast(idxExpr, varTypes);
        const q = k / D;
        if (q === 1n) return { expr: cleanIdx, isZero: false };
        const idxStr = isUnaryExpr(cleanIdx) ? cleanIdx : `(${cleanIdx})`;
        return { expr: `${idxStr} * ${is64Scale ? `${q}ULL` : q}`, isZero: false };
      };
      const rC = parseScaleConstOrSizeof(rClean);
      if (rC !== null) {
        const res = emitScaled(lhs, rC.val, rC.is64);
        if (res) return res;
      }
      const lC = parseScaleConstOrSizeof(lClean);
      if (lC !== null) {
        const res = emitScaled(rhs, lC.val, lC.is64);
        if (res) return res;
      }
    }
  }
  const sh = splitTopBinaryOp(term, '<<');
  if (sh) {
    const [lhs, rhs] = sh;
    const shiftAmt = parseIntLiteral(stripOuterParens(rhs));
    if (shiftAmt !== null && shiftAmt > 0n && shiftAmt < 64n && (1n << shiftAmt) === D && isSafeScaledIdx(lhs, varTypes, false)) {
      return { expr: stripOuterParens(lhs), isZero: false };
    }
  }
  return null;
}

function divideScaledOffsets(offsetTerms, D, varTypes) {
  const base = divideOffsetsBySize(offsetTerms, D, varTypes);
  if (base) return base;
  if (D <= 1n || offsetTerms.length === 0) return null;
  const parts = [];
  let constAcc = 0n;
  let hasConst = false;
  for (const { sign, expr } of offsetTerms) {
    const div = divideScaledTerm(expr, D, varTypes);
    if (!div) return null;
    if (div.isZero) continue;
    const asLit = parseIntLiteral(div.expr);
    if (asLit !== null) {
      constAcc += sign === '-' ? -asLit : asLit;
      hasConst = true;
    } else {
      parts.push({ sign, expr: div.expr });
    }
  }
  if (hasConst && constAcc !== 0n) {
    if (constAcc < 0n) parts.push({ sign: '-', expr: (-constAcc).toString() });
    else parts.push({ sign: '+', expr: constAcc.toString() });
  }
  if (parts.length === 0) return { text: '0', isZero: true, termCount: 0, leadSign: '+' };
  const text = parts.map((p, i) => (i === 0 ? (p.sign === '-' ? `-${p.expr}` : p.expr) : `${p.sign === '-' ? ' - ' : ' + '}${p.expr}`)).join('');
  return { text, isZero: false, termCount: parts.length, leadSign: parts[0].sign, parts };
}

function divideOffsetsBySize(offsetTerms, D, varTypes) {
  if (offsetTerms.length === 0) return { text: '0', isZero: true, termCount: 0, leadSign: '+' };
  const parts = [];
  let constAcc = 0n;
  let hasConst = false;

  for (const { sign, expr } of offsetTerms) {
    const div = divideTermBySize(expr, D, varTypes);
    if (!div) return null;
    if (div.isZero) continue;
    const asLit = parseIntLiteral(div.expr);
    if (asLit !== null) {
      constAcc += sign === '-' ? -asLit : asLit;
      hasConst = true;
    } else {
      parts.push({ sign, expr: div.expr });
    }
  }
  if (hasConst && constAcc !== 0n) {
    if (constAcc < 0n) parts.push({ sign: '-', expr: (-constAcc).toString() });
    else parts.push({ sign: '+', expr: constAcc.toString() });
  }
  if (parts.length === 0) return { text: '0', isZero: true, termCount: 0, leadSign: '+' };

  let text = '';
  for (let i = 0; i < parts.length; i++) {
    const { sign, expr } = parts[i];
    const wrapped = needsParensInAdd(expr) ? `(${expr})` : expr;
    if (i === 0) {
      text = sign === '-' ? `-${wrapped}` : wrapped;
    } else {
      text += ` ${sign} ${wrapped}`;
    }
  }
  return { text, isZero: false, termCount: parts.length, leadSign: parts[0].sign, parts };
}

/**
 * Formats `base + offsets` given `divided` from `divideOffsetsBySize`.
 */
function formatPtrAdd(base, divided) {
  if (divided.isZero) return base;
  let out = base;
  for (const { sign, expr } of divided.parts) {
    const wrapped = needsParensInAdd(expr) ? `(${expr})` : expr;
    out += ` ${sign} ${wrapped}`;
  }
  return out;
}

/**
 * Extracts `X` from an additive address expression `addrExpr`.
 * Returns `{ offsetTerms, basePos }` if `X` appears ONCE at top-level with `+` sign
 * and does NOT appear inside any other term; otherwise `null`.
 */
function c11ElemType(elem) {
  if (elem === '_BYTE' || elem === 'unsigned __int8' || elem === 'uint8' || elem === 'unsigned char') return 'uint8_t';
  if (elem === '__int8' || elem === 'signed char') return 'int8_t';
  if (elem === '_WORD' || elem === 'unsigned __int16' || elem === 'uint16' || elem === 'unsigned short') return 'uint16_t';
  if (elem === '__int16' || elem === 'short') return 'int16_t';
  if (elem === '_DWORD' || elem === 'unsigned __int32' || elem === 'uint32' || elem === 'unsigned int') return 'uint32_t';
  if (elem === '__int32' || elem === 'int32' || elem === 'int') return 'int32_t';
  if (elem === '_QWORD' || elem === 'unsigned __int64' || elem === 'uint64_t' || elem === 'uint64'
      || elem === 'unsigned long' || elem === 'unsigned long long'
      || elem === 'uintptr_t' || elem === 'size_t') return 'uint64_t';
  if (elem === '__int64' || elem === 'long' || elem === 'long long') return 'int64_t';
  if (elem === '_OWORD' || elem === 'unsigned __int128' || elem === '__int128'
      || elem === 'uint128_t' || elem === 'int128' || elem === 'int128_t') return 'uint128';
  return elem;
}

function unwrapU64Cast(expr) {
  let t = stripOuterParens(expr);
  for (;;) {
    const m = U64_CAST_PREFIX_RE.exec(t);
    if (!m) break;
    const rest = t.slice(m[0].length).trim();
    if (!isUnaryExpr(rest)) break;
    t = stripOuterParens(rest);
  }
  return t;
}

function decomposeAddrExpr(addrExpr, X) {
  const unwrapped = unwrapU64Cast(addrExpr);
  const terms = splitAdditiveTerms(unwrapped);
  if (!terms) return null;
  let foundIdx = -1;
  for (let i = 0; i < terms.length; i++) {
    const t = unwrapU64Cast(terms[i].expr);
    if (t === X) {
      if (terms[i].sign !== '+' || foundIdx >= 0) return null;
      foundIdx = i;
    } else if (containsIdent(terms[i].expr, X)) {
      return null;
    }
  }
  if (foundIdx < 0) return null;
  const offsetTerms = terms.filter((_, idx) => idx !== foundIdx);
  return { offsetTerms };
}

/* ── occurrence scanner for a single record ─────────────────────────── */

function findDerefAndCastSpans(code) {
  const wasmSpans = code.includes('128') ? null : ptrScanSpansWasm(code, elemType);
  if (wasmSpans !== null) return wasmSpans;
  const spans = [];
  // Match `*(TYPE *)` and `(TYPE *)` (not preceded by another identifier char)
  DEREF_CAST_RE.lastIndex = 0;
  let m;
  while ((m = DEREF_CAST_RE.exec(code)) !== null) {
    const isDeref = m[1] === '*';
    const rawType = m[2].replace(/\s+/g, ' ').trim();
    const start = m.index;
    const afterCast = m.index + m[0].length;
    if (afterCast >= code.length) continue;

    // Make sure `(` was not a function call like `foo(int *)`
    if (!isDeref && start > 0 && isIdentChar(code[start - 1])) continue;
    // Skip function pointer casts like `((void (*)(...))a1)` — handled because `(*)` won't match `CAST_PTR_TYPE_SRC * )`
    // Skip harmless `(unsigned __int64)` / `(uintptr_t)` cast prefix immediately after `*(T *)` or `(T *)`
    let opStart = afterCast;
    for (;;) {
      const u64m = U64_CAST_PREFIX_RE.exec(code.slice(opStart));
      if (!u64m) break;
      opStart += u64m[0].length;
    }
    if (opStart >= code.length) continue;

    // Determine operand extent
    let opEnd = -1;
    let parenthesized = false;
    if (code[opStart] === '(') {
      const close = matchParen(code, opStart);
      if (close < 0) continue;
      // Check if followed by postfix ops `[`, `(`, `.`, `->`
      if (close + 1 < code.length && /[\[(.]/.test(code[close + 1])) continue;
      opEnd = close + 1;
      parenthesized = true;
    } else {
      const idM = /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(opStart));
      if (!idM) continue;
      const afterId = opStart + idM[0].length;
      // Do not match if followed by `[`, `(`, `.`, `->`, `++`, `--`
      const rest = code.slice(afterId);
      if (/^\s*(?:[\[(.]|->|\+\+|--)/.test(rest)) continue;
      opEnd = afterId;
    }

    spans.push({
      kind: isDeref ? 'deref' : 'cast',
      start,
      end: opEnd,
      opStart,
      opEnd,
      rawType,
      elem: elemType(rawType),
      isConst: /^const\s+/.test(rawType),
      operand: code.slice(opStart, opEnd),
      parenthesized,
    });
  }
  return spans;
}

function parseFormatPtrSpecs(fmtText, lits, stringAt = null) {
  let raw = fmtText.trim();
  const litM = /^__hexlit(\d+)__$/.exec(raw);
  if (litM && Array.isArray(lits)) raw = lits[Number(litM[1])] || '';
  if (typeof stringAt === 'function') {
    const globM = /^&global_([0-9A-Fa-f]+)$/.exec(raw);
    if (globM) {
      const resolved = stringAt(BigInt(`0x${globM[1]}`));
      if (typeof resolved === 'string') raw = JSON.stringify(resolved);
    }
  }
  if (!raw.startsWith('"') || !raw.endsWith('"')) return null;
  const body = raw.slice(1, -1);
  const out = [];
  let argOffset = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    if (body[i] !== '%') continue;
    i++;
    if (body[i] === '%') continue;
    // flags
    while (i < body.length && /[-+ #0']/.test(body[i])) i++;
    // width
    if (body[i] === '*') { argOffset++; i++; }
    else { while (i < body.length && /[0-9]/.test(body[i])) i++; }
    // precision
    if (body[i] === '.') {
      i++;
      if (body[i] === '*') { argOffset++; i++; }
      else { while (i < body.length && /[0-9]/.test(body[i])) i++; }
    }
    // length modifier
    while (i < body.length && /[hljztL]/.test(body[i])) i++;
    const conv = body[i];
    if (!conv) break;
    if (conv === 's') out.push({ offset: argOffset, kind: 'char' });
    else if (conv === 'p' || conv === 'n') out.push({ offset: argOffset, kind: 'void' });
    argOffset++;
  }
  return out.length > 0 ? out : null;
}

function findLibcCalls(code, lits = null, stringAt = null) {
  const calls = [];
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const fn = m[1];
    const baseSpec = LIBC_PTR_ARGS.get(fn);
    if (!baseSpec) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    if (close < 0) continue;
    const argStr = code.slice(open + 1, close);
    const args = [];
    let depth = 0;
    let quote = null;
    let segStart = open + 1;
    for (let i = open + 1; i <= close; i++) {
      const c = code[i];
      if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (i < close && (c === '(' || c === '[' || c === '{')) depth++;
      else if (i < close && (c === ')' || c === ']' || c === '}')) depth--;
      else if (i === close || (depth === 0 && c === ',')) {
        const raw = code.slice(segStart, i);
        const leadSpaces = /^\s*/.exec(raw)[0].length;
        const trimmed = raw.trim();
        args.push({
          index: args.length,
          start: segStart + leadSpaces,
          end: segStart + leadSpaces + trimmed.length,
          text: trimmed,
        });
        segStart = i + 1;
      }
    }
    let spec = baseSpec;
    const fmtIdx = PRINTF_FMT_ARG.get(fn);
    if (fmtIdx !== undefined && fmtIdx < args.length) {
      const fmtSpecs = parseFormatPtrSpecs(args[fmtIdx].text, lits, stringAt);
      if (fmtSpecs) {
        spec = { ...baseSpec };
        for (const fs of fmtSpecs) {
          const targetIdx = fmtIdx + 1 + fs.offset;
          if (targetIdx < args.length && !spec[targetIdx]) {
            spec[targetIdx] = fs.kind;
          }
        }
      }
    }
    calls.push({ fn, spec, open, close, args, argStr });
  }
  return calls;
}

function isSimplePointerSourceRhs(rhs, existingPtrs, candidates) {
  const t = rhs.trim();
  if (t === '0' || t === 'NULL') return { kind: 'null' };
  // Explicit pointer cast `(T *)...`
  const castM = SIMPLE_PTR_CAST_RE.exec(t);
  if (castM && isUnaryExpr(castM[2])) return { kind: 'cast', elem: elemType(castM[1]) };
  // Unwrap harmless `(unsigned __int64)` / `(uintptr_t)` cast
  const uncast = unwrapU64Cast(t);
  // Allocator or char*-returning libc call: `malloc(...)`, `operator new(...)`, `strchr(...)`, `strstr(...)`
  const opNewM = /^operator\s+new(?:\[\])?\s*\(/.exec(uncast);
  if (opNewM && matchParen(uncast, opNewM[0].length - 1) === uncast.length - 1) {
    return { kind: 'alloc', expr: uncast };
  }
  const allocM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(uncast);
  if (allocM && matchParen(uncast, allocM[1].length) === uncast.length - 1) {
    if (ALLOC_FUNCS.has(allocM[1])) return { kind: 'alloc', expr: uncast };
    if (CHAR_PTR_RET_FUNCS.has(allocM[1])) return { kind: 'charret', expr: uncast };
  }
  // Memory load of 64-bit pointer: `*(_QWORD *)...`, `*(unsigned __int64 *)...`, `*p`, or `p[k]` where `p` is 8-byte ptr
  if (/^\*\(\s*(?:const\s+)?(?:_QWORD|unsigned\s+__int64|__int64|uint64_t|uint64|uintptr_t)\s*\*\s*\)/.test(uncast)) {
    return { kind: 'memload' };
  }
  const ptrLoadM = /^(?:\*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\[[^\]]+\])$/.exec(uncast);
  if (ptrLoadM) {
    const base = ptrLoadM[1] || ptrLoadM[2];
    const ex = existingPtrs.get(base);
    if (ex && ELEM_SIZE.get(ex.elem) === 8) return { kind: 'memload' };
  }
  // Address of global or global + offset: `&global_...` / `(unsigned __int64)&global_... + 40`
  const terms = splitAdditiveTerms(uncast);
  if (terms) {
    for (let i = 0; i < terms.length; i++) {
      if (terms[i].sign !== '+') continue;
      const base = unwrapU64Cast(terms[i].expr);
      if (candidates.has(base) || existingPtrs.has(base)) {
        const rest = terms.filter((_, j) => j !== i);
        if (rest.every((rt) => !containsIdent(rt.expr, base))) {
          return { kind: 'copy', base, offsetTerms: rest };
        }
      }
      if (ADDR_GLOBAL_RE.test(base) || base === 'sp') {
        return { kind: 'addr' };
      }
    }
  }
  return null;
}

/* ── DWARF struct/union field-access rewriting pass ─────────────────── */

const DWARF_FLOAT_ELEM_RE = /^(?:float|double)$/;

function normalizeDwarfTypeMap(raw) {
  if (!raw) return null;
  if (raw instanceof Map) return raw.size > 0 ? raw : null;
  if (typeof raw === 'object') {
    const map = new Map();
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === 'string' && k && v && typeof v === 'object') map.set(k, v);
    }
    return map.size > 0 ? map : null;
  }
  return null;
}

function lookupDwarfStruct(dwarfMap, rawName) {
  if (!dwarfMap || typeof rawName !== 'string' || !rawName) return null;
  const direct = dwarfMap.get(rawName);
  if (direct) return direct;
  const stripped = rawName
    .replace(/^(?:const|volatile)\s+/g, '')
    .replace(/^(?:struct|union|class)\s+/, '')
    .trim();
  return stripped ? (dwarfMap.get(stripped) || null) : null;
}

function extractStructNameFromPtrType(typeStr, dwarfMap) {
  if (typeof typeStr !== 'string' || !dwarfMap) return null;
  const t = normType(typeStr);
  if (!t.endsWith('*') || t.endsWith('**')) return null;
  const base = t.slice(0, -1).trim();
  const isConst = /^const\s+/.test(base);
  const def = lookupDwarfStruct(dwarfMap, base);
  if (!def) return null;
  return { structName: def.name, def, isConst };
}


/* ── Canonical FNV-1a inferred struct helpers (Section 2F #1) ────────── */

function fnv1a32Hex(asciiStr) {
  let h = 0x811c9dc5;
  for (let i = 0; i < asciiStr.length; i++) {
    h ^= asciiStr.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function canonicalFieldKind(cType, isFloat = false, isPtr = false) {
  if (isPtr || /\*\s*$/.test(String(cType || ''))) return 'p';
  const t = String(cType || '').trim();
  if (isFloat || t === 'float' || t === 'double') return 'f';
  if (/^(?:int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|signed\b|int\b|short\b|long\b|char\b)/.test(t)) return 'i';
  return 'u';
}

function inferredFieldCType(size, kind, preferredType = null) {
  if (preferredType && /^(?:u?int(?:8|16|32|64|128)(?:_t)?|int|float|double|char|void\s*\*)$/.test(preferredType.trim())) {
    return preferredType.trim();
  }
  if (kind === 'p') return 'void *';
  if (kind === 'f') return size === 4 ? 'float' : 'double';
  if (kind === 'i') {
    if (size === 1) return 'signed char';
    if (size === 2) return 'short';
    if (size === 4) return 'int';
    if (size === 8) return 'long long';
    if (size === 16) return '__int128';
  }
  if (size === 1) return 'unsigned char';
  if (size === 2) return 'unsigned short';
  if (size === 4) return 'unsigned int';
  if (size === 8) return 'unsigned long long';
  if (size === 16) return 'unsigned __int128';
  return 'unsigned char';
}

export function buildCanonicalInferredStruct(rawFields) {
  if (!Array.isArray(rawFields) || rawFields.length === 0) return null;
  const byOff = new Map();
  for (const f of rawFields) {
    if (!f || !Number.isInteger(f.offset) || f.offset < 0) continue;
    const sz = Number(f.size || 0);
    if (sz <= 0 || ![1, 2, 4, 8, 16].includes(sz)) return null;
    const kind = f.kind || canonicalFieldKind(f.cType || f.type, f.isFloat, f.isPointer);
    const prev = byOff.get(f.offset);
    if (prev) {
      if (prev.size !== sz || prev.kind !== kind) return null;
      continue;
    }
    byOff.set(f.offset, {
      offset: f.offset,
      size: sz,
      kind,
      cType: inferredFieldCType(sz, kind, f.cType),
      name: f.name || `f${f.offset.toString(16)}`,
    });
  }
  const fields = [...byOff.values()].sort((a, b) => a.offset - b.offset);
  if (fields.length === 0) return null;
  for (let i = 1; i < fields.length; i++) {
    if (fields[i - 1].offset + fields[i - 1].size > fields[i].offset) return null;
  }
  const canon = fields.map((f) => `${f.offset}:${f.size}:${f.kind};`).join('');
  const hash8 = fnv1a32Hex(canon);
  const structName = `hex_s_${hash8}`;
  const guard = `HEX_S_${hash8.toUpperCase()}_DEFINED`;
  let needsPacked = false;
  for (const f of fields) {
    const align = f.size;
    if (align > 1 && f.offset % align !== 0) { needsPacked = true; break; }
  }
  const members = [];
  let cur = 0;
  for (const f of fields) {
    if (f.offset > cur) {
      members.push(`unsigned char __pad_${cur.toString(16)}[${f.offset - cur}];`);
      cur = f.offset;
    }
    const ct = inferredFieldCType(f.size, f.kind, f.cType);
    members.push(ct.endsWith('*') ? `${ct}${f.name};` : `${ct} ${f.name};`);
    cur += f.size;
  }
  const head = needsPacked ? `typedef struct __attribute__((packed)) ${structName}` : `typedef struct ${structName}`;
  const lines = [
    `#ifndef ${guard}`,
    `#define ${guard}`,
    `${head} { ${members.join(' ')} } ${structName};`,
    '#endif',
  ];
  return {
    hash8,
    structName,
    byteSize: cur,
    fields,
    typedefText: lines.join('\n'),
  };
}

export function mergeInferredStructLayouts(aLayout, bLayout) {
  if (!aLayout) return bLayout || null;
  if (!bLayout) return aLayout || null;
  const combined = [...(aLayout.fields || []), ...(bLayout.fields || [])];
  return buildCanonicalInferredStruct(combined) || aLayout;
}

function inferredStructToDwarfDef(layout) {
  if (!layout || !layout.structName || !Array.isArray(layout.fields)) return null;
  return {
    name: layout.structName,
    kind: 'struct',
    byteSize: layout.byteSize || 0,
    isInferredHexStruct: true,
    hash8: layout.hash8,
    typedefText: layout.typedefText || null,
    fields: layout.fields.map((f) => ({
      name: f.name || `f${f.offset.toString(16)}`,
      offset: f.offset,
      size: f.size,
      type: f.cType || inferredFieldCType(f.size, f.kind),
      isFloat: f.kind === 'f',
      isPointer: f.kind === 'p',
      isArray: false,
      isStruct: false,
      isBitfield: false,
    })),
  };
}

/* ── Multi-dimensional DWARF field & array resolution ────────────────── */

function computeDimStrides(dims, elemSize) {
  if (!Array.isArray(dims) || dims.length === 0 || !(elemSize > 0)) return null;
  const strides = new Array(dims.length);
  let stride = elemSize;
  for (let i = dims.length - 1; i >= 0; i--) {
    strides[i] = stride;
    const d = Number(dims[i] || 0);
    if (d <= 0 && i > 0) return null;
    if (d > 0) stride *= d;
  }
  return strides;
}

function decomposeConstMultiDimIndices(relBytes, dims, elemSize) {
  const strides = computeDimStrides(dims, elemSize);
  if (!strides) return null;
  let rem = relBytes;
  const indices = [];
  for (let i = 0; i < dims.length; i++) {
    const st = strides[i];
    const idx = Math.floor(rem / st);
    rem %= st;
    const bound = Number(dims[i] || 0);
    if (idx < 0 || (bound > 0 && idx >= bound)) return null;
    indices.push(idx);
  }
  return { indices, rem };
}

function formatIndicesSuffix(indices) {
  return indices.map((x) => `[${x}]`).join('');
}

function resolveMultiDimDynamicAccess(baseExpr, dims, elemSize, dynTerms, constOff, derefSize, varTypes, derefElem = null) {
  const strides = computeDimStrides(dims, elemSize);
  if (!strides) return null;
  // Special case: 1D array
  if (dims.length === 1) {
    const div = divideOffsetsBySize(dynTerms, BigInt(elemSize), varTypes);
    if (!div) return null;
    const cOff = Number(constOff);
    if (cOff % elemSize !== 0) return null;
    const cIdx = cOff / elemSize;
    let idxText = div.isZero ? String(cIdx) : (cIdx === 0 ? div.text : (cIdx > 0 ? `${div.text} + ${cIdx}` : `${div.text} - ${-cIdx}`));
    if (derefSize === elemSize) return { expr: `${baseExpr}[${idxText}]`, isVecBoundary: false };
    if (derefSize === 16 && elemSize < 16 && derefElem) {
      return { expr: `*(${derefElem} *)&${baseExpr}[${idxText}]`, isVecBoundary: true };
    }
    return null;
  }

  // Multi-D: assign each additive dynamic term to the highest dimension stride that divides it
  const dimExprParts = Array.from({ length: dims.length }, () => []);
  for (const term of dynTerms) {
    let matched = false;
    for (let d = 0; d < dims.length; d++) {
      const div = divideOffsetsBySize([term], BigInt(strides[d]), varTypes);
      if (div && !div.isZero) {
        dimExprParts[d].push(div.text);
        matched = true;
        break;
      }
    }
    if (!matched) return null;
  }
  const cOff = Number(constOff);
  if (cOff < 0) return null;
  const dec = decomposeConstMultiDimIndices(cOff, dims, elemSize);
  if (!dec || dec.rem !== 0) return null;
  const idxTexts = [];
  for (let d = 0; d < dims.length; d++) {
    const parts = dimExprParts[d];
    const c = dec.indices[d];
    if (parts.length === 0) {
      idxTexts.push(String(c));
    } else {
      let joined = parts.join(' + ').replace(/\+\s*-\s*/g, '- ');
      if (c > 0) joined = `${joined} + ${c}`;
      idxTexts.push(joined);
    }
  }
  const target = `${baseExpr}${formatIndicesSuffix(idxTexts)}`;
  if (derefSize === elemSize) return { expr: target, isVecBoundary: false };
  if (derefSize === 16 && elemSize < 16 && derefElem) {
    return { expr: `*(${derefElem} *)&${target}`, isVecBoundary: true };
  }
  return null;
}

function resolveDwarfFieldAtOffset(dwarfMap, structName, byteOffset, derefSize, derefIsFloat, depth = 0, derefElem = null) {
  if (depth > 8 || byteOffset < 0 || derefSize <= 0) return null;
  const def = lookupDwarfStruct(dwarfMap, structName);
  if (!def || !Array.isArray(def.fields) || def.fields.length === 0) return null;

  if (def.kind === 'union') {
    let fallback = null;
    for (const f of def.fields) {
      if (!f || f.isBitfield || f.offset !== byteOffset) continue;
      if (f.isStruct && f.structName) {
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, 0, derefSize, derefIsFloat, depth + 1, derefElem);
        if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
      }
      const fSize = f.isPointer ? 8 : (f.size || 0);
      if (fSize === derefSize && !f.isArray) {
        if (Boolean(f.isFloat) === Boolean(derefIsFloat)) {
          return { path: f.name, field: f };
        }
        if (!fallback) fallback = { path: f.name, field: f };
      }
    }
    return fallback;
  }

  for (const f of def.fields) {
    if (!f || f.isBitfield) continue;
    if (f.offset === byteOffset) {
      if (f.isStruct && f.structName) {
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, 0, derefSize, derefIsFloat, depth + 1, derefElem);
        if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
        continue;
      }
      if (f.isArray && f.elemSize > 0) {
        const dims = Array.isArray(f.dims) && f.dims.length > 0 ? f.dims : (f.arrayLen > 0 ? [f.arrayLen] : [0]);
        const zeroIdx = formatIndicesSuffix(dims.map(() => 0));
        if (f.elemStruct) {
          const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, 0, derefSize, derefIsFloat, depth + 1, derefElem);
          if (sub) return { path: `${f.name}${zeroIdx}.${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
        } else if (f.elemSize === derefSize) {
          return {
            path: `${f.name}${zeroIdx}`,
            field: {
              ...f,
              size: f.elemSize,
              type: f.elemType || f.type,
              isPointer: Boolean(f.elemIsPointer),
              pointeeStruct: f.elemPointeeStruct || null,
            },
            isArrayElem: true,
          };
        } else if (derefSize === 16 && f.elemSize < 16 && (f.size <= 0 || f.size >= 16) && derefElem) {
          return {
            path: `${f.name}${zeroIdx}`,
            field: { ...f, size: 16, type: derefElem },
            isArrayElem: true,
            isVecBoundary: true,
          };
        }
        continue;
      }
      const fSize = f.isPointer ? 8 : (f.size || 0);
      if (fSize === derefSize) {
        return { path: f.name, field: f };
      }
    }
  }

  for (const f of def.fields) {
    if (!f || f.isBitfield || f.offset == null) continue;
    if (f.isStruct && f.structName && f.size > 0 && byteOffset > f.offset && byteOffset < f.offset + f.size) {
      const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, byteOffset - f.offset, derefSize, derefIsFloat, depth + 1, derefElem);
      if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
    }
    if (f.isArray && f.elemSize > 0 && byteOffset >= f.offset && (f.size <= 0 || byteOffset < f.offset + f.size)) {
      const rel = byteOffset - f.offset;
      const dims = Array.isArray(f.dims) && f.dims.length > 0 ? f.dims : (f.arrayLen > 0 ? [f.arrayLen] : null);
      if (dims && dims.length > 1) {
        const dec = decomposeConstMultiDimIndices(rel, dims, f.elemSize);
        if (dec) {
          const suf = formatIndicesSuffix(dec.indices);
          if (f.elemStruct) {
            const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, dec.rem, derefSize, derefIsFloat, depth + 1, derefElem);
            if (sub) return { path: `${f.name}${suf}.${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
          } else if (dec.rem === 0 && f.elemSize === derefSize) {
            return {
              path: `${f.name}${suf}`,
              field: {
                ...f,
                size: f.elemSize,
                type: f.elemType || f.type,
                isPointer: Boolean(f.elemIsPointer),
                pointeeStruct: f.elemPointeeStruct || null,
              },
              isArrayElem: true,
            };
          } else if (dec.rem === 0 && derefSize === 16 && f.elemSize < 16 && (f.size <= 0 || rel + 16 <= f.size) && derefElem) {
            return {
              path: `${f.name}${suf}`,
              field: { ...f, size: 16, type: derefElem },
              isArrayElem: true,
              isVecBoundary: true,
            };
          }
        }
        continue;
      }
      const idx = Math.floor(rel / f.elemSize);
      const rem = rel % f.elemSize;
      if (idx >= 0 && (f.arrayLen == null || idx < f.arrayLen)) {
        if (f.elemStruct) {
          const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, rem, derefSize, derefIsFloat, depth + 1, derefElem);
          if (sub) return { path: `${f.name}[${idx}].${sub.path}`, field: sub.field, isVecBoundary: sub.isVecBoundary };
        } else if (rem === 0 && f.elemSize === derefSize) {
          return {
            path: `${f.name}[${idx}]`,
            field: {
              ...f,
              size: f.elemSize,
              type: f.elemType || f.type,
              isPointer: Boolean(f.elemIsPointer),
              pointeeStruct: f.elemPointeeStruct || null,
            },
            isArrayElem: true,
          };
        } else if (rem === 0 && derefSize === 16 && f.elemSize < 16 && (f.size <= 0 || rel + 16 <= f.size) && derefElem) {
          return {
            path: `${f.name}[${idx}]`,
            field: { ...f, size: 16, type: derefElem },
            isArrayElem: true,
            isVecBoundary: true,
          };
        }
      }
    }
  }
  return null;
}

const BYTE_PTR_CAST_PREFIX_RE = /^\(\s*(?:const\s+)?(?:void|uint8_t|int8_t|unsigned\s+char|signed\s+char|char|_BYTE|__int8|unsigned\s+__int8)\s*\*\s*\)\s*/;

function unwrapDwarfAddrExpr(expr) {
  let t = stripOuterParens(expr);
  for (let guard = 0; guard < 8; guard++) {
    const m = U64_CAST_PREFIX_RE.exec(t) || BYTE_PTR_CAST_PREFIX_RE.exec(t);
    if (!m) break;
    const rest = t.slice(m[0].length).trim();
    if (!rest) break;
    if (isUnaryExpr(rest)) {
      t = stripOuterParens(rest);
      continue;
    }
    if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) {
      t = stripOuterParens(rest);
      continue;
    }
    break;
  }
  return t;
}

function decomposeDwarfAddrExpr(addrExpr, X) {
  const unwrapped = unwrapDwarfAddrExpr(addrExpr);
  const terms = splitAdditiveTerms(unwrapped);
  if (!terms) return null;
  let foundIdx = -1;
  for (let i = 0; i < terms.length; i++) {
    const t = unwrapDwarfAddrExpr(terms[i].expr);
    if (t === X || t === `&${X}`) {
      if (terms[i].sign !== '+' || foundIdx >= 0) return null;
      foundIdx = i;
    } else if (containsIdent(terms[i].expr, X)) {
      return null;
    }
  }
  if (foundIdx < 0) return null;
  const offsetTerms = terms.filter((_, idx) => idx !== foundIdx);
  return { offsetTerms };
}

function resolveDwarfAccess(dwarfMap, structName, baseName, offsetTerms, derefSize, derefIsFloat, varTypes, opts = {}) {
  const def = lookupDwarfStruct(dwarfMap, structName);
  if (!def) return null;
  const sep = opts.isValue ? '.' : '->';
  const baseDelta = BigInt(opts.baseDelta || 0);
  const derefElem = opts.derefElem || null;

  let constOff = baseDelta;
  const dynTerms = [];
  for (const term of offsetTerms) {
    const lit = parseIntLiteral(stripOuterParens(term.expr));
    if (lit !== null) {
      constOff += term.sign === '-' ? -lit : lit;
    } else {
      dynTerms.push(term);
    }
  }

  // Case 1: Pure constant offset -> `base->field` or `base.field` (or `*(uint128 *)&base->arr[...]`)
  if (dynTerms.length === 0) {
    if (constOff < 0n || constOff > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const res = resolveDwarfFieldAtOffset(dwarfMap, def.name, Number(constOff), derefSize, derefIsFloat, 0, derefElem);
    if (!res) return null;
    const expr = res.isVecBoundary
      ? `*(${derefElem} *)&${baseName}${sep}${res.path}`
      : `${baseName}${sep}${res.path}`;
    return { expr, field: res.field };
  }

  // Case 2: Struct array-field indexing (1D or multi-D, e.g. `g->adjList[v2]` or `s->grid[i][j]`)
  if (constOff >= 0n && constOff <= BigInt(Number.MAX_SAFE_INTEGER)) {
    const cOff = Number(constOff);
    for (const f of def.fields || []) {
      if (!f || f.isBitfield || !f.isArray || !f.elemSize || f.elemSize <= 0) continue;
      if (cOff < f.offset || (f.size > 0 && cOff >= f.offset + f.size)) continue;
      const dims = Array.isArray(f.dims) && f.dims.length > 0 ? f.dims : [f.arrayLen || 0];
      const rem = cOff - f.offset;
      if (dims.length > 1 && !f.elemStruct) {
        const md = resolveMultiDimDynamicAccess(`${baseName}${sep}${f.name}`, dims, f.elemSize, dynTerms, BigInt(rem), derefSize, varTypes, derefElem);
        if (md) {
          return {
            expr: md.expr,
            field: {
              ...f,
              size: md.isVecBoundary ? 16 : f.elemSize,
              type: md.isVecBoundary ? derefElem : (f.elemType || f.type),
              isPointer: Boolean(f.elemIsPointer),
              pointeeStruct: f.elemPointeeStruct || null,
            },
          };
        }
      }
      const div = divideOffsetsBySize(dynTerms, BigInt(f.elemSize), varTypes);
      if (!div || div.isZero) continue;
      if (f.elemStruct) {
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, rem, derefSize, derefIsFloat, 0, derefElem);
        if (sub) {
          const expr = sub.isVecBoundary
            ? `*(${derefElem} *)&${baseName}${sep}${f.name}[${div.text}].${sub.path}`
            : `${baseName}${sep}${f.name}[${div.text}].${sub.path}`;
          return { expr, field: sub.field };
        }
      } else if (rem === 0 && f.elemSize === derefSize) {
        return {
          expr: `${baseName}${sep}${f.name}[${div.text}]`,
          field: {
            ...f,
            size: f.elemSize,
            type: f.elemType || f.type,
            isPointer: Boolean(f.elemIsPointer),
            pointeeStruct: f.elemPointeeStruct || null,
          },
        };
      } else if (rem === 0 && derefSize === 16 && f.elemSize < 16 && derefElem) {
        return {
          expr: `*(${derefElem} *)&${baseName}${sep}${f.name}[${div.text}]`,
          field: { ...f, size: 16, type: derefElem },
        };
      }
    }
  }

  // Case 3: Array-of-structs indexing (e.g. `pts[v1].x`)
  if (!opts.isValue && def.byteSize > 0 && constOff >= 0n && constOff < BigInt(def.byteSize)) {
    const div = divideOffsetsBySize(dynTerms, BigInt(def.byteSize), varTypes);
    if (div && !div.isZero) {
      const res = resolveDwarfFieldAtOffset(dwarfMap, def.name, Number(constOff), derefSize, derefIsFloat, 0, derefElem);
      if (res) {
        const expr = res.isVecBoundary
          ? `*(${derefElem} *)&${baseName}[${div.text}].${res.path}`
          : `${baseName}[${div.text}].${res.path}`;
        return { expr, field: res.field };
      }
    }
  }

  return null;
}

function dwarfScalarFieldCType(typeStr, size, isFloat) {
  if (isFloat || typeStr === 'float' || typeStr === 'double') {
    return size === 4 ? 'float' : 'double';
  }
  const unsigned = /\b(?:unsigned|uint8_t|uint16_t|uint32_t|uint64_t|uint64|uint128|size_t|uintptr_t)\b/.test(String(typeStr || ''));
  if (size === 1) return unsigned ? 'uint8_t' : 'int8_t';
  if (size === 2) return unsigned ? 'uint16_t' : 'int16_t';
  if (size === 4) return unsigned ? 'uint32_t' : 'int32_t';
  if (size === 8) return unsigned ? 'uint64_t' : 'int64_t';
  if (size === 16) return unsigned ? 'uint128' : 'int128';
  return 'uint8_t';
}

function formatDwarfFieldDecl(dwarfMap, referenced, f) {
  if (f.isStruct && f.structName) {
    const dep = lookupDwarfStruct(dwarfMap, f.structName);
    if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} ${f.name};`;
    return f.size > 0 ? `uint8_t ${f.name}[${f.size}];` : null;
  }
  if (f.isPointer) {
    if (f.pointeeStruct) {
      const dep = lookupDwarfStruct(dwarfMap, f.pointeeStruct);
      if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} *${f.name};`;
    }
    return `void *${f.name};`;
  }
  if (f.isArray && (f.arrayLen > 0 || (Array.isArray(f.dims) && f.dims.length > 0))) {
    const dimSuffix = Array.isArray(f.dims) && f.dims.length > 0
      ? f.dims.map((d) => `[${d}]`).join('')
      : `[${f.arrayLen}]`;
    if (f.elemStruct) {
      const dep = lookupDwarfStruct(dwarfMap, f.elemStruct);
      if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} ${f.name}${dimSuffix};`;
    }
    if (f.elemIsPointer) {
      if (f.elemPointeeStruct) {
        const dep = lookupDwarfStruct(dwarfMap, f.elemPointeeStruct);
        if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} *${f.name}${dimSuffix};`;
      }
      return `void *${f.name}${dimSuffix};`;
    }
    if (f.elemSize > 0) {
      const ct = dwarfScalarFieldCType(f.elemType, f.elemSize, false);
      return `${ct} ${f.name}${dimSuffix};`;
    }
    return f.size > 0 ? `uint8_t ${f.name}[${f.size}];` : null;
  }
  if (f.size > 0) {
    const ct = dwarfScalarFieldCType(f.type, f.size, Boolean(f.isFloat));
    return `${ct} ${f.name};`;
  }
  return null;
}

function buildDwarfStructPreludeRecs(dwarfMap, rootStructNames, outInferredTypedefs = null) {
  const referenced = new Set();
  const valueDeps = new Map();
  const queue = [...rootStructNames];
  while (queue.length > 0) {
    const name = queue.shift();
    const def = lookupDwarfStruct(dwarfMap, name);
    if (!def || referenced.has(def.name)) continue;
    referenced.add(def.name);
    const deps = new Set();
    valueDeps.set(def.name, deps);
    for (const f of def.fields || []) {
      if (!f || f.isBitfield) continue;
      if (f.isStruct && f.structName && lookupDwarfStruct(dwarfMap, f.structName)) {
        const depDef = lookupDwarfStruct(dwarfMap, f.structName);
        deps.add(depDef.name);
        if (!referenced.has(depDef.name)) queue.push(depDef.name);
      }
      if (f.elemStruct && lookupDwarfStruct(dwarfMap, f.elemStruct)) {
        const depDef = lookupDwarfStruct(dwarfMap, f.elemStruct);
        deps.add(depDef.name);
        if (!referenced.has(depDef.name)) queue.push(depDef.name);
      }
      if (f.pointeeStruct && lookupDwarfStruct(dwarfMap, f.pointeeStruct)) {
        const depDef = lookupDwarfStruct(dwarfMap, f.pointeeStruct);
        if (!referenced.has(depDef.name)) queue.push(depDef.name);
      }
      if (f.elemPointeeStruct && lookupDwarfStruct(dwarfMap, f.elemPointeeStruct)) {
        const depDef = lookupDwarfStruct(dwarfMap, f.elemPointeeStruct);
        if (!referenced.has(depDef.name)) queue.push(depDef.name);
      }
    }
  }
  if (referenced.size === 0) return [];

  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  const visit = (name) => {
    if (visited.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const dep of valueDeps.get(name) || []) visit(dep);
    visiting.delete(name);
    visited.add(name);
    ordered.push(name);
  };
  for (const name of [...referenced].sort()) visit(name);

  const mkRec = (code, indent = 0) => ({
    src: null,
    indent,
    code,
    lits: [],
    cmt: '',
    blank: false,
    kind: 'decl',
    removed: false,
  });

  const out = [mkRec('#include <stdint.h>')];
  for (const name of ordered) {
    const def = lookupDwarfStruct(dwarfMap, name);
    if (!def || def.isInferredHexStruct) continue;
    out.push(mkRec(`${def.kind} ${def.name};`));
  }

  for (const name of ordered) {
    const def = lookupDwarfStruct(dwarfMap, name);
    if (!def) continue;
    if (def.isInferredHexStruct && def.typedefText) {
      if (Array.isArray(outInferredTypedefs)) outInferredTypedefs.push(def.typedefText);
      for (const ln of def.typedefText.split('\n')) {
        const ind = ln.startsWith('    ') ? 1 : 0;
        out.push(mkRec(ln.trim(), ind));
      }
      continue;
    }
    const guard = `__HEX_DWARF_TYPE_${def.name}`;
    out.push(mkRec(`#ifndef ${guard}`));
    out.push(mkRec(`#define ${guard}`));
    out.push(mkRec(`${def.kind} ${def.name} {`));
    if (def.kind === 'union') {
      let maxFieldSize = 0;
      for (const f of def.fields || []) {
        if (!f || f.isBitfield) continue;
        const decl = formatDwarfFieldDecl(dwarfMap, referenced, f);
        if (decl) {
          out.push(mkRec(decl, 1));
          const fSz = f.isPointer ? 8 : (f.size || 0);
          if (fSz > maxFieldSize) maxFieldSize = fSz;
        }
      }
      if (def.byteSize > maxFieldSize) {
        out.push(mkRec(`uint8_t __raw[${def.byteSize}];`, 1));
      }
    } else {
      const sortedFields = (def.fields || [])
        .filter((f) => f && !f.isBitfield && typeof f.offset === 'number' && f.offset >= 0)
        .sort((a, b) => a.offset - b.offset);
      let curOff = 0;
      for (const f of sortedFields) {
        const fSz = f.isPointer ? 8 : (f.size || 0);
        if (fSz <= 0 || f.offset < curOff) continue;
        if (f.offset > curOff) {
          out.push(mkRec(`uint8_t __pad_${curOff}[${f.offset - curOff}];`, 1));
          curOff = f.offset;
        }
        const decl = formatDwarfFieldDecl(dwarfMap, referenced, f);
        if (!decl) continue;
        out.push(mkRec(decl, 1));
        curOff += fSz;
      }
      if (def.byteSize > curOff) {
        out.push(mkRec(`uint8_t __pad_end[${def.byteSize - curOff}];`, 1));
      }
    }
    out.push(mkRec('};'));
    out.push(mkRec('#endif'));
  }
  return out;
}

function parseMultiLocalDecls(code) {
  const single = parseLocalDecl(code);
  if (single) return [single];
  // Support comma-separated scalar decls like `uint64 t1, res, t3 = n;` or `uint64 t3 = (uint64)dst, t4 = (uint64)src;`
  const m = /^((?:const\s+)?(?:(?:unsigned|signed)\s+)?(?:long\s+long|[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+char|\s+short|\s+long)?))\s+(.+);$/.exec(code);
  if (!m) return null;
  const firstWord = m[1].trim().split(/[\s*]/)[0];
  if (KEYWORDS.has(firstWord)) return null;
  const baseType = normType(m[1]);
  const parts = splitTop(m[2], ',');
  if (parts.length < 2) return null;
  const out = [];
  for (const raw of parts) {
    const p = raw.trim();
    const pm = /^(\*+\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/.exec(p);
    if (!pm) return null;
    const stars = pm[1] ? pm[1].replace(/\s+/g, '') : '';
    const ty = stars ? normType(`${baseType} ${stars}`) : baseType;
    out.push({
      kind: stars ? 'ptr' : 'scalar',
      type: ty,
      name: pm[2],
      init: pm[3] !== undefined ? pm[3].trim() : null,
      isMultiDecl: true,
    });
  }
  return out.length > 0 ? out : null;
}

function rewriteDwarfStructs(recs, options = {}) {
  const rawDwarfMap = normalizeDwarfTypeMap(options.dwarfTypes);
  const dwarfMap = rawDwarfMap ? new Map(rawDwarfMap) : new Map();

  // Convert any cross-function inferredParamStructs into synthetic dwarfMap + param map entries
  const inferredParamsByIdx = new Map();
  if (options?.inferredParamStructs) {
    const entries = options.inferredParamStructs instanceof Map
      ? [...options.inferredParamStructs.entries()]
      : Object.entries(options.inferredParamStructs);
    for (const [k, layout] of entries) {
      const pIdx = Number(k);
      if (!Number.isInteger(pIdx) || pIdx < 0 || !layout) continue;
      const def = inferredStructToDwarfDef(layout);
      if (!def) continue;
      if (!dwarfMap.has(def.name)) dwarfMap.set(def.name, def);
      inferredParamsByIdx.set(pIdx, { structName: def.name, def, isConst: false, isInferred: true });
    }
  }

  const dwarfGlobals = options?.dwarfGlobals instanceof Map
    ? options.dwarfGlobals
    : (options?.dwarfGlobals && typeof options.dwarfGlobals === 'object' ? new Map(Object.entries(options.dwarfGlobals)) : null);

  if (dwarfMap.size === 0 && !options?.functionDwarfTypes && (!dwarfGlobals || dwarfGlobals.size === 0)) {
    return null;
  }

  const span = findFunctionSpan(recs);
  if (!span) return null;
  const { sigIdx, openIdx, closeIdx } = span;
  const sig = parseSignature(recs[sigIdx].code);
  if (!sig) return null;

  const bodyIndices = [];
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    bodyIndices.push(i);
  }
  if (bodyIndices.length === 0) return null;

  const varTypes = new Map();
  const localDecls = new Map();
  for (const p of sig.params) varTypes.set(p.name, p.type);
  for (const idx of bodyIndices) {
    const dList = parseMultiLocalDecls(recs[idx].code);
    if (!dList) continue;
    for (const d of dList) {
      localDecls.set(d.name, { idx, decl: d });
      varTypes.set(d.name, d.kind === 'array' ? `${d.type} *` : d.type);
    }
  }

  // structVars: name -> { structName, def, isParam, paramIndex, declIdx, isConst, isValue, baseDelta, rootBase }
  const structVars = new Map();
  // arrayVars: name -> { elemType, elemSize, dims, isParam, paramIndex, declIdx, isConst, baseDelta, rootBase }
  const arrayVars = new Map();
  const fnDwarf = options.functionDwarfTypes || null;
  const fnProto = options.functionPrototype || null;

  sig.params.forEach((p, idx) => {
    let match = null;
    let arrMatch = null;
    if (fnDwarf?.params) {
      const byName = fnDwarf.params[p.name];
      const byIdx = byName || Object.values(fnDwarf.params).find((x) => x && (x.paramIndex === idx || x.regIdx === idx));
      if (byIdx?.structName) {
        const def = lookupDwarfStruct(dwarfMap, byIdx.structName);
        if (def) match = { structName: def.name, def, isConst: Boolean(byIdx.isConst), byValIndirect: Boolean(byIdx.byValIndirect) };
      } else if (byIdx?.arrayPtr && byIdx.arrayPtr.elemSize > 0 && Array.isArray(byIdx.arrayPtr.dims) && byIdx.arrayPtr.dims.length > 0) {
        arrMatch = { ...byIdx.arrayPtr };
      }
    }
    if (!match && inferredParamsByIdx.has(idx)) {
      match = inferredParamsByIdx.get(idx);
    }
    if (!match && Array.isArray(fnProto?.params)) {
      const pp = fnProto.params.find((x) => x && x.name === p.name) || fnProto.params[idx];
      if (pp?.type) match = extractStructNameFromPtrType(pp.type, dwarfMap);
    }
    if (!match) {
      match = extractStructNameFromPtrType(p.type, dwarfMap);
    }
    if (!match && !arrMatch && p.arrayPtr && Array.isArray(p.arrayPtr.dims) && p.arrayPtr.dims.length > 0) {
      const canonElem = CANON_ELEM_TYPE.get(p.arrayPtr.elemType) || p.arrayPtr.elemType;
      const eSz = ELEM_SIZE.get(canonElem) || ELEM_SIZE.get(p.arrayPtr.elemType);
      if (eSz && Number(eSz) > 0) {
        arrMatch = { elemType: p.arrayPtr.elemType, elemSize: Number(eSz), dims: p.arrayPtr.dims };
      }
    }
    const paramPtrElemSz = (() => {
      if (!p.type || !p.type.endsWith('*')) return 0;
      const base = p.type.slice(0, -1).replace(/^const\s+/, '').trim();
      const canon = CANON_ELEM_TYPE.get(base) || base;
      return Number(ELEM_SIZE.get(canon) || ELEM_SIZE.get(base) || 0);
    })();
    if (match) {
      structVars.set(p.name, { ...match, isParam: true, paramIndex: idx, declIdx: -1, isValue: false, baseDelta: 0, rootBase: p.name, origPtrElemSize: paramPtrElemSz });
    } else if (arrMatch) {
      const paramDims = arrMatch.dims[0] === 0 ? arrMatch.dims.slice() : [0, ...arrMatch.dims];
      arrayVars.set(p.name, { ...arrMatch, dims: paramDims, isParam: true, paramIndex: idx, declIdx: -1, baseDelta: 0, rootBase: p.name });
    }
  });

  if (fnDwarf?.locals) {
    for (const [lName, lInfo] of Object.entries(fnDwarf.locals)) {
      if (structVars.has(lName) || !localDecls.has(lName)) continue;
      const def = lookupDwarfStruct(dwarfMap, lInfo?.structName);
      if (!def) continue;
      const ld = localDecls.get(lName);
      structVars.set(lName, { structName: def.name, def, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: Boolean(lInfo.isConst), isValue: false, baseDelta: 0, rootBase: lName });
    }
  }

  // Stack local structs & multi-D arrays from DWARF stackVars
  if (Array.isArray(fnDwarf?.stackVars)) {
    for (const sv of fnDwarf.stackVars) {
      if (!sv || !sv.name) continue;
      const ld = localDecls.get(sv.name);
      if (sv.kind === 'struct' && sv.structName) {
        const def = lookupDwarfStruct(dwarfMap, sv.structName);
        if (def && ld && !structVars.has(sv.name)) {
          const isVal = ld.decl.kind !== 'ptr';
          structVars.set(sv.name, { structName: def.name, def, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: false, isValue: isVal, baseDelta: 0, rootBase: sv.name });
        }
      } else if (sv.kind === 'array' && sv.elemSize > 0 && Array.isArray(sv.dims) && sv.dims.length > 0 && ld && !arrayVars.has(sv.name)) {
        arrayVars.set(sv.name, { elemType: sv.elemType || sv.cType, elemSize: sv.elemSize, dims: sv.dims, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: false, baseDelta: 0, rootBase: sv.name });
      }
    }
  }

  // Build unique-size struct map for `malloc(sizeof(T))` / `malloc(N)` matching
  const uniqueStructBySize = new Map();
  for (const [, def] of dwarfMap) {
    if (!def || def.kind !== 'struct' || !(def.byteSize >= 8)) continue;
    if (uniqueStructBySize.has(def.byteSize)) uniqueStructBySize.set(def.byteSize, null);
    else uniqueStructBySize.set(def.byteSize, def);
  }

  const addrTaken = new Set();
  for (const idx of bodyIndices) {
    const code = recs[idx].code;
    for (const m of code.matchAll(/(?<!&)&(?!&)[\s(]*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      addrTaken.add(m[1]);
    }
  }

  const scalarPtrElemSizeOf = (ty) => {
    if (!ty || !ty.endsWith('*') || ty.includes('**')) return 0;
    const base = ty.slice(0, -1).replace(/^const\s+/, '').trim();
    if (base === 'void') return 0;
    const canon = CANON_ELEM_TYPE.get(base) || base;
    return Number(ELEM_SIZE.get(canon) || ELEM_SIZE.get(base) || 0);
  };
  const canPromoteLocal = (name) => {
    if (structVars.has(name) || arrayVars.has(name) || addrTaken.has(name)) return false;
    const ld = localDecls.get(name);
    if (!ld || ld.decl.isMultiDecl) return false;
    return INT64_TYPE_RE.test(ld.decl.type) || ld.decl.type === 'void *' || ld.decl.type === 'const void *' ||
      scalarPtrElemSizeOf(ld.decl.type) > 0;
  };

  // Track read-only alias-delta map (`t6 = p + 128`, `t1 = (uint64)a1`, `acc = v1; acc += 0xEC;`)
  // even for multi-declarator locals so derefs through shadows rewrite cleanly!
  const shadowAliases = new Map(); // varName -> { target, delta, kind: 'struct'|'array' }
  const parseBasePlusConst = (expr) => {
    const u = unwrapDwarfAddrExpr(expr);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(u)) return { base: u, delta: 0 };
    const terms = splitAdditiveTerms(u);
    if (!terms || terms.length !== 2) return null;
    const t0 = unwrapDwarfAddrExpr(terms[0].expr);
    const t1 = unwrapDwarfAddrExpr(terms[1].expr);
    const lit1 = parseIntLiteral(t1);
    if (terms[0].sign === '+' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(t0) && lit1 !== null) {
      const d = Number(terms[1].sign === '-' ? -lit1 : lit1);
      if (Number.isSafeInteger(d)) return { base: t0, delta: d };
    }
    const lit0 = parseIntLiteral(t0);
    if (terms[1].sign === '+' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(t1) && lit0 !== null) {
      const d = Number(terms[0].sign === '-' ? -lit0 : lit0);
      if (Number.isSafeInteger(d)) return { base: t1, delta: d };
    }
    return null;
  };

  // Detect single-assignment / constant-stepped local aliases (e.g. `t6 = stack_buf + 128;`, `acc = v1; acc += 0xEC;`)
  const assignCounts = new Map();
  for (const idx of bodyIndices) {
    const code = recs[idx].code;
    const dList = parseMultiLocalDecls(code);
    if (dList) {
      for (const d of dList) {
        if (d.init != null) assignCounts.set(d.name, (assignCounts.get(d.name) || 0) + 1);
      }
      continue;
    }
    const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/.exec(code);
    if (am) assignCounts.set(am[1], (assignCounts.get(am[1]) || 0) + 1);
  }

  for (let pass = 0; pass < 4; pass++) {
    let added = false;
    for (const [name, ld] of localDecls) {
      if (!ld.decl.init) continue;
      const bp = parseBasePlusConst(ld.decl.init);
      if (!bp) continue;
      const srcStruct = structVars.get(bp.base);
      const srcArr = arrayVars.get(bp.base);
      if (bp.delta === 0 && srcStruct && canPromoteLocal(name)) {
        structVars.set(name, {
          structName: srcStruct.structName,
          def: srcStruct.def,
          isParam: false,
          paramIndex: -1,
          declIdx: ld.idx,
          isConst: srcStruct.isConst,
          isValue: false,
          baseDelta: srcStruct.baseDelta || 0,
          rootBase: srcStruct.rootBase || bp.base,
          origPtrElemSize: scalarPtrElemSizeOf(ld.decl.type),
        });
        added = true;
      } else if (srcStruct && !shadowAliases.has(name) && (assignCounts.get(name) || 0) <= 1) {
        shadowAliases.set(name, { target: srcStruct.rootBase || bp.base, delta: (srcStruct.baseDelta || 0) + bp.delta, kind: 'struct', info: srcStruct });
        added = true;
      } else if (srcArr && !shadowAliases.has(name) && (assignCounts.get(name) || 0) <= 1) {
        shadowAliases.set(name, { target: srcArr.rootBase || bp.base, delta: (srcArr.baseDelta || 0) + bp.delta, kind: 'array', info: srcArr });
        added = true;
      } else if (shadowAliases.has(bp.base) && !shadowAliases.has(name) && (assignCounts.get(name) || 0) <= 1) {
        const srcAl = shadowAliases.get(bp.base);
        shadowAliases.set(name, { target: srcAl.target, delta: srcAl.delta + bp.delta, kind: srcAl.kind, info: srcAl.info });
        added = true;
      }
    }

    const candidateAssignments = new Map();
    const selfRefDerefs = new Map();
    for (const idx of bodyIndices) {
      if (parseMultiLocalDecls(recs[idx].code)) continue;
      const asgM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(recs[idx].code);
      if (!asgM) continue;
      const lhs = asgM[1];
      const rhsRaw = asgM[2].trim();

      // Check malloc(N) / calloc(1, N) match to unique DWARF struct size
      const malM = /^(?:\([^)]*\)\s*)*(?:malloc|calloc)\s*\(([^)]+)\)$/.exec(rhsRaw);
      if (malM && canPromoteLocal(lhs)) {
        const mArgs = splitTop(malM[1], ',').map((x) => parseIntLiteral(x.trim()));
        let sz = null;
        if (mArgs.length === 1 && mArgs[0] !== null) sz = Number(mArgs[0]);
        else if (mArgs.length === 2 && mArgs[0] === 1n && mArgs[1] !== null) sz = Number(mArgs[1]);
        const uDef = sz != null ? uniqueStructBySize.get(sz) : null;
        if (uDef) {
          if (!candidateAssignments.has(lhs)) candidateAssignments.set(lhs, new Set());
          candidateAssignments.get(lhs).add(uDef.name);
          continue;
        }
      }

      if (!canPromoteLocal(lhs)) {
        // Record read-only alias-delta if single assignment
        if (!shadowAliases.has(lhs) && (assignCounts.get(lhs) || 0) === 1) {
          const bp = parseBasePlusConst(rhsRaw);
          if (bp && structVars.has(bp.base)) {
            const sv = structVars.get(bp.base);
            shadowAliases.set(lhs, { target: sv.rootBase || bp.base, delta: (sv.baseDelta || 0) + bp.delta, kind: 'struct', info: sv });
          } else if (bp && arrayVars.has(bp.base)) {
            const av = arrayVars.get(bp.base);
            shadowAliases.set(lhs, { target: av.rootBase || bp.base, delta: (av.baseDelta || 0) + bp.delta, kind: 'array', info: av });
            added = true;
          } else if (bp && shadowAliases.has(bp.base)) {
            const srcAl = shadowAliases.get(bp.base);
            shadowAliases.set(lhs, { target: srcAl.target, delta: srcAl.delta + bp.delta, kind: srcAl.kind, info: srcAl.info });
            added = true;
          }
        }
        continue;
      }

      if (!candidateAssignments.has(lhs)) candidateAssignments.set(lhs, new Set());
      const bucket = candidateAssignments.get(lhs);
      if (rhsRaw === '0' || rhsRaw === '0ULL' || rhsRaw === 'NULL') continue;
      const rhsUnwrapped = unwrapU64Cast(rhsRaw);
      if (structVars.has(rhsUnwrapped)) {
        bucket.add(structVars.get(rhsUnwrapped).structName);
        continue;
      }
      const spans = findDerefAndCastSpans(rhsRaw);
      if (spans.length === 1 && spans[0].kind === 'deref' && spans[0].start === 0 && spans[0].end === rhsRaw.length) {
        const sp = spans[0];
        const derefSize = ELEM_SIZE.get(sp.elem) ?? 0;
        let resolvedStruct = null;
        for (const [svName, svInfo] of structVars) {
          if (!containsIdent(sp.operand, svName)) continue;
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === svName)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, svName);
          if (!dec) continue;
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, dec.offsetTerms, derefSize, DWARF_FLOAT_ELEM_RE.test(sp.elem), varTypes, { isValue: svInfo.isValue, baseDelta: svInfo.baseDelta, derefElem: sp.elem });
          if (acc?.field?.pointeeStruct) {
            resolvedStruct = acc.field.pointeeStruct;
            break;
          }
        }
        if (resolvedStruct) {
          bucket.add(resolvedStruct);
          continue;
        }
        if (containsIdent(sp.operand, lhs)) {
          if (!selfRefDerefs.has(lhs)) selfRefDerefs.set(lhs, []);
          selfRefDerefs.get(lhs).push(sp);
          continue;
        }
      }
      bucket.add('__BAD__');
    }
    for (const [lhs, bucket] of candidateAssignments) {
      if (bucket.size === 1 && !bucket.has('__BAD__')) {
        const sName = [...bucket][0];
        const def = lookupDwarfStruct(dwarfMap, sName);
        const ld = localDecls.get(lhs);
        if (!def || !ld) continue;
        const deferred = selfRefDerefs.get(lhs) || [];
        let selfOk = true;
        for (const sp of deferred) {
          const derefSize = ELEM_SIZE.get(sp.elem) ?? 0;
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === lhs)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, lhs);
          if (!dec) { selfOk = false; break; }
          const acc = resolveDwarfAccess(dwarfMap, def.name, lhs, dec.offsetTerms, derefSize, DWARF_FLOAT_ELEM_RE.test(sp.elem), varTypes, { derefElem: sp.elem });
          if (!acc?.field?.pointeeStruct || lookupDwarfStruct(dwarfMap, acc.field.pointeeStruct)?.name !== def.name) {
            selfOk = false;
            break;
          }
        }
        if (selfOk) {
          structVars.set(lhs, { structName: def.name, def, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: false, isValue: false, baseDelta: 0, rootBase: lhs });
          added = true;
        }
      }
    }
    if (!added) break;
  }

  if (structVars.size === 0 && arrayVars.size === 0 && (!dwarfGlobals || dwarfGlobals.size === 0)) return null;

  const resolveGlobalDeref = (sp, derefSize, derefIsFloat) => {
    if (!dwarfGlobals || dwarfGlobals.size === 0) return null;
    const u = unwrapDwarfAddrExpr(sp.operand);
    const gm = /(?:__hex_global_|&?global_)([0-9A-Fa-f]+)(?:_buf)?\b/.exec(u);
    if (!gm) return null;
    const hexKey = gm[1].toLowerCase();
    const gInfo = dwarfGlobals.get(hexKey) || dwarfGlobals.get(hexKey.replace(/^0+/, '') || '0');
    if (!gInfo) return null;
    const gToken = gm[0].startsWith('&') ? gm[0].slice(1) : gm[0];
    const dec = u === gm[0] ? { offsetTerms: [] } : decomposeDwarfAddrExpr(u, gToken);
    if (!dec) return null;
    if (gInfo.structName && lookupDwarfStruct(dwarfMap, gInfo.structName)) {
      const acc = resolveDwarfAccess(dwarfMap, gInfo.structName, gToken, dec.offsetTerms, derefSize, derefIsFloat, varTypes, { isValue: true, derefElem: sp.elem });
      if (acc) return { expr: acc.expr, structName: gInfo.structName };
    }
    if (gInfo.elemSize > 0 && Array.isArray(gInfo.dims) && gInfo.dims.length > 0) {
      let constOff = 0n;
      const dynTerms = [];
      for (const t of dec.offsetTerms) {
        const lit = parseIntLiteral(stripOuterParens(t.expr));
        if (lit !== null) constOff += t.sign === '-' ? -lit : lit;
        else dynTerms.push(t);
      }
      if (dynTerms.length === 0 && constOff >= 0n) {
        const dc = decomposeConstMultiDimIndices(Number(constOff), gInfo.dims, gInfo.elemSize);
        if (dc && dc.rem === 0) {
          const target = `${gToken}${formatIndicesSuffix(dc.indices)}`;
          if (derefSize === gInfo.elemSize) return { expr: target, structName: null };
          if (derefSize === 16 && gInfo.elemSize < 16) return { expr: `*(${sp.elem} *)&${target}`, structName: null };
        }
      } else if (dynTerms.length > 0) {
        const md = resolveMultiDimDynamicAccess(gToken, gInfo.dims, gInfo.elemSize, dynTerms, constOff, derefSize, varTypes, sp.elem);
        if (md) return { expr: md.expr, structName: null };
      }
    }
    return null;
  };

  const runDerefRewrites = () => {
    const rewrites = new Map();
    const structs = new Set();
    for (const idx of bodyIndices) {
      const code = recs[idx].code;
      if (!code.includes('*') && !code.includes('[')) continue;
      const spans = code.includes('*') ? findDerefAndCastSpans(code) : [];
      const edits = [];
      for (const sp of spans) {
        if (sp.kind !== 'deref') continue;
        const derefSize = ELEM_SIZE.get(sp.elem) ?? 0;
        if (derefSize <= 0) continue;
        const derefIsFloat = DWARF_FLOAT_ELEM_RE.test(sp.elem);
        let matchedEdit = null;

        // 1. Direct struct vars
        for (const [svName, svInfo] of structVars) {
          if (!containsIdent(sp.operand, svName)) continue;
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === svName)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, svName);
          if (!dec) continue;
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, dec.offsetTerms, derefSize, derefIsFloat, varTypes, { isValue: svInfo.isValue, baseDelta: svInfo.baseDelta, derefElem: sp.elem });
          if (acc) {
            matchedEdit = { start: sp.start, end: sp.end, text: acc.expr, structName: svInfo.structName };
            break;
          }
        }

        // 2. Multi-D array vars (params or stackVars)
        if (!matchedEdit && arrayVars.size > 0) {
          for (const [avName, avInfo] of arrayVars) {
            if (!containsIdent(sp.operand, avName)) continue;
            const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === avName)
              ? { offsetTerms: [] }
              : decomposeDwarfAddrExpr(sp.operand, avName);
            if (!dec) continue;
            let constOff = BigInt(avInfo.baseDelta || 0);
            const dynTerms = [];
            for (const t of dec.offsetTerms) {
              const lit = parseIntLiteral(stripOuterParens(t.expr));
              if (lit !== null) constOff += t.sign === '-' ? -lit : lit;
              else dynTerms.push(t);
            }
            if (dynTerms.length === 0 && constOff >= 0n) {
              const dc = decomposeConstMultiDimIndices(Number(constOff), avInfo.dims, avInfo.elemSize);
              if (dc && dc.rem === 0) {
                const target = `${avName}${formatIndicesSuffix(dc.indices)}`;
                if (derefSize === avInfo.elemSize) matchedEdit = { start: sp.start, end: sp.end, text: target, structName: null };
                else if ((derefSize === 16 || derefSize === 8) && avInfo.elemSize < derefSize) matchedEdit = { start: sp.start, end: sp.end, text: `*(${sp.elem} *)&${target}`, structName: null };
              }
            } else if (dynTerms.length > 0) {
              const md = resolveMultiDimDynamicAccess(avName, avInfo.dims, avInfo.elemSize, dynTerms, constOff, derefSize, varTypes, sp.elem);
              if (md) matchedEdit = { start: sp.start, end: sp.end, text: md.expr, structName: null };
            }
            if (matchedEdit) break;
          }
        }

        // 3. Shadow / alias-delta vars (`t6 = p + 128`, `t1 = (uint64)a1`)
        if (!matchedEdit && shadowAliases.size > 0) {
          for (const [alName, al] of shadowAliases) {
            if (!containsIdent(sp.operand, alName)) continue;
            const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === alName)
              ? { offsetTerms: [] }
              : decomposeDwarfAddrExpr(sp.operand, alName);
            if (!dec) continue;
            if (al.kind === 'struct' && structVars.has(al.target)) {
              const svInfo = structVars.get(al.target);
              const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, al.target, dec.offsetTerms, derefSize, derefIsFloat, varTypes, { isValue: svInfo.isValue, baseDelta: al.delta, derefElem: sp.elem });
              if (acc) {
                matchedEdit = { start: sp.start, end: sp.end, text: acc.expr, structName: svInfo.structName };
                break;
              }
            } else if (al.kind === 'array' && arrayVars.has(al.target)) {
              const avInfo = arrayVars.get(al.target);
              let constOff = BigInt(al.delta);
              const dynTerms = [];
              for (const t of dec.offsetTerms) {
                const lit = parseIntLiteral(stripOuterParens(t.expr));
                if (lit !== null) constOff += t.sign === '-' ? -lit : lit;
                else dynTerms.push(t);
              }
              if (dynTerms.length === 0 && constOff >= 0n) {
                const dc = decomposeConstMultiDimIndices(Number(constOff), avInfo.dims, avInfo.elemSize);
                if (dc && dc.rem === 0) {
                  const target = `${al.target}${formatIndicesSuffix(dc.indices)}`;
                  if (derefSize === avInfo.elemSize) matchedEdit = { start: sp.start, end: sp.end, text: target, structName: null };
                  else if ((derefSize === 16 || derefSize === 8) && avInfo.elemSize < derefSize) matchedEdit = { start: sp.start, end: sp.end, text: `*(${sp.elem} *)&${target}`, structName: null };
                }
              } else if (dynTerms.length > 0) {
                const md = resolveMultiDimDynamicAccess(al.target, avInfo.dims, avInfo.elemSize, dynTerms, constOff, derefSize, varTypes, sp.elem);
                if (md) matchedEdit = { start: sp.start, end: sp.end, text: md.expr, structName: null };
              }
              if (matchedEdit) break;
            }
          }
        }

        // 4. Global DWARF structs/arrays
        if (!matchedEdit) {
          const gRes = resolveGlobalDeref(sp, derefSize, derefIsFloat);
          if (gRes) {
            matchedEdit = { start: sp.start, end: sp.end, text: gRes.expr, structName: gRes.structName };
          }
        }

        if (matchedEdit) edits.push(matchedEdit);
      }
      // 5. Already-promoted scalar-pointer deref/subscript (`*sv`, `sv[K]`) when sv was a `T *` alias of a DWARF struct
      for (const [svName, svInfo] of structVars) {
        const esz = svInfo.origPtrElemSize || 0;
        if (esz <= 0 || svInfo.isValue || !code.includes(svName) || !containsIdent(code, svName)) continue;
        const ld = localDecls.get(svName);
        if (ld && ld.idx === idx) continue;
        const escSv = svName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Match `svName[K]` (constant integer subscript)
        const subRe = new RegExp(`\\b${escSv}\\s*\\[\\s*(0[xX][0-9A-Fa-f]+|\\d+)\\s*\\]`, 'g');
        for (const m of code.matchAll(subRe)) {
          const st = m.index;
          const en = st + m[0].length;
          if (edits.some((e) => st < e.end && en > e.start)) continue;
          const kVal = parseIntLiteral(m[1]);
          if (kVal === null) continue;
          const byteOff = kVal * BigInt(esz);
          const offTerms = byteOff === 0n ? [] : [{ sign: '+', expr: byteOff.toString() }];
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, offTerms, esz, false, varTypes, { isValue: false, baseDelta: svInfo.baseDelta || 0 });
          if (acc) edits.push({ start: st, end: en, text: acc.expr, structName: svInfo.structName });
        }
        // Match unary `*svName` (not binary multiplication `a * svName`)
        const derefRe = new RegExp(`\\*\\s*${escSv}\\b`, 'g');
        for (const m of code.matchAll(derefRe)) {
          const st = m.index;
          const en = st + m[0].length;
          if (edits.some((e) => st < e.end && en > e.start)) continue;
          let pPrev = st - 1;
          while (pPrev >= 0 && /\s/.test(code[pPrev])) pPrev--;
          if (pPrev >= 0 && /[A-Za-z0-9_)\]]/.test(code[pPrev])) continue; // binary multiplication
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, [], esz, false, varTypes, { isValue: false, baseDelta: svInfo.baseDelta || 0 });
          if (acc) edits.push({ start: st, end: en, text: acc.expr, structName: svInfo.structName });
        }
      }
      if (edits.length === 0) continue;
      edits.sort((a, b) => b.start - a.start);
      let next = code;
      let lastStart = Infinity;
      for (const e of edits) {
        if (e.end > lastStart) continue;
        next = next.slice(0, e.start) + e.text + next.slice(e.end);
        lastStart = e.start;
        if (e.structName) structs.add(e.structName);
      }
      if (next !== code) rewrites.set(idx, next);
    }
    return { rewrites, structs };
  };

  let { rewrites: lineRewrites, structs: usedStructs } = runDerefRewrites();
  if (lineRewrites.size === 0) return null;

  const unsafeStructVars = new Set();
  for (const [svName, svInfo] of structVars) {
    if (svInfo.isValue) continue;
    if (addrTaken.has(svName)) { unsafeStructVars.add(svName); continue; }
    const esc = svName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const arithRe = new RegExp(`(?:\\b${esc}\\s*(?:[+\\-*/%&|^]=|<<|>>|\\+\\+|--|[+*/%&|^]|-(?!>))|(?:[+\\-*/%&|^]|<<|>>|\\+\\+|--)\\s*${esc}\\b(?!\\s*(?:->|\\[)))`);
    for (const idx of bodyIndices) {
      const code = lineRewrites.get(idx) ?? recs[idx].code;
      if (!containsIdent(code, svName)) continue;
      const ld = localDecls.get(svName);
      if (ld && ld.idx === idx) continue;
      if (arithRe.test(code)) {
        unsafeStructVars.add(svName);
        break;
      }
    }
  }

  if (unsafeStructVars.size > 0) {
    for (const bad of unsafeStructVars) structVars.delete(bad);
    if (structVars.size === 0 && arrayVars.size === 0 && (!dwarfGlobals || dwarfGlobals.size === 0)) return null;
    ({ rewrites: lineRewrites, structs: usedStructs } = runDerefRewrites());
    if (lineRewrites.size === 0) return null;
  }

  for (const [, svInfo] of structVars) {
    if (usedStructs.has(svInfo.structName) || lineRewrites.size > 0) {
      usedStructs.add(svInfo.structName);
    }
  }

  const outRecs = recs.map((r) => ({ ...r }));
  const setCode = (i, code) => { outRecs[i] = { ...outRecs[i], code }; };

  // In reexecutable mode, never alter the function signature for synthetic `hex_s_<hash8>` params;
  // instead bind a typed local alias `hex_s_<hash8> *s_<name> = (hex_s_<hash8> *)(uintptr_t)<name>;`
  // and rewrite field accesses in the body through `s_<name>` to preserve ABI compatibility.
  const inferredParamAliases = new Map(); // paramName -> { aliasName, def, origType }
  if (options.reexecutable === true) {
    for (const p of sig.params) {
      const sv = structVars.get(p.name);
      if (sv && !sv.isValue && sv.def.isInferredHexStruct) {
        const aliasName = `s_${p.name}`;
        if (!varTypes.has(aliasName)) {
          inferredParamAliases.set(p.name, { aliasName, def: sv.def, origType: p.type });
        }
      }
    }
  }

  let sigChanged = false;
  const newParams = sig.params.map((p) => {
    const sv = structVars.get(p.name);
    if (sv && !sv.isValue) {
      if (inferredParamAliases.has(p.name)) {
        return { ...p, customDecl: null };
      }
      const desired = sv.def.isInferredHexStruct
        ? `${sv.def.name} *`
        : `${sv.isConst ? 'const ' : ''}${sv.def.kind} ${sv.def.name} *`;
      if (normType(p.type) !== normType(desired)) sigChanged = true;
      return { ...p, type: desired, customDecl: null };
    }
    const av = arrayVars.get(p.name);
    if (av && av.isParam && Array.isArray(av.dims) && av.dims.length > 0) {
      const elemCt = dwarfScalarFieldCType(av.elemType, av.elemSize, av.elemType === 'float' || av.elemType === 'double');
      const constPfx = av.isConst ? 'const ' : '';
      if (av.dims.length === 1) {
        const desired = `${constPfx}${elemCt} *`;
        if (normType(p.type) !== normType(desired)) sigChanged = true;
        return { ...p, type: desired, customDecl: null };
      }
      const tailDims = av.dims.slice(1).map((d) => `[${d}]`).join('');
      const customDecl = `${constPfx}${elemCt} (*${p.name})${tailDims}`;
      sigChanged = true;
      return { ...p, type: `${constPfx}${elemCt} *`, customDecl };
    }
    return { ...p, customDecl: null };
  });
  if (sigChanged) {
    const paramStr = newParams.map((p) => (p.customDecl ? p.customDecl : (p.type.endsWith('*') ? `${p.type}${p.name}` : `${p.type} ${p.name}`))).join(', ');
    setCode(sigIdx, outRecs[sigIdx].code.slice(0, sig.open + 1) + paramStr + outRecs[sigIdx].code.slice(sig.close));
  }

  for (const [svName, svInfo] of structVars) {
    if (svInfo.isParam || svInfo.declIdx < 0 || svInfo.isValue) continue;
    const ld = localDecls.get(svName);
    if (!ld || ld.decl.isMultiDecl) continue;
    const typeStr = svInfo.def.isInferredHexStruct
      ? `${svInfo.def.name} *`
      : `${svInfo.isConst ? 'const ' : ''}${svInfo.def.kind} ${svInfo.def.name} *`;
    if (ld.decl.init != null) {
      const rhsUnwrapped = unwrapU64Cast(ld.decl.init);
      let newInit = ld.decl.init;
      if (inferredParamAliases.has(rhsUnwrapped)) {
        newInit = inferredParamAliases.get(rhsUnwrapped).aliasName;
      } else if (structVars.has(rhsUnwrapped)) {
        newInit = rhsUnwrapped;
      } else if (rhsUnwrapped === '0' || rhsUnwrapped === '0ULL' || rhsUnwrapped === 'NULL') {
        newInit = 'NULL';
      } else {
        const initTrim = ld.decl.init.trim();
        const rhsType = varTypes.get(initTrim) ?? '';
        newInit = isSafeStructCastSource(rhsType)
          ? `(${typeStr})${initTrim}`
          : `(${typeStr})(uintptr_t)(${ld.decl.init})`;
      }
      setCode(svInfo.declIdx, `${typeStr}${svName} = ${newInit};`);
    } else {
      setCode(svInfo.declIdx, `${typeStr}${svName};`);
    }
  }

  for (const [idx, rawCode] of lineRewrites) {
    let code = rawCode;
    for (const [pName, al] of inferredParamAliases) {
      const esc = escapeRe(pName);
      code = code.replace(new RegExp(String.raw`\b${esc}(?=->|\[)`, 'g'), al.aliasName);
    }
    setCode(idx, code);
  }

  // When a local variable is retyped to a struct pointer (e.g., `struct Point *v1;`),
  // strip redundant `(uintptr_t)` / `(intptr_t)` on direct void*-returning allocator
  // assignments (`v1 = (uintptr_t)malloc(8);` -> `v1 = malloc(8);`) so GCC-14 C11
  // `-Werror=int-conversion` never rejects integer-to-pointer assignment.
  for (const idx of bodyIndices) {
    const code = outRecs[idx].code;
    const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(\s*(?:uintptr_t|intptr_t)\s*\)\s*((?:malloc|calloc|realloc|aligned_alloc)\s*\([\s\S]+\));\s*$/.exec(code);
    if (!am) continue;
    const callExpr = am[2];
    const lp = callExpr.indexOf('(');
    if (lp < 0 || matchParen(callExpr, lp) !== callExpr.length - 1) continue;
    const svInfo = structVars.get(am[1]);
    if (svInfo && !svInfo.isValue && !inferredParamAliases.has(am[1])) {
      setCode(idx, `${am[1]} = ${callExpr};`);
    }
  }

  for (const [name, ld] of localDecls) {
    if (structVars.has(name) || !ld.decl.init || ld.decl.isMultiDecl) continue;
    if (!INT64_TYPE_RE.test(ld.decl.type)) continue;
    const rhsTrim = ld.decl.init.trim();
    if (structVars.has(rhsTrim) && !inferredParamAliases.has(rhsTrim)) {
      setCode(ld.idx, `${ld.decl.type} ${name} = (${ld.decl.type})(uintptr_t)${rhsTrim};`);
    }
  }

  if (inferredParamAliases.size > 0) {
    const aliasRecs = [];
    const bodyIndent = outRecs[bodyIndices[0]]?.indent || 1;
    for (const [pName, al] of inferredParamAliases) {
      const needUptr = !isSafeStructCastSource(al.origType);
      const initExpr = needUptr ? `(${al.def.name} *)(uintptr_t)${pName}` : `(${al.def.name} *)${pName}`;
      aliasRecs.push({
        src: null,
        indent: bodyIndent,
        code: `${al.def.name} *${al.aliasName} = ${initExpr};`,
        lits: [],
        cmt: '',
        blank: false,
        kind: 'decl',
        removed: false,
      });
    }
    outRecs.splice(openIdx + 1, 0, ...aliasRecs);
  }

  if (options.reexecutable === true && usedStructs.size > 0) {
    const preludeRecs = buildDwarfStructPreludeRecs(dwarfMap, usedStructs, options._outInferredTypedefs);
    if (preludeRecs.length > 0) {
      outRecs.splice(sigIdx, 0, ...preludeRecs);
    }
  }

  return outRecs;
}

/* ── Section 2F #2: Public Post-WASM/JS Helpers ──────────────────────── */

function maskLineLiterals(raw) {
  const lits = [];
  let code = '';
  let cmt = '';
  let quote = null;
  let litStart = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) {
        const idx = lits.length;
        lits.push(raw.slice(litStart, i + 1));
        code += `__hexlit${idx}__`;
        quote = null;
        litStart = -1;
      }
      continue;
    }
    if (c === '/' && raw[i + 1] === '/') {
      cmt = raw.slice(i);
      break;
    }
    if (c === '"' || c === "'") {
      quote = c;
      litStart = i;
      continue;
    }
    code += c;
  }
  if (quote && litStart >= 0) code += raw.slice(litStart);
  return { code: code.trim(), cmt: cmt.trim(), lits };
}

function unmaskLineLiterals(code, lits) {
  if (!Array.isArray(lits) || lits.length === 0 || !code.includes('__hexlit')) return code;
  return code.replace(/__hexlit(\d+)__/g, (all, n) => {
    const idx = Number(n);
    return idx >= 0 && idx < lits.length ? lits[idx] : all;
  });
}

/**
 * Pure post-WASM/JS helper (Section 2F #2): masks literals, applies `rewriteDwarfStructs`
 * (covering DWARF structs, nested structs, multi-D arrays, stackVars, dwarfGlobals, and
 * cross-function `inferredParamStructs`), and returns lines in the exact input shape
 * (string[] or structured line objects).
 */
export function rewriteDwarfStructsOnLines(lines, options = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const usesObjects = lines.some((l) => l && typeof l === 'object');
  const recs = lines.map((line) => {
    const isObj = line && typeof line === 'object';
    const rawText = isObj ? String(line.text ?? '') : String(line ?? '');
    const indent = isObj ? (line.indent || 0) : Math.floor((rawText.match(/^(\s*)/)?.[1]?.length || 0) / 4);
    const blank = isObj ? (line.kind === 'blank' || rawText.trim() === '') : rawText.trim() === '';
    const { code, cmt, lits } = blank ? { code: '', cmt: '', lits: [] } : maskLineLiterals(rawText);
    return {
      src: isObj ? line : null,
      indent,
      code,
      lits,
      cmt,
      blank,
      kind: isObj ? (line.kind || (blank ? 'blank' : 'stmt')) : (blank ? 'blank' : 'stmt'),
      removed: false,
    };
  });

  const rewritten = rewriteDwarfStructs(recs, options);
  if (!rewritten) return lines;

  return rewritten.map((r) => {
    if (r.blank) {
      return usesObjects ? (r.src ? { ...r.src, kind: 'blank', text: '' } : { kind: 'blank', indent: 0, text: '' }) : '';
    }
    const text = unmaskLineLiterals(r.code, r.lits) + (r.cmt ? ` ${r.cmt}` : '');
    if (usesObjects) {
      if (r.src) return { ...r.src, indent: r.indent, text };
      return { kind: r.kind || 'decl', indent: r.indent, text };
    }
    return '    '.repeat(Math.max(0, r.indent || 0)) + text;
  });
}

/**
 * Parses emitted `hex_s_<hash8>` typedefs and function signature/body param types
 * into `{ paramIdx, paramName, hash8, structName, byteSize, fields, typedefText }[]`
 * (with optional `.calleeArgs` array on the returned array for caller->callee propagation).
 */
export function extractInferredParamStructs(lines, rawTypedefStrings = []) {
  /** @type {any} */ const out = [];
  out.calleeArgs = [];
  if (!Array.isArray(lines) || lines.length === 0) return out;

  const lineTexts = lines.map((l) => (typeof l === 'string' ? l : String(l?.text ?? '')));
  const fullText = [
    ...(Array.isArray(rawTypedefStrings) ? rawTypedefStrings.filter((s) => typeof s === 'string') : []),
    lineTexts.join('\n'),
  ].join('\n');

  // 1. Parse every `typedef struct [__attribute__((packed))] hex_s_<hash8> { ... } hex_s_<hash8>;`
  const typedefByHash = new Map();
  const tdRe = /(?:#ifndef\s+HEX_S_[0-9A-Fa-f]{8}_DEFINED\s*\n#define\s+HEX_S_[0-9A-Fa-f]{8}_DEFINED\s*\n)?typedef\s+struct(?:\s+__attribute__\(\(packed\)\))?\s+hex_s_([0-9a-f]{8})\s*\{([\s\S]*?)\}\s*hex_s_\1\s*;(?:\s*\n#endif)?/g;
  let tm;
  while ((tm = tdRe.exec(fullText)) !== null) {
    const hash8 = tm[1].toLowerCase();
    if (typedefByHash.has(hash8)) continue;
    const body = tm[2];
    const fields = [];
    let curOff = 0;
    for (const rawLine of body.split(';')) {
      const s = rawLine.trim();
      if (!s) continue;
      const padM = /^(?:uint8_t|unsigned char)\s+_{1,2}pad_?[0-9A-Fa-f]+\s*\[\s*(\d+)\s*\]$/.exec(s);
      if (padM) { curOff += Number(padM[1]); continue; }
      const fm = /^(.+?[\s*]+)([A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
      if (!fm) continue;
      const cType = normType(fm[1]);
      const name = fm[2];
      const isPtr = cType.endsWith('*');
      const sz = isPtr ? 8 : (ELEM_SIZE.get(elemType(cType)) ?? 0);
      if (sz <= 0) continue;
      const align = sz;
      if (!tm[0].includes('packed') && align > 1 && curOff % align !== 0) {
        curOff = (curOff + align - 1) & ~(align - 1);
      }
      fields.push({
        offset: curOff,
        size: sz,
        kind: canonicalFieldKind(cType, cType === 'float' || cType === 'double', isPtr),
        cType,
        name,
      });
      curOff += sz;
    }
    const layout = buildCanonicalInferredStruct(fields);
    if (layout) {
      typedefByHash.set(hash8, { ...layout, hash8, structName: `hex_s_${hash8}`, typedefText: tm[0].trim() });
    }
  }
  if (typedefByHash.size === 0) return out;

  // 2. Find function signature and map `hex_s_<hash8> *param` (and body casts/locals)
  const varToLayout = new Map();
  let sigIdx = -1;
  for (let i = 0; i < lineTexts.length; i++) {
    const s = lineTexts[i].trim();
    if (!s || !s.includes('(') || s.endsWith(';') || KEYWORDS.has(s.split(/[\s(]/)[0])) continue;
    if (/\)\s*\{$/.test(s) || (i + 1 < lineTexts.length && lineTexts[i + 1].trim() === '{')) {
      sigIdx = i;
      break;
    }
  }
  const seenParamIdx = new Set();
  if (sigIdx >= 0) {
    const sig = parseSignature(lineTexts[sigIdx].trim());
    if (sig) {
      sig.params.forEach((p, idx) => {
        const hm = /\bhex_s_([0-9a-f]{8})\s*\*/.exec(p.type);
        if (hm && typedefByHash.has(hm[1])) {
          const lay = typedefByHash.get(hm[1]);
          varToLayout.set(p.name, lay);
          seenParamIdx.add(idx);
          out.push({ paramIdx: idx, paramName: p.name, ...lay });
        }
      });
      // Also detect body local bindings `(hex_s_<hash8> *)(uintptr_t)param`
      const bodyStr = lineTexts.slice(sigIdx + 1).join('\n');
      sig.params.forEach((p, idx) => {
        if (seenParamIdx.has(idx)) return;
        const esc = escapeRe(p.name);
        const bm = new RegExp(`\\(\\s*hex_s_([0-9a-f]{8})\\s*\\*\\s*\\)\\s*(?:\\(\\s*uintptr_t\\s*\\)\\s*)?${esc}\\b`).exec(bodyStr);
        if (bm && typedefByHash.has(bm[1])) {
          const lay = typedefByHash.get(bm[1]);
          varToLayout.set(p.name, lay);
          seenParamIdx.add(idx);
          out.push({ paramIdx: idx, paramName: p.name, ...lay });
        }
      });
    }
  }

  // 3. Collect local `hex_s_<hash8> *var` declarations and caller->callee argument propagation
  for (let i = Math.max(0, sigIdx + 1); i < lineTexts.length; i++) {
    const s = lineTexts[i].trim();
    const lm = /\bhex_s_([0-9a-f]{8})\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\b/.exec(s);
    if (lm && typedefByHash.has(lm[1])) {
      varToLayout.set(lm[2], typedefByHash.get(lm[1]));
    }
  }
  if (varToLayout.size > 0) {
    const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    for (let i = Math.max(0, sigIdx + 1); i < lineTexts.length; i++) {
      const s = lineTexts[i].trim();
      if (!s.includes('(')) continue;
      callRe.lastIndex = 0;
      let cm;
      while ((cm = callRe.exec(s)) !== null) {
        const fnName = cm[1];
        if (KEYWORDS.has(fnName) || LIBC_PTR_ARGS.has(fnName) || ALLOC_FUNCS.has(fnName)) continue;
        const open = cm.index + fnName.length;
        const close = matchParen(s, open);
        if (close < 0) continue;
        const args = splitTop(s.slice(open + 1, close), ',');
        for (let ai = 0; ai < args.length; ai++) {
          const a = unwrapDwarfAddrExpr(args[ai].trim());
          const lay = varToLayout.get(a);
          if (!lay) continue;
          const subM = /^sub_([0-9A-Fa-f]+)$/.exec(fnName);
          out.calleeArgs.push({
            calleeName: fnName,
            calleeAddrHex: subM ? subM[1].toLowerCase() : null,
            argIdx: ai,
            ...lay,
          });
        }
      }
    }
  }
  return out;
}

/* ── main pass ──────────────────────────────────────────────────────── */

function preSplitMultiUint64Decls(recs) {
  const span = findFunctionSpan(recs);
  if (!span) return { recs, split: false };
  const { openIdx, closeIdx } = span;
  let anySplit = false;
  const expanded = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (i > openIdx && i < closeIdx && r && !r.blank && !r.removed && r.code && r.code.includes(',')) {
      const dList = parseMultiLocalDecls(r.code);
      if (dList && dList.length > 1
          && dList.every((d) => d.kind !== 'array' && !d.type.endsWith('*') && INT64_TYPE_RE.test(d.type))) {
        anySplit = true;
        for (let k = 0; k < dList.length; k++) {
          const d = dList[k];
          const declCode = d.init != null ? `${d.type} ${d.name} = ${d.init};` : `${d.type} ${d.name};`;
          expanded.push({ ...r, code: declCode, cmt: k === 0 ? r.cmt : '', kind: 'decl' });
        }
        continue;
      }
    }
    expanded.push(r);
  }
  return anySplit ? { recs: expanded, split: true } : { recs, split: false };
}

export function rewritePointers(recs, options = {}) {
  if (!Array.isArray(recs) || recs.length === 0) return null;
  const preSplit = preSplitMultiUint64Decls(recs);
  let workRecs = preSplit.recs;

  let dwarfChanged = false;
  if (options?.dwarfTypes || options?.functionDwarfTypes || options?.dwarfGlobals?.size || options?.inferredParamStructs?.size) {
    const dwarfRes = rewriteDwarfStructs(workRecs, options);
    if (dwarfRes) {
      workRecs = dwarfRes;
      dwarfChanged = true;
    }
  }

  const wasmRes = rewritePointersWasm(workRecs, options);
  if (wasmRes !== undefined) return wasmRes ?? (dwarfChanged ? workRecs : null);
  recs = workRecs;

  const isReexec = options?.reexecutable === true;

  const span = findFunctionSpan(recs);
  if (!span) return dwarfChanged ? recs : null;

  let { sigIdx, openIdx, closeIdx } = span;
  const sigRec = recs[sigIdx];
  const sig = parseSignature(sigRec.code);
  if (!sig) return dwarfChanged ? recs : null;

  const bodyIndices = [];
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    bodyIndices.push(i);
  }
  const isEmptyCxxSig = bodyIndices.length === 0
    && (/^(?:non-)?virtual\s+thunk\s+to\s+/.test(sig.name)
      || /^_?Z(?:N(?:K)?(?:\d+|St)|Thn\d+_N|Tv\d+_n\d+_N|Z\d+.*ENK)/.test(sig.name)
      || (sig.name.includes('::') && (!sig.name.startsWith('std::') || isStdMemberName(sig.name))));
  if (bodyIndices.length === 0 && !isEmptyCxxSig) return dwarfChanged ? recs : null;

  // Collect variable types, candidates, and existing pointers
  const varTypes = new Map();
  const candidates = new Map(); // name -> { name, isParam, paramIndex, declIdx, origType }
  const existingPtrs = new Map(); // name -> { elem, isConst, isArray }

  sig.params.forEach((p, idx) => {
    varTypes.set(p.name, p.type);
    if (INT64_TYPE_RE.test(p.type)) {
      if (!isReexec) {
        candidates.set(p.name, { name: p.name, isParam: true, paramIndex: idx, declIdx: -1, origType: p.type });
      }
    } else if (p.type.endsWith('*')) {
      const base = p.type.slice(0, -1).trim();
      existingPtrs.set(p.name, { elem: elemType(base), isConst: /^const\s+/.test(base), isArray: false });
    }
  });

  // Split multi-declarator `uint64` lines (e.g. `uint64 t1, res, t3 = n;`) before candidate analysis
  if (isReexec) {
    let anySplit = false;
    const expanded = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (i > openIdx && i < closeIdx && r && !r.blank && !r.removed) {
        const dList = parseMultiLocalDecls(r.code);
        if (dList && dList.length > 1 && dList.some((d) => INT64_TYPE_RE.test(d.type))) {
          anySplit = true;
          for (const d of dList) {
            const declCode = d.init != null ? `${d.type} ${d.name} = ${d.init};` : `${d.type} ${d.name};`;
            expanded.push({ ...r, code: declCode, kind: 'decl' });
          }
          continue;
        }
      }
      expanded.push(r);
    }
    if (anySplit) {
      recs = expanded;
      const newSpan = findFunctionSpan(recs);
      if (newSpan) {
        sigIdx = newSpan.sigIdx;
        openIdx = newSpan.openIdx;
        closeIdx = newSpan.closeIdx;
        bodyIndices.length = 0;
        for (let i = openIdx + 1; i < closeIdx; i++) {
          const r = recs[i];
          if (!r || r.removed || r.blank) continue;
          bodyIndices.push(i);
        }
      }
    }
  }

  const declIdxSet = new Set();
  for (const idx of bodyIndices) {
    const r = recs[idx];
    const d = parseLocalDecl(r.code);
    if (!d) continue;
    declIdxSet.add(idx);
    varTypes.set(d.name, d.kind === 'array' ? `${d.type} *` : d.type);
    if (d.kind === 'array') {
      existingPtrs.set(d.name, { elem: elemType(d.type), isConst: /^const\s+/.test(d.type), isArray: true });
    } else if (d.kind === 'ptr') {
      const base = d.type.slice(0, -1).trim();
      existingPtrs.set(d.name, { elem: elemType(base), isConst: /^const\s+/.test(base), isArray: false, declIdx: idx });
    } else if (INT64_TYPE_RE.test(d.type)) {
      // Never touch synthetic stack pointer or hex runtime helpers
      if (d.name === 'sp' || d.name.startsWith('__hex_')) continue;
      if (!candidates.has(d.name)) {
        candidates.set(d.name, { name: d.name, isParam: false, paramIndex: -1, declIdx: idx, origType: d.type, init: d.init });
      }
    }
  }

  // Disqualify any candidate whose address is taken (`&X`)
  const disqualified = new Set();
  for (const [name] of candidates) {
    const addrOfRe = varRe('addrOf', name, (e) => new RegExp(String.raw`(?<!&)&(?!&)[\s(]*${e}\b`));
    for (const idx of bodyIndices) {
      const c = recs[idx].code;
      if (c.includes('&') && c.includes(name) && addrOfRe.test(c)) {
        disqualified.add(name);
        break;
      }
    }
  }

  // Per-candidate evidence & constraints
  const info = new Map();
  for (const [name] of candidates) {
    info.set(name, {
      derefTypes: new Map(), // elem -> count
      castTypes: new Map(),  // elem -> count (includes 'void')
      libcTypes: new Map(),  // 'char' | 'void' -> count
      existingLinks: new Set(), // elemType from existingPtrs
      links: new Set(),      // other candidate names (type-sharing component)
      disqBackLinks: new Set(), // if other is disqualified, X must also be disqualified
      offsets: [],           // { offsetTerms, derefElem: string|null, kind }
      hasDeref: false,
      hasStep: false,
      hasNonZeroOffset: false,
      hasReturn: false,
      hasMemLoadAssign: false,
      hasByteSub: false,
      hasConstSource: false,
      stackBufSources: new Set(),
      totalUses: 0,
    });
  }

  // Pre-parse deref/cast spans and libc calls per body record
  const recSpans = new Map();
  const recLibc = new Map();
  for (const idx of bodyIndices) {
    recSpans.set(idx, findDerefAndCastSpans(recs[idx].code));
    recLibc.set(idx, findLibcCalls(recs[idx].code, recs[idx].lits, options?.stringAt));
  }

  // Analyze every candidate's occurrences across the function
  const copyToRe = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/;
  const recordSrcPtrSafety = (st, rawRhs, src) => {
    const t = String(rawRhs ?? '').trim();
    const cm = SIMPLE_PTR_CAST_RE.exec(t);
    if (cm && /\bconst\b/.test(cm[1])) st.hasConstSource = true;
    if (src.kind === 'copy' && existingPtrs.has(src.base)) {
      const exInfo = existingPtrs.get(src.base);
      if (exInfo.isConst) st.hasConstSource = true;
      if (exInfo.isArray && src.base.startsWith('stack_buf')) st.stackBufSources.add(exInfo.elem);
    } else if (src.kind === 'addr') {
      const un = stripOuterParens(unwrapU64Cast(t));
      const terms = splitAdditiveTerms(un);
      if (terms) {
        for (const tm of terms) {
          if (tm.sign !== '+') continue;
          const base = stripOuterParens(unwrapU64Cast(tm.expr));
          const arrM = /^&\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(base);
          const exArr = arrM ? existingPtrs.get(arrM[1]) : null;
          if (exArr && exArr.isArray) {
            if (exArr.isConst) st.hasConstSource = true;
            if (arrM[1].startsWith('stack_buf')) st.stackBufSources.add(exArr.elem);
          }
        }
      }
    }
  };
  const hasSizeofVar = (code, X) => {
    if (!code.includes('sizeof')) return false;
    const esc = X.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\bsizeof\\b\\s*(?:\\(\\s*${esc}\\s*\\)|${esc}\\b)`).test(code);
  };
  const analyzeCandidate = (X) => {
    const st = info.get(X);
    const cand = candidates.get(X);
    if (!cand.isParam && cand.declIdx != null && cand.declIdx >= 0) {
      const dcode = recs[cand.declIdx].code;
      if (/\b(?:static|volatile)\b/.test(dcode)) {
        disqualified.add(X);
        return;
      }
    }
    const stepRe = varRe('step', X, (e) => new RegExp(String.raw`^${e}\s*([-+])=\s*(.+);$`));
    const incDecRe = varRe('incDec', X, (e) => new RegExp(String.raw`^(?:(?:\+\+|--)\s*${e}|${e}\s*(?:\+\+|--));$`));
    const assignRe = varRe('assign', X, (e) => new RegExp(String.raw`^${e}\s*=(?!=)\s*(.+);$`));
    const returnRe = varRe('ret', X, (e) => new RegExp(String.raw`^return\s+${e};$`));
    const nullCmp1 = varRe('nullCmp1', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)${e}\b\s*[!=]=\s*0\b(?![xX.])`, 'g'));
    const nullCmp2 = varRe('nullCmp2', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*0\b(?![xX.])\s*[!=]=\s*)${e}\b(?![\s]*[+\-*/%&|^<>=])`, 'g'));
    const boolNot = varRe('boolNot', X, (e) => new RegExp(String.raw`((?:^|[(?:,]|&&|\|\|)\s*!\s*)${e}\b(?=\s*(?:[),?:]|&&|\|\||$))`, 'g'));
    const condBare = varRe('condBare', X, (e) => new RegExp(String.raw`(\b(?:if|while)\s*\(\s*)${e}\b(?=\s*\))`, 'g'));
    const ptrCmpL = varRe('ptrCmpL', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|&&|\|\||(?<![=!<>])=)\s*)${e}\b\s*(==|!=|<|<=|>|>=)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*(?:[),?:;]|&&|\|\||$))`, 'g'));
    const ptrCmpR = varRe('ptrCmpR', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|&&|\|\||(?<![=!<>])=)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:==|!=|<|<=|>|>=)\s*)${e}\b(?=\s*(?:[),?:;]|&&|\|\||$))`, 'g'));
    const mapFailCmp = varRe('mapFailCmp', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|&&|\|\|)\s*)${e}\b(?:\s*[!=]=\s*-1ULL\b|\s*\+\s*1\s*[!=]=\s*0\b)`, 'g'));
    const ptrSubL = varRe('ptrSubL', X, (e) => new RegExp(String.raw`((?:^|[(?:,!+]|&&|\|\||(?<![=!<>])=)\s*)${e}\b\s*-\s*([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*(?:[),?:;+]|&&|\|\||$))`, 'g'));
    const ptrSubR = varRe('ptrSubR', X, (e) => new RegExp(String.raw`((?:^|[(?:,!+]|&&|\|\||(?<![=!<>])=)\s*([A-Za-z_][A-Za-z0-9_]*)\s*-\s*)${e}\b(?=\s*(?:[),?:;+]|&&|\|\||$))`, 'g'));
    const charCallSub = varRe('charCallSub', X, (e) => new RegExp(String.raw`((?:\(\s*unsigned\s+__int64\s*\)\s*)?(?:stpcpy|stpncpy|strchr|strrchr|strstr|strpbrk|memchr|memrchr)\s*\([^;]*\)\s*-\s*)${e}\b(?=\s*(?:[),?:;+]|&&|\|\||$))`, 'g'));

    const isReexecI64ParamIdent = (expr) => {
      if (!isReexec) return false;
      const t = unwrapU64Cast(String(expr || '').trim());
      if (!t) return false;
      for (const p of sig.params) {
        if (p.name === t && INT64_TYPE_RE.test(p.type)) return true;
      }
      return false;
    };

    const isExtAddrAtom = (s) => {
      const t = stripOuterParens(s);
      if (t.length < 2 || t[0] !== '&' || t[1] === '&') return false;
      const rest = t.slice(1).trim();
      if (!rest || !/[A-Za-z_]/.test(rest[0])) return false;
      let p = 0;
      while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
      while (p < rest.length) {
        if (rest[p] === '.') {
          p++;
          if (p >= rest.length || !/[A-Za-z_]/.test(rest[p])) return false;
          while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
        } else if (rest[p] === '-' && rest[p + 1] === '>') {
          p += 2;
          if (p >= rest.length || !/[A-Za-z_]/.test(rest[p])) return false;
          while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
        } else if (rest[p] === '[') {
          let d = 1;
          p++;
          while (p < rest.length && d > 0) {
            if (rest[p] === '[') d++;
            else if (rest[p] === ']') d--;
            else if (rest[p] === '(' || rest[p] === ';') return false;
            p++;
          }
          if (d !== 0) return false;
        } else {
          return false;
        }
      }
      return true;
    };
    const isExtPtrSource = (rhs) => {
      const uncast = unwrapU64Cast(String(rhs ?? '').trim());
      if (!uncast) return null;
      if ((uncast.length >= 2 && uncast.startsWith('"') && uncast.endsWith('"')) || /^__hexlit\d+__$/.test(uncast)) {
        return { kind: 'charret', expr: uncast };
      }
      const terms = splitAdditiveTerms(uncast);
      if (terms) {
        for (const tm of terms) {
          if (tm.sign !== '+') continue;
          const base = unwrapU64Cast(tm.expr);
          if (isExtAddrAtom(base)) return { kind: 'addr', expr: uncast };
        }
      }
      return null;
    };

    // Check declaration initializer if any
    if (cand.declIdx >= 0 && cand.init !== null && cand.init !== undefined) {
      let src = isSimplePointerSourceRhs(cand.init, existingPtrs, candidates)
        ?? isExtPtrSource(cand.init);
      if (!src) {
        if (!isReexecI64ParamIdent(cand.init)) {
          disqualified.add(X);
          return;
        }
        src = { kind: 'none' };
      }
      if (src.kind === 'copy') {
        if (candidates.has(src.base)) {
          st.links.add(src.base);
          info.get(src.base).links.add(X);
          info.get(src.base).disqBackLinks.add(X);
          if (src.offsetTerms.length > 0) {
            st.hasNonZeroOffset = true;
            st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
          }
        } else if (existingPtrs.has(src.base)) {
          const exInfo = existingPtrs.get(src.base);
          st.existingLinks.add(exInfo.elem);
          if (src.offsetTerms.length > 0 && (cand.isParam || ELEM_SIZE.get(exInfo.elem) !== 1)) {
            st.hasNonZeroOffset = true;
            st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
          }
        }
      } else if (src.kind === 'cast' && src.elem !== 'void') {
        st.castTypes.set(src.elem, (st.castTypes.get(src.elem) ?? 0) + 1);
      } else if (src.kind === 'charret') {
        st.libcTypes.set('char', (st.libcTypes.get('char') ?? 0) + 1);
      } else if (src.kind === 'memload') {
        st.hasMemLoadAssign = true;
      } else if (src.kind === 'alloc' && isReexec) {
        st.libcTypes.set('void', (st.libcTypes.get('void') ?? 0) + 1);
      }
      recordSrcPtrSafety(st, cand.init, src);
    }

    for (const idx of bodyIndices) {
      const code = recs[idx].code;
      if (!code.includes(X)) continue;
      const positions = findIdentPositions(code, X);
      if (positions.length === 0) continue;
      if (hasSizeofVar(code, X)) {
        disqualified.add(X);
        return;
      }

      // Handle own declaration record
      if (idx === cand.declIdx) {
        // Only the declared name itself is on LHS; if X appears in its own init, disqualify
        if (positions.length > 1) { disqualified.add(X); return; }
        continue;
      }

      // Handle another local's declaration record `TYPE Y = X + off;` or `T *Y = (T *)(X + off);`
      let isOtherDecl = false;
      if (declIdxSet.has(idx)) {
        const d = parseLocalDecl(code);
        if (d && d.init && containsIdent(d.init, X)) {
          if (candidates.has(d.name)) {
            const dec = decomposeAddrExpr(d.init, X);
            if (dec) {
              st.totalUses += positions.length;
              st.links.add(d.name);
              info.get(d.name).links.add(X);
              st.disqBackLinks.add(d.name);
              if (dec.offsetTerms.length > 0) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'copy' });
              }
              continue;
            }
          } else if (d.kind === 'ptr') {
            const castM = SIMPLE_PTR_CAST_RE.exec(d.init);
            if (castM) {
              const dec = decomposeAddrExpr(castM[2], X);
              const ce = elemType(castM[1]);
              if (dec && (ce === 'void' || ELEM_SIZE.has(ce))) {
                st.totalUses += positions.length;
                st.castTypes.set(ce, (st.castTypes.get(ce) ?? 0) + 1);
                if (dec.offsetTerms.length > 0) {
                  st.hasNonZeroOffset = true;
                  st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'cast' });
                }
                continue;
              }
            }
          }
          isOtherDecl = true;
        } else {
          disqualified.add(X);
          return;
        }
      }

      st.totalUses += positions.length;
      const covered = new Set();

      // 1. Derefs and pointer casts
      for (const sp of recSpans.get(idx)) {
        const innerPositions = positions.filter((p) => p >= sp.opStart && p < sp.opEnd);
        if (innerPositions.length === 0) continue;
        if (sp.kind === 'deref') {
          if (!ELEM_SIZE.has(sp.elem)) { disqualified.add(X); return; }
          if (!sp.parenthesized && sp.operand === X) {
            st.hasDeref = true;
            st.derefTypes.set(sp.elem, (st.derefTypes.get(sp.elem) ?? 0) + 1);
            covered.add(innerPositions[0]);
          } else {
            const dec = decomposeAddrExpr(sp.operand, X);
            if (dec && innerPositions.length === 1) {
              st.hasDeref = true;
              st.derefTypes.set(sp.elem, (st.derefTypes.get(sp.elem) ?? 0) + 1);
              if (dec.offsetTerms.length > 0) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: sp.elem, kind: 'deref' });
              }
              covered.add(innerPositions[0]);
            }
          }
        } else {
          // Pointer cast `(T *)...`
          if (sp.elem !== 'void' && !ELEM_SIZE.has(sp.elem)) continue;
          if (!sp.parenthesized && sp.operand === X) {
            st.castTypes.set(sp.elem, (st.castTypes.get(sp.elem) ?? 0) + 1);
            covered.add(innerPositions[0]);
          } else {
            const dec = decomposeAddrExpr(sp.operand, X);
            if (dec && innerPositions.length === 1) {
              st.castTypes.set(sp.elem, (st.castTypes.get(sp.elem) ?? 0) + 1);
              if (dec.offsetTerms.length > 0) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'cast' });
              }
              covered.add(innerPositions[0]);
            }
          }
        }
      }

      // 2. Direct libc pointer arguments (without cast)
      for (const call of recLibc.get(idx)) {
        for (const arg of call.args) {
          const argKind = call.spec[arg.index];
          if (!argKind) continue;
          const innerPositions = positions.filter((p) => p >= arg.start && p < arg.end && !covered.has(p));
          if (innerPositions.length !== 1) continue;
          const dec = decomposeAddrExpr(arg.text, X);
          if (dec) {
            const ltype = argKind === 'char' ? 'char' : 'void';
            st.libcTypes.set(ltype, (st.libcTypes.get(ltype) ?? 0) + 1);
            if (dec.offsetTerms.length > 0) {
              st.hasNonZeroOffset = true;
              st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'libc' });
            }
            covered.add(innerPositions[0]);
          }
        }
      }

      // 2b. Single-role POSIX pthread_mutex_lock/unlock/init/destroy first argument (1:1 with C++ ida_pointers_analyze.cpp:299-341)
      if (code.includes('pthread_mutex_')) {
        const mutexFns = ['pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_mutex_init', 'pthread_mutex_destroy'];
        for (const fn of mutexFns) {
          const fnPos = code.indexOf(fn);
          if (fnPos < 0) continue;
          let p = fnPos;
          while (p < code.length && /[A-Za-z0-9_]/.test(code[p])) p++;
          while (p < code.length && /\s/.test(code[p])) p++;
          if (p >= code.length || code[p] !== '(') continue;
          const cl = matchParen(code, p);
          if (cl <= p + 1) continue;
          const aStart = p + 1;
          let aEnd = cl;
          let dp = 0;
          for (let k = aStart; k < cl; k++) {
            if (code[k] === '(') dp++;
            else if (code[k] === ')') dp--;
            else if (code[k] === ',' && dp === 0) { aEnd = k; break; }
          }
          const innerPos = positions.filter((pos) => pos >= aStart && pos < aEnd && !covered.has(pos));
          if (innerPos.length !== 1) continue;
          let a0 = code.slice(aStart, aEnd).trim();
          if (a0.startsWith('(pthread_mutex_t *)')) a0 = a0.slice(19).trim();
          else if (a0.startsWith('(pthread_mutex_t*)')) a0 = a0.slice(18).trim();
          else if (a0.startsWith('(void *)')) a0 = a0.slice(8).trim();
          a0 = unwrapU64Cast(a0);
          if (stripOuterParens(a0) === X) {
            st.castTypes.set('pthread_mutex_t', (st.castTypes.get('pthread_mutex_t') ?? 0) + 1);
            covered.add(innerPos[0]);
          }
        }
      }

      // 2c. Read-only POSIX perror(const char *) first argument
      if (code.includes('perror')) {
        const pm = /\bperror\s*\(/.exec(code);
        if (pm) {
          const op = pm.index + pm[0].length - 1;
          const cl = matchParen(code, op);
          if (cl > op) {
            const aStart = op + 1;
            const aEnd = cl;
            const innerPos = positions.filter((p) => p >= aStart && p < aEnd && !covered.has(p));
            if (innerPos.length === 1) {
              let a0 = code.slice(aStart, aEnd).trim();
              a0 = a0.replace(/^\(\s*(?:const\s+)?char\s*\*\s*\)\s*/, '');
              a0 = unwrapU64Cast(a0);
              if (stripOuterParens(a0) === X) {
                st.libcTypes.set('char', (st.libcTypes.get('char') ?? 0) + 1);
                covered.add(innerPos[0]);
              }
            }
          }
        }
      }

      if (isOtherDecl) {
        if (covered.size !== positions.length) {
          disqualified.add(X);
          return;
        }
        continue;
      }

      // 3. Step statement: `X += offset;` / `X -= offset;` / `++X;` / `--X;` / `X++;` / `X--;`
      const stepM = stepRe.exec(code);
      if (stepM) {
        const rhsTerms = splitAdditiveTerms(stepM[2]);
        if (rhsTerms && !containsIdent(stepM[2], X)) {
          st.hasStep = true;
          st.hasNonZeroOffset = true;
          st.offsets.push({ offsetTerms: rhsTerms, derefElem: null, kind: 'step' });
          covered.add(0);
        }
      } else if (incDecRe.test(code) && positions.length === 1) {
        st.hasStep = true;
        st.hasNonZeroOffset = true;
        st.offsets.push({ offsetTerms: [{ sign: '+', expr: '1' }], derefElem: null, kind: 'step' });
        covered.add(positions[0]);
      }

      // 4. Assignment to X: `X = rhs;`
      const asgM = assignRe.exec(code);
      if (asgM) {
        let src = isSimplePointerSourceRhs(asgM[1], existingPtrs, candidates)
          ?? isExtPtrSource(asgM[1]);
        if (!src && isReexecI64ParamIdent(asgM[1])) {
          src = { kind: 'none' };
        }
        if (src) {
          covered.add(0);
          if (src.kind === 'copy') {
            if (src.base === X) {
              // Self-offset `X = X + off;`
              const rhsPos = positions.filter((p) => p > 0);
              if (rhsPos.length === 1) {
                covered.add(rhsPos[0]);
                if (src.offsetTerms.length > 0) {
                  st.hasNonZeroOffset = true;
                  st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
                }
              }
            } else if (candidates.has(src.base)) {
              st.links.add(src.base);
              info.get(src.base).links.add(X);
              info.get(src.base).disqBackLinks.add(X);
              if (src.offsetTerms.length > 0) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
              }
            } else if (existingPtrs.has(src.base)) {
              const exInfo = existingPtrs.get(src.base);
              st.existingLinks.add(exInfo.elem);
              if (src.offsetTerms.length > 0 && (cand.isParam || ELEM_SIZE.get(exInfo.elem) !== 1)) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
              }
            }
          } else if (src.kind === 'charret') {
            st.libcTypes.set('char', (st.libcTypes.get('char') ?? 0) + 1);
          } else if (src.kind === 'memload') {
            st.hasMemLoadAssign = true;
          } else if (src.kind === 'alloc' && isReexec) {
            st.libcTypes.set('void', (st.libcTypes.get('void') ?? 0) + 1);
          }
          recordSrcPtrSafety(st, asgM[1], src);
        }
      }

      // 5. Copy from X to another candidate Y: `Y = X;` or `Y = X + off;`
      const copyM = copyToRe.exec(code);
      if (copyM && copyM[1] !== X && candidates.has(copyM[1])) {
        const rhsStart = code.indexOf('=') + 1;
        const rhsPositions = positions.filter((p) => p >= rhsStart && !covered.has(p));
        if (rhsPositions.length === 1) {
          const dec = decomposeAddrExpr(copyM[2], X);
          if (dec) {
            st.links.add(copyM[1]);
            info.get(copyM[1]).links.add(X);
            st.disqBackLinks.add(copyM[1]);
            if (dec.offsetTerms.length > 0) {
              st.hasNonZeroOffset = true;
              st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'copy' });
            }
            covered.add(rhsPositions[0]);
          }
        }
      }

      // 6. Null and MAP_FAILED comparisons: `X == 0`, `X != 0`, `X != -1ULL`, `!X`, `if ( X )`, `while ( X )`
      if (code.includes('0')) {
        for (const m of code.matchAll(nullCmp1)) covered.add(m.index + m[1].length);
        for (const m of code.matchAll(nullCmp2)) covered.add(m.index + m[1].length);
      }
      if (code.includes('!')) {
        for (const m of code.matchAll(boolNot)) covered.add(m.index + m[1].length);
      }
      if (code.includes('if') || code.includes('while')) {
        for (const m of code.matchAll(condBare)) covered.add(m.index + m[1].length);
      }
      if (code.includes('-1ULL') || code.includes('+ 1')) {
        for (const m of code.matchAll(mapFailCmp)) covered.add(m.index + m[1].length);
      }

      // 7. Pointer-to-pointer comparisons: `X <op> Y` or `Y <op> X`
      for (const m of code.matchAll(ptrCmpL)) {
        const other = m[3];
        if (other !== X && (candidates.has(other) || existingPtrs.has(other))) {
          covered.add(m.index + m[1].length);
          if (candidates.has(other)) {
            st.links.add(other);
            info.get(other).links.add(X);
            st.disqBackLinks.add(other);
            info.get(other).disqBackLinks.add(X);
          } else {
            const exOther = existingPtrs.get(other);
            st.existingLinks.add(exOther.elem);
            if (exOther.isConst) st.hasConstSource = true;
          }
        }
      }
      for (const m of code.matchAll(ptrCmpR)) {
        const other = m[2];
        if (other !== X && (candidates.has(other) || existingPtrs.has(other))) {
          covered.add(m.index + m[1].length);
          if (candidates.has(other)) {
            st.links.add(other);
            info.get(other).links.add(X);
            st.disqBackLinks.add(other);
            info.get(other).disqBackLinks.add(X);
          } else {
            const exOther = existingPtrs.get(other);
            st.existingLinks.add(exOther.elem);
            if (exOther.isConst) st.hasConstSource = true;
          }
        }
      }

      // 7b. Byte-pointer subtraction `X - Y` or `Y - X` where both are candidates (only valid for 1-byte pointers)
      if (code.includes('-')) {
        for (const m of code.matchAll(ptrSubL)) {
          const other = m[2];
          if (other !== X && candidates.has(other)) {
            const at = m.index + m[1].length;
            if (!covered.has(at)) {
              covered.add(at);
              st.hasByteSub = true;
              st.links.add(other);
              info.get(other).links.add(X);
              st.disqBackLinks.add(other);
              info.get(other).disqBackLinks.add(X);
            }
          }
        }
        for (const m of code.matchAll(ptrSubR)) {
          const other = m[2];
          if (other !== X && candidates.has(other)) {
            const at = m.index + m[1].length;
            if (!covered.has(at)) {
              covered.add(at);
              st.hasByteSub = true;
              st.links.add(other);
              info.get(other).links.add(X);
              st.disqBackLinks.add(other);
              info.get(other).disqBackLinks.add(X);
            }
          }
        }
        if (code.includes('str') || code.includes('mem') || code.includes('stp')) {
          for (const m of code.matchAll(charCallSub)) {
            const at = m.index + m[1].length;
            if (!covered.has(at)) {
              covered.add(at);
              st.hasByteSub = true;
              st.libcTypes.set('char', (st.libcTypes.get('char') ?? 0) + 1);
            }
          }
        }
      }

      // 8. Return `return X;`
      if (returnRe.test(code)) {
        st.hasReturn = true;
        covered.add(code.indexOf(X));
      }

      // 8b. Store of pointer X into a 64-bit memory slot: `*p = X;`, `p[k] = X;`, `*(_QWORD *)... = X;`
      const memStoreM = /^(\*\(\s*(?:_QWORD|unsigned\s+__int64|__int64|uint64_t|uint64|uintptr_t)\s*\*\s*\)[^=]+|\*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\[[^\]]+\])\s*=(?!=)\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(code);
      if (memStoreM && memStoreM[2] === X) {
        const lhs = memStoreM[1].trim();
        let is64Slot = lhs.startsWith('*(');
        if (!is64Slot) {
          const baseM = /^\*?([A-Za-z_][A-Za-z0-9_]*)/.exec(lhs);
          const ex = baseM ? existingPtrs.get(baseM[1]) : null;
          if (ex && ELEM_SIZE.get(ex.elem) === 8) is64Slot = true;
        }
        if (is64Slot) {
          const eqPos = code.indexOf('=');
          const rhsPos = positions.filter((p) => p > eqPos && !covered.has(p));
          if (rhsPos.length === 1) covered.add(rhsPos[0]);
        }
      }

      // 9. Recursive call passing X at its own param slot
      if (cand.isParam && code.includes(`${sig.name}(`)) {
        let from = 0;
        for (;;) {
          const at = code.indexOf(`${sig.name}(`, from);
          if (at < 0) break;
          from = at + 1;
          if (at > 0 && isIdentChar(code[at - 1])) continue;
          const open = at + sig.name.length;
          const close = matchParen(code, open);
          if (close < 0) break;
          const argStr = code.slice(open + 1, close);
          const args = splitTop(argStr, ',');
          if (cand.paramIndex < args.length) {
            const rawArg = args[cand.paramIndex];
            const trimmedArg = rawArg.trim();
            let off = open + 1;
            for (let k = 0; k < cand.paramIndex; k++) off += args[k].length + 1;
            const argEnd = off + rawArg.length;
            const innerPos = positions.filter((p) => p >= off && p < argEnd && !covered.has(p));
            if (innerPos.length === 1) {
              if (trimmedArg === X) {
                covered.add(innerPos[0]);
              } else {
                const dec = decomposeAddrExpr(trimmedArg, X);
                if (dec) {
                  if (dec.offsetTerms.length > 0) {
                    st.hasNonZeroOffset = true;
                    st.offsets.push({ offsetTerms: dec.offsetTerms, derefElem: null, kind: 'copy' });
                  }
                  covered.add(innerPos[0]);
                }
              }
            }
          }
        }
      }

      if (covered.size !== positions.length) {
        disqualified.add(X);
        return;
      }
    }
  };

  for (const [name] of candidates) {
    if (!disqualified.has(name)) analyzeCandidate(name);
  }

  const collectNullAndCondMatchCount = (code, X) => {
    const matched = new Set();
    const n1 = varRe('nullCmp1', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)${e}\b\s*[!=]=\s*0\b(?![xX.])`, 'g'));
    const n2 = varRe('nullCmp2', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*0\b(?![xX.])\s*[!=]=\s*)${e}\b(?![\s]*[+\-*/%&|^<>=])`, 'g'));
    const bn = varRe('boolNot', X, (e) => new RegExp(String.raw`((?:^|[(?:,]|&&|\|\|)\s*!\s*)${e}\b(?=\s*(?:[),?:]|&&|\|\||$))`, 'g'));
    const cb = varRe('condBare', X, (e) => new RegExp(String.raw`(\b(?:if|while)\s*\(\s*)${e}\b(?=\s*\))`, 'g'));
    for (const m of code.matchAll(n1)) matched.add(m.index + m[1].length);
    for (const m of code.matchAll(n2)) matched.add(m.index + m[1].length);
    if (code.includes('!')) for (const m of code.matchAll(bn)) matched.add(m.index + m[1].length);
    if (code.includes('if') || code.includes('while')) for (const m of code.matchAll(cb)) matched.add(m.index + m[1].length);
    return matched.size;
  };

  const dstUsesSrcBeforeOverwrite = (srcName, dstName) => {
    const dstCand = candidates.get(dstName);
    if (!dstCand) return true;

    for (const idx of bodyIndices) {
      if (idx === dstCand.declIdx) continue;
      const code = recs[idx].code.trim();
      if (/^goto\s/.test(code) || code.endsWith(':')) return true;
    }

    let holdsSrc = !!(dstCand.declIdx >= 0 && dstCand.init != null && containsIdent(dstCand.init, srcName));
    const assignRe = varRe('assign', dstName, (e) => new RegExp(String.raw`^${e}\s*=(?!=)\s*(.+);$`));
    const frames = [];
    const lframes = [];
    let braceDepth = 0;

    const hasNonNullUse = (code) => {
      if (!containsIdent(code, dstName)) return false;
      return collectNullAndCondMatchCount(code, dstName) < findIdentPositions(code, dstName).length;
    };

    const markLoopNonNullUse = () => {
      for (const lf of lframes) lf.sawDstNonNullUse = true;
    };

    const popDoneBraceless = (nextIsElse) => {
      while (frames.length > 0 && frames[frames.length - 1].braceless && frames[frames.length - 1].bodyDone &&
             braceDepth === frames[frames.length - 1].depth) {
        const top = frames[frames.length - 1];
        if (nextIsElse && !top.inElse) break;
        frames.pop();
        holdsSrc = holdsSrc || (top.inElse ? top.thenEndHolds : top.entryHolds);
      }
      while (lframes.length > 0 && lframes[lframes.length - 1].braceless &&
             braceDepth === lframes[lframes.length - 1].depth) {
        const lf = lframes.pop();
        if (lf.sawSrcAssign && lf.sawDstNonNullUse) holdsSrc = true;
        else holdsSrc = holdsSrc || lf.sawSrcAssign || lf.sawBreakWhileHolding ||
                        (!lf.alwaysEnters && lf.entryHolds);
      }
    };

    const finishBracelessStmt = () => {
      if (frames.length > 0 && frames[frames.length - 1].braceless && !frames[frames.length - 1].bodyDone &&
          braceDepth === frames[frames.length - 1].depth) {
        frames[frames.length - 1].bodyDone = true;
      }
      while (lframes.length > 0 && lframes[lframes.length - 1].braceless &&
             braceDepth === lframes[lframes.length - 1].depth) {
        const lf = lframes.pop();
        if (lf.sawSrcAssign && lf.sawDstNonNullUse) holdsSrc = true;
        else holdsSrc = holdsSrc || lf.sawSrcAssign || lf.sawBreakWhileHolding ||
                        (!lf.alwaysEnters && lf.entryHolds);
      }
    };

    for (const idx of bodyIndices) {
      if (idx === dstCand.declIdx) continue;
      const code = recs[idx].code.trim();
      if (!code) continue;

      const startsElse = /^else(?:\s|\{|$)/.test(code) || code.startsWith('} else');
      popDoneBraceless(startsElse);

      if (code[0] === '}' && braceDepth > 0) {
        braceDepth--;
        while (lframes.length > 0 && braceDepth <= lframes[lframes.length - 1].depth) {
          const lf = lframes.pop();
          if (lf.sawSrcAssign && lf.sawDstNonNullUse) return true;
          holdsSrc = holdsSrc || lf.sawSrcAssign || lf.sawBreakWhileHolding ||
                          (!lf.alwaysEnters && lf.entryHolds);
        }
        while (frames.length > 0 && braceDepth <= frames[frames.length - 1].depth) {
          const top = frames[frames.length - 1];
          if (code.startsWith('} else') && !top.inElse && braceDepth === top.depth) {
            top.thenEndHolds = holdsSrc;
            top.inElse = true;
            top.braceless = !code.endsWith('{');
            top.bodyDone = false;
            holdsSrc = top.entryHolds;
            if (code.endsWith('{')) braceDepth++;
            break;
          }
          frames.pop();
          holdsSrc = holdsSrc || (top.inElse ? top.thenEndHolds : top.entryHolds);
        }
        if (code.startsWith('} while')) {
          if (hasNonNullUse(code)) {
            if (holdsSrc) return true;
            markLoopNonNullUse();
          }
          continue;
        }
        if (code.startsWith('} else') || code === '}') continue;
      }

      if (/^else(?:\s|\{|$)/.test(code)) {
        if (frames.length > 0 && !frames[frames.length - 1].inElse && braceDepth === frames[frames.length - 1].depth) {
          const top = frames[frames.length - 1];
          top.thenEndHolds = holdsSrc;
          top.inElse = true;
          top.braceless = !code.endsWith('{');
          top.bodyDone = false;
          holdsSrc = top.entryHolds;
          if (code.endsWith('{')) braceDepth++;
        }
        continue;
      }

      if (/^if(?:\s|\(|$)/.test(code)) {
        if (hasNonNullUse(code)) {
          if (holdsSrc) return true;
          markLoopNonNullUse();
        }
        const hasBrace = code.endsWith('{');
        if (frames.length < 16) {
          frames.push({ depth: braceDepth, entryHolds: holdsSrc, thenEndHolds: holdsSrc, inElse: false, braceless: !hasBrace, bodyDone: false });
        }
        if (hasBrace) braceDepth++;
        continue;
      }

      const isDo = /^do(?:\s|\{|$)/.test(code);
      if (/^(?:while|for)(?:\s|\(|$)/.test(code) || isDo) {
        if (hasNonNullUse(code)) {
          if (holdsSrc) return true;
          markLoopNonNullUse();
        }
        const hasBrace = code.endsWith('{');
        const alwaysEnters = isDo || /^while\s*\(\s*1\s*\)/.test(code);
        if (lframes.length < 16) {
          lframes.push({ depth: braceDepth, entryHolds: holdsSrc, alwaysEnters, braceless: !hasBrace, sawSrcAssign: false, sawDstNonNullUse: false, sawBreakWhileHolding: false });
        }
        if (hasBrace) braceDepth++;
        continue;
      }

      if (/^switch(?:\s|\(|$)/.test(code)) {
        if (hasNonNullUse(code)) {
          if (holdsSrc) return true;
          markLoopNonNullUse();
        }
        if (code.endsWith('{')) braceDepth++;
        continue;
      }

      if (code === 'break;' && lframes.length > 0 && holdsSrc) {
        lframes[lframes.length - 1].sawBreakWhileHolding = true;
      }

      const am = assignRe.exec(code);
      if (am) {
        const rhs = am[1];
        if (containsIdent(rhs, srcName)) {
          holdsSrc = true;
          for (const lf of lframes) {
            lf.sawSrcAssign = true;
            if (lf.sawDstNonNullUse) return true;
          }
        } else if (containsIdent(rhs, dstName)) {
          if (holdsSrc) return true;
          markLoopNonNullUse();
          holdsSrc = false;
        } else {
          holdsSrc = false;
        }
        finishBracelessStmt();
        continue;
      }

      if (hasNonNullUse(code)) {
        if (holdsSrc) return true;
        markLoopNonNullUse();
      }
      if (code.endsWith('{')) braceDepth++;
      else finishBracelessStmt();
    }
    return false;
  };

  // Propagate disqualification across disqBackLinks (sink -> source and bidirectional comparisons)
  let changedDisq = true;
  while (changedDisq) {
    changedDisq = false;
    for (const [name, st] of info) {
      if (disqualified.has(name)) continue;
      for (const other of st.disqBackLinks) {
        if (disqualified.has(other) && dstUsesSrcBeforeOverwrite(name, other)) {
          disqualified.add(name);
          changedDisq = true;
          break;
        }
      }
    }
  }

  // Partition surviving candidates into connected components
  const visited = new Set();
  const promoted = new Map(); // name -> { elem, size, isVoid }

  for (const [name] of candidates) {
    if (disqualified.has(name) || visited.has(name)) continue;
    const comp = [];
    const queue = [name];
    visited.add(name);
    while (queue.length > 0) {
      const cur = queue.shift();
      comp.push(cur);
      for (const nxt of info.get(cur).links) {
        if (!disqualified.has(nxt) && !visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }

    // Aggregate evidence across component
    const derefTypes = new Map();
    const castTypes = new Map();
    const libcTypes = new Map();
    const existingLinks = new Set();
    const allOffsets = [];
    let hasDeref = false;
    let hasStep = false;
    let hasNonZeroOffset = false;
    let hasByteSub = false;
    let hasReturn = false;
    let hasConstSource = false;
    const stackBufSources = new Set();
    let totalUses = 0;
    for (const v of comp) {
      const st = info.get(v);
      totalUses += st.totalUses;
      if (st.hasDeref) hasDeref = true;
      if (st.hasStep) hasStep = true;
      if (st.hasNonZeroOffset) hasNonZeroOffset = true;
      if (st.hasByteSub) hasByteSub = true;
      if (st.hasReturn) hasReturn = true;
      if (st.hasConstSource) hasConstSource = true;
      for (const sbe of st.stackBufSources) stackBufSources.add(sbe);
      for (const [t, c] of st.derefTypes) derefTypes.set(t, (derefTypes.get(t) ?? 0) + c);
      for (const [t, c] of st.castTypes) castTypes.set(t, (castTypes.get(t) ?? 0) + c);
      for (const [t, c] of st.libcTypes) libcTypes.set(t, (libcTypes.get(t) ?? 0) + c);
      for (const e of st.existingLinks) existingLinks.add(e);
      allOffsets.push(...st.offsets);
    }

    const sigRetTrim = String(sig.ret || '').trim();
    const sigRetIsVoidPtr = /^(?:const\s+)?void\s*\*$/.test(sigRetTrim);
    const sigRetIsConstCharPtr = /^const\s+char\s*\*$/.test(sigRetTrim);
    const hasRetPtrEv = hasReturn && (sigRetIsVoidPtr || sigRetIsConstCharPtr);

    if (totalUses === 0) continue;
    if (derefTypes.size === 0 && castTypes.size === 0 && libcTypes.size === 0 && existingLinks.size === 0 && !hasRetPtrEv) continue;

    // Build ordered candidate element types to test
    const tryTypes = [];
    const addTry = (t) => { if (t && !tryTypes.includes(t)) tryTypes.push(t); };
    const hasSameElemIn = (map, target) => {
      for (const k of map.keys()) {
        if (sameElemType(k, target)) return true;
      }
      return false;
    };
    const allDerefsSameElem = (target) => {
      for (const k of derefTypes.keys()) {
        if (!sameElemType(k, target)) return false;
      }
      return true;
    };

    const sortedDerefs = [...derefTypes.entries()].sort((a, b) => b[1] - a[1]);
    if (existingLinks.size === 1) {
      const only = [...existingLinks][0];
      if (ELEM_SIZE.has(only) && (derefTypes.size === 0 || derefTypes.has(only) || allDerefsSameElem(only))) addTry(only);
    }
    for (const [t] of sortedDerefs) addTry(t);
    if (existingLinks.size === 1) {
      const only = [...existingLinks][0];
      if (ELEM_SIZE.has(only)) addTry(only);
    }

    const sortedCasts = [...castTypes.entries()].filter(([t]) => t !== 'void').sort((a, b) => b[1] - a[1]);
    for (const [t] of sortedCasts) addTry(t);

    const hasParamInComp = comp.some((v) => candidates.get(v).isParam);
    const canTryVoid = !hasConstSource && !hasDeref && !hasStep && !hasNonZeroOffset && !hasByteSub
        && !derefTypes.has('_BYTE') && !derefTypes.has('char') && !castTypes.has('char')
        && (libcTypes.has('void') || castTypes.has('void') || (hasReturn && sigRetIsVoidPtr));
    if (canTryVoid) addTry('void');
    if (libcTypes.has('char')) addTry('char');
    const hasByteDerefOrCast = [...derefTypes.keys(), ...castTypes.keys()].some((t) => isByteElem(t));
    // Only consider 1-byte fallback when there is byte/char/libc-void evidence
    if (hasByteDerefOrCast || libcTypes.has('char') || libcTypes.has('void') || castTypes.has('void')) {
      addTry(libcTypes.has('char') ? 'char' : (derefTypes.has('_BYTE') ? '_BYTE' : 'char'));
    }

    const isReadonlyCstrComp = () => {
      if (!isReexec || hasParamInComp) return false;
      if (hasDeref || hasStep || hasNonZeroOffset || hasByteSub || libcTypes.has('void')) return false;
      if (derefTypes.size !== 0) return false;
      for (const k of castTypes.keys()) {
        if (k !== 'char') return false;
      }
      if (!libcTypes.has('char') && !castTypes.has('char') && !(hasReturn && sigRetIsConstCharPtr)) return false;

      const roStrFns = ['strlen', 'strcmp', 'strncmp', 'puts', 'perror', 'fopen', 'strdup'];
      const roFmtFns = new Set(['printf', '__printf_chk', 'fprintf', '__fprintf_chk',
                                'sprintf', '__sprintf_chk', 'snprintf', '__snprintf_chk']);
      const roFmtSkipArg0 = new Set(['sprintf', '__sprintf_chk', 'snprintf', '__snprintf_chk']);
      let sawRoStrCall = false;
      for (const v of comp) {
        const cc = candidates.get(v);
        const identRe = new RegExp(String.raw`\b${escapeRe(v)}\b`, 'g');
        for (const idx of bodyIndices) {
          if (idx === cc.declIdx) continue;
          const code = recs[idx].code;
          if (!code.includes(v)) continue;
          const pos = [];
          let im;
          identRe.lastIndex = 0;
          while ((im = identRe.exec(code)) !== null) pos.push(im.index);
          if (pos.length === 0) continue;
          if (declIdxSet.has(idx)) return false;
          const asgM = new RegExp(String.raw`^${escapeRe(v)}\s*=(?!=)\s*(.+);$`).exec(code);
          if (asgM) {
            if (containsIdent(asgM[1], v)) return false;
            continue;
          }
          const okPos = new Set();
          const nullRe = new RegExp(String.raw`\b${escapeRe(v)}\s*(?:==|!=)\s*(?:0|NULL)\b|\b(?:0|NULL)\s*(?:==|!=)\s*${escapeRe(v)}\b|!\s*${escapeRe(v)}\b|\b(?:if|while)\s*\(\s*${escapeRe(v)}\s*\)`, 'g');
          let nm;
          while ((nm = nullRe.exec(code)) !== null) {
            for (const p0 of pos) if (p0 >= nm.index && p0 < nm.index + nm[0].length) okPos.add(p0);
          }
          for (let fi = 0; fi < roStrFns.length; fi++) {
            const fn = roStrFns[fi];
            const fnRe = new RegExp(String.raw`\b${fn}\s*\(`, 'g');
            let fm;
            while ((fm = fnRe.exec(code)) !== null) {
              const op = fm.index + fm[0].length - 1;
              const cl = matchParen(code, op);
              if (cl <= op) continue;
              let argIdx = 0;
              let aSt = op + 1;
              let dp = 0;
              for (let j = op + 1; j <= cl; j++) {
                const ch = j < cl ? code[j] : ',';
                if (j < cl) {
                  if (ch === '(') { dp++; continue; }
                  if (ch === ')') { dp--; continue; }
                }
                if (dp === 0 && ch === ',') {
                  const validSlot = argIdx === 0 || (argIdx === 1 && (fi === 1 || fi === 2 || fi === 5));
                  if (validSlot) {
                    let at = code.slice(aSt, j).trim();
                    at = at.replace(/^\(\s*(?:const\s+)?char\s*\*\s*\)\s*/, '');
                    at = unwrapU64Cast(at);
                    if (stripOuterParens(at) === v) {
                      for (const p0 of pos) {
                        if (p0 >= aSt && p0 < j) {
                          okPos.add(p0);
                          sawRoStrCall = true;
                        }
                      }
                    }
                  }
                  argIdx++;
                  aSt = j + 1;
                }
              }
            }
          }
          const lcalls = recLibc.get(idx) ?? [];
          for (const lc of lcalls) {
            if (!roFmtFns.has(lc.fn)) continue;
            const skipArg0 = roFmtSkipArg0.has(lc.fn);
            for (const arg of lc.args) {
              if (skipArg0 && arg.index === 0) continue;
              if (lc.spec[arg.index] !== 'char') continue;
              let at = arg.text.trim();
              at = at.replace(/^\(\s*(?:const\s+)?char\s*\*\s*\)\s*/, '');
              at = unwrapU64Cast(at);
              if (stripOuterParens(at) === v) {
                for (const p0 of pos) {
                  if (p0 >= arg.start && p0 < arg.end) {
                    okPos.add(p0);
                    sawRoStrCall = true;
                  }
                }
              }
            }
          }
          if (sigRetIsConstCharPtr) {
            const rm = /^return\s+(.+);$/.exec(code.trim());
            if (rm) {
              let re = rm[1].trim();
              re = re.replace(/^\(\s*(?:const\s+)?char\s*\*\s*\)\s*/, '');
              re = unwrapU64Cast(re);
              if (stripOuterParens(re) === v) {
                for (const p0 of pos) okPos.add(p0);
                sawRoStrCall = true;
              }
            }
          }
          if (okPos.size < pos.length) return false;
        }
      }
      return sawRoStrCall;
    };

    // Pick the first candidate type that satisfies all alignment/divisibility & safety invariants
    let chosen = isReadonlyCstrComp() ? { elem: 'const char', size: 1n, isVoid: false } : null;
    for (const P of tryTypes) {
      if (chosen) break;
      if (P === 'void') {
        if (hasConstSource || hasDeref || hasStep || hasNonZeroOffset || hasByteSub) continue;
        chosen = { elem: 'void', size: 0n, isVoid: true };
        break;
      }
      if (hasConstSource) continue;
      if (stackBufSources.size > 0 && [...stackBufSources].some((sbe) => !sameElemType(sbe, P))) continue;
      if (P === 'pthread_mutex_t') {
        if (hasParamInComp || hasDeref || hasStep || hasNonZeroOffset || hasByteSub
            || libcTypes.has('char') || libcTypes.has('void') || castTypes.size !== 1) continue;
        chosen = { elem: 'pthread_mutex_t', size: 0n, isVoid: false };
        break;
      }
      const sizeNum = ELEM_SIZE.get(P);
      if (!sizeNum) continue;
      const S = BigInt(sizeNum);
      if (hasByteSub && S !== 1n) continue;

      let valid = true;
      for (const off of allOffsets) {
        if (off.kind === 'deref') {
          const derefSize = BigInt(ELEM_SIZE.get(off.derefElem));
          if (sameElemType(off.derefElem, P)) {
            if (!divideScaledOffsets(off.offsetTerms, S, varTypes)) { valid = false; break; }
          } else if (S === 1n) {
            // With byte pointer, `*(T *)(X + byte_off)` remains valid C unchanged
          } else {
            // Different width deref on S>1 pointer: only allow if divisible by derefSize
            // (so we can write `*((T *)X + idx)` without introducing `((char *)X + off)`)
            if (!divideOffsetsBySize(off.offsetTerms, derefSize, varTypes)) { valid = false; break; }
          }
        } else {
          // step, copy, cast, libc: pointer arithmetic on P* requires divisibility by S
          if (!divideOffsetsBySize(off.offsetTerms, S, varTypes)) { valid = false; break; }
        }
      }
      if (!valid) continue;

      // Avoid pointless 1-byte promotion when there are only non-byte derefs and no libc/void casts
      if (S === 1n && !hasByteDerefOrCast
          && !libcTypes.has('char') && !libcTypes.has('void') && !castTypes.has('void')) {
        continue;
      }

      chosen = { elem: isReexec ? c11ElemType(P) : P, size: S, isVoid: false };
      break;
    }

    if (!chosen) continue;

    // Verify we actually gain value (promote a param or eliminate a cast)
    const hasParam = comp.some((v) => candidates.get(v).isParam);
    const savesCast = (chosen.isVoid && (castTypes.has('void') || libcTypes.has('void') || (hasReturn && sigRetIsVoidPtr)))
      || chosen.elem === 'const char'
      || (!chosen.isVoid && (
        derefTypes.has(chosen.elem)
        || hasSameElemIn(derefTypes, chosen.elem)
        || castTypes.has(chosen.elem)
        || castTypes.has('void')
        || libcTypes.has('char')
        || libcTypes.has('void')
      ));
    if (!hasParam && !savesCast) continue;

    for (const v of comp) {
      promoted.set(v, { ...chosen, comp });
    }
  }

  // Resolve base-vs-index conflicts: if variable A's offsetTerms reference variable B
  // and both A and B were promoted (e.g. `*(_BYTE *)(i + a1)`), only one can be the pointer
  // base; the index must stay an integer.
  if (promoted.size > 1) {
    const hasScaledIndexDeref = (st, elemSz) => {
      if (elemSz <= 1n || st.hasByteSub) return false;
      for (const off of st.offsets) {
        if (off.kind !== 'deref' || off.offsetTerms.length === 0) continue;
        if (BigInt(ELEM_SIZE.get(off.derefElem) ?? 0) !== elemSz) continue;
        for (const term of off.offsetTerms) {
          if (parseIntLiteral(stripOuterParens(term.expr)) !== null) continue;
          const div = divideTermBySize(term.expr, elemSz, varTypes);
          if (div && !div.isZero) return true;
        }
      }
      return false;
    };
    const compScore = (comp) => {
      let s = 0;
      let minParam = 9999;
      for (const v of comp) {
        const st = info.get(v);
        const c = candidates.get(v);
        const pr = promoted.get(v);
        if (st.hasStep) s += 100;
        if (st.hasDeref && !st.hasByteSub && pr && pr.size > 1n && hasScaledIndexDeref(st, pr.size)) {
          s += 80;
        }
        if (st.hasMemLoadAssign) s += 50;
        if (st.libcTypes.size > 0) s += 40;
        if (st.castTypes.size > 0) s += 30;
        s += st.totalUses * 5;
        if (c.isParam && c.paramIndex < minParam) minParam = c.paramIndex;
      }
      return s * 10000 - minParam;
    };

    const toRemove = new Set();
    for (const [v, p] of promoted) {
      if (toRemove.has(v)) continue;
      const st = info.get(v);
      for (const off of st.offsets) {
        for (const term of off.offsetTerms) {
          for (const [other, op] of promoted) {
            if (other === v || toRemove.has(other)) continue;
            if (p.comp === op.comp) continue;
            if (containsIdent(term.expr, other)) {
              // Conflict between p.comp (using `other` as offset) and op.comp (`other` promoted)
              if (compScore(p.comp) >= compScore(op.comp)) {
                for (const x of op.comp) toRemove.add(x);
              } else {
                for (const x of p.comp) toRemove.add(x);
              }
            }
          }
        }
      }
    }
    for (const x of toRemove) promoted.delete(x);
  }

  // Also check if we can drop redundant `(void *)` / `(const void *)` casts in libc calls
  // even when no new integer variable was promoted.
  const allPtrs = new Map();
  for (const [name, p] of existingPtrs) allPtrs.set(name, p);
  for (const [name, p] of promoted) {
    const isCChar = p.elem === 'const char';
    allPtrs.set(name, { elem: isCChar ? 'char' : p.elem, isConst: isCChar, isArray: false });
  }

  const outRecs = recs.slice();
  let anyChange = false;
  const setRecCode = (idx, newCode) => {
    if (outRecs[idx].code !== newCode) {
      outRecs[idx] = { ...outRecs[idx], code: newCode };
      anyChange = true;
    }
  };

  // Determine whether return type should be promoted to pointer
  const retIsInt = INT_RET_RE.test(sig.ret);
  const returns = bodyIndices.filter((idx) => /^return\b/.test(recs[idx].code));
  let promotedRetElem = null;
  if (!isReexec && INT64_TYPE_RE.test(sig.ret) && returns.length > 0) {
    const retElems = new Set();
    let allPtrOrZero = true;
    for (const rIdx of returns) {
      const rc = recs[rIdx].code;
      if (rc === 'return 0;') continue;
      const m = /^return\s+([A-Za-z_][A-Za-z0-9_]*);$/.exec(rc);
      if (m && promoted.has(m[1])) {
        retElems.add(promoted.get(m[1]).elem);
      } else {
        allPtrOrZero = false;
        break;
      }
    }
    if (allPtrOrZero && retElems.size === 1) {
      promotedRetElem = [...retElems][0];
    }
  }

  // Pairwise pointer-addition and array-subscript collision guard:
  // C forbids `ptr + ptr` and `arr[ptr]`. If two pointer variables appear in `A + B`
  // or a candidate appears inside `[...]`, demote the non-param (or second) candidate.
  if (promoted.size > 0) {
    const allPtrNames = new Set([...promoted.keys(), ...existingPtrs.keys()]);
    const joinedBody = bodyIndices.map((idx) => outRecs[idx].code).join('\n');
    const hasBracket = joinedBody.includes('[');
    const hasPlus = joinedBody.includes('+');
    for (const name of [...promoted.keys()]) {
      if (!promoted.has(name)) continue;
      if (hasBracket && varRe('bracket', name, (e) => new RegExp(`\\[[^\\]]*\\b${e}\\b[^\\]]*\\]`)).test(joinedBody)) {
        promoted.delete(name);
        continue;
      }
      if (!hasPlus) continue;
      const esc = escapeRe(name);
      for (const other of allPtrNames) {
        if (other === name) continue;
        if (!promoted.has(other) && !existingPtrs.has(other)) continue;
        const oEsc = escapeRe(other);
        if (new RegExp(`\\b${esc}\\s*\\+\\s*${oEsc}\\b|\\b${oEsc}\\s*\\+\\s*${esc}\\b`).test(joinedBody)) {
          const nIsParam = candidates.get(name)?.isParam;
          const oIsParam = existingPtrs.has(other) || candidates.get(other)?.isParam;
          if (!nIsParam || oIsParam) {
            promoted.delete(name);
            break;
          } else {
            promoted.delete(other);
          }
        }
      }
    }
  }
  // Rewrite body records for all promoted variables
  if (promoted.size > 0) {
    const promotedStepRe = new Map();
    const promotedIncDecRe = new Map();
    for (const [X] of promoted) {
      promotedStepRe.set(X, varRe('step', X, (e) => new RegExp(String.raw`^${e}\s*([-+])=\s*(.+);$`)));
      promotedIncDecRe.set(X, varRe('incDec', X, (e) => new RegExp(String.raw`^(?:(?:\+\+|--)\s*${e}|${e}\s*(?:\+\+|--));$`)));
    }
    for (const idx of bodyIndices) {
      let code = outRecs[idx].code;

      // 1. Local declaration of a promoted variable (or ptr decl initialized from a promoted var)
      if (declIdxSet.has(idx)) {
        const d = parseLocalDecl(code);
        if (d && promoted.has(d.name)) {
          const P = promoted.get(d.name);
          const ptrType = `${P.elem} *`;
          if (d.init !== null) {
            const newInit = rewriteAssignedRhs(d.init, d.name, P, promoted, existingPtrs, varTypes);
            code = `${ptrType}${d.name} = ${newInit};`;
          } else {
            code = `${ptrType}${d.name};`;
          }
          setRecCode(idx, code);
        } else if (d && d.kind === 'ptr' && d.init !== null) {
          const newInit = rewriteDerefsAndCastsInLine(d.init, promoted, varTypes);
          if (newInit !== d.init) {
            const eqIdx = code.indexOf('=');
            if (eqIdx >= 0) setRecCode(idx, `${code.slice(0, eqIdx + 1)} ${newInit};`);
          }
        } else if (isReexec && d && d.kind === 'scalar' && d.init !== null
                   && !existingPtrs.has(d.name)
                   && /^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t|intptr_t|size_t|ssize_t|uint32_t|int32_t|uint16_t|int16_t|uint8_t|int8_t|unsigned\s+int|unsigned\s+long\s+long|long\s+long|unsigned\s+long|long|unsigned|int|_QWORD|_DWORD)$/.test(String(d.type || '').trim())) {
          const rhsId = stripOuterParens(d.init.trim());
          if (promoted.has(rhsId)) {
            const eqIdx = code.indexOf('=');
            if (eqIdx >= 0) setRecCode(idx, `${code.slice(0, eqIdx + 1)} (uintptr_t)${rhsId};`);
          }
        }
        continue;
      }

      // Check if any promoted variable appears on this line (or a recursive call to sig.name)
      const present = [];
      for (const [name] of promoted) {
        if (code.includes(name) && containsIdent(code, name)) present.push(name);
      }
      const hasRecCall = sig.params.some((p) => promoted.has(p.name)) && code.includes(`${sig.name}(`);
      if (present.length === 0 && !hasRecCall) continue;

      // 2. Step statement: `X += off;` / `X -= off;` / `++X;` / `--X;`
      let handledWholeStmt = false;
      for (const X of present) {
        const P = promoted.get(X);
        if (!P.isVoid && P.size === 1n && promotedIncDecRe.get(X).test(code)) {
          handledWholeStmt = true;
          break;
        }
        const stepM = promotedStepRe.get(X).exec(code);
        if (stepM && !P.isVoid) {
          const rhsTerms = splitAdditiveTerms(stepM[2]);
          const div = rhsTerms ? divideOffsetsBySize(rhsTerms, P.size, varTypes) : null;
          if (div) {
            if (div.isZero) {
              // no-op step
            } else if (div.text === '1') {
              code = `${stepM[1]}${stepM[1]}${X};`;
            } else {
              code = `${X} ${stepM[1]}= ${div.text};`;
            }
            handledWholeStmt = true;
            break;
          }
        }
      }

      if (!handledWholeStmt) {
        // 3. Direct pointer assignment `Y = X +/- off;` handled in one step (no double-scaling)
        const origAsgM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(code);
        if (origAsgM && promoted.has(origAsgM[1])) {
          const Y = origAsgM[1];
          const P = promoted.get(Y);
          const origRhs = origAsgM[2].trim();
          const direct = tryRewriteDirectCopyRhs(origRhs, P, promoted, existingPtrs, varTypes);
          if (direct !== null) {
            code = `${Y} = ${direct};`;
            handledWholeStmt = true;
          } else {
            const rewrittenRhs = rewriteDerefsAndCastsInLine(
              rewriteLibcArgsInLine(origRhs, promoted, varTypes),
              promoted,
              varTypes,
            );
            const wrapped = wrapAssignedRhs(rewrittenRhs, P, promoted, existingPtrs);
            code = `${Y} = ${wrapped};`;
            handledWholeStmt = true;
          }
        } else if (origAsgM && isReexec && !existingPtrs.has(origAsgM[1])) {
          const lty = String(varTypes.get(origAsgM[1]) || '').trim();
          if (/^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t|intptr_t|size_t|ssize_t|uint32_t|int32_t|uint16_t|int16_t|uint8_t|int8_t|unsigned\s+int|unsigned\s+long\s+long|long\s+long|unsigned\s+long|long|unsigned|int|_QWORD|_DWORD)$/.test(lty)) {
            const rhsId = stripOuterParens(origAsgM[2].trim());
            if (promoted.has(rhsId)) {
              code = `${origAsgM[1]} = (uintptr_t)${rhsId};`;
              handledWholeStmt = true;
            }
          }
        }
      }

      if (!handledWholeStmt) {
        // 4. Rewrite direct uncast libc args with offsets `f(X + off, ...)` BEFORE casts
        code = rewriteLibcArgsInLine(code, promoted, varTypes);

        // 5. Rewrite derefs and pointer casts (single pass, right-to-left)
        code = rewriteDerefsAndCastsInLine(code, promoted, varTypes);

        // 5b. Rewrite MAP_FAILED comparison `X != -1ULL` / `X + 1 != 0` -> `X != (void *)-1`
        for (const X of present) {
          const mfRe = new RegExp(String.raw`\b(${X})(?:\s*([!=]=)\s*-1ULL\b|\s*\+\s*1\s*([!=]=)\s*0\b)`, 'g');
          code = code.replace(mfRe, (_, v, op1, op2) => `${v} ${op1 || op2} (void *)-1`);
        }

        // 5c. Strip `(unsigned __int64)` before char*-returning call in `call(...) - X` when X is `char *`
        for (const X of present) {
          const P = promoted.get(X);
          if (P && !P.isVoid && P.size === 1n) {
            const subRe = new RegExp(String.raw`\(\s*unsigned\s+__int64\s*\)\s*((?:stpcpy|stpncpy|strchr|strrchr|strstr|strpbrk|memchr|memrchr)\s*\([^;]*\))\s*-\s*(${X})\b`, 'g');
            code = code.replace(subRe, '$1 - $2');
          }
        }

        // 6. Return statement `return X;` when function returns integer
        const retM = /^return\s+([A-Za-z_][A-Za-z0-9_]*);$/.exec(code);
        if (retM && promoted.has(retM[1]) && retIsInt && !promotedRetElem) {
          code = `return (${isReexec ? 'uintptr_t' : 'unsigned __int64'})${retM[1]};`;
        }

        // 6b. Store of promoted pointer into 64-bit integer slot: `*slot = X;` -> `*slot = (unsigned __int64)X;`
        const memStoreW = /^(\*\(\s*(?:_QWORD|unsigned\s+__int64|__int64|uint64_t|uint64|uintptr_t)\s*\*\s*\)[^=]+|\*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\[[^\]]+\])\s*=(?!=)\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(code);
        if (memStoreW && promoted.has(memStoreW[2])) {
          code = `${memStoreW[1].trim()} = (${isReexec ? 'uintptr_t' : 'unsigned __int64'})${memStoreW[2]};`;
        }

        // 7. Recursive calls to sig.name(...)
        if (code.includes(`${sig.name}(`)) {
          code = rewriteRecursiveCalls(code, sig, promoted, varTypes);
        }
      }

      setRecCode(idx, code);
    }

    // Rewrite signature record
    let newSigCode = sigRec.code;
    if (promotedRetElem) {
      newSigCode = newSigCode.replace(
        /^((?:(?:static|inline|extern)\s+)*)(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\s+(?=[A-Za-z_])/,
        `$1${promotedRetElem} *`,
      );
    }
    const sigParens = findSigParamParens(newSigCode);
    const sigOpen = sigParens ? sigParens.open : -1;
    const sigClose = sigParens ? sigParens.close : -1;
    if (sigOpen >= 0 && sigClose > sigOpen) {
      const inner = newSigCode.slice(sigOpen + 1, sigClose);
      const parts = splitTop(inner, ',').map((raw, i) => {
        const p = sig.params[i];
        if (!p || !promoted.has(p.name)) return raw;
        const P = promoted.get(p.name);
        const lead = /^\s*/.exec(raw)[0];
        return `${lead}${P.elem} *${p.name}`;
      });
      newSigCode = newSigCode.slice(0, sigOpen + 1) + parts.join(',') + newSigCode.slice(sigClose);
    }
    setRecCode(sigIdx, newSigCode);
  }

  // Uniform-width byte-array promotion (e.g. `unsigned __int8 stack_buf[72] = {0};`
  // accessed exclusively as aligned `_DWORD` / `_QWORD` / `_OWORD` elements).
  // Strictly bails on any mixed-width deref, unaligned offset, or non-zero raw offset escape.
  for (const idx of bodyIndices) {
    if (!declIdxSet.has(idx)) continue;
    const declCode = outRecs[idx].code;
    const arrM = isReexec
      ? /^(_Alignas\(\d+\)\s+)?(unsigned\s+__int8|_BYTE|uint8_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\](\s*=\s*\{0\})?;$/.exec(declCode)
      : /^()(unsigned\s+__int8|_BYTE)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\](\s*=\s*\{0\})?;$/.exec(declCode);
    if (!arrM) continue;
    const alignPfx = arrM[1] || '';
    const arrName = arrM[3];
    const byteLen = Number(arrM[4]);
    if (!Number.isFinite(byteLen) || byteLen <= 0) continue;

    const arrDerefCounts = new Map(); // elem -> count
    const arrCastElems = new Set();
    const arrOffsets = []; // { offsetTerms, elem, isDeref }
    let ok = true;
    const arrEsc = arrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const callArgRe = new RegExp(
      String.raw`(?:[(,]\s*(?:\(\s*(?:unsigned\s+__int64|uintptr_t|void\s*\*|const\s+void\s*\*)\s*\)\s*)?)${arrEsc}(?:\s*\+\s*(0[xX][0-9A-Fa-f]+|\d+))?(?=\s*[,)])`,
      'g',
    );
    const copyFromArrRe = new RegExp(
      String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(?:\(\s*(?:unsigned\s+__int64|uintptr_t)\s*\)\s*)?${arrEsc}\s*;$`,
    );
    const copyFixupLines = [];
    const argOffLines = new Set();
    for (const bIdx of bodyIndices) {
      if (bIdx === idx) continue;
      const bCode = outRecs[bIdx].code;
      if (!bCode.includes(arrName)) continue;
      const pos = findIdentPositions(bCode, arrName);
      if (pos.length === 0) continue;
      if (declIdxSet.has(bIdx)) { ok = false; break; }
      const covered = new Set();

      // Check derefs and pointer casts on arrName (derefs first so outer casts wrapping derefs don't fail)
      const sbSpans = findDerefAndCastSpans(bCode).sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'deref' ? -1 : 1;
        return (a.end - a.start) - (b.end - b.start);
      });
      for (const sp of sbSpans) {
        const inner = pos.filter((p) => p >= sp.opStart && p < sp.opEnd && !covered.has(p));
        if (inner.length === 0) continue;
        if (inner.length !== 1) { ok = false; break; }
        const dec = (!sp.parenthesized && sp.operand === arrName)
          ? { offsetTerms: [] }
          : decomposeAddrExpr(sp.operand, arrName);
        if (!dec) { ok = false; break; }
        if (sp.kind === 'deref') {
          const sz = ELEM_SIZE.get(sp.elem);
          if (!sz || sz < 2) { ok = false; break; }
          if (dec.offsetTerms.length > 0 && !divideOffsetsBySize(dec.offsetTerms, BigInt(sz), varTypes)) {
            ok = false; break;
          }
          arrDerefCounts.set(sp.elem, (arrDerefCounts.get(sp.elem) ?? 0) + 1);
          arrOffsets.push({ offsetTerms: dec.offsetTerms, elem: sp.elem, isDeref: true });
          covered.add(inner[0]);
        } else if (sp.elem === 'void' || (ELEM_SIZE.get(sp.elem) ?? 0) >= 4) {
          if (sp.elem !== 'void') arrCastElems.add(sp.elem);
          arrOffsets.push({ offsetTerms: dec.offsetTerms, elem: sp.elem, isDeref: false });
          covered.add(inner[0]);
        } else {
          ok = false; break;
        }
      }
      if (!ok) break;

      // Allow `arrName` or `arrName + K` passed directly to libc or helper calls
      callArgRe.lastIndex = 0;
      for (const m of bCode.matchAll(callArgRe)) {
        const at = m.index + m[0].indexOf(arrName);
        if (!covered.has(at)) {
          covered.add(at);
          if (m[1]) {
            arrOffsets.push({ offsetTerms: [{ sign: '+', expr: m[1] }], elem: 'void', isDeref: false });
            argOffLines.add(bIdx);
          }
        }
      }

      // Allow `v = arrName;` copy to a byte/void pointer or u64 local (will cast to preserve byte type)
      const cpM = copyFromArrRe.exec(bCode);
      if (cpM) {
        const lhs = cpM[1];
        const lhsEx = allPtrs.get(lhs);
        const lhsTy = varTypes.get(lhs);
        if ((lhsEx && (lhsEx.elem === 'void' || isByteElem(lhsEx.elem))) || (lhsTy && INT64_TYPE_RE.test(lhsTy))) {
          const eqPos = bCode.indexOf('=');
          const rhsPos = pos.filter((p) => p > eqPos && !covered.has(p));
          if (rhsPos.length === 1) {
            covered.add(rhsPos[0]);
            copyFixupLines.push({ bIdx, lhs, castType: lhsEx ? `${lhsEx.elem} *` : (isReexec ? 'uintptr_t' : 'unsigned __int64') });
          }
        }
      }

      if (covered.size !== pos.length) { ok = false; break; }
    }

    if (!ok || arrDerefCounts.size === 0) continue;
    // Choose the dominant element type `uniformElem` (size >= 4, preferring smallest width
    // among _DWORD/_QWORD/_OWORD so 4-byte, 8-byte, and 16-byte aligned accesses stay valid,
    // while strictly bailing whenever any 1-byte or 2-byte access exists).
    const wideArrElems = [...arrDerefCounts.entries()].filter(([e]) => (ELEM_SIZE.get(e) ?? 0) >= 4);
    const hasWordDeref = [...arrDerefCounts.keys()].some((e) => ELEM_SIZE.get(e) === 2);
    if (wideArrElems.length === 0) continue;
    if (hasWordDeref && wideArrElems.reduce((s, [, c]) => s + c, 0) < 4) continue;
    const sortedArrElems = wideArrElems.sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const sa = ELEM_SIZE.get(a[0]) ?? 99;
      const sb = ELEM_SIZE.get(b[0]) ?? 99;
      return sa - sb;
    });
    let uniformElem = null;
    let elemSz = 0;
    for (const [candElem] of sortedArrElems) {
      const sz = ELEM_SIZE.get(candElem);
      if (!sz || byteLen % sz !== 0) continue;
      const candSz = BigInt(sz);
      let castsOk = true;
      for (const ao of arrOffsets) {
        if (!ao.isDeref && ao.offsetTerms.length > 0 && !divideOffsetsBySize(ao.offsetTerms, candSz, varTypes)) {
          castsOk = false; break;
        }
      }
      if (castsOk) {
        uniformElem = candElem;
        elemSz = sz;
        break;
      }
    }
    if (!uniformElem) continue;
    if (isReexec) uniformElem = c11ElemType(uniformElem);
    const S = BigInt(elemSz);
    const elemCount = byteLen / elemSz;
    const initSuffix = arrM[5] || '';

    // Rewrite declaration and all deref/cast sites for arrName
    setRecCode(idx, `${alignPfx}${uniformElem} ${arrName}[${elemCount}]${initSuffix};`);
    existingPtrs.set(arrName, { elem: uniformElem, isConst: false, isArray: true });
    allPtrs.set(arrName, { elem: uniformElem, isConst: false, isArray: true });
    const arrMap = new Map([[arrName, { elem: uniformElem, size: S, isVoid: false }]]);
    for (const bIdx of bodyIndices) {
      if (bIdx === idx || declIdxSet.has(bIdx)) continue;
      let bCode = outRecs[bIdx].code;
      if (!bCode.includes(arrName)) continue;
      if (argOffLines.has(bIdx)) {
        const rwArgRe = new RegExp(
          String.raw`([(,]\s*(?:\(\s*(?:unsigned\s+__int64|uintptr_t|void\s*\*|const\s+void\s*\*)\s*\)\s*)?)${arrEsc}\s*\+\s*(0[xX][0-9A-Fa-f]+|\d+)(?=\s*[,)])`,
          'g',
        );
        bCode = bCode.replace(rwArgRe, (full, pre, offStr) => {
          const val = parseIntLiteral(offStr);
          if (val !== null && val % S === 0n) {
            const q = val / S;
            return q === 0n ? `${pre}${arrName}` : `${pre}${arrName} + ${q}`;
          }
          return full;
        });
      }
      const next = rewriteDerefsAndCastsInLine(bCode, arrMap, varTypes);
      if (next !== outRecs[bIdx].code) setRecCode(bIdx, next);
    }
    for (const cf of copyFixupLines) {
      setRecCode(cf.bIdx, `${cf.lhs} = (${cf.castType})${arrName};`);
    }
  }

  // Final cleanup: simplify redundant derefs/casts on existingPtrs, 16B uint128 copies, and redundant libc casts
  for (const idx of bodyIndices) {
    let curCode = outRecs[idx].code;
    if (declIdxSet.has(idx)) {
      if (existingPtrs.size > 0 && curCode.includes('*')) {
        const eqPos = curCode.indexOf('=');
        if (eqPos > 0 && curCode[eqPos + 1] !== '=') {
          const rhs = curCode.slice(eqPos + 1);
          if (rhs.includes('*')) {
            const nextRhs = rewriteExistingPtrDerefsInLine(rhs, existingPtrs, varTypes, isReexec);
            if (nextRhs !== rhs) {
              setRecCode(idx, curCode.slice(0, eqPos + 1) + nextRhs);
            }
          }
        }
      }
      continue;
    }
    if (existingPtrs.size > 0 && curCode.includes('*')) {
      curCode = rewriteExistingPtrDerefsInLine(curCode, existingPtrs, varTypes, isReexec);
    }
    curCode = rewriteUint128CopyInLine(curCode, allPtrs, isReexec);
    curCode = dropRedundantLibcCasts(curCode, allPtrs, varTypes, isReexec);
    if (curCode !== outRecs[idx].code) {
      setRecCode(idx, curCode);
    }
  }

  // Fallback safe pointer-parameter promotion for:
  //  (a) function pointer params called via `((... (*)(...))p)(...)` -> `void *p`
  //  (b) aligned deref or explicit pointer-cast params (every deref offset aligned, no integer/alias misuse) -> `_BYTE *p` / `void *p`
  //  (c) params passed to known pointer-taking libc/POSIX/pthread/delete/__libc_start_main calls -> `void *p`
  //  (d) copy-through params (`v = p;` where `v` is safely dereferenced / cast / passed to ptr call) -> `_BYTE *p` / `void *p`
  //  (e) NULL-guarded params (`if (p == 0)` / `if (p != 0)`) passed to helper calls with no integer use -> `void *p`
  if (!isReexec && options?.fallbackStructPtrs !== false) {
    const curSig = parseSignature(outRecs[sigIdx].code);
    if (curSig) {
      const bodyText = bodyIndices.map((idx) => outRecs[idx].code).join('\n');
      const nonDeclBodyText = bodyIndices.map((idx) => { const c = outRecs[idx].code; if (!declIdxSet.has(idx)) return c; const eq = c.indexOf('='); return eq >= 0 ? c.slice(eq + 1) : ''; }).join('\n');
      const allBodyLibc = [];
      for (const idx of bodyIndices) {
        const c = outRecs[idx].code;
        if (c.includes('(')) allBodyLibc.push(...findLibcCalls(c, outRecs[idx].lits, options?.stringAt));
      }
      const isLibcPtrArg = (vName) => {
        for (const call of allBodyLibc) {
          for (const arg of call.args) {
            if (!call.spec[arg.index]) continue;
            const t = stripOuterParens(arg.text).replace(SIMPLE_PTR_CAST_RE, '$2').trim();
            if (stripOuterParens(t) === vName) return true;
          }
        }
        const vEsc = vName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`\\b(?:operator\\s+)?delete(?:\\[\\])?\\s*\\(\\s*(?:\\([^)]*\\)\\s*)?${vEsc}(?:\\s*,[^)]*)?\\s*\\)`).test(bodyText)) return true;
        if (new RegExp(`\\b(?:stpcpy|stpncpy)\\s*\\(\\s*(?:\\([^)]*\\)\\s*)?${vEsc}\\b`).test(bodyText)) return true;
        if (new RegExp(`\\b(?:execl|execlp|execle)\\s*\\([^;]*\\b${vEsc}\\b`).test(bodyText)) return true;
        // __libc_start_main(main, argc, ubp_av, init, fini, rtld_fini, stack_end): arg 5 is rtld_fini fnptr
        for (const m of bodyText.matchAll(/\b__libc_start_main\s*\(([^;]+)\)/g)) {
          const args = splitTop(m[1], ',');
          if (args.length >= 6 && stripOuterParens(args[5].trim()) === vName) return true;
        }
        // ARM64 Linux syscall(56, dirfd, pathname, flags) (SYS_openat)
        for (const m of bodyText.matchAll(/\bsyscall\s*\(([^;]+)\)/g)) {
          const args = splitTop(m[1], ',');
          if (args.length >= 3 && args[0].trim() === '56' && stripOuterParens(args[2].trim()) === vName) return true;
        }
        return false;
      };
      const bodyHasBracket = bodyText.includes('[');
      const bodyHasPlus = bodyText.includes('+');
      const allPtrNamesArr = [...allPtrs.keys()];
      const isUnsafeIntUsage = (vName) => {
        if (varRe('unsafeInt', vName, (e) => new RegExp(
          `(?:\\b${e}\\s*(?:[*\\/%&|^]|<<|>>|\\*=|\\/=|%=|&=|\\|=|\\^=|<<=|>>=)|(?:[A-Za-z0-9_)\\]]\\s*\\*|[\\/%&|^]|<<|>>)\\s*${e}\\b|&\\s*${e}\\b)`,
        )).test(nonDeclBodyText)) return true;
        // Narrowing/integer cast like `(int)v`, `(unsigned int)v`, `(_DWORD)v`
        if (varRe('narrowCast', vName, (e) => new RegExp(
          `\\(\\s*(?:(?:unsigned|signed)\\s+)?(?:int|short|char|_DWORD|_WORD|_BYTE|__int32|__int16|__int8|uint32_t|int32_t)\\s*\\)\\s*${e}\\b`,
        )).test(bodyText)) return true;
        // Used as an array subscript (`arr[v]`) or added to another pointer variable (`ptr + v` / `v + ptr`)
        if (bodyHasBracket && varRe('bracket', vName, (e) => new RegExp(`\\[[^\\]]*\\b${e}\\b[^\\]]*\\]`)).test(bodyText)) return true;
        if (bodyHasPlus && allPtrNamesArr.length > 0) {
          const otherPtrs = allPtrNamesArr.filter((pn) => pn !== vName);
          if (otherPtrs.length > 0) {
            const vEsc = escapeRe(vName);
            const alt = otherPtrs.map(escapeRe).join('|');
            if (new RegExp(`\\b${vEsc}\\s*\\+\\s*(?:${alt})\\b|\\b(?:${alt})\\s*\\+\\s*${vEsc}\\b`).test(bodyText)) return true;
          }
        }
        return false;
      };
      const allBodySpans = [];
      for (const idx of bodyIndices) {
        const c = outRecs[idx].code;
        if (c.includes('*')) allBodySpans.push(...findDerefAndCastSpans(c));
      }
      const paramNameSet = new Set(curSig.params.map((pm) => pm.name));
      const isAlignedLocalStepVar = (vName, alignReq) => {
        if (paramNameSet.has(vName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(vName)) return false;
        const vEsc = vName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        let hasInit = false;
        let hasStep = false;
        const initRe = new RegExp(`(?:^|[(;]\\s*|\\s)${vEsc}\\s*=\\s*(0[xX][0-9A-Fa-f]+|\\d+)[uUlL]*(?=\\s*[;,)])`, 'g');
        const stepRe = new RegExp(`\\b${vEsc}\\s*[+-]=\\s*(0[xX][0-9A-Fa-f]+|\\d+)[uUlL]*(?=\\s*[;,)])`, 'g');
        const badModRe = new RegExp(`(?:\\b${vEsc}\\s*(?:\\+\\+|--|[*/%&|^]=|<<=|>>=)|(?:\\+\\+|--)\\s*${vEsc}\\b)`);
        if (badModRe.test(bodyText)) return false;
        for (const m of bodyText.matchAll(initRe)) {
          const val = Number(parseIntLiteral(m[1]));
          if (!Number.isFinite(val) || val % alignReq !== 0) return false;
          hasInit = true;
        }
        for (const m of bodyText.matchAll(stepRe)) {
          const val = Number(parseIntLiteral(m[1]));
          if (!Number.isFinite(val) || val <= 0 || val % alignReq !== 0) return false;
          hasStep = true;
        }
        return hasInit && hasStep;
      };

      const checkAlignedDerefs = (vName) => {
        let count = 0;
        let allAligned = true;
        const sizes = new Set();
        const elems = new Set();
        for (const sp of allBodySpans) {
          if (sp.kind !== 'deref' || !sp.operand.includes(vName)) continue;
          const dec = (!sp.parenthesized && sp.operand === vName)
            ? { offsetTerms: [] }
            : decomposeAddrExpr(sp.operand, vName);
          if (!dec) continue;
          count++;
          const sz = ELEM_SIZE.get(sp.elem) ?? 0;
          if (!sz) { allAligned = false; break; }
          sizes.add(sz);
          elems.add(sp.elem);
          const alignReq = sz === 16 ? 4 : sz;
          for (const term of dec.offsetTerms) {
            const offStr = stripOuterParens(term.expr);
            if (/^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(offStr)) {
              let offBig = parseIntLiteral(offStr);
              if (offBig !== null && offBig >= 0xFFFFFFFFFFFF0000n && offBig <= 0xFFFFFFFFFFFFFFFFn) {
                offBig -= (1n << 64n);
              }
              const off = Number(offBig);
              if (!Number.isFinite(off) || Math.abs(off) % alignReq !== 0) { allAligned = false; break; }
            } else if (isAlignedLocalStepVar(offStr, alignReq)) {
              // Local loop induction variable initialized to 0 and stepped by a multiple of alignReq
            } else {
              // Allow explicitly scaled dynamic offset `expr * K` or `K * expr` where K is a multiple of alignReq
              const mulR = /\*\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(offStr);
              const mulL = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*\*/.exec(offStr);
              const scale = mulR ? Number(mulR[1]) : (mulL ? Number(mulL[1]) : 0);
              if (!scale || scale % alignReq !== 0) { allAligned = false; break; }
            }
          }
          if (!allAligned) break;
        }
        return { count, allAligned, sizes, elems };
      };

      // Check if an alias `al` initialized from `p` (`al = p;` or `unsigned __int64 al = p;`)
      // is used as a pointer BEFORE `al` is first reassigned (e.g. `v1 = a1; v1 = stat(v1, buf);`).
      const checkAliasBeforeReassign = (al, copyBodyPos, depth = 0) => {
        const alEsc = al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const alAssignRe = new RegExp(`^${alEsc}\\s*=(?!=)\\s*(.+);$`);
        const alCopyOutRe = new RegExp(`^(?:(?:unsigned\\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*${alEsc}\\s*;$`);
        const alUnsafeRe = new RegExp(`(?:\\b${alEsc}\\s*(?:[*\\/%&|^]|<<|>>|\\*=|\\/=|%=|&=|\\|=|\\^=|<<=|>>=)|(?:[A-Za-z0-9_)\\]]\\s*\\*|[\\/%&|^]|<<|>>)\\s*${alEsc}\\b|&\\s*${alEsc}\\b|\\(\\s*(?:(?:unsigned|signed)\\s+)?(?:int|short|char|_DWORD|_WORD|_BYTE|__int32|__int16|__int8|uint32_t|int32_t)\\s*\\)\\s*${alEsc}\\b|\\[[^\\]]*\\b${alEsc}\\b[^\\]]*\\])`);
        let foundKind = null;
        for (let k = copyBodyPos + 1; k < bodyIndices.length; k++) {
          const line = outRecs[bodyIndices[k]].code;
          if (!line.includes(al)) continue;
          const asg = alAssignRe.exec(line);
          const scanText = asg ? asg[1] : line;
          if (scanText.includes(al)) {
            if (alUnsafeRe.test(scanText)) return null;
            for (const call of findLibcCalls(scanText, outRecs[bodyIndices[k]].lits, options?.stringAt)) {
              for (const arg of call.args) {
                const ak = call.spec[arg.index];
                if (!ak) continue;
                const t = stripOuterParens(arg.text).replace(SIMPLE_PTR_CAST_RE, '$2').trim();
                if (stripOuterParens(t) === al) foundKind = ak === 'char' ? 'char' : (foundKind || 'void');
              }
            }
            if (new RegExp(`\\b(?:execl|execlp|execle)\\s*\\([^;]*\\b${alEsc}\\b`).test(scanText)) {
              foundKind = foundKind || 'char';
            }
            const castM = new RegExp(`\\(\\s*(?:const\\s+)?(void|char|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|short|int|long|float|double|unsigned\\s+[^)]+)\\s*\\*\\s*\\)\\s*(?:\\(\\s*)?${alEsc}\\b`).exec(scanText);
            if (castM) {
              foundKind = elemType(castM[1]) === 'char' ? 'char' : (foundKind || 'void');
            }
            if (new RegExp(`\\(\\*\\)\\s*\\([^)]*\\)\\s*\\)\\s*\\(?\\s*${alEsc}\\b`).test(scanText)) {
              foundKind = foundKind || 'void';
            }
            if (depth === 0 && !asg) {
              const cpOut = alCopyOutRe.exec(line);
              if (cpOut && cpOut[1] !== al && !KEYWORDS.has(cpOut[1])) {
                const hopKind = checkAliasBeforeReassign(cpOut[1], k, 1);
                if (hopKind) foundKind = hopKind === 'char' ? 'char' : (foundKind || hopKind);
              }
            }
          }
          if (asg) break;
        }
        return foundKind;
      };

      const isCxxThunk = /^(?:non-)?virtual\s+thunk\s+to\s+/.test(curSig.name);
      const isCxxMangledMethod = /^_?Z(?:N(?:K)?(?:\d+|St)|Thn\d+_N|Tv\d+_n\d+_N|Z\d+.*ENK)/.test(curSig.name);
      const isCxxStdRefFn = /^_?ZSt(?:4move|7forward|3get|9addressof)/.test(curSig.name);
      const isCxxMethod = isCxxThunk || isCxxMangledMethod
        || (curSig.name.includes('::') && (!curSig.name.startsWith('std::') || isStdMemberName(curSig.name)));
      const isCxxAny = isCxxMethod || isCxxStdRefFn || curSig.name.startsWith('std::') || /^_?Z/.test(curSig.name);
      const isItaniumRefOrPtrParam1 = (fnName) => (
        /(?:C[123]|aS|cl)E(?:R|O|P)/.test(fnName)
        || /C[123]I[^E]+EE(?:R|O|P)/.test(fnName)
        || /<[^<>]*&>$/.test(fnName)
      );

      let sigChanged = false;
      const fnPtrSelfAssignFixups = [];
      const globStoreFixups = [];
      const u64CopyFixups = [];
      const charSubAssignFixups = [];
      const fallbackPromotedTyped = new Map();
      const newParams = curSig.params.map((p, pIdx) => {
        const name = p.name;
        if (!INT64_TYPE_RE.test(p.type)) {
          // Unused C++ `this` param narrowed to `unsigned int` (e.g. `Class::~Class(unsigned int a1)` or `Base::virtual_func(unsigned int a1, ...)`)
          if (pIdx === 0 && isCxxMethod && /^unsigned\s+int$/.test(p.type) && !bodyText.includes(name)) {
            sigChanged = true;
            return { ...p, type: 'void *' };
          }
          return p;
        }
        const esc = escapeRe(name);

        if (!bodyText.includes(name)) {
          if (isCxxAny && (name === 'this' || (pIdx === 0 && isCxxMethod) || (pIdx >= 1 && isItaniumRefOrPtrParam1(curSig.name) && /^__(?:h|in|head|t|u)$/.test(name)))) {
            sigChanged = true;
            return { ...p, type: 'void *' };
          }
          return p;
        }
        if (isUnsafeIntUsage(name)) return p;

        const isDirectReturn = new RegExp(`\\breturn\\s+${esc}\\s*;`).test(bodyText);
        const isCxxRefParam = isCxxAny && (
          name === 'this'
          || (pIdx === 0 && (isCxxMethod || isCxxStdRefFn || /^_?ZNK?St/.test(curSig.name)))
          || (pIdx === 1 && isItaniumRefOrPtrParam1(curSig.name))
          || (pIdx === 0 && /^_?Z.*E(?:R|O|P)/.test(curSig.name))
        );
        if (isDirectReturn && !isCxxRefParam) return p;

        // Check subtraction involving `name`: normally disqualifies, EXCEPT `v -= name;` where `v` is a
        // `CHAR_PTR_RET_FUNCS` result from `name` (e.g. `v1 = (unsigned __int64)strchr(a1, c); v1 -= a1;`).
        const hasSubUse = new RegExp(`(?:-=?\\s*\\(?\\s*${esc}\\b|\\b${esc}\\s*-\\s*[A-Za-z_(])`).test(bodyText);
        if (hasSubUse) {
          const charRetVars = new Set();
          const charCallRe = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*(?:\\(\\s*unsigned\\s+__int64\\s*\\)\\s*)?(?:strchr|strrchr|strstr|strpbrk|memchr|memrchr|stpcpy|stpncpy)\\s*\\(\\s*${esc}\\b`);
          for (const bi of bodyIndices) {
            const cm = charCallRe.exec(outRecs[bi].code);
            if (cm) charRetVars.add(cm[1]);
          }
          if (charRetVars.size > 0) {
            const subAssignLines = [];
            let allSubSafe = true;
            const subAssignRe = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*)\\s*-=\\s*${esc}\\s*;$`);
            const otherSubRe = new RegExp(`(?:-=?\\s*\\(?\\s*${esc}\\b|\\b${esc}\\s*-\\s*[A-Za-z_(])`);
            for (const bi of bodyIndices) {
              const lc = outRecs[bi].code;
              if (!lc.includes(name) || !otherSubRe.test(lc)) continue;
              const sm = subAssignRe.exec(lc);
              if (sm && charRetVars.has(sm[1])) {
                subAssignLines.push({ idx: bi, lhs: sm[1], name });
              } else {
                allSubSafe = false;
                break;
              }
            }
            if (allSubSafe && subAssignLines.length > 0 && !new RegExp(`\\b${esc}\\s*\\+|\\+\\s*${esc}\\b`).test(bodyText)) {
              for (const fx of subAssignLines) charSubAssignFixups.push(fx);
              sigChanged = true;
              return { ...p, type: 'const char *' };
            }
          }
          return p;
        }
        if (new RegExp(`\\b${esc}\\s*(?:<=|>=|<|>)\\s*(?!0\\b)(?:0[xX][0-9A-Fa-f]+|\\d+)[uUlL]*|(?<!\\b0)(?:0[xX][0-9A-Fa-f]+|\\d+)[uUlL]*\\s*(?:<=|>=|<|>)\\s*${esc}\\b`).test(bodyText)) return p;
        if (new RegExp(`[+-]\\s*${esc}\\s*[;,)]`).test(bodyText)) return p;

        const hasAddSub = new RegExp(`\\b${esc}\\s*[+-]|[+-]\\s*${esc}\\b`).test(bodyText);
        const fnPtrRe = new RegExp(`\\(\\*\\)\\s*\\([^)]*\\)\\s*\\)\\s*\\(?\\s*${esc}\\b`);

        // Check genuine reassignment/stepping of `name` (NOT `*(_DWORD *)name = val;` or `*name = val;` stores through `name`!)
        const isReassigned = bodyIndices.some((bi) => {
          const line = outRecs[bi].code;
          if (!line.includes(name)) return false;
          if (new RegExp(`^(?:${esc}\\s*(?:[+-]?=(?!=)|\\+\\+|--)|(?:\\+\\+|--)\\s*${esc}\\b)`).test(line)) return true;
          if (new RegExp(`[;{(]\\s*(?:${esc}\\s*(?:[+-]?=(?!=)|\\+\\+|--)|(?:\\+\\+|--)\\s*${esc}\\b)`).test(line)) return true;
          return false;
        });
        if (isReassigned) {
          if (!hasAddSub && fnPtrRe.test(bodyText)) {
            const assignLines = bodyIndices.filter((bi) => new RegExp(`^${esc}\\s*=(?!=)`).test(outRecs[bi].code));
            const selfFnRe = new RegExp(`^${esc}\\s*=\\s*(\\(\\(.*\\(\\*\\)\\s*\\([^)]*\\)\\s*\\)\\s*\\(?\\s*${esc}\\b.*)$`);
            const stepOrIncRe = new RegExp(`(?:\\b${esc}\\s*(?:[+-]=|\\+\\+|--)|(?:\\+\\+|--)\\s*${esc}\\b)`);
            if (assignLines.length === 1 && !stepOrIncRe.test(bodyText) && selfFnRe.test(outRecs[assignLines[0]].code)) {
              fnPtrSelfAssignFixups.push({ idx: assignLines[0], name });
              sigChanged = true;
              return { ...p, type: 'void *' };
            }
          }
          return p;
        }

        // Check local aliases `v = name;` (including `unsigned __int64 v = name;` or `(T *)name`)
        const aliasLines = [];
        for (let k = 0; k < bodyIndices.length; k++) {
          const line = outRecs[bodyIndices[k]].code;
          const am = new RegExp(`(?:^|\\s)([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(?:\\(\\s*(?:unsigned\\s+__int64|(?:const\\s+)?(?:void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long)\\s*\\*)\\s*\\)\\s*)?${esc}\\s*;$`).exec(line);
          if (am && am[1] !== name && !KEYWORDS.has(am[1])) {
            aliasLines.push({ al: am[1], bodyPos: k, recIdx: bodyIndices[k] });
          }
        }
        const aliases = [...new Set(aliasLines.map((x) => x.al))];

        // Before-reassignment alias promotion: if `name` is ONLY copied to `al` (e.g. `v1 = a1;`)
        // and `al` is used as a pointer before `al` is overwritten by an integer return value (`v1 = stat(v1, ...)`),
        // promote `name` and cast `al = (unsigned __int64)name;`!
        if (aliases.length === 1 && aliasLines.length === 1 && !hasAddSub) {
          const { al, bodyPos, recIdx } = aliasLines[0];
          const allUsesOfName = bodyIndices.filter((bi) => containsIdent(outRecs[bi].code, name));
          if (allUsesOfName.length === 1 && allUsesOfName[0] === recIdx) {
            const beforeKind = checkAliasBeforeReassign(al, bodyPos);
            if (beforeKind) {
              const promotedType = beforeKind === 'char' ? 'char *' : 'void *';
              const alType = varTypes.get(al);
              if (alType && INT64_TYPE_RE.test(alType)) {
                u64CopyFixups.push({ idx: recIdx, name });
              }
              sigChanged = true;
              return { ...p, type: promotedType };
            }
          }
        }

        for (const al of aliases) {
          const alEsc = al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (isUnsafeIntUsage(al)) return p;
          if (new RegExp(`(?:-=?\\s*\\(?\\s*${alEsc}\\b|\\b${alEsc}\\s*-\\s*[A-Za-z_(])`).test(bodyText)) return p;
        }

        // (a) Function pointer call: `((... (*)(...))name)(`
        if (fnPtrRe.test(bodyText) && !hasAddSub) {
          sigChanged = true;
          return { ...p, type: 'void *' };
        }

        // (b) Aligned deref(s) or explicit pointer cast `(T *)name`
        const derefInfo = checkAlignedDerefs(name);
        const hasZeroOffsetDeref = new RegExp(`\\*\\(\\s*(?:const\\s+)?(?:_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\\s+[^)]+)\\s*\\*\\s*\\)\\s*${esc}\\b`).test(bodyText);
        const hasPtrCast = new RegExp(`(?<!\\*)\\(\\s*(?:const\\s+)?(?:void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\\s+[^)]+)\\s*\\*\\s*\\)\\s*(?:\\(\\s*)?${esc}\\b`).test(bodyText);
        if (hasAddSub) {
          const uncoveredArithRe = new RegExp(`(?:\\b${esc}\\s*[+-]|[+-]\\s*${esc}\\b)`);
          for (const bi of bodyIndices) {
            if (declIdxSet.has(bi)) continue;
            const line = outRecs[bi].code;
            if (!line.includes(name) || !containsIdent(line, name)) continue;
            const lspans = findDerefAndCastSpans(line);
            let stripped = '';
            let pos = 0;
            for (const sp of lspans) {
              if (sp.start >= pos) {
                stripped += `${line.slice(pos, sp.start)} `;
                pos = sp.end;
              }
            }
            if (pos < line.length) stripped += line.slice(pos);
            if (uncoveredArithRe.test(stripped)) return p;
          }
        }
        if (derefInfo.count > 0 && !derefInfo.allAligned && !hasZeroOffsetDeref && !hasPtrCast) return p;
        if ((derefInfo.count >= 1 && (derefInfo.allAligned || hasZeroOffsetDeref)) || hasPtrCast) {
          sigChanged = true;
          for (const alRec of aliasLines) {
            const alTy = varTypes.get(alRec.al);
            if (alTy && !alTy.endsWith('*') && !outRecs[alRec.recIdx].code.includes('*)')) {
              u64CopyFixups.push({ idx: alRec.recIdx, name });
            }
          }
          if (!hasAddSub && derefInfo.count >= 1 && derefInfo.elems.size === 1) {
            const onlyElem = [...derefInfo.elems][0];
            const sz = ELEM_SIZE.get(onlyElem);
            if (sz) {
              fallbackPromotedTyped.set(name, { elem: onlyElem, size: BigInt(sz), isVoid: false });
              return { ...p, type: `${onlyElem} *` };
            }
          }
          const chosenType = hasAddSub ? '_BYTE *' : (derefInfo.sizes.size >= 2 ? '_BYTE *' : 'void *');
          if (chosenType === 'void *') fallbackPromotedTyped.set(name, { elem: 'void', size: 0n, isVoid: true });
          return { ...p, type: chosenType };
        }

        // (c) Direct libc/POSIX/pthread/delete/__libc_start_main pointer call argument (exact arg position) with NO arithmetic uses
        if (!hasAddSub && isLibcPtrArg(name)) {
          sigChanged = true;
          return { ...p, type: 'void *' };
        }

        // (d) Copy-through local alias `v = name;` (up to 2 hops) where alias is dereferenced (aligned), cast to ptr, fnptr-called, or passed to libc ptr call
        if (aliases.length > 0 && !hasAddSub) {
          const hopAliases = [...aliases];
          for (const al of aliases) {
            const alEsc2 = al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            for (const m2 of bodyText.matchAll(new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*${alEsc2}\\s*;`, 'g'))) {
              const a2 = m2[1];
              if (a2 !== name && !KEYWORDS.has(a2) && !hopAliases.includes(a2)) hopAliases.push(a2);
            }
          }
          for (const al of hopAliases) {
            const alEsc = al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const alDeref = checkAlignedDerefs(al);
            if (alDeref.count > 0 && !alDeref.allAligned) continue;
            const alPtrCast = new RegExp(`\\(\\s*(?:const\\s+)?(?:void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\\s+[^)]+)\\s*\\*\\s*\\)\\s*(?:\\(\\s*)?${alEsc}\\b`).test(bodyText);
            const alFnPtr = new RegExp(`\\(\\*\\)\\s*\\([^)]*\\)\\s*\\)\\s*\\(?\\s*${alEsc}\\b`).test(bodyText);
            const alLibc = isLibcPtrArg(al);
            if ((alDeref.count >= 1 && alDeref.allAligned) || alPtrCast || alFnPtr || alLibc) {
              sigChanged = true;
              return { ...p, type: 'void *' };
            }
          }
        }

        // (d2) Spilled to a stack_buf or global 64-bit slot and used as fnptr, deref, ptr cast, libc ptr arg, or 1-hop copy
        if (!hasAddSub) {
          let spillRecIdx = -1;
          let slotReSrc = null;
          const spillPatterns = [
            {
              re: new RegExp(`^(\\*\\(\\s*_QWORD\\s*\\*\\)\\s*\\(\\s*stack_buf\\s*\\+\\s*(\\d+)\\s*\\))\\s*=\\s*${esc}\\s*;$`),
              mkRe: (m) => `\\*\\(\\s*_QWORD\\s*\\*\\)\\s*\\(\\s*stack_buf\\s*\\+\\s*${m[2]}\\s*\\)`,
            },
            {
              re: new RegExp(`^(\\*\\(\\s*\\(\\s*_QWORD\\s*\\*\\)\\s*stack_buf\\s*\\+\\s*(\\d+)\\s*\\))\\s*=\\s*${esc}\\s*;$`),
              mkRe: (m) => `\\*\\(\\s*\\(\\s*_QWORD\\s*\\*\\)\\s*stack_buf\\s*\\+\\s*${m[2]}\\s*\\)`,
            },
            {
              re: new RegExp(`^(stack_buf\\[\\s*(\\d+)\\s*\\])\\s*=\\s*${esc}\\s*;$`),
              mkRe: (m) => `stack_buf\\[\\s*${m[2]}\\s*\\]`,
            },
            {
              re: new RegExp(`^(\\*\\(\\s*_QWORD\\s*\\*\\)\\s*&(global_[0-9A-Fa-f]+))\\s*=\\s*${esc}\\s*;$`),
              mkRe: (m) => `\\*\\(\\s*_QWORD\\s*\\*\\)\\s*&${m[2]}\\b`,
            },
          ];
          for (let k = 0; k < bodyIndices.length; k++) {
            const bi = bodyIndices[k];
            const lc = outRecs[bi].code;
            if (!lc.includes(name)) continue;
            for (const sp of spillPatterns) {
              const sm = sp.re.exec(lc);
              if (sm) {
                spillRecIdx = bi;
                slotReSrc = sp.mkRe(sm);
                break;
              }
            }
            if (spillRecIdx >= 0) break;
          }
          if (spillRecIdx >= 0 && slotReSrc) {
            // Ensure the slot is not overwritten (except direct fnptr/deref on `*(_QWORD *)(stack_buf + K)` like `stack_alias`)
            const slotWriteRe = new RegExp(`^${slotReSrc}\\s*=(?!=)`);
            const writeCount = bodyIndices.filter((bi) => slotWriteRe.test(outRecs[bi].code)).length;
            const isRawStackSlot = slotReSrc.startsWith('\\*\\(\\s*_QWORD\\s*\\*\\)\\s*\\(\\s*stack_buf');
            if (writeCount === 1 || isRawStackSlot) {
              const usedAsFnPtr = new RegExp(`\\(\\*\\)\\s*\\([^)]*\\)\\s*\\)\\s*\\(?\\s*${slotReSrc}`).test(bodyText);
              const usedInDeref = new RegExp(`\\*\\([^)]+\\*\\)\\s*\\(?\\s*(?:\\([^)]*\\)\\s*)?${slotReSrc}`).test(bodyText);
              const usedInPtrCast = new RegExp(`(?<!\\*)\\(\\s*(?:const\\s+)?(?:void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\\s+[^)]+)\\s*\\*\\s*\\)\\s*(?:\\(\\s*)?${slotReSrc}`).test(bodyText);
              let spillKind = (usedAsFnPtr || usedInDeref || usedInPtrCast) ? 'void' : null;
              if (!spillKind) {
                const slotExactRe = new RegExp(`^${slotReSrc}$`);
                for (const call of allBodyLibc) {
                  for (const arg of call.args) {
                    const ak = call.spec[arg.index];
                    if (!ak) continue;
                    const t = stripOuterParens(arg.text).replace(SIMPLE_PTR_CAST_RE, '$2').trim();
                    if (slotExactRe.test(stripOuterParens(t))) {
                      spillKind = ak === 'char' ? 'const char' : 'void';
                      break;
                    }
                  }
                  if (spillKind) break;
                }
              }
              if (!spillKind) {
                // 1-hop copy from spilled slot: `v = slot;` where `v` is used as a pointer before reassignment
                const slotCopyRe = new RegExp(`^(?:(?:unsigned\\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*${slotReSrc}\\s*;$`);
                for (let k = 0; k < bodyIndices.length; k++) {
                  const cm = slotCopyRe.exec(outRecs[bodyIndices[k]].code);
                  if (cm && !KEYWORDS.has(cm[1])) {
                    const hopK = checkAliasBeforeReassign(cm[1], k);
                    if (hopK) {
                      spillKind = hopK === 'char' ? 'const char' : 'void';
                      break;
                    }
                  }
                }
              }
              if (spillKind) {
                u64CopyFixups.push({ idx: spillRecIdx, name });
                sigChanged = true;
                return { ...p, type: `${spillKind} *` };
              }
            }
          }
        }

        // (e) NULL-guarded parameter passed to a helper call or early-returning -1/0 with no arithmetic uses
        if (!hasAddSub) {
          const hasNullCheck = new RegExp(`(?:\\b${esc}\\s*[!=]=\\s*0\\b|\\b0\\s*[!=]=\\s*${esc}\\b|!\\s*${esc}\\b|\\b(?:if|while)\\s*\\(\\s*${esc}\\s*\\))`).test(bodyText);
          const hasCallArg = new RegExp(`\\b(?!if\\b|while\\b|for\\b|switch\\b|return\\b)[A-Za-z_][A-Za-z0-9_]*\\s*\\([^;]*\\b${esc}\\b`).test(bodyText);
          const isMemSizeArg = new RegExp(`\\b(?:memcpy|memmove|memset|memcmp|bcopy|strncpy|strncmp|strncat|read|write|fread|fwrite)\\s*\\([^;]*,\\s*${esc}\\s*[),]`).test(bodyText);
          const hasNullEarlyRet = new RegExp(`if\\s*\\(\\s*(?:${esc}\\s*==\\s*0|0\\s*==\\s*${esc}|!\\s*${esc})\\s*\\)\\s*(?:\\{?\\s*\\n\\s*)?return\\s+(?:-1(?:U?LL)?|0|0xFFFFFFFF(?:U?LL|U)?)\\s*;`).test(bodyText);
          if (hasNullCheck && !isMemSizeArg && (hasCallArg || hasNullEarlyRet)) {
            sigChanged = true;
            return { ...p, type: 'void *' };
          }
        }

        // (f) C++ `this` parameter, thunk receiver, or Itanium-mangled reference/pointer parameter
        if (isCxxRefParam) {
          sigChanged = true;
          return { ...p, type: hasAddSub ? '_BYTE *' : 'void *' };
        }

        // (g) Callback / pointer stored into a 64-bit global (`global_XXXX = p;` or `*v = p;` where `v = (_QWORD *)&global_XXXX`) with no integer uses
        if (!hasAddSub) {
          const globLines = bodyIndices.filter((bi) => new RegExp(`^global_[0-9A-Fa-f]+\\s*=\\s*${esc}\\s*;$`).test(outRecs[bi].code));
          if (globLines.length > 0) {
            for (const bi of globLines) globStoreFixups.push({ idx: bi, name });
            sigChanged = true;
            return { ...p, type: 'void *' };
          }
          const globPtrVars = new Set();
          for (const bi of bodyIndices) {
            const gm = /^(?:_QWORD\s*\*\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(\s*_QWORD\s*\*\s*\)\s*)?&global_[0-9A-Fa-f]+\s*;$/.exec(outRecs[bi].code);
            if (gm) globPtrVars.add(gm[1]);
          }
          if (globPtrVars.size > 0) {
            const indGlobLines = bodyIndices.filter((bi) => {
              const sm = new RegExp(`^\\*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*${esc}\\s*;$`).exec(outRecs[bi].code);
              return Boolean(sm && globPtrVars.has(sm[1]));
            });
            if (indGlobLines.length > 0) {
              for (const bi of indGlobLines) globStoreFixups.push({ idx: bi, name });
              sigChanged = true;
              return { ...p, type: 'void *' };
            }
          }
        }

        return p;
      });
      // Standard C/POSIX main(int argc, const char **argv, const char **envp) when unused int param
      if (!sigChanged && curSig.name === 'main' && INT_RET_RE.test(curSig.ret) && curSig.params.length <= 1) {
        const paramUnused = curSig.params.length === 0
          || (INT_RET_RE.test(curSig.params[0].type) && !containsIdent(bodyText, curSig.params[0].name));
        if (paramUnused && !containsIdent(bodyText, 'argc') && !containsIdent(bodyText, 'argv') && !containsIdent(bodyText, 'envp')) {
          const nextSig = outRecs[sigIdx].code;
          const sigParens = findSigParamParens(nextSig);
          if (sigParens && sigParens.open >= 0 && sigParens.close > sigParens.open) {
            setRecCode(sigIdx, `${nextSig.slice(0, sigParens.open + 1)}int argc, const char **argv, const char **envp${nextSig.slice(sigParens.close)}`);
          }
        }
      }
      // C++ non-static member method / destructor / thunk with `(void)` -> `(void *this)`
      if (!sigChanged && isCxxMethod && curSig.params.length === 0
          && !/^static\b/.test(outRecs[sigIdx].code) && !containsIdent(bodyText, 'this')) {
        const nextSig = outRecs[sigIdx].code;
        const sigParens = findSigParamParens(nextSig);
        if (sigParens && sigParens.open >= 0 && sigParens.close > sigParens.open) {
          setRecCode(sigIdx, `${nextSig.slice(0, sigParens.open + 1)}void *this${nextSig.slice(sigParens.close)}`);
        }
      }
      if (sigChanged) {
        for (const fx of fnPtrSelfAssignFixups) {
          const c = outRecs[fx.idx].code;
          const eq = c.indexOf('=');
          if (eq >= 0) {
            const rhs = c.slice(eq + 1).trim();
            setRecCode(fx.idx, `${fx.name} = (void *)${rhs}`);
          }
        }
        for (const fx of globStoreFixups) {
          const c = outRecs[fx.idx].code;
          const eq = c.indexOf('=');
          if (eq >= 0) {
            setRecCode(fx.idx, `${c.slice(0, eq + 1)} (unsigned __int64)${fx.name};`);
          }
        }
        for (const fx of u64CopyFixups) {
          const c = outRecs[fx.idx].code;
          const eq = c.indexOf('=');
          if (eq >= 0) {
            setRecCode(fx.idx, `${c.slice(0, eq + 1)} (unsigned __int64)${fx.name};`);
          }
        }
        for (const fx of charSubAssignFixups) {
          setRecCode(fx.idx, `${fx.lhs} -= (unsigned __int64)${fx.name};`);
        }
        // Rewrite derefs and strip redundant casts for fallback-promoted typed pointers
        if (fallbackPromotedTyped.size > 0) {
          for (const bi of bodyIndices) {
            if (declIdxSet.has(bi)) continue;
            const c = outRecs[bi].code;
            if (!c.includes('*')) continue;
            const next = rewriteDerefsAndCastsInLine(c, fallbackPromotedTyped, varTypes);
            if (next !== c) setRecCode(bi, next);
          }
        }
        // If any promoted C++ param is directly returned (`return p;`) and return type is integer, cast or promote return
        const promotedFallbackNames = new Set(
          newParams.filter((np, idx) => np.type !== curSig.params[idx].type).map((np) => np.name),
        );
        let fallbackRetPromoted = false;
        if (promotedFallbackNames.size > 0 && INT64_TYPE_RE.test(curSig.ret)) {
          const retLines = bodyIndices.filter((bi) => /^return\b/.test(outRecs[bi].code));
          if (retLines.length > 0 && retLines.every((bi) => {
            const rc = outRecs[bi].code;
            if (rc === 'return 0;') return true;
            const rm = /^return\s+([A-Za-z_][A-Za-z0-9_]*);$/.exec(rc);
            return Boolean(rm && promotedFallbackNames.has(rm[1]));
          })) {
            fallbackRetPromoted = true;
          } else {
            for (const bi of retLines) {
              const rm = /^return\s+([A-Za-z_][A-Za-z0-9_]*);$/.exec(outRecs[bi].code);
              if (rm && promotedFallbackNames.has(rm[1])) {
                setRecCode(bi, `return (unsigned __int64)${rm[1]};`);
              }
            }
          }
        }
        let nextSig = outRecs[sigIdx].code;
        if (fallbackRetPromoted) {
          nextSig = nextSig.replace(
            /^((?:(?:static|inline|extern)\s+)*)(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\s+(?=[A-Za-z_])/,
            '$1void *',
          );
        }
        const sigParens = findSigParamParens(nextSig);
        const sigOpen = sigParens ? sigParens.open : -1;
        const sigClose = sigParens ? sigParens.close : -1;
        if (sigOpen >= 0 && sigClose > sigOpen) {
          const paramStr = newParams.map((p) => (p.type.endsWith('*') ? `${p.type}${p.name}` : `${p.type} ${p.name}`)).join(', ');
          setRecCode(sigIdx, nextSig.slice(0, sigOpen + 1) + paramStr + nextSig.slice(sigClose));
        }
      }
    }
  }
  // Safe retyping of non-const `void *p` parameters that are exclusively dereferenced
  // at aligned offsets with a single exact element type `T` (e.g. `SimpleClass::setValue(void *this, int v) { *(_DWORD *)this = v; }`).
  if (!isReexec) {
    const curSig2 = parseSignature(outRecs[sigIdx].code);
    if (curSig2 && bodyIndices.length > 0) {
      const voidRetyped = new Map(); // name -> { elem, size, isVoid: false }
      for (const p of curSig2.params) {
        if (p.type !== 'void *') continue;
        const X = p.name;
        const esc = escapeRe(X);
        if (new RegExp(`&\\s*${esc}\\b`).test(bodyIndices.map((i) => outRecs[i].code).join('\n'))) continue;
        const derefElems = new Set();
        const derefOffsets = [];
        let ok = true;
        let derefCount = 0;
        const nullCmp1 = varRe('nullCmp1', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)${e}\b\s*[!=]=\s*0\b(?![xX.])`, 'g'));
        const nullCmp2 = varRe('nullCmp2', X, (e) => new RegExp(String.raw`((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*0\b(?![xX.])\s*[!=]=\s*)${e}\b(?![\s]*[+\-*/%&|^<>=])`, 'g'));
        const boolNot = varRe('boolNot', X, (e) => new RegExp(String.raw`((?:^|[(?:,]|&&|\|\|)\s*!\s*)${e}\b(?=\s*(?:[),?:]|&&|\|\||$))`, 'g'));
        const condBare = varRe('condBare', X, (e) => new RegExp(String.raw`(\b(?:if|while)\s*\(\s*)${e}\b(?=\s*\))`, 'g'));
        for (const bi of bodyIndices) {
          const code = outRecs[bi].code;
          if (!code.includes(X)) continue;
          const pos = findIdentPositions(code, X);
          if (pos.length === 0) continue;
          if (declIdxSet.has(bi)) { ok = false; break; }
          const covered = new Set();
          for (const sp of findDerefAndCastSpans(code)) {
            if (sp.kind !== 'deref') continue;
            const inner = pos.filter((at) => at >= sp.opStart && at < sp.opEnd && !covered.has(at));
            if (inner.length === 0) continue;
            if (inner.length !== 1 || !ELEM_SIZE.has(sp.elem)) { ok = false; break; }
            const dec = (!sp.parenthesized && sp.operand === X)
              ? { offsetTerms: [] }
              : decomposeAddrExpr(sp.operand, X);
            if (!dec) { ok = false; break; }
            derefElems.add(sp.elem);
            derefOffsets.push(dec.offsetTerms);
            derefCount++;
            covered.add(inner[0]);
          }
          if (!ok) break;
          if (code.includes('0')) {
            for (const m of code.matchAll(nullCmp1)) covered.add(m.index + m[1].length);
            for (const m of code.matchAll(nullCmp2)) covered.add(m.index + m[1].length);
          }
          if (code.includes('!')) {
            for (const m of code.matchAll(boolNot)) covered.add(m.index + m[1].length);
          }
          if (code.includes('if') || code.includes('while')) {
            for (const m of code.matchAll(condBare)) covered.add(m.index + m[1].length);
          }
          if (covered.size !== pos.length) { ok = false; break; }
        }
        if (!ok || derefCount === 0 || derefElems.size !== 1) continue;
        const onlyElem = [...derefElems][0];
        const sz = BigInt(ELEM_SIZE.get(onlyElem));
        if (derefOffsets.every((ot) => ot.length === 0 || divideOffsetsBySize(ot, sz, varTypes) !== null)) {
          voidRetyped.set(X, { elem: onlyElem, size: sz, isVoid: false });
        }
      }
      if (voidRetyped.size > 0) {
        for (const bi of bodyIndices) {
          if (declIdxSet.has(bi)) continue;
          const c = outRecs[bi].code;
          if (!c.includes('*')) continue;
          const next = rewriteDerefsAndCastsInLine(c, voidRetyped, varTypes);
          if (next !== c) setRecCode(bi, next);
        }
        const nextSig = outRecs[sigIdx].code;
        const sigParens = findSigParamParens(nextSig);
        if (sigParens && sigParens.open >= 0 && sigParens.close > sigParens.open) {
          const paramStr = curSig2.params.map((p) => {
            const rt = voidRetyped.get(p.name);
            if (rt) return `${rt.elem} *${p.name}`;
            return p.type.endsWith('*') ? `${p.type}${p.name}` : `${p.type} ${p.name}`;
          }).join(', ');
          setRecCode(sigIdx, nextSig.slice(0, sigParens.open + 1) + paramStr + nextSig.slice(sigParens.close));
        }
      }
    }
  }
  // Round 10: Local shadow pointer (`T *s_<p> = (T *)<p>;`) for uint64 params in reexecutable mode
  if (isReexec && bodyIndices.length >= 2) {
    const curSigSh = parseSignature(outRecs[sigIdx].code) ?? sig;
    const shadowDecls = [];
    for (const param of curSigSh.params) {
      const pname = param.name;
      if (!INT64_TYPE_RE.test(param.type)) continue;
      if (allPtrs.has(pname)) continue;
      const sname = `s_${pname}`;
      let nameTaken = allPtrs.has(sname) || varTypes.has(sname);
      if (!nameTaken) {
        for (let r2 = 0; r2 < outRecs.length; r2++) {
          if (containsIdent(outRecs[r2].code ?? '', sname)) { nameTaken = true; break; }
        }
      }
      if (nameTaken) continue;

      let chosenElem = null;
      let chosenSz = 0n;
      let derefCount = 0;
      let hasStep = false;
      let hasConflict = false;
      let allCovered = true;
      const stepRe = varRe('step', pname, (e) => new RegExp(String.raw`^${e}\s*([-+])=\s*(.+);$`));
      const assignRe = varRe('assign', pname, (e) => new RegExp(String.raw`^${e}\s*=(?!=)\s*(.+);$`));
      const incDecRe = varRe('incdec', pname, (e) => new RegExp(String.raw`^(?:(?:\+\+|--)\s*${e}|${e}\s*(?:\+\+|--));$`));
      const addrOfRe = varRe('addr', pname, (e) => new RegExp(String.raw`&\s*${e}\b`));
      const nullCmp1 = varRe('nc1', pname, (e) => new RegExp(String.raw`\b(${e})\s*(?:==|!=)\s*(?:0|NULL)\b`, 'g'));
      const nullCmp2 = varRe('nc2', pname, (e) => new RegExp(String.raw`\b(?:0|NULL)\s*(?:==|!=)\s*(${e})\b`, 'g'));
      const boolNot = varRe('bn', pname, (e) => new RegExp(String.raw`!\s*(${e})\b`, 'g'));
      const condBare = varRe('cb', pname, (e) => new RegExp(String.raw`\b(?:if|while)\s*\(\s*(${e})\s*\)`, 'g'));

      for (const idx of bodyIndices) {
        const code = outRecs[idx].code;
        if (!containsIdent(code, pname)) continue;
        if (addrOfRe.test(code)) { hasConflict = true; break; }
        const pos = findIdentPositions(code, pname);
        if (pos.length === 0) continue;
        const cov = new Set();

        const sm = stepRe.exec(code);
        if (sm && !containsIdent(sm[2], pname)) {
          hasStep = true;
          cov.add(0);
        } else if (assignRe.test(code) || incDecRe.test(code)) {
          hasConflict = true;
          break;
        }

        if (code.includes('((') && code.includes('[')) {
          for (let k = 0; k + 8 < code.length; k++) {
            if (code[k] !== '(' || code[k + 1] !== '(') continue;
            const ocl = matchParen(code, k);
            if (ocl < 6) continue;
            let q = ocl + 1;
            while (q < code.length && /\s/.test(code[q])) q++;
            if (q >= code.length || code[q] !== '[') continue;
            const tcl = matchParen(code, k + 1);
            if (tcl <= k + 2 || tcl >= ocl) continue;
            const cty = code.slice(k + 2, tcl).trim();
            if (!cty.endsWith('*')) continue;
            const cbase = cty.slice(0, -1).trim().replace(/^const\s+/, '').trim();
            const celem = elemType(cbase);
            const csz = ELEM_SIZE.get(celem) ?? 0;
            if (!csz) continue;
            let opName = stripOuterParens(code.slice(tcl + 1, ocl).trim());
            for (;;) {
              const um = /^\(\s*(?:uintptr_t|intptr_t|uint64_t|uint64|unsigned\s+__int64)\s*\)\s*(.+)$/.exec(opName);
              if (!um || !isUnaryExpr(um[1])) break;
              opName = stripOuterParens(um[1]);
            }
            if (opName !== pname) continue;
            if (!chosenElem) { chosenElem = celem; chosenSz = BigInt(csz); }
            else if (!sameElemType(chosenElem, celem)) { hasConflict = true; break; }
            derefCount++;
            for (const p0 of pos) if (p0 > tcl && p0 < ocl) cov.add(p0);
          }
          if (hasConflict) break;
        }

        const spans = findDerefAndCastSpans(code);
        for (const sp of spans) {
          if (!containsIdent(sp.operand, pname)) continue;
          const ipos = pos.filter((p0) => p0 >= sp.opStart && p0 < sp.opEnd && !cov.has(p0));
          if (ipos.length !== 1) continue;
          const dec = decomposeAddrExpr(sp.operand, pname);
          if (!dec) {
            if (sp.kind === 'deref') { hasConflict = true; break; }
            continue;
          }
          if (sp.kind === 'deref') {
            const sz = ELEM_SIZE.get(sp.elem) ?? 0;
            if (!sz) { hasConflict = true; break; }
            if (!chosenElem) { chosenElem = sp.elem; chosenSz = BigInt(sz); }
            else if (!sameElemType(chosenElem, sp.elem)) { hasConflict = true; break; }
            derefCount++;
            cov.add(ipos[0]);
          } else if (sp.elem !== 'void') {
            const sz = ELEM_SIZE.get(sp.elem) ?? 0;
            if (sz > 0) {
              if (!chosenElem) { chosenElem = sp.elem; chosenSz = BigInt(sz); }
              else if (!sameElemType(chosenElem, sp.elem)) { hasConflict = true; break; }
              cov.add(ipos[0]);
            }
          } else {
            cov.add(ipos[0]);
          }
        }
        if (hasConflict) break;

        for (const m of code.matchAll(nullCmp1)) cov.add(m.index);
        for (const m of code.matchAll(nullCmp2)) cov.add(m.index + m[0].length - m[1].length);
        for (const m of code.matchAll(boolNot)) cov.add(m.index + m[0].length - m[1].length);
        if (code.includes('if') || code.includes('while')) {
          for (const m of code.matchAll(condBare)) cov.add(m.index + m[0].length - m[1].length);
        }
        if (cov.size < pos.length) allCovered = false;
      }

      if (hasConflict || !chosenElem || chosenSz === 0n || derefCount < 2) continue;
      if (hasStep && !allCovered) continue;

      let divOk = true;
      for (const idx of bodyIndices) {
        if (!divOk) break;
        const code = outRecs[idx].code;
        if (!containsIdent(code, pname)) continue;
        const sm = stepRe.exec(code);
        if (sm) {
          const rhsTerms = splitAdditiveTerms(sm[2]);
          if (!rhsTerms || !divideScaledOffsets(rhsTerms, chosenSz, varTypes)) { divOk = false; break; }
          continue;
        }
        const spans = findDerefAndCastSpans(code);
        for (const sp of spans) {
          if (!containsIdent(sp.operand, pname)) continue;
          const dec = decomposeAddrExpr(sp.operand, pname);
          if (!dec) { divOk = false; break; }
          if (dec.offsetTerms.length > 0 && !divideScaledOffsets(dec.offsetTerms, chosenSz, varTypes)) {
            divOk = false; break;
          }
        }
      }
      if (!divOk) continue;

      const c11Elem = c11ElemType(chosenElem);
      shadowDecls.push(`${c11Elem} *${sname} = (${c11Elem} *)${pname};`);

      for (const idx of bodyIndices) {
        if (declIdxSet.has(idx)) continue;
        const code = outRecs[idx].code;
        if (!containsIdent(code, pname)) continue;
        const sm = stepRe.exec(code);
        if (hasStep && sm) {
          const rhsTerms = splitAdditiveTerms(sm[2]);
          const div = rhsTerms ? divideScaledOffsets(rhsTerms, chosenSz, varTypes) : null;
          if (div) {
            const rep = div.text === '1' ? `${sm[1]}${sm[1]}${sname};` : `${sname} ${sm[1]}= ${div.text};`;
            setRecCode(idx, rep);
          }
          continue;
        }

        let next = code;
        if (next.includes('((') && next.includes('[')) {
          const sedits = [];
          for (let k = 0; k + 8 < next.length; k++) {
            if (next[k] !== '(' || next[k + 1] !== '(') continue;
            const ocl = matchParen(next, k);
            if (ocl < 6) continue;
            let q = ocl + 1;
            while (q < next.length && /\s/.test(next[q])) q++;
            if (q >= next.length || next[q] !== '[') continue;
            const tcl = matchParen(next, k + 1);
            if (tcl <= k + 2 || tcl >= ocl) continue;
            const cty = next.slice(k + 2, tcl).trim();
            if (!cty.endsWith('*')) continue;
            const cbase = cty.slice(0, -1).trim().replace(/^const\s+/, '').trim();
            const celem = elemType(cbase);
            if (!sameElemType(celem, chosenElem)) continue;
            let opName = stripOuterParens(next.slice(tcl + 1, ocl).trim());
            for (;;) {
              const um = /^\(\s*(?:uintptr_t|intptr_t|uint64_t|uint64|unsigned\s+__int64)\s*\)\s*(.+)$/.exec(opName);
              if (!um || !isUnaryExpr(um[1])) break;
              opName = stripOuterParens(um[1]);
            }
            if (opName === pname) sedits.push({ start: k, end: ocl + 1, text: sname });
          }
          if (sedits.length > 0) {
            sedits.sort((a, b) => b.start - a.start);
            let ls = Infinity;
            for (const ed of sedits) {
              if (ed.end > ls) continue;
              next = next.slice(0, ed.start) + ed.text + next.slice(ed.end);
              ls = ed.start;
            }
          }
        }

        const spans = findDerefAndCastSpans(next);
        if (spans.length > 0) {
          const dedits = [];
          for (const sp of spans) {
            if (!containsIdent(sp.operand, pname)) continue;
            const dec = decomposeAddrExpr(sp.operand, pname);
            if (!dec) continue;
            if (sp.kind === 'deref') {
              if (dec.offsetTerms.length === 0) {
                dedits.push({ start: sp.start, end: sp.end, text: `*${sname}` });
              } else {
                const div = divideScaledOffsets(dec.offsetTerms, chosenSz, varTypes);
                if (div) {
                  dedits.push({ start: sp.start, end: sp.end, text: div.isZero ? `*${sname}` : `${sname}[${div.text}]` });
                }
              }
            } else if (dec.offsetTerms.length === 0 && !sp.isConst && (sameElemType(sp.elem, chosenElem) || sp.elem === 'void')) {
              dedits.push({ start: sp.start, end: sp.end, text: sname });
            } else if (dec.offsetTerms.length > 0 && !sp.isConst && sameElemType(sp.elem, chosenElem)) {
              const div = divideScaledOffsets(dec.offsetTerms, chosenSz, varTypes);
              if (div) dedits.push({ start: sp.start, end: sp.end, text: `(${formatPtrAdd(sname, div)})` });
            }
          }
          if (dedits.length > 0) {
            dedits.sort((a, b) => b.start - a.start);
            let ls = Infinity;
            for (const ed of dedits) {
              if (ed.end > ls) continue;
              next = next.slice(0, ed.start) + ed.text + next.slice(ed.end);
              ls = ed.start;
            }
          }
        }

        if (hasStep) {
          const ncRe = varRe('nc_rep', pname, (e) => new RegExp(String.raw`\b${e}\b`, 'g'));
          // Replace only NULL/cond matches by checking positions
          const npos = [];
          for (const m of next.matchAll(nullCmp1)) npos.push(m.index);
          for (const m of next.matchAll(nullCmp2)) npos.push(m.index + m[0].length - m[1].length);
          for (const m of next.matchAll(boolNot)) npos.push(m.index + m[0].length - m[1].length);
          if (next.includes('if') || next.includes('while')) {
            for (const m of next.matchAll(condBare)) npos.push(m.index + m[0].length - m[1].length);
          }
          if (npos.length > 0) {
            const uniq = [...new Set(npos)].sort((a, b) => b - a);
            for (const p0 of uniq) next = next.slice(0, p0) + sname + next.slice(p0 + pname.length);
          }
        }
        if (next !== code) setRecCode(idx, next);
      }
      allPtrs.set(sname, { elem: c11Elem, isConst: false, isArray: false });
    }
    if (shadowDecls.length > 0) {
      setRecCode(bodyIndices[0], shadowDecls.map((d) => `${d}\n    `).join('') + outRecs[bodyIndices[0]].code);
    }
  }

  // Non-DWARF inferred struct promotion (`hex_s_<hash8>`) for mixed-offset pointer bases
  // Runs at the very end of `rewritePointers` so deferred splices never shift `sigIdx`/`openIdx`/`bodyIndices`.
  if (options?.inferStructs === true && bodyIndices.length > 0) {
    const inferredTypedefs = [];
    const inferredSeenHashes = new Set();
    const pendingDeclInserts = [];
    const curSigForStruct = parseSignature(outRecs[sigIdx].code) ?? sig;
    const curParamTypeMap = new Map(curSigForStruct.params.map((p) => [p.name, p.type]));
    const structCands = [];
    const seenStructCand = new Set();
    for (const [name, cand] of candidates) {
      if (isReexec && cand.isParam) continue;
      if (promoted.has(name) || addrTakenSetCheck(outRecs, bodyIndices, name)) continue;
      if (name === 'sp' || name === 'stack_buf' || name.startsWith('__hex_')) continue;
      let isVoidPtr = false;
      if (cand.isParam) {
        if (isReexec) continue;
        const curPt = curParamTypeMap.get(name) || '';
        const isI64 = INT64_TYPE_RE.test(curPt);
        const isVp = curPt === 'void *';
        if (!isI64 && !isVp) continue;
        isVoidPtr = isVp;
      }
      seenStructCand.add(name);
      structCands.push({ name, isParam: cand.isParam, declIdx: cand.declIdx, isVoidPtr });
    }
    if (!isReexec) {
      for (const p of sig.params) {
        if (seenStructCand.has(p.name) || promoted.has(p.name)) continue;
        if (!INT64_TYPE_RE.test(p.type)) continue;
        if (addrTakenSetCheck(outRecs, bodyIndices, p.name)) continue;
        seenStructCand.add(p.name);
        structCands.push({ name: p.name, isParam: true, declIdx: -1, isVoidPtr: false });
      }
    }
    for (const [name, ex] of existingPtrs) {
      if (seenStructCand.has(name)) continue;
      const isParam = sig.params.some((p) => p.name === name);
      if (isReexec && isParam) continue;
      if (ex.elem === 'void' && !ex.isConst && !ex.isArray) {
        const declIdx = typeof ex.declIdx === 'number' ? ex.declIdx : -1;
        if (!isParam && declIdx < 0) continue;
        seenStructCand.add(name);
        structCands.push({ name, isParam, declIdx, isVoidPtr: true });
      }
    }
    for (const sc of structCands) {
      const memberUse = new RegExp(String.raw`\b${escapeRe(sc.name)}\s*->`);
      const fieldAccs = [];
      const derefRecs = [];
      let ok = true;
      for (const idx of bodyIndices) {
        if (idx === sc.declIdx) continue;
        const code = outRecs[idx].code;
        if (!containsIdent(code, sc.name)) continue;
        const spans = findDerefAndCastSpans(code);
        let matchedAny = false;
        // REG-PHASE15-STRUCT: dereferences at 0 and 23 do not describe
        // the whole object if the same base also has named fields.
        if (memberUse.test(code)) { ok = false; break; }
        for (const sp of spans) {
          if (sp.kind !== 'deref' || !containsIdent(sp.operand, sc.name)) continue;
          const sz = ELEM_SIZE.get(sp.elem) ?? 0;
          if (sz <= 0) { ok = false; break; }
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === sc.name)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, sc.name);
          if (!dec) { ok = false; break; }
          if (dec.offsetTerms.length > 1) { ok = false; break; }
          let off = 0n;
          if (dec.offsetTerms.length === 1) {
            const lit = parseIntLiteral(stripOuterParens(dec.offsetTerms[0].expr));
            if (lit === null) { ok = false; break; }
            off = dec.offsetTerms[0].sign === '-' ? -lit : lit;
          }
          if (off < 0n || off > 65536n) { ok = false; break; }
          const fKind = canonicalFieldKind(sp.elem, sp.elem === 'float' || sp.elem === 'double', false);
          fieldAccs.push({
            offset: Number(off),
            size: sz,
            kind: fKind,
            cType: isReexec ? inferredFieldCType(sz, fKind) : sp.elem,
          });
          derefRecs.push({ idx, sp, offset: Number(off) });
          matchedAny = true;
        }
        if (!ok) break;
        if (!matchedAny) {
          const esc = escapeRe(sc.name);
          if (new RegExp(String.raw`\b${esc}\s*(?:[+\-*/%&|^]=|<<|>>|\+\+|--)`) .test(code)) { ok = false; break; }
        }
      }
      if (!ok || derefRecs.length < 2) continue;
      const distinctOffs = new Set(fieldAccs.map((f) => f.offset));
      const distinctSizes = new Set(fieldAccs.map((f) => f.size));
      if (distinctOffs.size < 2 || (distinctSizes.size === 1 && [...distinctOffs].every((o) => o % fieldAccs[0].size === 0))) continue;
      const layout = buildCanonicalInferredStruct(fieldAccs);
      if (!layout) continue;
      const fieldByOff = new Map(layout.fields.map((f) => [f.offset, f]));
      const aliasName = `s_${sc.name}`;
      if (varTypes.has(aliasName)) continue;
      const editsByRec = new Map();
      for (const dr of derefRecs) {
        const f = fieldByOff.get(dr.offset);
        if (!f) continue;
        if (!editsByRec.has(dr.idx)) editsByRec.set(dr.idx, []);
        editsByRec.get(dr.idx).push({ start: dr.sp.start, end: dr.sp.end, text: `${aliasName}->${f.name}` });
      }
      if (editsByRec.size === 0) continue;
      for (const [rIdx, edits] of editsByRec) {
        edits.sort((a, b) => b.start - a.start);
        let cur = outRecs[rIdx].code;
        let lastStart = Infinity;
        for (const e of edits) {
          if (e.end > lastStart) continue;
          cur = cur.slice(0, e.start) + e.text + cur.slice(e.end);
          lastStart = e.start;
        }
        setRecCode(rIdx, cur);
      }
      const origType = varTypes.get(sc.name) ?? (sc.isVoidPtr ? 'void *' : '');
      const needUptr = isReexec && !isSafeStructCastSource(origType);
      const initExpr = needUptr ? `(${layout.structName} *)(uintptr_t)${sc.name}` : `(${layout.structName} *)${sc.name}`;
      const insertAt = sc.declIdx >= 0 ? sc.declIdx + 1 : openIdx + 1;
      pendingDeclInserts.push({
        insertAt,
        rec: {
          src: null,
          indent: outRecs[bodyIndices[0]]?.indent || 1,
          code: `${layout.structName} *${aliasName} = ${initExpr};`,
          lits: [],
          cmt: '',
          blank: false,
          kind: 'decl',
          removed: false,
        },
      });
      anyChange = true;
      if (!inferredSeenHashes.has(layout.hash8)) {
        inferredSeenHashes.add(layout.hash8);
        inferredTypedefs.push(layout.typedefText);
      }
    }
    if (pendingDeclInserts.length > 0) {
      pendingDeclInserts.sort((a, b) => b.insertAt - a.insertAt);
      for (const ins of pendingDeclInserts) {
        outRecs.splice(ins.insertAt, 0, ins.rec);
      }
    }
    if (inferredTypedefs.length > 0) {
      if (Array.isArray(options?._outInferredTypedefs)) {
        for (const td of inferredTypedefs) options._outInferredTypedefs.push(td);
      }
      const tdRecs = [];
      for (const td of inferredTypedefs) {
        for (const ln of td.split('\n')) {
          tdRecs.push({
            src: null,
            indent: ln.startsWith('    ') ? 1 : 0,
            code: ln.trim(),
            lits: [],
            cmt: '',
            blank: false,
            kind: 'decl',
            removed: false,
          });
        }
      }
      outRecs.splice(sigIdx, 0, ...tdRecs);
    }
  }
  return (anyChange || dwarfChanged) ? outRecs : null;
}

function tryRewriteDirectCopyRhs(rhs, P, promoted, existingPtrs, varTypes) {
  const t = unwrapU64Cast(rhs.trim());
  if (t === '0' || t === 'NULL') return t;

  // Check if RHS is `base +/- offsets` where `base` is promoted to the SAME type `P`
  const terms = splitAdditiveTerms(t);
  if (terms) {
    for (let i = 0; i < terms.length; i++) {
      if (terms[i].sign !== '+') continue;
      const base = unwrapU64Cast(terms[i].expr);
      const baseP = promoted.get(base);
      if (baseP && sameElemType(baseP.elem, P.elem)) {
        const rest = terms.filter((_, j) => j !== i);
        if (rest.length === 0) return base;
        if (!P.isVoid) {
          const div = divideOffsetsBySize(rest, P.size, varTypes);
          if (div) return formatPtrAdd(base, div);
        }
      }
      const exP = existingPtrs.get(base);
      if (exP) {
        const pIsCChar = P.elem === 'const char';
        const compatZero =
          (!exP.isConst && (sameElemType(exP.elem, P.elem) || exP.elem === 'void' || P.isVoid)) ||
          (pIsCChar && (exP.elem === 'char' || exP.elem === 'void'));
        if (terms.length === 1 && compatZero) return base;
        if (terms.length > 1 && !exP.isConst && ELEM_SIZE.get(exP.elem) === 1 &&
            (sameElemType(exP.elem, P.elem) || P.isVoid || (pIsCChar && exP.elem === 'char'))) {
          const rest = terms.filter((_, j) => j !== i);
          const div = divideOffsetsBySize(rest, 1n, varTypes);
          if (div) return formatPtrAdd(base, div);
        }
      }
    }
  }
  return null;
}

function wrapAssignedRhs(rhs, P, promoted, existingPtrs) {
  const t = rhs.trim();
  if (t === '0' || t === 'NULL') return t;

  // If RHS was rewritten from `(P *)(base + off)` to `base + scaledOff`, it is already of type `P *`
  const terms = splitAdditiveTerms(t);
  if (terms) {
    for (let i = 0; i < terms.length; i++) {
      if (terms[i].sign !== '+') continue;
      const base = stripOuterParens(terms[i].expr);
      const baseP = promoted.get(base);
      if (baseP && sameElemType(baseP.elem, P.elem)) return t;
      const exP = existingPtrs.get(base);
      if (exP && (sameElemType(exP.elem, P.elem) || (terms.length === 1 && exP.elem === 'void' && !exP.isConst))) return t;
    }
  }

  // Allocator call: strip `(unsigned __int64)` wrapper; C implicitly converts `void *` to `P *`
  const uncast = t.replace(/^\(\s*(?:unsigned\s+__int64|uintptr_t|uint64_t|uint64)\s*\)\s*/, '');
  const opNewM = /^operator\s+new(?:\[\])?\s*\(/.exec(uncast);
  if (opNewM && matchParen(uncast, opNewM[0].length - 1) === uncast.length - 1) {
    return `(${P.elem} *)${uncast}`;
  }
  const allocM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(uncast);
  if (allocM && matchParen(uncast, allocM[1].length) === uncast.length - 1) {
    if (ALLOC_FUNCS.has(allocM[1])) return uncast;
    if (CHAR_PTR_RET_FUNCS.has(allocM[1]) && (P.elem === 'char' || P.elem === 'const char' || P.isVoid)) return uncast;
  }
  if (P.elem === 'const char' && uncast.length >= 2 && uncast.startsWith('"') && uncast.endsWith('"')) {
    return uncast;
  }

  // Already cast to `(P *)`
  if (t.startsWith(`(${P.elem} *)`)) return t;

  // Strip outer `(unsigned __int64)` cast if whole expr
  let inner = t;
  const whole = /^\(\s*(?:unsigned\s+__int64|uintptr_t)\s*\)\s*/.exec(inner);
  if (whole && isUnaryExpr(inner.slice(whole[0].length))) {
    inner = inner.slice(whole[0].length);
  }
  return `(${P.elem} *)${isUnaryExpr(inner) ? inner : `(${inner})`}`;
}

function rewriteAssignedRhs(rhs, lhsName, P, promoted, existingPtrs, varTypes) {
  const direct = tryRewriteDirectCopyRhs(rhs, P, promoted, existingPtrs, varTypes);
  if (direct !== null) return direct;
  return wrapAssignedRhs(rhs, P, promoted, existingPtrs);
}

function rewriteDerefsAndCastsInLine(code, promoted, varTypes) {
  // Single pass only so already-scaled pointer arithmetic is never divided twice.
  const cur = code;
  const spans = findDerefAndCastSpans(cur);
  if (spans.length === 0) return cur;

    // Collect non-overlapping replacements from innermost/rightmost
    const edits = [];
    for (const sp of spans) {
      // Find which promoted variable is the base of `sp.operand`
      let matchedX = null;
      let matchedDec = null;
      for (const [X] of promoted) {
        if (!containsIdent(sp.operand, X)) continue;
        if (!sp.parenthesized && sp.operand === X) {
          matchedX = X;
          matchedDec = { offsetTerms: [] };
          break;
        }
        const dec = decomposeAddrExpr(sp.operand, X);
        if (dec) {
          matchedX = X;
          matchedDec = dec;
          break;
        }
      }
      if (!matchedX) continue;
      const P = promoted.get(matchedX);
      if (P.isVoid && sp.kind === 'deref') continue;

      let replacement = null;
      if (sp.kind === 'deref') {
        const derefSize = BigInt(ELEM_SIZE.get(sp.elem));
        if (matchedDec.offsetTerms.length === 0) {
          replacement = sameElemType(sp.elem, P.elem) ? `*${matchedX}` : `*(${sp.rawType} *)${matchedX}`;
        } else if (sameElemType(sp.elem, P.elem)) {
          const div = divideScaledOffsets(matchedDec.offsetTerms, P.size, varTypes);
          if (div) {
            replacement = div.isZero ? `*${matchedX}` : `${matchedX}[${div.text}]`;
          }
        } else if (P.size === 1n) {
          // Byte pointer: `*(T *)(X + byte_off)` stays valid C unchanged
          replacement = null;
        } else {
          const div = divideScaledOffsets(matchedDec.offsetTerms, derefSize, varTypes);
          if (div) {
            replacement = div.isZero
              ? `*(${sp.rawType} *)${matchedX}`
              : `*(${formatPtrAdd(`(${sp.rawType} *)${matchedX}`, div)})`;
          }
        }
      } else {
        // Pointer cast `(T *)...`
        if (matchedDec.offsetTerms.length === 0) {
          if ((sameElemType(sp.elem, P.elem) && !sp.isConst) ||
              (P.elem === 'const char' && sp.elem === 'char' && sp.isConst) ||
              (sp.elem === 'void' && P.isVoid)) {
            replacement = matchedX;
          }
        } else if (!P.isVoid) {
          const div = divideScaledOffsets(matchedDec.offsetTerms, P.size, varTypes);
          if (div) {
            const addrText = formatPtrAdd(matchedX, div);
            if (sameElemType(sp.elem, P.elem) && !sp.isConst) {
              // Check if surrounding context needs parens around `X + off`
              const before = cur.slice(0, sp.start).trimEnd();
              const after = cur.slice(sp.end).trimStart();
              const safeBare = (!before || /[=,(?:]$|\breturn$/.test(before))
                && (!after || /^[;,):?]/.test(after));
              replacement = (div.isZero || safeBare) ? addrText : `(${addrText})`;
            } else {
              replacement = `(${sp.rawType} *)(${addrText})`;
            }
          }
        }
      }

      if (replacement !== null && replacement !== cur.slice(sp.start, sp.end)) {
        edits.push(indexBaseEdit(cur, { start: sp.start, end: sp.end, text: replacement }));
      }
    }

  if (edits.length === 0) return cur;
  edits.sort((a, b) => b.start - a.start);
  let next = cur;
  let lastStart = Infinity;
  for (const e of edits) {
    if (e.end > lastStart) continue;
    next = next.slice(0, e.start) + e.text + next.slice(e.end);
    lastStart = e.start;
  }
  return next;
}

function isU128ElemRw(ty) {
  return ty === 'uint128' || ty === 'int128' || ty === 'uint128_t' || ty === 'int128_t'
    || ty === 'unsigned __int128' || ty === '__int128' || ty === '_OWORD';
}

function hasSideEffectRw(s) {
  if (hasMessageSend(s)) return true; // REG-IDA-MESSAGE-SEND-IS-CALL
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '+' && i + 1 < s.length && s[i + 1] === '+') return true;
    if (c === '-' && i + 1 < s.length && s[i + 1] === '-') return true;
    if (c === '='
      && (i === 0 || (s[i - 1] !== '!' && s[i - 1] !== '=' && s[i - 1] !== '<' && s[i - 1] !== '>'))
      && (i + 1 >= s.length || s[i + 1] !== '=')) return true;
    if (c === '(' && i > 0) {
      let q = i;
      while (q > 0 && /\s/.test(s[q - 1])) q--;
      if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) return true;
    }
  }
  return false;
}

function isAddrOfObjectExpr(s) {
  if (s.length < 2 || s[0] !== '&') return false;
  const rest = s.slice(1).trimStart();
  if (!rest || !/[A-Za-z_]/.test(rest[0])) return false;
  let p = 0;
  while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
  if (p === rest.length) return true;
  while (p < rest.length) {
    if (rest[p] === '.') {
      p++;
      if (p >= rest.length || !/[A-Za-z_]/.test(rest[p])) return false;
      while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
    } else if (rest[p] === '-' && p + 1 < rest.length && rest[p + 1] === '>') {
      p += 2;
      if (p >= rest.length || !/[A-Za-z_]/.test(rest[p])) return false;
      while (p < rest.length && /[A-Za-z0-9_]/.test(rest[p])) p++;
    } else if (rest[p] === '[') {
      let depth = 1;
      p++;
      while (p < rest.length && depth > 0) {
        if (rest[p] === '[') depth++;
        else if (rest[p] === ']') depth--;
        p++;
      }
      if (depth !== 0) return false;
    } else {
      return false;
    }
  }
  return true;
}

function parseU128DerefSideRw(rawSide) {
  const s = rawSide.trim();
  if (s.length < 12 || s[0] !== '*' || s[1] !== '(') return null;
  const cl = matchParen(s, 1);
  if (cl < 4 || cl + 1 >= s.length) return null;
  const cty = s.slice(2, cl).trim();
  if (cty.length < 2 || cty[cty.length - 1] !== '*') return null;
  const base = cty.slice(0, -1).trim();
  const elem = base.replace(/^const\s+/, '').trim();
  if (!isU128ElemRw(elem)) return null;
  const after = s.slice(cl + 1).trim();
  if (!after || !isUnaryExpr(after)) return null;
  const ptrExpr = stripOuterParens(after);
  if (!ptrExpr) return null;
  return { elem, ptrExpr };
}

function classifyU128CopyPtr(expr, allPtrs) {
  if (!expr || hasSideEffectRw(expr)) return null;
  const classifyAddr = (e) => {
    if (!isAddrOfObjectExpr(e)) return null;
    const target = e.slice(1).trimStart();
    let bp = 0;
    while (bp < target.length && /[A-Za-z0-9_]/.test(target[bp])) bp++;
    const baseId = target.slice(0, bp);
    const hasDerefChain = bp < target.length
      && (target[bp] === '[' || (target[bp] === '-' && bp + 1 < target.length && target[bp + 1] === '>'));
    const isGlob = target.startsWith('global_') || target.startsWith('__hex_global_');
    let isConst = isGlob;
    if (!isConst) {
      const ap = allPtrs?.get(baseId);
      if (ap) {
        if (ap.isConst) isConst = true;
      } else if (hasDerefChain) {
        isConst = true;
      }
    }
    const kind = isGlob ? 'global' : (hasDerefChain ? 'ptr' : 'local_addr');
    return { isConst, kind, base: baseId };
  };
  const directAddr = classifyAddr(expr);
  if (directAddr) return directAddr;

  const terms = splitAdditiveTerms(expr);
  if (!terms || terms.length === 0) return null;
  let ptrCnt = 0;
  let foundVoid = false;
  let out = null;
  for (let i = 0; i < terms.length; i++) {
    const te = stripOuterParens(terms[i].expr);
    if (terms[i].sign === '+') {
      const addrInfo = classifyAddr(te);
      if (addrInfo) {
        if (ptrCnt > 0) return null;
        out = addrInfo;
        ptrCnt++;
        continue;
      }
      const ap = allPtrs?.get(te);
      if (ap) {
        if (ptrCnt > 0) return null;
        out = {
          isConst: Boolean(ap.isConst),
          kind: ap.isArray ? 'local_arr' : 'ptr',
          base: te,
        };
        if (ap.elem === 'void') foundVoid = true;
        ptrCnt++;
        continue;
      }
    }
    if (te.includes('(')) return null;
  }
  if (ptrCnt !== 1 || !out) return null;
  if (terms.length > 1 && foundVoid) return null;
  return out;
}

function rewriteUint128CopyInLine(code, allPtrs, isReexec) {
  if (!isReexec || code.length < 28 || !code.endsWith(';')) return code;
  if (code[0] !== '*' || !code.includes('=')) return code;
  let eq = -1;
  let depth = 0;
  for (let i = 0; i + 1 < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (depth === 0 && c === '=') {
      if (i > 0 && '!==<>+-*/%&|^'.includes(code[i - 1])) return code;
      if (i + 1 < code.length && code[i + 1] === '=') return code;
      if (eq >= 0) return code;
      eq = i;
    }
  }
  if (eq <= 0) return code;
  const lhs = code.slice(0, eq).trim();
  const rhs = code.slice(eq + 1, -1).trim();
  const lSide = parseU128DerefSideRw(lhs);
  const rSide = parseU128DerefSideRw(rhs);
  if (!lSide || !rSide) return code;
  const dst = classifyU128CopyPtr(lSide.ptrExpr, allPtrs);
  if (!dst || dst.isConst) return code;
  const src = classifyU128CopyPtr(rSide.ptrExpr, allPtrs);
  if (!src) return code;
  const disjoint =
    (dst.kind === 'local_arr' && src.kind === 'global')
    || (dst.kind === 'local_addr' && src.kind === 'global')
    || (dst.kind === 'local_arr' && src.kind === 'local_arr' && dst.base !== src.base);
  const fn = disjoint ? 'memcpy' : 'memmove';
  return `${fn}(${lSide.ptrExpr}, ${rSide.ptrExpr}, 16);`;
}

function stripBytePtrCastRw(expr) {
  const t = stripOuterParens(expr);
  if (t.length < 8 || t[0] !== '(') return null;
  const cl = matchParen(t, 0);
  if (cl < 5 || cl + 1 >= t.length) return null;
  let cty = t.slice(1, cl).trim();
  if (!cty.endsWith('*')) return null;
  cty = cty.slice(0, -1).trim().replace(/^const\s+/, '').trim();
  if (!/^(?:uint8_t|uint8|unsigned\s+char|char|_BYTE|int8_t)$/.test(cty)) return null;
  const rest = t.slice(cl + 1).trim();
  if (!isUnaryExpr(rest)) return null;
  return stripOuterParens(rest);
}

function decomposeExistingPtrAddrRw(operand, name) {
  const dec = decomposeAddrExpr(operand, name);
  if (dec) {
    const rawInner = stripOuterParens(operand);
    const terms = splitAdditiveTerms(rawInner);
    const usedByteCast = !!(terms && terms.some((t) => U64_CAST_PREFIX_RE.test(t.expr.trim()) && unwrapU64Cast(t.expr) === name));
    return { offsetTerms: dec.offsetTerms, usedByteCast };
  }
  const rawInner = stripOuterParens(operand);
  const terms = splitAdditiveTerms(rawInner);
  if (!terms) return null;
  let foundIdx = -1;
  for (let i = 0; i < terms.length; i++) {
    const inner = stripBytePtrCastRw(terms[i].expr);
    if (inner !== null && unwrapU64Cast(inner) === name) {
      if (terms[i].sign !== '+' || foundIdx >= 0) return null;
      foundIdx = i;
      continue;
    }
    if (containsIdent(terms[i].expr, name)) return null;
  }
  if (foundIdx < 0) return null;
  return { offsetTerms: terms.filter((_, i) => i !== foundIdx), usedByteCast: true };
}

// #10197: preserve casts on const writes such as (*(_DWORD *)p)++
// in the Phase 13 parity regression, including grouped lvalues.
function writesLvalue(code, start, end) {
  let before = code.slice(0, start).trimEnd();
  let after = code.slice(end).trimStart();
  while (before.endsWith('(') && after.startsWith(')')) {
    before = before.slice(0, -1).trimEnd();
    after = after.slice(1).trimStart();
  }
  return /(?:\+\+|--)$/.test(before)
    || /^(?:\+\+|--|(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(after);
}

function foldCastSubscriptExistingRw(code, existingPtrs, reexecutable) {
  if (!code.includes('((') || !code.includes('[')) return code;
  const edits = [];
  for (let i = 0; i + 8 < code.length; i++) {
    if (code[i] !== '(' || code[i + 1] !== '(') continue;
    // A cast inside a call is not the base of the following subscript.
    // Whitespace and raw/masked comments may separate a callee and its '('.
    const prefix = code.slice(0, i).trimEnd();
    // A non-ASCII tail may end a user identifier, not an operator.
    if (!prefix || /(?:\*\/|[)\]])$/.test(prefix) || prefix.charCodeAt(prefix.length - 1) >= 0x80) continue;
    // The closing token of an explicit C++ template callee is also '>'.
    if (prefix.endsWith('>') && !/^\s*return\s+(?!operator\b)[A-Za-z_]\w*\s*>$/.test(prefix)) continue;
    if (/\w$/.test(prefix) && !(/^\s*return$/.test(prefix) && /\s/.test(code[i - 1]))) continue;
    const ocl = matchParen(code, i);
    if (ocl < 6) continue;
    let q = ocl + 1;
    while (q < code.length && /\s/.test(code[q])) q++;
    if (q >= code.length || code[q] !== '[') continue;
    const tcl = matchParen(code, i + 1);
    if (tcl <= i + 2 || tcl >= ocl) continue;
    const cty = code.slice(i + 2, tcl).trim();
    if (!cty.endsWith('*')) continue;
    const cbase = cty.slice(0, -1).trim().replace(/^const\s+/, '').trim();
    const celem = elemType(cbase);
    if (!ELEM_SIZE.get(celem)) continue;
    let opName = stripOuterParens(code.slice(tcl + 1, ocl).trim());
    for (;;) {
      const um = /^\(\s*(?:uintptr_t|intptr_t|uint64_t|uint64|unsigned\s+__int64)\s*\)\s*(.+)$/.exec(opName);
      if (!um || !isUnaryExpr(um[1])) break;
      opName = stripOuterParens(um[1]);
    }
    const ex = existingPtrs.get(opName);
    if (!ex || ex.elem === 'void' || ex.elem.startsWith('volatile ') || (ex.isArray && (ELEM_SIZE.get(ex.elem) ?? 0) < 4)) continue;
    if (!compatibleDeref(celem, ex.elem, reexecutable)) continue;
    let bd = 0, brCl = -1;
    for (let k = q; k < code.length; k++) {
      if (code[k] === '[') bd++;
      else if (code[k] === ']') { bd--; if (bd === 0) { brCl = k; break; } }
    }
    if (brCl < 0) continue;
    if (ex.isConst && writesLvalue(code, i, brCl + 1)) continue;
    edits.push({ start: i, end: ocl + 1, text: opName });
  }
  if (edits.length === 0) return code;
  edits.sort((a, b) => b.start - a.start);
  let next = code, lastStart = Infinity;
  for (const ed of edits) {
    if (ed.end > lastStart) continue;
    next = next.slice(0, ed.start) + ed.text + next.slice(ed.end);
    lastStart = ed.start;
  }
  return next;
}

function rewriteExistingPtrDerefsInLine(code, existingPtrs, varTypes, reexecutable) {
  // Drop redundant `(T *)` on allocator calls assigned to an existing typed pointer: `v = (_QWORD *)malloc(24);` -> `v = malloc(24);`
  const allocAsgM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(\s*(?:_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\s+[^)]+)\s*\*\s*\)\s*((?:malloc|calloc|realloc|aligned_alloc)\s*\(.+\));$/.exec(code);
  if (allocAsgM && existingPtrs.has(allocAsgM[1])) {
    const fnEnd = allocAsgM[2].indexOf('(');
    if (matchParen(allocAsgM[2], fnEnd) === allocAsgM[2].length - 1) {
      return `${allocAsgM[1]} = ${allocAsgM[2]};`;
    }
  }
  code = foldCastSubscriptExistingRw(code, existingPtrs, reexecutable);
  const spans = findDerefAndCastSpans(code);
  if (spans.length === 0) return code;
  const edits = [];
  for (const sp of spans) {
    let matchedE = null;
    let matchedDec = null;
    let usedByteCast = false;
    for (const [E, ex] of existingPtrs) {
      if (ex.elem === 'void' || ex.elem.startsWith('volatile ') || (ex.isArray && (ELEM_SIZE.get(ex.elem) ?? 0) < 4) || !sp.operand.includes(E)) continue;
      const matchElem = sp.kind === 'deref'
        ? compatibleDeref(sp.elem, ex.elem, reexecutable)
        : sameElemType(sp.elem, ex.elem);
      if (!matchElem) continue;
      if (!sp.parenthesized && sp.operand === E) {
        matchedE = E;
        matchedDec = { offsetTerms: [] };
        break;
      }
      const dec = decomposeExistingPtrAddrRw(sp.operand, E);
      if (dec) {
        matchedE = E;
        matchedDec = dec;
        usedByteCast = dec.usedByteCast;
        break;
      }
    }
    if (!matchedE) continue;
    const ex = existingPtrs.get(matchedE);
    let replacement = null;
    if (sp.kind === 'deref') {
      if (ex.isConst && writesLvalue(code, sp.start, sp.end)) continue;
      if (matchedDec.offsetTerms.length === 0) {
        replacement = `*${matchedE}`;
      } else if (usedByteCast) {
        const sz = ELEM_SIZE.get(ex.elem);
        if (sz) {
          const div = divideScaledOffsets(matchedDec.offsetTerms, BigInt(sz), varTypes);
          if (div) {
            replacement = div.isZero ? `*${matchedE}` : `${matchedE}[${div.text}]`;
          }
        }
      } else {
        // E is ALREADY typed `T *` or `T arr[N]`, so offsetTerms are already in `T` units.
        const div = divideOffsetsBySize(matchedDec.offsetTerms, 1n, new Map());
        if (div) {
          replacement = div.isZero ? `*${matchedE}` : `${matchedE}[${div.text}]`;
        }
      }
    } else if (!ex.isArray && matchedDec.offsetTerms.length === 0 && !sp.isConst && !ex.isConst) {
      replacement = matchedE;
    }
    if (replacement !== null && replacement !== code.slice(sp.start, sp.end)) {
      edits.push(indexBaseEdit(code, { start: sp.start, end: sp.end, text: replacement }));
    }
  }
  if (edits.length === 0) return code;
  edits.sort((a, b) => b.start - a.start);
  let next = code;
  let lastStart = Infinity;
  for (const e of edits) {
    if (e.end > lastStart) continue;
    next = next.slice(0, e.start) + e.text + next.slice(e.end);
    lastStart = e.start;
  }
  return next;
}

function rewriteLibcArgsInLine(code, promoted, varTypes) {
  const calls = findLibcCalls(code);
  if (calls.length === 0) return code;
  const edits = [];
  for (const call of calls) {
    for (const arg of call.args) {
      if (!call.spec[arg.index]) continue;
      for (const [X, P] of promoted) {
        if (P.isVoid || P.size === 1n) continue;
        if (!containsIdent(arg.text, X)) continue;
        const dec = decomposeAddrExpr(arg.text, X);
        if (!dec || dec.offsetTerms.length === 0) continue;
        const div = divideOffsetsBySize(dec.offsetTerms, P.size, varTypes);
        if (div) {
          const newArg = formatPtrAdd(X, div);
          if (newArg !== arg.text) {
            edits.push({ start: arg.start, end: arg.end, text: newArg });
          }
        }
      }
    }
  }
  if (edits.length === 0) return code;
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  let lastStart = Infinity;
  for (const e of edits) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

function addrTakenSetCheck(recs, bodyIndices, name) {
  const re = new RegExp(String.raw`(?<!&)&(?!&)[\s(]*${escapeRe(name)}\b`);
  for (const idx of bodyIndices) {
    const c = recs[idx]?.code || '';
    if (c.includes('&') && c.includes(name) && re.test(c)) return true;
  }
  return false;
}

function dropRedundantLibcCasts(code, allPtrs, varTypes = null, isReexec = false) {
  if (code.includes('pthread_mutex_') && code.includes('(pthread_mutex_t')) {
    const medits = [];
    const mutexFns = ['pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_mutex_init', 'pthread_mutex_destroy'];
    for (const fn of mutexFns) {
      const fnPos = code.indexOf(fn);
      if (fnPos < 0) continue;
      let p = fnPos;
      while (p < code.length && /[A-Za-z0-9_]/.test(code[p])) p++;
      while (p < code.length && /\s/.test(code[p])) p++;
      if (p >= code.length || code[p] !== '(') continue;
      const cl = matchParen(code, p);
      if (cl <= p + 1) continue;
      let aStart = p + 1;
      let aEnd = cl;
      let dp = 0;
      for (let k = aStart; k < cl; k++) {
        if (code[k] === '(') dp++;
        else if (code[k] === ')') dp--;
        else if (code[k] === ',' && dp === 0) { aEnd = k; break; }
      }
      while (aStart < aEnd && /\s/.test(code[aStart])) aStart++;
      while (aEnd > aStart && /\s/.test(code[aEnd - 1])) aEnd--;
      const arg0 = code.slice(aStart, aEnd);
      let rest = null;
      if (arg0.startsWith('(pthread_mutex_t *)')) rest = arg0.slice(19).trim();
      else if (arg0.startsWith('(pthread_mutex_t*)')) rest = arg0.slice(18).trim();
      else continue;
      let inner = stripOuterParens(rest);
      for (let g = 0; g < 4; g++) {
        const um = /^\(\s*(?:uintptr_t|unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t)\s*\)\s*(.+)$/.exec(inner);
        if (!um || !isUnaryExpr(um[1].trim())) break;
        inner = stripOuterParens(um[1].trim());
      }
      const ex = allPtrs.get(inner);
      if (ex && ex.elem === 'pthread_mutex_t' && !ex.isConst) {
        medits.push({ start: aStart, end: aEnd, text: inner });
      }
    }
    if (medits.length > 0) {
      medits.sort((a, b) => b.start - a.start);
      let curM = code;
      let lastStartM = Infinity;
      for (const e of medits) {
        if (e.end > lastStartM) continue;
        curM = curM.slice(0, e.start) + e.text + curM.slice(e.end);
        lastStartM = e.start;
      }
      code = curM;
    }
  }
  if (code.includes('perror') && code.includes('char')) {
    const fnPos = code.indexOf('perror');
    if (fnPos >= 0 && (fnPos === 0 || !/[A-Za-z0-9_]/.test(code[fnPos - 1]))) {
      let p = fnPos;
      while (p < code.length && /[A-Za-z0-9_]/.test(code[p])) p++;
      if (code.slice(fnPos, p) === 'perror') {
        while (p < code.length && /\s/.test(code[p])) p++;
        if (p < code.length && code[p] === '(') {
          const cl = matchParen(code, p);
          if (cl > p) {
            let aStart = p + 1;
            let aEnd = cl;
            while (aStart < aEnd && /\s/.test(code[aStart])) aStart++;
            while (aEnd > aStart && /\s/.test(code[aEnd - 1])) aEnd--;
            const arg0 = code.slice(aStart, aEnd);
            let rest = null;
            if (arg0.startsWith('(const char *)')) rest = arg0.slice(14).trim();
            else if (arg0.startsWith('(const char*)')) rest = arg0.slice(13).trim();
            else if (arg0.startsWith('(char *)')) rest = arg0.slice(8).trim();
            else if (arg0.startsWith('(char*)')) rest = arg0.slice(7).trim();
            if (rest && isUnaryExpr(rest)) {
              let inner = stripOuterParens(rest);
              for (let g = 0; g < 4; g++) {
                const um = /^\(\s*(?:uintptr_t|intptr_t|unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t)\s*\)\s*(.+)$/.exec(inner);
                if (!um || !isUnaryExpr(um[1].trim())) break;
                inner = stripOuterParens(um[1].trim());
              }
              const pi = allPtrs.get(inner);
              if (pi && pi.elem === 'char') {
                code = code.slice(0, aStart) + inner + code.slice(aEnd);
              }
            }
          }
        }
      }
    }
  }
  const calls = findLibcCalls(code);
  if (calls.length === 0) return code;
  const edits = [];
  for (const call of calls) {
    for (const arg of call.args) {
      const argKind = call.spec[arg.index];
      if (!argKind) continue;
      let isIntptrOnly = false;
      let castIsConst = false;
      let castBase = '';
      let afterCast = '';
      const ptrCastM = /^\(\s*(const\s+)?(void|char)\s*\*\s*\)\s*(.+)$/.exec(arg.text);
      if (ptrCastM) {
        castIsConst = Boolean(ptrCastM[1]);
        castBase = ptrCastM[2];
        afterCast = ptrCastM[3];
      } else if (isReexec) {
        const intptrM = /^\(\s*(?:uintptr_t|intptr_t)\s*\)\s*(.+)$/.exec(arg.text);
        if (!intptrM) continue;
        isIntptrOnly = true;
        afterCast = intptrM[1];
      } else {
        continue;
      }
      // Require unary operand after the outer cast (never rewrite `(char *)p + 4` -> `p + 4`)
      if (!isUnaryExpr(afterCast)) continue;
      // Unwrap optional `(uintptr_t|intptr_t|uint64|uint64_t|unsigned __int64)` wrappers ONLY when unary
      // and statically proven to be a C11 object pointer
      let inner = stripOuterParens(afterCast);
      for (;;) {
        const uptrM = /^\(\s*(?:uintptr_t|intptr_t|uint64_t|uint64|unsigned\s+__int64)\s*\)\s*(.+)$/.exec(inner);
        if (!uptrM || !isUnaryExpr(uptrM[1])) break;
        inner = stripOuterParens(uptrM[1]);
      }

      // Check if `inner` is a known pointer, pointer + offset, `&lvalue`, or string literal
      let ptrInfo = null;
      const addrM = /^&([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z_][A-Za-z0-9_]*|->[A-Za-z_][A-Za-z0-9_]*|\[[^\]]+\])*)$/.exec(inner);
      if (addrM) {
        const baseName = addrM[1];
        const hasSuffix = addrM[2].length > 0;
        const basePtr = allPtrs.get(baseName);
        const baseVarTy = varTypes?.get(baseName) || '';
        const isConst = baseName.startsWith('global_')
          || baseName.startsWith('__hex_global_')
          || Boolean(basePtr?.isConst)
          || /\bconst\b/.test(baseVarTy)
          || (hasSuffix && !basePtr && !baseVarTy);
        ptrInfo = { elem: 'unknown', isConst };
      } else if (/^"(?:[^"\\]|\\.)*"$/.test(inner) || /^__hexlit\d+__$/.test(inner)) {
        ptrInfo = { elem: 'char', isConst: true };
      } else {
        const terms = splitAdditiveTerms(inner);
        if (terms) {
          for (const t of terms) {
            if (t.sign !== '+') continue;
            const base = stripOuterParens(t.expr);
            if (allPtrs.has(base)) {
              const cand = allPtrs.get(base);
              if (terms.length > 1 && cand.elem === 'void') continue;
              ptrInfo = cand;
              break;
            }
          }
        }
      }
      if (!ptrInfo) continue;

      if (isIntptrOnly) {
        if (argKind === 'cvoid'
            || (argKind === 'void' && !ptrInfo.isConst)
            || (argKind === 'char' && ptrInfo.elem === 'char' && !ptrInfo.isConst)) {
          edits.push({ start: arg.start, end: arg.end, text: inner });
        }
      } else if (castBase === 'void') {
        // Any non-const object pointer converts implicitly to `void *`, and any object pointer converts to `const void *`
        if (argKind === 'cvoid' || (argKind === 'void' && !ptrInfo.isConst && !castIsConst)) {
          edits.push({ start: arg.start, end: arg.end, text: inner });
        }
      } else if (castBase === 'char' && argKind === 'char' && (ptrInfo.elem === 'char' || ptrInfo.elem === 'const char')) {
        if ((!ptrInfo.isConst && ptrInfo.elem !== 'const char') || castIsConst) {
          edits.push({ start: arg.start, end: arg.end, text: inner });
        }
      }
    }
  }
  if (edits.length === 0) return code;
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  let lastStart = Infinity;
  for (const e of edits) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

function rewriteRecursiveCalls(code, sig, promoted, varTypes = new Map()) {
  let cur = code;
  let from = 0;
  for (;;) {
    const at = cur.indexOf(`${sig.name}(`, from);
    if (at < 0) break;
    from = at + 1;
    if (at > 0 && isIdentChar(cur[at - 1])) continue;
    const open = at + sig.name.length;
    const close = matchParen(cur, open);
    if (close < 0) break;
    const args = splitTop(cur.slice(open + 1, close), ',');
    let changed = false;
    for (let i = 0; i < sig.params.length && i < args.length; i++) {
      const p = sig.params[i];
      if (!promoted.has(p.name)) continue;
      const P = promoted.get(p.name);
      const arg = args[i].trim();
      if (arg === '0' || arg === 'NULL' || arg === p.name || arg.startsWith(`(${P.elem} *)`)) continue;
      if (promoted.has(arg) && sameElemType(promoted.get(arg).elem, P.elem)) continue;
      if (!P.isVoid && containsIdent(arg, p.name)) {
        const dec = decomposeAddrExpr(arg, p.name);
        if (dec && dec.offsetTerms.length > 0) {
          const div = divideOffsetsBySize(dec.offsetTerms, P.size, varTypes);
          if (div) {
            args[i] = `${i ? ' ' : ''}${formatPtrAdd(p.name, div)}`;
            changed = true;
            continue;
          }
        }
      }
      args[i] = `${i ? ' ' : ''}(${P.elem} *)${isUnaryExpr(arg) ? arg : `(${arg})`}`;
      changed = true;
    }
    if (changed) {
      cur = cur.slice(0, open + 1) + args.join(',') + cur.slice(close);
    }
  }
  return cur;
}


/**
 * C11-safe, ABI-preserving deterministic inferred struct recovery (`hex_s_<hash8>`)
 * on `uint64` / `void *` parameters in `reexecutable` mode after WASM styling.
 * Emits a local alias `hex_s_<hash8> *s_<p> = (hex_s_<hash8> *)(uintptr_t)<p>;`
 * without mutating the function signature ABI.
 */
function classifyInferredFieldKind(rawTy) {
  const t = String(rawTy || '').trim().replace(/\s+/g, ' ');
  return canonicalFieldKind(t);
}

export function inferParamStructsOnLines(lines, options = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  if (options?.inferStructs === false) return null;

  const isObj = typeof lines[0] === 'object' && lines[0] !== null;
  const getText = (l) => (isObj ? String(l.text ?? '') : String(l ?? ''));
  const objHasLeadingSpaces = isObj && lines.some((l) => l && typeof l.text === 'string' && /^\s+\S/.test(l.text));
  const makeLine = (text, indent = 0, kind = 'decl') => {
    const full = `${'    '.repeat(indent)}${text}`;
    if (!isObj) return full;
    return objHasLeadingSpaces ? { text: full, kind, indent } : { text, kind, indent };
  };
  const setText = (l, text) => (isObj ? { ...l, text } : text);

  // Locate function signature + opening brace (Allman or K&R)
  let sigIdx = -1;
  let openIdx = -1;
  let sig = null;
  for (let i = 0; i < lines.length; i++) {
    const t = getText(lines[i]).trim();
    if (!t || t.startsWith('#') || t.startsWith('//') || t.startsWith('/*') || t.startsWith('typedef ') || t.startsWith('extern ') || t.startsWith('static _Alignas')) continue;
    if (t.endsWith('{')) {
      const s = parseSignature(t.slice(0, -1).trim());
      if (s) { sigIdx = i; openIdx = i; sig = s; break; }
    }
    if (i + 1 < lines.length && getText(lines[i + 1]).trim() === '{') {
      const s = parseSignature(t);
      if (s) { sigIdx = i; openIdx = i + 1; sig = s; break; }
    }
  }
  if (sigIdx < 0 || !sig) return null;

  // Locate matching closing brace & record per-line brace depth
  let closeIdx = -1;
  let depth = 0;
  const depthBefore = new Int32Array(lines.length);
  const depthAfter = new Int32Array(lines.length);
  const depthMin = new Int32Array(lines.length);
  for (let i = openIdx; i < lines.length; i++) {
    depthBefore[i] = depth;
    let minD = depth;
    const t = getText(lines[i]);
    let inStr = false;
    let quote = '';
    for (let k = 0; k < t.length; k++) {
      const ch = t[k];
      if (inStr) {
        if (ch === '\\') { k++; continue; }
        if (ch === quote) inStr = false;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
      if (ch === '/' && t[k + 1] === '/') break;
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth < minD) minD = depth;
        if (depth === 0) { closeIdx = i; break; }
      }
    }
    depthMin[i] = minD;
    depthAfter[i] = depth;
    if (closeIdx >= 0) break;
  }
  if (closeIdx <= openIdx) return null;

  const usedIdents = new Set();
  for (let i = openIdx; i <= closeIdx; i++) {
    for (const m of getText(lines[i]).matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) usedIdents.add(m[0]);
  }

  const ZERO_INIT_RE = /^(?:0(?:[uUlL]{0,3})|NULL|\(\s*void\s*\*\s*\)\s*0)$/;
  const BYTE_ARR_TYPE_RE = /^(?:uint8_t|unsigned __int8|unsigned char|char)$/;
  const BYTE_PTR_TYPE_RE = /^(?:const\s+)?(?:uint8_t|unsigned\s+__int8|unsigned\s+char|char)\s*\*$/;
  const CTRL_PREFIX_RE = /^(?:if|else|for|while|switch|case|default|return|do|goto)\b/;
  const LABEL_LINE_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*\s*:|case\b[^:]*:|default\s*:)/;

  const getLineIndent = (idx) => {
    if (isObj && Number.isInteger(lines[idx]?.indent) && lines[idx].indent > 0) return lines[idx].indent;
    const lead = getText(lines[idx]).match(/^(\s*)/)[1].length;
    return Math.max(1, Math.round(lead / 4));
  };

  const isBracelessBodyLine = (lineIdx) => {
    for (let k = lineIdx - 1; k > openIdx; k--) {
      const prev = getText(lines[k]).replace(/\s*\/\/.*$/, '').trim();
      if (!prev) continue;
      if (prev.endsWith('{') || prev.endsWith(';') || prev.endsWith('}') || prev.endsWith(':')) return false;
      if (/^(?:if|else|for|while)\b/.test(prev) || prev.endsWith(')')) return true;
      return false;
    }
    return false;
  };

  // Build candidate segments: { name, defIdx, endIdx, isParam, isVoidPtr, isArray, indent }
  const segments = [];
  const seenNames = new Set();

  for (let pi = 0; pi < sig.params.length; pi++) {
    const p = sig.params[pi];
    if (!p || !p.name || p.isFuncPtr || p.name === 'sp' || p.name === 'stack_buf' || p.name.startsWith('__hex_')) continue;
    const isInt64 = INT64_TYPE_RE.test(p.type);
    const isVoidPtr = /^(?:const\s+)?void\s*\*$/.test(p.type);
    const isBytePtr = BYTE_PTR_TYPE_RE.test(p.type);
    if (!isInt64 && !isVoidPtr && !isBytePtr) continue;
    if (seenNames.has(p.name)) continue;
    seenNames.add(p.name);
    const isConst = /^const\s+/.test(p.type);
    segments.push({ name: p.name, defIdx: openIdx, endIdx: closeIdx, isParam: true, isVoidPtr, isBytePtr, isConst, isArray: false, origType: p.type, indent: 1 });
  }

  // Discover eligible local declarations
  const localCandDecls = [];
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const raw = getText(lines[i]);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    const dList = parseMultiLocalDecls(trimmed.replace(/\s*\/\/.*$/, '').trim());
    if (!dList) continue;
    for (const d of dList) {
      if (!d || !d.name || d.name === 'sp' || d.name.startsWith('__hex_') || seenNames.has(d.name)) continue;
      const isInt64 = d.kind !== 'array' && INT64_TYPE_RE.test(d.type);
      const isVoidPtr = d.kind !== 'array' && /^(?:const\s+)?void\s*\*$/.test(d.type);
      const isBytePtr = d.kind !== 'array' && BYTE_PTR_TYPE_RE.test(d.type);
      const isByteArr = d.kind === 'array' && BYTE_ARR_TYPE_RE.test(d.type);
      if (!isInt64 && !isVoidPtr && !isBytePtr && !isByteArr) continue;
      seenNames.add(d.name);
      const isConst = /^const\s+/.test(d.type);
      localCandDecls.push({ decl: d, declIdx: i, isInt64, isVoidPtr, isBytePtr, isConst, isByteArr });
    }
  }

  for (const lc of localCandDecls) {
    const X = lc.decl.name;
    const escX = escapeRe(X);
    if (lc.isByteArr) {
      segments.push({
        name: X,
        defIdx: lc.declIdx,
        endIdx: closeIdx,
        isParam: false,
        isVoidPtr: false,
        isBytePtr: false,
        isConst: lc.isConst,
        isArray: true,
        origType: `${lc.decl.type} *`,
        indent: getLineIndent(lc.declIdx),
      });
      continue;
    }

    // Collect all lines that modify X (assignments, compound assigns, ++/--)
    const anyModRe = new RegExp(`(?:^\\s*${escX}\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)|(?:\\+\\+|--)\\s*${escX}\\b|\\b${escX}\\s*(?:\\+\\+|--))`);
    const addrRe = new RegExp(`(?<!&)&(?!&)[\\s(]*${escX}\\b(?!\\s*\\[)`);
    const modLines = [];
    if (lc.decl.init != null && !ZERO_INIT_RE.test(lc.decl.init.trim())) {
      modLines.push(lc.declIdx);
    }
    let addrTaken = false;
    for (let i = openIdx + 1; i < closeIdx; i++) {
      const t = getText(lines[i]).replace(/\s*\/\/.*$/, '');
      if (!t.includes(X)) continue;
      if (addrRe.test(t)) { addrTaken = true; break; }
      if (i === lc.declIdx) continue;
      if (anyModRe.test(t)) modLines.push(i);
    }
    if (addrTaken || modLines.length === 0) continue;
    // Partition into independent live segments [modLines[k], modLines[k+1] || closeIdx); text order is control flow only without loops/goto (a back edge would leave an earlier alias stale)
    if (modLines.length > 1 && lines.slice(openIdx + 1, closeIdx).some((l) => /\b(?:while|for|do|goto)\b|^\s*[A-Za-z_]\w*\s*:(?!:)/.test(getText(l).replace(/\s*\/\/.*$/, '')))) continue;
    for (let k = 0; k < modLines.length; k++) {
      const defIdx = modLines[k];
      const endIdx = k + 1 < modLines.length ? modLines[k + 1] : closeIdx;
      const defTrim = getText(lines[defIdx]).replace(/\s*\/\/.*$/, '').trim();
      if (CTRL_PREFIX_RE.test(defTrim) || isBracelessBodyLine(defIdx)) continue;
      // Only allow standalone assignment or decl init (not mid-expression ++/--)
      if (defIdx !== lc.declIdx && !new RegExp(`^${escX}\\s*(?:[+\\-]=|=(?!=))`).test(defTrim)) continue;
      if (!defTrim.endsWith(';')) continue;
      segments.push({
        name: X,
        defIdx,
        endIdx,
        isParam: false,
        isVoidPtr: lc.isVoidPtr,
        isBytePtr: lc.isBytePtr,
        isConst: lc.isConst,
        isArray: false,
        origType: lc.decl.type,
        indent: getLineIndent(defIdx),
      });
    }
  }

  const outLines = lines.slice();
  const typedefs = [];
  const seenHashes = new Set();
  const insertions = []; // { afterIdx, line }
  let anyChanged = false;

  for (const cand of segments) {
    const X = cand.name;
    const escX = escapeRe(X);

    if (cand.isParam) {
      const reassignRe = new RegExp(`^\\s*${escX}\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)`);
      const addrRe = new RegExp(`(?<!&)&(?!&)[\\s(]*${escX}\\b`);
      const incDecRe = new RegExp(`(?:\\+\\+|--)\\s*${escX}\\b|\\b${escX}\\s*(?:\\+\\+|--)`);
      let unsafe = false;
      for (let i = openIdx + 1; i < closeIdx; i++) {
        const t = getText(lines[i]);
        if (reassignRe.test(t) || addrRe.test(t) || incDecRe.test(t)) { unsafe = true; break; }
      }
      if (unsafe) continue;
    }

    // Collect constant-offset derefs: *(T *)(X + K), *(T *)((uintptr_t|(const)? uint8_t *|char *)X + K), *(T *)X, *(T *)(X)
    const innerCastSrc = String.raw`(?:uintptr_t|uint64|uint64_t|unsigned\s+__int64|(?:const\s+)?(?:uint8_t|unsigned\s+char|char)\s*\*)`;
    const derefRe = new RegExp(
      String.raw`\*\(\s*(${DEREF_TYPE_SRC})\s*\*\s*\)\s*(?:(?:\(\s*${innerCastSrc}\s*\)\s*)?\(\s*(?:\(\s*${innerCastSrc}\s*\)\s*)?${escX}\s*(?:\+\s*(0[xX][0-9A-Fa-f]+|\d+)(?:[uUlL]*))?\s*\)|(?:\(\s*${innerCastSrc}\s*\)\s*)?${escX}\b(?!\s*(?:->|\.|\[)))`,
      'g',
    );

    const fieldMap = new Map(); // offset -> { offset, size, kind }
    const excludedOffsets = new Set();
    const conflictSpans = []; // { start, end }
    const hitsByLine = new Map();
    let scopeConflict = false;
    const defDepth = cand.isParam ? 1 : depthAfter[cand.defIdx];
    let minDepthSinceDef = defDepth;
    let sawLabelSinceDef = false;

    for (let i = cand.defIdx + 1; i < cand.endIdx; i++) {
      if (depthMin[i] < minDepthSinceDef) minDepthSinceDef = depthMin[i];
      const rawLine = getText(outLines[i]);
      const trimLine = rawLine.trim();
      if (!cand.isParam && !cand.isArray && LABEL_LINE_RE.test(trimLine)) {
        sawLabelSinceDef = true;
      }
      if (!rawLine.includes(X) || !rawLine.includes('*(')) continue;
      // Scope & control-flow dominance check
      if (minDepthSinceDef < defDepth || sawLabelSinceDef) { scopeConflict = true; break; }
      const lineHits = [];
      derefRe.lastIndex = 0;
      for (const m of rawLine.matchAll(derefRe)) {
        const rawTy = m[1].trim().replace(/\s+/g, ' ');
        const elem = CANON_ELEM_TYPE.get(rawTy) || rawTy;
        const sz = ELEM_SIZE.get(elem) || ELEM_SIZE.get(rawTy);
        if (!sz || sz > 16n) { scopeConflict = true; break; }
        const sizeNum = Number(sz);
        const offNum = m[2] ? Number(BigInt(m[2])) : 0;
        if (!Number.isSafeInteger(offNum) || offNum < 0 || offNum > 0x10000) { scopeConflict = true; break; }
        const kind = classifyInferredFieldKind(rawTy);
        const prev = fieldMap.get(offNum);
        if (prev) {
          if (excludedOffsets.has(offNum) || prev.size !== sizeNum || prev.kind !== kind) {
            const maxSz = Math.max(prev.size, sizeNum);
            prev.size = maxSz;
            excludedOffsets.add(offNum);
            conflictSpans.push({ start: offNum, end: offNum + maxSz });
          }
        } else {
          fieldMap.set(offNum, { offset: offNum, size: sizeNum, kind });
        }
        lineHits.push({ start: m.index, end: m.index + m[0].length, offset: offNum });
      }
      if (scopeConflict) break;
      if (lineHits.length > 0) hitsByLine.set(i, lineHits);
    }
    if (scopeConflict || fieldMap.size < 2) continue;

    // Pairwise overlap detection among remaining fields -> exclude both & seed conflictSpans
    const allSorted = [...fieldMap.values()].sort((a, b) => a.offset - b.offset);
    for (let k = 1; k < allSorted.length; k++) {
      const a = allSorted[k - 1];
      const b = allSorted[k];
      if (a.offset + a.size > b.offset) {
        excludedOffsets.add(a.offset);
        excludedOffsets.add(b.offset);
        conflictSpans.push({ start: a.offset, end: a.offset + a.size });
        conflictSpans.push({ start: b.offset, end: b.offset + b.size });
      }
    }
    // Transitive byte-span exclusion: exclude any field overlapping any conflictSpan
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of allSorted) {
        if (excludedOffsets.has(f.offset)) continue;
        const fEnd = f.offset + f.size;
        if (conflictSpans.some((cs) => f.offset < cs.end && cs.start < fEnd)) {
          excludedOffsets.add(f.offset);
          conflictSpans.push({ start: f.offset, end: fEnd });
          grew = true;
        }
      }
    }
    const fields = allSorted.filter((f) => !excludedOffsets.has(f.offset));
    if (fields.length < 2) continue;

    const layout = buildCanonicalInferredStruct(fields);
    if (!layout) continue;
    const validOffsets = new Set(layout.fields.map((f) => f.offset));

    let anyWrite = false;
    let projectedHits = 0;
    for (const [li, hits] of hitsByLine) {
      const t = getText(outLines[li]);
      for (const h of hits) {
        if (excludedOffsets.has(h.offset) || !validOffsets.has(h.offset)) continue;
        projectedHits++;
        const after = t.slice(h.end).trimStart();
        const before = t.slice(0, h.start).trimEnd();
        if (/^(?:[+\-*/%&|^]|<<|>>)?=(?!=)/.test(after) || /^(?:\+\+|--)/.test(after) || /(?:\+\+|--)$/.test(before)) {
          anyWrite = true;
        }
      }
    }
    if (projectedHits < 2) continue;

    let aliasName = `s_${X}`;
    let suf = 1;
    while (usedIdents.has(aliasName)) aliasName = `s_${X}_${suf++}`;
    usedIdents.add(aliasName);

    for (const [li, hits] of hitsByLine) {
      let t = getText(outLines[li]);
      let changed = false;
      for (let k = hits.length - 1; k >= 0; k--) {
        const h = hits[k];
        if (excludedOffsets.has(h.offset) || !validOffsets.has(h.offset)) continue;
        t = t.slice(0, h.start) + `${aliasName}->f${h.offset.toString(16)}` + t.slice(h.end);
        changed = true;
      }
      if (changed) outLines[li] = setText(outLines[li], t);
    }

    const ptrQual = (cand.isConst && !anyWrite) ? 'const ' : '';
    const needUptr = !isSafeStructCastSource(cand.origType);
    const initExpr = needUptr ? `(${ptrQual}${layout.structName} *)(uintptr_t)${X}` : `(${ptrQual}${layout.structName} *)${X}`;
    insertions.push({
      afterIdx: cand.defIdx,
      line: makeLine(`${ptrQual}${layout.structName} *${aliasName} = ${initExpr};`, cand.indent, 'decl'),
    });
    anyChanged = true;
    if (!seenHashes.has(layout.hash8)) {
      seenHashes.add(layout.hash8);
      typedefs.push(layout.typedefText);
    }
  }

  if (!anyChanged) return null;

  // Apply body alias insertions from highest line index to lowest so indices stay valid
  insertions.sort((a, b) => b.afterIdx - a.afterIdx);
  for (const ins of insertions) {
    outLines.splice(ins.afterIdx + 1, 0, ins.line);
  }

  if (typedefs.length > 0) {
    if (Array.isArray(options?._outInferredTypedefs)) {
      for (const td of typedefs) options._outInferredTypedefs.push(td);
    }
    const tdLines = [];
    for (const td of typedefs) {
      for (const ln of td.split('\n')) {
        tdLines.push(makeLine(ln.trim(), ln.startsWith('    ') ? 1 : 0, 'decl'));
      }
    }
    outLines.splice(sigIdx, 0, ...tdLines);
  }
  return outLines;
}
