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
  ['_OWORD', 16], ['__int128', 16], ['unsigned __int128', 16],
]);

const INT64_TYPE_RE = /^(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)$/;
const SIGNED32_TYPE_RE = /^(?:int|int32_t|int32|__int32)$/;
const UNSIGNED32_TYPE_RE = /^(?:unsigned\s+int|uint32_t|uint32|unsigned\s+__int32)$/;
const INT_RET_RE = /^(?:(?:unsigned|signed)\s+)?(?:__int(?:8|16|32|64)|int|char|short|long(?:\s+long)?|uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)_t|size_t|uintptr_t|_BYTE|_WORD|_DWORD|_QWORD)$/;

const DEREF_TYPE_SRC = String.raw`(?:const\s+)?(?:unsigned\s+__int(?:8|16|32|64|128)|signed\s+char|unsigned\s+(?:char|short|int|long(?:\s+long)?)|long\s+long|__int(?:8|16|32|64|128)|uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)_t|size_t|uintptr_t|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|char|short|long|float|double)`;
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
const LIT_64_SUFFIX_RE = /(?:ULL|LL|UL|L)$/i;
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
  ['_BYTE', 'u8'], ['unsigned __int8', 'u8'], ['uint8_t', 'u8'], ['uint8', 'u8'], ['unsigned char', 'u8'],
  ['_WORD', 'u16'], ['unsigned __int16', 'u16'], ['uint16_t', 'u16'], ['uint16', 'u16'], ['unsigned short', 'u16'],
  ['_DWORD', 'u32'], ['unsigned __int32', 'u32'], ['uint32_t', 'u32'], ['uint32', 'u32'], ['unsigned int', 'u32'],
  ['_QWORD', 'u64'], ['unsigned __int64', 'u64'], ['uint64_t', 'u64'], ['uint64', 'u64'], ['uintptr_t', 'u64'], ['size_t', 'u64'],
  ['_OWORD', 'u128'], ['unsigned __int128', 'u128'],
  ['__int32', 's32'], ['int32_t', 's32'], ['int32', 's32'], ['int', 's32'],
  ['__int64', 's64'], ['int64_t', 's64'], ['long', 's64'], ['long long', 's64'],
  ['__int16', 's16'], ['int16_t', 's16'], ['short', 's16'],
]);

function sameElemType(a, b) {
  const ea = elemType(a);
  const eb = elemType(b);
  if (ea === eb) return true;
  const ca = CANON_ELEM_TYPE.get(ea);
  return ca !== undefined && ca === CANON_ELEM_TYPE.get(eb);
}

const DEREF_INT_WIDTH = new Map([
  ['_BYTE', 1], ['char', 1], ['signed char', 1], ['unsigned char', 1],
  ['__int8', 1], ['unsigned __int8', 1], ['int8_t', 1], ['uint8_t', 1], ['uint8', 1],
  ['_WORD', 2], ['short', 2], ['unsigned short', 2],
  ['__int16', 2], ['unsigned __int16', 2], ['int16_t', 2], ['uint16_t', 2], ['uint16', 2],
  ['_DWORD', 4], ['int', 4], ['unsigned int', 4],
  ['__int32', 4], ['unsigned __int32', 4], ['int32_t', 4], ['uint32_t', 4], ['uint32', 4],
  ['_QWORD', 8], ['__int64', 8], ['unsigned __int64', 8],
  ['int64_t', 8], ['uint64_t', 8], ['uint64', 8],
  ['long', 8], ['unsigned long', 8], ['long long', 8], ['unsigned long long', 8],
  ['size_t', 8], ['uintptr_t', 8],
  ['_OWORD', 16], ['__int128', 16], ['unsigned __int128', 16],
]);

function sameDerefWidth(a, b) {
  if (sameElemType(a, b)) return true;
  const wa = DEREF_INT_WIDTH.get(elemType(a));
  return wa !== undefined && wa === DEREF_INT_WIDTH.get(elemType(b));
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
  for (let i = 0; i < recs.length - 1; i++) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    const code = r.code ?? '';
    const isSig = r.kind === 'sig'
      || (/^[A-Za-z_][\w\s*:<>,~()&'\[\]-]*\s*\(.*\)$/.test(code)
          && !KEYWORDS.has(code.split(/[\s(]/)[0])
          && !code.endsWith(';'));
    if (!isSig) continue;
    let j = i + 1;
    while (j < recs.length && (recs[j].removed || recs[j].blank)) j++;
    if (j < recs.length && recs[j].code === '{') {
      sigIdx = i;
      break;
    }
    if (r.kind === 'sig') return null;
  }
  if (sigIdx < 0) return null;
  let openIdx = sigIdx + 1;
  while (openIdx < recs.length && (recs[openIdx].removed || recs[openIdx].blank)) openIdx++;
  if (openIdx >= recs.length || recs[openIdx].code !== '{') return null;

  let closeIdx = -1;
  for (let i = recs.length - 1; i > openIdx; i--) {
    const r = recs[i];
    if (!r || r.removed || r.blank) continue;
    if (r.code === '}') { closeIdx = i; break; }
  }
  if (closeIdx < 0) return null;
  return { sigIdx, openIdx, closeIdx };
}

function parseSignature(code) {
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

function isSafe64OrSignedExpr(expr, varTypes, depth = 0) {
  if (depth > 6) return false;
  const t = stripOuterParens(expr);
  if (/^\(\s*(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t|uintptr_t|int|int32_t|__int32)\s*\)/.test(t)) {
    return true;
  }
  if (/^\*\(\s*(?:const\s+)?(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|int|int32_t|__int32|_QWORD)\s*\*\s*\)/.test(t)) {
    return true;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
    const ty = varTypes.get(t);
    if (!ty) return false;
    return INT64_TYPE_RE.test(ty) || SIGNED32_TYPE_RE.test(ty);
  }
  if (parseIntLiteral(t) !== null) return true;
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
function divideTermBySize(rawTerm, D, varTypes) {
  const term = stripOuterParens(rawTerm);
  if (D === 1n) {
    const lit = parseIntLiteral(term);
    if (lit === 0n) return { expr: '0', isZero: true };
    return { expr: term, isZero: false };
  }

  // 1. Constant literal
  const lit = parseIntLiteral(term);
  if (lit !== null) {
    if (lit % D !== 0n) return null;
    const q = lit / D;
    return { expr: q.toString(), isZero: q === 0n };
  }

  // 2. Left shift: `E << s` (only if no lower-precedence op outside)
  const sh = splitTopBinaryOp(term, '<<');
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

  // 3. Product: `E * K` or `K * E` (only if no lower-precedence op)
  if (!hasLowerPrecThanMul(term)) {
    const mul = splitTopBinaryOp(term, '*');
    if (mul) {
      const [lhs, rhs] = mul;
      const rhsLit = parseIntLiteral(rhs);
      const rhsIs64 = LIT_64_SUFFIX_RE.test(rhs.trim());
      if (rhsLit !== null && rhsLit > 0n && rhsLit % D === 0n
          && (isSafe64OrSignedExpr(lhs, varTypes) || (rhsIs64 && isSafeAnyIntExpr(lhs, varTypes)))) {
        const q = rhsLit / D;
        if (q === 1n) return { expr: stripRedundantU64Cast(lhs, varTypes), isZero: false };
        const lhsStr = isUnaryExpr(lhs) ? lhs : `(${lhs})`;
        return { expr: `${lhsStr} * ${rhsIs64 ? `${q}ULL` : q}`, isZero: false };
      }
      const lhsLit = parseIntLiteral(lhs);
      const lhsIs64 = LIT_64_SUFFIX_RE.test(lhs.trim());
      if (lhsLit !== null && lhsLit > 0n && lhsLit % D === 0n
          && (isSafe64OrSignedExpr(rhs, varTypes) || (lhsIs64 && isSafeAnyIntExpr(rhs, varTypes)))) {
        const q = lhsLit / D;
        if (q === 1n) return { expr: stripRedundantU64Cast(rhs, varTypes), isZero: false };
        const rhsStr = isUnaryExpr(rhs) ? rhs : `(${rhs})`;
        return { expr: `${rhsStr} * ${lhsIs64 ? `${q}ULL` : q}`, isZero: false };
      }
    }
  }

  return null;
}

/**
 * Divides a list of signed offset terms `[{ sign, expr }]` by `D` (BigInt).
 * Returns `{ text, isZero, termCount }` or `null` if any term is not cleanly divisible.
 */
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
  const wasmSpans = ptrScanSpansWasm(code, elemType);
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

function resolveDwarfFieldAtOffset(dwarfMap, structName, byteOffset, derefSize, derefIsFloat, depth = 0) {
  if (depth > 8 || byteOffset < 0 || derefSize <= 0) return null;
  const def = lookupDwarfStruct(dwarfMap, structName);
  if (!def || !Array.isArray(def.fields) || def.fields.length === 0) return null;

  if (def.kind === 'union') {
    let fallback = null;
    for (const f of def.fields) {
      if (!f || f.isBitfield || f.offset !== byteOffset) continue;
      if (f.isStruct && f.structName) {
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, 0, derefSize, derefIsFloat, depth + 1);
        if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field };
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
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, 0, derefSize, derefIsFloat, depth + 1);
        if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field };
        continue;
      }
      if (f.isArray && f.elemSize > 0) {
        if (f.elemStruct) {
          const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, 0, derefSize, derefIsFloat, depth + 1);
          if (sub) return { path: `${f.name}[0].${sub.path}`, field: sub.field };
        } else if (f.elemSize === derefSize) {
          return {
            path: `${f.name}[0]`,
            field: {
              ...f,
              size: f.elemSize,
              type: f.elemType || f.type,
              isPointer: Boolean(f.elemIsPointer),
              pointeeStruct: f.elemPointeeStruct || null,
            },
            isArrayElem: true,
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
      const sub = resolveDwarfFieldAtOffset(dwarfMap, f.structName, byteOffset - f.offset, derefSize, derefIsFloat, depth + 1);
      if (sub) return { path: `${f.name}.${sub.path}`, field: sub.field };
    }
    if (f.isArray && f.elemSize > 0 && byteOffset >= f.offset && (f.size <= 0 || byteOffset < f.offset + f.size)) {
      const rel = byteOffset - f.offset;
      const idx = Math.floor(rel / f.elemSize);
      const rem = rel % f.elemSize;
      if (idx >= 0 && (f.arrayLen == null || idx < f.arrayLen)) {
        if (f.elemStruct) {
          const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, rem, derefSize, derefIsFloat, depth + 1);
          if (sub) return { path: `${f.name}[${idx}].${sub.path}`, field: sub.field };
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
        }
      }
    }
  }
  return null;
}

const BYTE_PTR_CAST_PREFIX_RE = /^\(\s*(?:const\s+)?(?:uint8_t|int8_t|unsigned\s+char|signed\s+char|char|_BYTE|__int8|unsigned\s+__int8)\s*\*\s*\)\s*/;

function unwrapDwarfAddrExpr(expr) {
  let t = stripOuterParens(expr);
  for (;;) {
    let m = U64_CAST_PREFIX_RE.exec(t) || BYTE_PTR_CAST_PREFIX_RE.exec(t);
    if (!m) break;
    const rest = t.slice(m[0].length).trim();
    if (!isUnaryExpr(rest)) break;
    t = stripOuterParens(rest);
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

function resolveDwarfAccess(dwarfMap, structName, baseName, offsetTerms, derefSize, derefIsFloat, varTypes) {
  const def = lookupDwarfStruct(dwarfMap, structName);
  if (!def) return null;

  let constOff = 0n;
  const dynTerms = [];
  for (const term of offsetTerms) {
    const lit = parseIntLiteral(stripOuterParens(term.expr));
    if (lit !== null) {
      constOff += term.sign === '-' ? -lit : lit;
    } else {
      dynTerms.push(term);
    }
  }

  // Case 1: Pure constant offset -> `base->field` (or `base->nested.field`)
  if (dynTerms.length === 0) {
    if (constOff < 0n || constOff > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const res = resolveDwarfFieldAtOffset(dwarfMap, def.name, Number(constOff), derefSize, derefIsFloat);
    if (!res) return null;
    return { expr: `${baseName}->${res.path}`, field: res.field };
  }

  // Case 2: Struct array-field indexing (e.g. `g->adjList[v2]`)
  if (constOff >= 0n && constOff <= BigInt(Number.MAX_SAFE_INTEGER)) {
    const cOff = Number(constOff);
    for (const f of def.fields || []) {
      if (!f || f.isBitfield || !f.isArray || !f.elemSize || f.elemSize <= 0) continue;
      if (cOff < f.offset || (f.size > 0 && cOff >= f.offset + f.size)) continue;
      const div = divideOffsetsBySize(dynTerms, BigInt(f.elemSize), varTypes);
      if (!div || div.isZero) continue;
      const rem = cOff - f.offset;
      if (f.elemStruct) {
        const sub = resolveDwarfFieldAtOffset(dwarfMap, f.elemStruct, rem, derefSize, derefIsFloat);
        if (sub) return { expr: `${baseName}->${f.name}[${div.text}].${sub.path}`, field: sub.field };
      } else if (rem === 0 && f.elemSize === derefSize) {
        return {
          expr: `${baseName}->${f.name}[${div.text}]`,
          field: {
            ...f,
            size: f.elemSize,
            type: f.elemType || f.type,
            isPointer: Boolean(f.elemIsPointer),
            pointeeStruct: f.elemPointeeStruct || null,
          },
        };
      }
    }
  }

  // Case 3: Array-of-structs indexing (e.g. `pts[v1].x`)
  if (def.byteSize > 0 && constOff >= 0n && constOff < BigInt(def.byteSize)) {
    const div = divideOffsetsBySize(dynTerms, BigInt(def.byteSize), varTypes);
    if (div && !div.isZero) {
      const res = resolveDwarfFieldAtOffset(dwarfMap, def.name, Number(constOff), derefSize, derefIsFloat);
      if (res) return { expr: `${baseName}[${div.text}].${res.path}`, field: res.field };
    }
  }

  return null;
}

function dwarfScalarFieldCType(typeStr, size, isFloat) {
  if (isFloat || typeStr === 'float' || typeStr === 'double') {
    return size === 4 ? 'float' : 'double';
  }
  const unsigned = /\b(?:unsigned|uint8_t|uint16_t|uint32_t|uint64_t|uint64|size_t|uintptr_t)\b/.test(String(typeStr || ''));
  if (size === 1) return unsigned ? 'uint8_t' : 'int8_t';
  if (size === 2) return unsigned ? 'uint16_t' : 'int16_t';
  if (size === 4) return unsigned ? 'uint32_t' : 'int32_t';
  if (size === 8) return unsigned ? 'uint64_t' : 'int64_t';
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
  if (f.isArray && f.arrayLen > 0) {
    if (f.elemStruct) {
      const dep = lookupDwarfStruct(dwarfMap, f.elemStruct);
      if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} ${f.name}[${f.arrayLen}];`;
    }
    if (f.elemIsPointer) {
      if (f.elemPointeeStruct) {
        const dep = lookupDwarfStruct(dwarfMap, f.elemPointeeStruct);
        if (dep && referenced.has(dep.name)) return `${dep.kind} ${dep.name} *${f.name}[${f.arrayLen}];`;
      }
      return `void *${f.name}[${f.arrayLen}];`;
    }
    if (f.elemSize > 0) {
      const ct = dwarfScalarFieldCType(f.elemType, f.elemSize, false);
      return `${ct} ${f.name}[${f.arrayLen}];`;
    }
    return f.size > 0 ? `uint8_t ${f.name}[${f.size}];` : null;
  }
  if (f.size > 0) {
    const ct = dwarfScalarFieldCType(f.type, f.size, Boolean(f.isFloat));
    return `${ct} ${f.name};`;
  }
  return null;
}

function buildDwarfStructPreludeRecs(dwarfMap, rootStructNames) {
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
    if (!def) continue;
    out.push(mkRec(`${def.kind} ${def.name};`));
  }

  for (const name of ordered) {
    const def = lookupDwarfStruct(dwarfMap, name);
    if (!def) continue;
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

function rewriteDwarfStructs(recs, options = {}) {
  const dwarfMap = normalizeDwarfTypeMap(options.dwarfTypes);
  if (!dwarfMap) return null;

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
    const d = parseLocalDecl(recs[idx].code);
    if (!d) continue;
    localDecls.set(d.name, { idx, decl: d });
    varTypes.set(d.name, d.kind === 'array' ? `${d.type} *` : d.type);
  }

  const structVars = new Map();
  const fnDwarf = options.functionDwarfTypes || null;
  const fnProto = options.functionPrototype || null;

  sig.params.forEach((p, idx) => {
    let match = null;
    if (fnDwarf?.params) {
      const byName = fnDwarf.params[p.name];
      const byIdx = byName || Object.values(fnDwarf.params).find((x) => x && x.paramIndex === idx);
      if (byIdx?.structName) {
        const def = lookupDwarfStruct(dwarfMap, byIdx.structName);
        if (def) match = { structName: def.name, def, isConst: Boolean(byIdx.isConst) };
      }
    }
    if (!match && Array.isArray(fnProto?.params)) {
      const pp = fnProto.params.find((x) => x && x.name === p.name) || fnProto.params[idx];
      if (pp?.type) match = extractStructNameFromPtrType(pp.type, dwarfMap);
    }
    if (!match) {
      match = extractStructNameFromPtrType(p.type, dwarfMap);
    }
    if (match) {
      structVars.set(p.name, { ...match, isParam: true, paramIndex: idx, declIdx: -1 });
    }
  });

  if (fnDwarf?.locals) {
    for (const [lName, lInfo] of Object.entries(fnDwarf.locals)) {
      if (structVars.has(lName) || !localDecls.has(lName)) continue;
      const def = lookupDwarfStruct(dwarfMap, lInfo?.structName);
      if (!def) continue;
      const ld = localDecls.get(lName);
      structVars.set(lName, { structName: def.name, def, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: Boolean(lInfo.isConst) });
    }
  }

  if (structVars.size === 0) return null;

  const addrTaken = new Set();
  for (const idx of bodyIndices) {
    const code = recs[idx].code;
    for (const m of code.matchAll(/&\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      addrTaken.add(m[1]);
    }
  }

  const canPromoteLocal = (name) => {
    if (structVars.has(name) || addrTaken.has(name)) return false;
    const ld = localDecls.get(name);
    if (!ld) return false;
    return INT64_TYPE_RE.test(ld.decl.type) || ld.decl.type === 'void *' || ld.decl.type === 'const void *';
  };

  for (let pass = 0; pass < 4; pass++) {
    let added = false;
    for (const [name, ld] of localDecls) {
      if (!canPromoteLocal(name) || !ld.decl.init) continue;
      const rhs = unwrapU64Cast(ld.decl.init);
      if (structVars.has(rhs)) {
        const srcInfo = structVars.get(rhs);
        structVars.set(name, {
          structName: srcInfo.structName,
          def: srcInfo.def,
          isParam: false,
          paramIndex: -1,
          declIdx: ld.idx,
          isConst: srcInfo.isConst,
        });
        added = true;
      }
    }
    const candidateAssignments = new Map();
    const selfRefDerefs = new Map();
    for (const idx of bodyIndices) {
      if (parseLocalDecl(recs[idx].code)) continue;
      const asgM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(recs[idx].code);
      if (!asgM) continue;
      const lhs = asgM[1];
      if (!canPromoteLocal(lhs)) continue;
      const rhsRaw = asgM[2].trim();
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
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, dec.offsetTerms, derefSize, DWARF_FLOAT_ELEM_RE.test(sp.elem), varTypes);
          if (acc?.field?.pointeeStruct) {
            resolvedStruct = acc.field.pointeeStruct;
            break;
          }
        }
        if (resolvedStruct) {
          bucket.add(resolvedStruct);
          continue;
        }
        // Defer self-referential deref `lhs = *(uint64 *)(lhs + off)` until candidate struct is known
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
        // Verify any deferred self-referential derefs resolve to a pointer to the same struct
        const deferred = selfRefDerefs.get(lhs) || [];
        let selfOk = true;
        for (const sp of deferred) {
          const derefSize = ELEM_SIZE.get(sp.elem) ?? 0;
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === lhs)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, lhs);
          if (!dec) { selfOk = false; break; }
          const acc = resolveDwarfAccess(dwarfMap, def.name, lhs, dec.offsetTerms, derefSize, DWARF_FLOAT_ELEM_RE.test(sp.elem), varTypes);
          if (!acc?.field?.pointeeStruct || lookupDwarfStruct(dwarfMap, acc.field.pointeeStruct)?.name !== def.name) {
            selfOk = false;
            break;
          }
        }
        if (selfOk) {
          structVars.set(lhs, { structName: def.name, def, isParam: false, paramIndex: -1, declIdx: ld.idx, isConst: false });
          added = true;
        }
      }
    }
    if (!added) break;
  }

  const runDerefRewrites = () => {
    const rewrites = new Map();
    const structs = new Set();
    for (const idx of bodyIndices) {
      const code = recs[idx].code;
      if (!code.includes('*')) continue;
      const spans = findDerefAndCastSpans(code);
      if (spans.length === 0) continue;
      const edits = [];
      for (const sp of spans) {
        if (sp.kind !== 'deref') continue;
        const derefSize = ELEM_SIZE.get(sp.elem) ?? 0;
        if (derefSize <= 0) continue;
        const derefIsFloat = DWARF_FLOAT_ELEM_RE.test(sp.elem);
        for (const [svName, svInfo] of structVars) {
          if (!containsIdent(sp.operand, svName)) continue;
          const dec = (!sp.parenthesized && unwrapDwarfAddrExpr(sp.operand) === svName)
            ? { offsetTerms: [] }
            : decomposeDwarfAddrExpr(sp.operand, svName);
          if (!dec) continue;
          const acc = resolveDwarfAccess(dwarfMap, svInfo.structName, svName, dec.offsetTerms, derefSize, derefIsFloat, varTypes);
          if (acc) {
            edits.push({ start: sp.start, end: sp.end, text: acc.expr, structName: svInfo.structName });
            break;
          }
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
        structs.add(e.structName);
      }
      if (next !== code) rewrites.set(idx, next);
    }
    return { rewrites, structs };
  };

  let { rewrites: lineRewrites, structs: usedStructs } = runDerefRewrites();
  if (lineRewrites.size === 0) return null;

  const unsafeStructVars = new Set();
  for (const [svName] of structVars) {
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
    if (structVars.size === 0) return null;
    ({ rewrites: lineRewrites, structs: usedStructs } = runDerefRewrites());
    if (lineRewrites.size === 0) return null;
  }

  for (const [, svInfo] of structVars) usedStructs.add(svInfo.structName);

  const outRecs = recs.map((r) => ({ ...r }));
  const setCode = (i, code) => { outRecs[i] = { ...outRecs[i], code }; };

  let sigChanged = false;
  const newParams = sig.params.map((p) => {
    const sv = structVars.get(p.name);
    if (!sv) return p;
    const desired = `${sv.isConst ? 'const ' : ''}${sv.def.kind} ${sv.def.name} *`;
    if (normType(p.type) !== normType(desired)) sigChanged = true;
    return { ...p, type: desired };
  });
  if (sigChanged) {
    const paramStr = newParams.map((p) => (p.type.endsWith('*') ? `${p.type}${p.name}` : `${p.type} ${p.name}`)).join(', ');
    setCode(sigIdx, outRecs[sigIdx].code.slice(0, sig.open + 1) + paramStr + outRecs[sigIdx].code.slice(sig.close));
  }

  for (const [svName, svInfo] of structVars) {
    if (svInfo.isParam || svInfo.declIdx < 0) continue;
    const ld = localDecls.get(svName);
    if (!ld) continue;
    const typeStr = `${svInfo.isConst ? 'const ' : ''}${svInfo.def.kind} ${svInfo.def.name} *`;
    if (ld.decl.init != null) {
      const rhsUnwrapped = unwrapU64Cast(ld.decl.init);
      let newInit = ld.decl.init;
      if (structVars.has(rhsUnwrapped)) {
        newInit = rhsUnwrapped;
      } else if (rhsUnwrapped === '0' || rhsUnwrapped === '0ULL' || rhsUnwrapped === 'NULL') {
        newInit = 'NULL';
      } else {
        newInit = `(${typeStr})(uintptr_t)(${ld.decl.init})`;
      }
      setCode(svInfo.declIdx, `${typeStr}${svName} = ${newInit};`);
    } else {
      setCode(svInfo.declIdx, `${typeStr}${svName};`);
    }
  }

  for (const [idx, code] of lineRewrites) {
    setCode(idx, code);
  }

  for (const [name, ld] of localDecls) {
    if (structVars.has(name) || !ld.decl.init) continue;
    if (!INT64_TYPE_RE.test(ld.decl.type)) continue;
    const rhsTrim = ld.decl.init.trim();
    if (structVars.has(rhsTrim)) {
      setCode(ld.idx, `${ld.decl.type} ${name} = (${ld.decl.type})(uintptr_t)${rhsTrim};`);
    }
  }

  if (options.reexecutable === true && usedStructs.size > 0) {
    const preludeRecs = buildDwarfStructPreludeRecs(dwarfMap, usedStructs);
    if (preludeRecs.length > 0) {
      outRecs.splice(sigIdx, 0, ...preludeRecs);
    }
  }

  return outRecs;
}

/* ── main pass ──────────────────────────────────────────────────────── */

export function rewritePointers(recs, options = {}) {
  if (!Array.isArray(recs) || recs.length === 0) return null;
  const wasmRes = rewritePointersWasm(recs, options);
  if (wasmRes !== undefined) return wasmRes;

  let dwarfChanged = false;
  if (options?.dwarfTypes) {
    const dwarfRes = rewriteDwarfStructs(recs, options);
    if (options.reexecutable === true) return dwarfRes;
    if (dwarfRes) {
      recs = dwarfRes;
      dwarfChanged = true;
    }
  } else if (options?.reexecutable === true) {
    return null;
  }

  const span = findFunctionSpan(recs);
  if (!span) return dwarfChanged ? recs : null;

  const { sigIdx, openIdx, closeIdx } = span;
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
      candidates.set(p.name, { name: p.name, isParam: true, paramIndex: idx, declIdx: -1, origType: p.type });
    } else if (p.type.endsWith('*')) {
      const base = p.type.slice(0, -1).trim();
      existingPtrs.set(p.name, { elem: elemType(base), isConst: /^const\s+/.test(base), isArray: false });
    }
  });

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
      existingPtrs.set(d.name, { elem: elemType(base), isConst: /^const\s+/.test(base), isArray: false });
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
    const addrOfRe = varRe('addrOf', name, (e) => new RegExp(String.raw`&\s*${e}\b`));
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
  const analyzeCandidate = (X) => {
    const st = info.get(X);
    const cand = candidates.get(X);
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

    // Check declaration initializer if any
    if (cand.declIdx >= 0 && cand.init !== null && cand.init !== undefined) {
      const src = isSimplePointerSourceRhs(cand.init, existingPtrs, candidates);
      if (!src) {
        disqualified.add(X);
        return;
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
          st.existingLinks.add(existingPtrs.get(src.base).elem);
          if (src.offsetTerms.length > 0) {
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
      }
    }

    for (const idx of bodyIndices) {
      const code = recs[idx].code;
      if (!code.includes(X)) continue;
      const positions = findIdentPositions(code, X);
      if (positions.length === 0) continue;

      // Handle own declaration record
      if (idx === cand.declIdx) {
        // Only the declared name itself is on LHS; if X appears in its own init, disqualify
        if (positions.length > 1) { disqualified.add(X); return; }
        continue;
      }

      // Handle another local's declaration record `TYPE Y = X + off;` or `T *Y = (T *)(X + off);`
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
        }
        disqualified.add(X);
        return;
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
        const src = isSimplePointerSourceRhs(asgM[1], existingPtrs, candidates);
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
              st.existingLinks.add(existingPtrs.get(src.base).elem);
              if (src.offsetTerms.length > 0) {
                st.hasNonZeroOffset = true;
                st.offsets.push({ offsetTerms: src.offsetTerms, derefElem: null, kind: 'copy' });
              }
            }
          } else if (src.kind === 'charret') {
            st.libcTypes.set('char', (st.libcTypes.get('char') ?? 0) + 1);
          } else if (src.kind === 'memload') {
            st.hasMemLoadAssign = true;
          }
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
            st.existingLinks.add(existingPtrs.get(other).elem);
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
            st.existingLinks.add(existingPtrs.get(other).elem);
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

  // Propagate disqualification across disqBackLinks (sink -> source and bidirectional comparisons)
  let changedDisq = true;
  while (changedDisq) {
    changedDisq = false;
    for (const [name, st] of info) {
      if (disqualified.has(name)) continue;
      for (const other of st.disqBackLinks) {
        if (disqualified.has(other)) {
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
    let totalUses = 0;

    for (const v of comp) {
      const st = info.get(v);
      totalUses += st.totalUses;
      if (st.hasDeref) hasDeref = true;
      if (st.hasStep) hasStep = true;
      if (st.hasNonZeroOffset) hasNonZeroOffset = true;
      if (st.hasByteSub) hasByteSub = true;
      for (const [t, c] of st.derefTypes) derefTypes.set(t, (derefTypes.get(t) ?? 0) + c);
      for (const [t, c] of st.castTypes) castTypes.set(t, (castTypes.get(t) ?? 0) + c);
      for (const [t, c] of st.libcTypes) libcTypes.set(t, (libcTypes.get(t) ?? 0) + c);
      for (const e of st.existingLinks) existingLinks.add(e);
      allOffsets.push(...st.offsets);
    }

    if (totalUses === 0) continue;
    if (derefTypes.size === 0 && castTypes.size === 0 && libcTypes.size === 0 && existingLinks.size === 0) continue;

    // Build ordered candidate element types to test
    const tryTypes = [];
    const addTry = (t) => { if (t && !tryTypes.includes(t)) tryTypes.push(t); };

    const sortedDerefs = [...derefTypes.entries()].sort((a, b) => b[1] - a[1]);
    if (existingLinks.size === 1) {
      const only = [...existingLinks][0];
      if (ELEM_SIZE.has(only) && (derefTypes.size === 0 || derefTypes.has(only))) addTry(only);
    }
    for (const [t] of sortedDerefs) addTry(t);
    if (existingLinks.size === 1) {
      const only = [...existingLinks][0];
      if (ELEM_SIZE.has(only)) addTry(only);
    }

    const sortedCasts = [...castTypes.entries()].filter(([t]) => t !== 'void').sort((a, b) => b[1] - a[1]);
    for (const [t] of sortedCasts) addTry(t);

    if (libcTypes.has('char')) addTry('char');
    if (!hasDeref && !hasStep && !hasNonZeroOffset
        && !derefTypes.has('_BYTE') && !derefTypes.has('char') && !libcTypes.has('char')
        && (libcTypes.has('void') || castTypes.has('void'))) {
      addTry('void');
    }
    const hasByteDerefOrCast = [...derefTypes.keys(), ...castTypes.keys()].some((t) => isByteElem(t));
    // Only consider 1-byte fallback when there is byte/char/libc-void evidence
    if (hasByteDerefOrCast || libcTypes.has('char') || libcTypes.has('void') || castTypes.has('void')) {
      addTry(libcTypes.has('char') ? 'char' : (derefTypes.has('_BYTE') ? '_BYTE' : 'char'));
    }

    // Pick the first candidate type that satisfies all alignment/divisibility & safety invariants
    let chosen = null;
    for (const P of tryTypes) {
      if (P === 'void') {
        if (hasDeref || hasStep || hasNonZeroOffset || hasByteSub) continue;
        chosen = { elem: 'void', size: 0n, isVoid: true };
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
            if (!divideOffsetsBySize(off.offsetTerms, S, varTypes)) { valid = false; break; }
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

      chosen = { elem: P, size: S, isVoid: false };
      break;
    }

    if (!chosen) continue;

    // Verify we actually gain value (promote a param or eliminate a cast)
    const hasParam = comp.some((v) => candidates.get(v).isParam);
    const savesCast = (chosen.isVoid && (castTypes.has('void') || libcTypes.has('void')))
      || (!chosen.isVoid && (
        derefTypes.has(chosen.elem)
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
    const compScore = (comp) => {
      let s = 0;
      let minParam = 9999;
      for (const v of comp) {
        const st = info.get(v);
        const c = candidates.get(v);
        if (st.hasStep) s += 100;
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
  for (const [name, p] of promoted) allPtrs.set(name, { elem: p.elem, isConst: false, isArray: false });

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
  if (INT64_TYPE_RE.test(sig.ret) && returns.length > 0) {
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
          code = `return (unsigned __int64)${retM[1]};`;
        }

        // 6b. Store of promoted pointer into 64-bit integer slot: `*slot = X;` -> `*slot = (unsigned __int64)X;`
        const memStoreW = /^(\*\(\s*(?:_QWORD|unsigned\s+__int64|__int64|uint64_t|uint64|uintptr_t)\s*\*\s*\)[^=]+|\*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\[[^\]]+\])\s*=(?!=)\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(code);
        if (memStoreW && promoted.has(memStoreW[2])) {
          code = `${memStoreW[1].trim()} = (unsigned __int64)${memStoreW[2]};`;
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
    const arrM = /^(unsigned\s+__int8|_BYTE)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\](\s*=\s*\{0\})?;$/.exec(declCode);
    if (!arrM) continue;
    const arrName = arrM[2];
    const byteLen = Number(arrM[3]);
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
            copyFixupLines.push({ bIdx, lhs, castType: lhsEx ? `${lhsEx.elem} *` : 'unsigned __int64' });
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
    const S = BigInt(elemSz);
    const elemCount = byteLen / elemSz;
    const initSuffix = arrM[4] || '';

    // Rewrite declaration and all deref/cast sites for arrName
    setRecCode(idx, `${uniformElem} ${arrName}[${elemCount}]${initSuffix};`);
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

  // Final cleanup: simplify redundant derefs/casts on existingPtrs and drop redundant libc casts
  for (const idx of bodyIndices) {
    if (declIdxSet.has(idx)) continue;
    let curCode = outRecs[idx].code;
    if (existingPtrs.size > 0 && curCode.includes('*')) {
      curCode = rewriteExistingPtrDerefsInLine(curCode, existingPtrs, varTypes);
    }
    curCode = dropRedundantLibcCasts(curCode, allPtrs);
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
  if (options?.fallbackStructPtrs !== false) {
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
            if (/^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(offStr)) {
              const off = Number(parseIntLiteral(offStr));
              if (off % alignReq !== 0) { allAligned = false; break; }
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
  {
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
      if (exP && sameElemType(exP.elem, P.elem) && terms.length === 1) {
        return base;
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
      if (exP && sameElemType(exP.elem, P.elem)) return t;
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
    if (CHAR_PTR_RET_FUNCS.has(allocM[1]) && (P.elem === 'char' || P.isVoid)) return uncast;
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
          const div = divideOffsetsBySize(matchedDec.offsetTerms, P.size, varTypes);
          if (div) {
            replacement = div.isZero ? `*${matchedX}` : `${matchedX}[${div.text}]`;
          }
        } else if (P.size === 1n) {
          // Byte pointer: `*(T *)(X + byte_off)` stays valid C unchanged
          replacement = null;
        } else {
          const div = divideOffsetsBySize(matchedDec.offsetTerms, derefSize, varTypes);
          if (div) {
            replacement = div.isZero
              ? `*(${sp.rawType} *)${matchedX}`
              : `*(${formatPtrAdd(`(${sp.rawType} *)${matchedX}`, div)})`;
          }
        }
      } else {
        // Pointer cast `(T *)...`
        if (matchedDec.offsetTerms.length === 0) {
          if (sameElemType(sp.elem, P.elem) && !sp.isConst) {
            replacement = matchedX;
          } else if (sp.elem === 'void' && P.isVoid) {
            replacement = matchedX;
          }
        } else if (!P.isVoid) {
          const div = divideOffsetsBySize(matchedDec.offsetTerms, P.size, varTypes);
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
        edits.push({ start: sp.start, end: sp.end, text: replacement });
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

function rewriteExistingPtrDerefsInLine(code, existingPtrs, varTypes = new Map()) {
  // Drop redundant `(T *)` on allocator calls assigned to an existing typed pointer: `v = (_QWORD *)malloc(24);` -> `v = malloc(24);`
  const allocAsgM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(\s*(?:_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\s+[^)]+)\s*\*\s*\)\s*((?:malloc|calloc|realloc|aligned_alloc)\s*\(.+\));$/.exec(code);
  if (allocAsgM && existingPtrs.has(allocAsgM[1])) {
    const fnEnd = allocAsgM[2].indexOf('(');
    if (matchParen(allocAsgM[2], fnEnd) === allocAsgM[2].length - 1) {
      return `${allocAsgM[1]} = ${allocAsgM[2]};`;
    }
  }
  const spans = findDerefAndCastSpans(code);
  if (spans.length === 0) return code;
  const edits = [];
  for (const sp of spans) {
    let matchedE = null;
    let matchedDec = null;
    let usedByteCast = false;
    for (const [E, ex] of existingPtrs) {
      if (ex.elem === 'void' || (ex.isArray && (ELEM_SIZE.get(ex.elem) ?? 0) < 4) || !sp.operand.includes(E)) continue;
      const matchElem = sp.kind === 'deref'
        ? sameDerefWidth(sp.elem, ex.elem)
        : sameElemType(sp.elem, ex.elem);
      if (!matchElem) continue;
      if (!sp.parenthesized && sp.operand === E) {
        matchedE = E;
        matchedDec = { offsetTerms: [] };
        break;
      }
      const dec = decomposeAddrExpr(sp.operand, E);
      if (dec) {
        matchedE = E;
        matchedDec = dec;
        const rawInner = stripOuterParens(sp.operand);
        const terms = splitAdditiveTerms(rawInner);
        if (terms && terms.some((t) => U64_CAST_PREFIX_RE.test(t.expr.trim()) && unwrapU64Cast(t.expr) === E)) {
          usedByteCast = true;
        }
        break;
      }
    }
    if (!matchedE) continue;
    const ex = existingPtrs.get(matchedE);
    let replacement = null;
    if (sp.kind === 'deref') {
      if (ex.isConst) {
        const afterSpan = code.slice(sp.end).trimStart();
        if (/^(?:[+\-*/%&|^]|<<|>>)?=(?!=)/.test(afterSpan)) continue;
      }
      if (matchedDec.offsetTerms.length === 0) {
        replacement = `*${matchedE}`;
      } else if (usedByteCast) {
        const sz = ELEM_SIZE.get(ex.elem);
        if (sz) {
          const div = divideOffsetsBySize(matchedDec.offsetTerms, BigInt(sz), varTypes);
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
      edits.push({ start: sp.start, end: sp.end, text: replacement });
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

function dropRedundantLibcCasts(code, allPtrs) {
  const calls = findLibcCalls(code);
  if (calls.length === 0) return code;
  const edits = [];
  for (const call of calls) {
    for (const arg of call.args) {
      const argKind = call.spec[arg.index];
      if (!argKind) continue;
      const m = /^\(\s*(const\s+)?(void|char)\s*\*\s*\)\s*(.+)$/.exec(arg.text);
      if (!m) continue;
      const castIsConst = Boolean(m[1]);
      const castBase = m[2];
      const inner = stripOuterParens(m[3]);

      // Check if `inner` is a known pointer, pointer + offset, or `&global`
      let ptrInfo = null;
      if (/^&[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
        ptrInfo = { elem: 'unknown', isConst: false };
      } else {
        const terms = splitAdditiveTerms(inner);
        if (terms) {
          for (const t of terms) {
            if (t.sign !== '+') continue;
            const base = stripOuterParens(t.expr);
            if (allPtrs.has(base)) {
              ptrInfo = allPtrs.get(base);
              break;
            }
          }
        }
      }
      if (!ptrInfo) continue;

      if (castBase === 'void') {
        // Any non-const object pointer converts to `void *`, and any object pointer converts to `const void *`
        if (argKind === 'cvoid' || (argKind === 'void' && !ptrInfo.isConst && !castIsConst)) {
          edits.push({ start: arg.start, end: arg.end, text: inner });
        }
      } else if (castBase === 'char' && argKind === 'char' && ptrInfo.elem === 'char') {
        edits.push({ start: arg.start, end: arg.end, text: inner });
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
