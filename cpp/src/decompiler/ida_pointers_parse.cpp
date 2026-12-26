#include "decompiler/ida_pointers_common.hpp"

namespace hex_pointers {

// ── Static lookup tables ────────────────────────────────────────────────

struct StrU32 {
  const char* k;
  uint32_t    v;
};

static const StrU32 kElemSize[] = {
  {"_BYTE", 1}, {"char", 1}, {"signed char", 1}, {"unsigned char", 1},
  {"__int8", 1}, {"unsigned __int8", 1}, {"int8_t", 1}, {"uint8_t", 1}, {"uint8", 1},
  {"_WORD", 2}, {"short", 2}, {"unsigned short", 2},
  {"__int16", 2}, {"unsigned __int16", 2}, {"int16_t", 2}, {"uint16_t", 2}, {"uint16", 2},
  {"_DWORD", 4}, {"int", 4}, {"unsigned int", 4},
  {"__int32", 4}, {"unsigned __int32", 4}, {"int32_t", 4}, {"uint32_t", 4}, {"uint32", 4},
  {"float", 4},
  {"_QWORD", 8}, {"__int64", 8}, {"unsigned __int64", 8},
  {"int64_t", 8}, {"uint64_t", 8}, {"uint64", 8},
  {"long", 8}, {"unsigned long", 8}, {"long long", 8}, {"unsigned long long", 8},
  {"double", 8}, {"size_t", 8}, {"uintptr_t", 8},
  {"_OWORD", 16}, {"__int128", 16}, {"unsigned __int128", 16}, {"uint128", 16}, {"int128", 16}, {"uint128_t", 16}, {"int128_t", 16},
  // #10197 (Phase 13 parity): *(_OWORD *)p also spans one __int128_t.
  {"__uint128_t", 16}, {"__int128_t", 16},
};

uint32_t elem_size_of(Str elem) {
  for (uint32_t i = 0; i < sizeof(kElemSize) / sizeof(kElemSize[0]); ++i) {
    if (elem.eq_c(kElemSize[i].k)) return kElemSize[i].v;
  }
  return 0u;
}

uint32_t deref_int_width_of(Str elem) {
  if (elem.eq_c("float") || elem.eq_c("double")) return 0u;
  return elem_size_of(elem);
}

struct StrCanon {
  const char* k;
  CanonElem   v;
};

static constexpr CanonElem kCanonS8  = static_cast<CanonElem>(9u);
static constexpr CanonElem kCanonF32 = static_cast<CanonElem>(10u);
static constexpr CanonElem kCanonF64 = static_cast<CanonElem>(11u);

static const StrCanon kCanonElem[] = {
  {"_BYTE", CANON_U8}, {"unsigned __int8", CANON_U8}, {"uint8_t", CANON_U8}, {"uint8", CANON_U8}, {"unsigned char", CANON_U8},
  {"_WORD", CANON_U16}, {"unsigned __int16", CANON_U16}, {"uint16_t", CANON_U16}, {"uint16", CANON_U16}, {"unsigned short", CANON_U16},
  {"_DWORD", CANON_U32}, {"unsigned __int32", CANON_U32}, {"uint32_t", CANON_U32}, {"uint32", CANON_U32}, {"unsigned int", CANON_U32},
  {"_QWORD", CANON_U64}, {"unsigned __int64", CANON_U64}, {"uint64_t", CANON_U64}, {"uint64", CANON_U64}, {"uintptr_t", CANON_U64}, {"size_t", CANON_U64},
  {"_OWORD", CANON_U128}, {"unsigned __int128", CANON_U128}, {"uint128", CANON_U128}, {"uint128_t", CANON_U128}, {"__uint128_t", CANON_U128},
  {"__int8", kCanonS8}, {"int8_t", kCanonS8}, {"char", kCanonS8}, {"signed char", kCanonS8},
  {"__int32", CANON_S32}, {"int32_t", CANON_S32}, {"int32", CANON_S32}, {"int", CANON_S32},
  {"__int64", CANON_S64}, {"int64_t", CANON_S64}, {"long", CANON_S64}, {"long long", CANON_S64},
  {"__int16", CANON_S16}, {"int16_t", CANON_S16}, {"short", CANON_S16},
  {"float", kCanonF32}, {"double", kCanonF64},
};

CanonElem canon_elem_of(Str elem) {
  for (uint32_t i = 0; i < sizeof(kCanonElem) / sizeof(kCanonElem[0]); ++i) {
    if (elem.eq_c(kCanonElem[i].k)) return kCanonElem[i].v;
  }
  return CANON_NONE;
}

static const char* const kKeywords[] = {
  "if", "else", "for", "while", "do", "switch", "case", "default", "return",
  "break", "continue", "goto", "sizeof", "typedef", "struct", "union", "enum",
};

bool is_keyword(Str s) {
  for (uint32_t i = 0; i < sizeof(kKeywords) / sizeof(kKeywords[0]); ++i) {
    if (s.eq_c(kKeywords[i])) return true;
  }
  return false;
}

static const char* const kAllocFuncs[] = {
  "malloc", "calloc", "realloc", "aligned_alloc", "mmap", "mmap64",
  "shmat", "_Znwm", "_Znam", "Znwm", "Znam",
  "objc_alloc", "objc_alloc_init", "swift_allocObject",
};

bool is_alloc_func(Str s) {
  for (uint32_t i = 0; i < sizeof(kAllocFuncs) / sizeof(kAllocFuncs[0]); ++i) {
    if (s.eq_c(kAllocFuncs[i])) return true;
  }
  return false;
}

static const char* const kCharPtrRetFuncs[] = {
  "strchr", "strrchr", "strstr", "strpbrk", "memchr", "memrchr",
  "strdup", "strndup", "stpcpy", "stpncpy", "fgets", "getenv", "getcwd",
};

bool is_char_ptr_ret_func(Str s) {
  for (uint32_t i = 0; i < sizeof(kCharPtrRetFuncs) / sizeof(kCharPtrRetFuncs[0]); ++i) {
    if (s.eq_c(kCharPtrRetFuncs[i])) return true;
  }
  return false;
}

static const StrU32 kPrintfFmtArg[] = {
  {"printf", 0}, {"__printf_chk", 1}, {"fprintf", 1}, {"__fprintf_chk", 2},
  {"sprintf", 1}, {"__sprintf_chk", 3}, {"snprintf", 2}, {"__snprintf_chk", 4},
  {"sscanf", 1}, {"scanf", 0}, {"fscanf", 1},
};

int32_t printf_fmt_arg_idx(Str fn) {
  for (uint32_t i = 0; i < sizeof(kPrintfFmtArg) / sizeof(kPrintfFmtArg[0]); ++i) {
    if (fn.eq_c(kPrintfFmtArg[i].k)) return static_cast<int32_t>(kPrintfFmtArg[i].v);
  }
  return -1;
}

#define LA(idx, kind) static_cast<uint16_t>(static_cast<uint16_t>(kind) << ((idx) * 2))
#define LC(idx) LA(idx, LIBC_CHAR)
#define LV(idx) LA(idx, LIBC_VOID)
#define LCV(idx) LA(idx, LIBC_CVOID)

struct LibcEntry {
  const char* fn;
  uint16_t    mask;
};

static const LibcEntry kLibcPtrArgs[] = {
  {"strlen", LC(0)},
  {"strcmp", LC(0) | LC(1)},
  {"strncmp", LC(0) | LC(1)},
  {"strcasecmp", LC(0) | LC(1)},
  {"strncasecmp", LC(0) | LC(1)},
  {"strcpy", LC(0) | LC(1)},
  {"strncpy", LC(0) | LC(1)},
  {"strcat", LC(0) | LC(1)},
  {"strncat", LC(0) | LC(1)},
  {"strchr", LC(0)},
  {"strrchr", LC(0)},
  {"strstr", LC(0) | LC(1)},
  {"strdup", LC(0)},
  {"strndup", LC(0)},
  {"strspn", LC(0) | LC(1)},
  {"strcspn", LC(0) | LC(1)},
  {"strpbrk", LC(0) | LC(1)},
  {"strtok", LC(0) | LC(1)},
  {"puts", LC(0)},
  {"atoi", LC(0)},
  {"atol", LC(0)},
  {"atoll", LC(0)},
  {"atof", LC(0)},
  {"strtol", LC(0) | LV(1)},
  {"strtoul", LC(0) | LV(1)},
  {"strtoll", LC(0) | LV(1)},
  {"strtoull", LC(0) | LV(1)},
  {"strtod", LC(0) | LV(1)},
  {"free", LV(0)},
  {"memcpy", LV(0) | LCV(1)},
  {"memmove", LV(0) | LCV(1)},
  {"memset", LV(0)},
  {"memcmp", LCV(0) | LCV(1)},
  {"memchr", LCV(0)},
  {"realloc", LV(0)},
  {"qsort", LV(0) | LV(3)},
  {"bsearch", LCV(0) | LCV(1) | LV(4)},
  {"fread", LV(0) | LV(3)},
  {"fwrite", LCV(0) | LV(3)},
  {"fopen", LC(0) | LC(1)},
  {"fclose", LV(0)},
  {"fgets", LC(0) | LV(2)},
  {"fputs", LC(0) | LV(1)},
  {"fprintf", LV(0) | LC(1)},
  {"sprintf", LC(0) | LC(1)},
  {"snprintf", LC(0) | LC(2)},
  {"sscanf", LC(0) | LC(1)},
  {"printf", LC(0)},
  {"__printf_chk", LC(1)},
  {"perror", LC(0)},
  {"stat", LC(0) | LV(1)},
  {"lstat", LC(0) | LV(1)},
  {"fstat", LV(1)},
  {"open", LC(0)},
  {"read", LV(1)},
  {"write", LCV(1)},
  {"send", LCV(1)},
  {"recv", LV(1)},
  {"pthread_mutex_lock", LV(0)},
  {"pthread_mutex_unlock", LV(0)},
  {"pthread_mutex_init", LV(0) | LV(1)},
  {"pthread_mutex_destroy", LV(0)},
  {"pthread_create", LV(0) | LV(1) | LV(2) | LV(3)},
  {"pthread_join", LV(1)},
  {"pthread_cond_wait", LV(0) | LV(1)},
  {"pthread_cond_signal", LV(0)},
  {"pthread_cond_broadcast", LV(0)},
  {"sem_wait", LV(0)},
  {"sem_post", LV(0)},
  {"dlopen", LC(0)},
  {"dlsym", LV(0) | LC(1)},
  {"munmap", LV(0)},
  {"mprotect", LV(0)},
  {"realpath", LC(0) | LC(1)},
  {"access", LC(0)},
  {"unlink", LC(0)},
  {"remove", LC(0)},
  {"rename", LC(0) | LC(1)},
  {"mkdir", LC(0)},
  {"rmdir", LC(0)},
  {"chdir", LC(0)},
  {"opendir", LC(0)},
  {"readdir", LV(0)},
  {"closedir", LV(0)},
  {"getenv", LC(0)},
  {"system", LC(0)},
  {"popen", LC(0) | LC(1)},
  {"bzero", LV(0)},
  {"explicit_bzero", LV(0)},
  {"bcopy", LCV(0) | LV(1)},
  {"memrchr", LCV(0)},
  {"strnlen", LC(0)},
  {"strtok_r", LC(0) | LC(1) | LV(2)},
  {"stpcpy", LC(0) | LC(1)},
  {"stpncpy", LC(0) | LC(1)},
  {"execl", LC(0) | LC(1)},
  {"execlp", LC(0) | LC(1)},
  {"execle", LC(0) | LC(1)},
  {"execv", LC(0) | LV(1)},
  {"execvp", LC(0) | LV(1)},
  {"execve", LC(0) | LV(1) | LV(2)},
  {"scanf", LC(0)},
  {"fscanf", LV(0) | LC(1)},
  {"vprintf", LC(0)},
  {"vfprintf", LV(0) | LC(1)},
  {"vsprintf", LC(0) | LC(1)},
  {"vsnprintf", LC(0) | LC(2)},
  {"pthread_attr_init", LV(0)},
  {"pthread_attr_destroy", LV(0)},
  {"sem_init", LV(0)},
  {"sem_destroy", LV(0)},
  {"pipe", LV(0)},
  {"socketpair", LV(3)},
  {"waitpid", LV(1)},
  {"wait", LV(0)},
  {"gettimeofday", LV(0) | LV(1)},
  {"clock_gettime", LV(1)},
  {"sigaction", LCV(1) | LV(2)},
  {"sigemptyset", LV(0)},
  {"sigaddset", LV(0)},
  {"_ZdlPv", LV(0)},
  {"_ZdlPvm", LV(0)},
  {"_ZdaPv", LV(0)},
  {"_ZdaPvm", LV(0)},
  {"ZdlPv", LV(0)},
  {"ZdlPvm", LV(0)},
  {"ZdaPv", LV(0)},
  {"ZdaPvm", LV(0)},
  {"delete", LV(0)},
  {"rewind", LV(0)},
  {"fflush", LV(0)},
  {"fseek", LV(0)},
  {"ftell", LV(0)},
  {"feof", LV(0)},
  {"ferror", LV(0)},
  {"clearerr", LV(0)},
  {"fileno", LV(0)},
  {"__fprintf_chk", LV(0) | LC(2)},
  {"__sprintf_chk", LC(0) | LC(3)},
  {"__snprintf_chk", LC(0) | LC(4)},
  {"__strcpy_chk", LC(0) | LC(1)},
  {"__strncpy_chk", LC(0) | LC(1)},
  {"__strcat_chk", LC(0) | LC(1)},
  {"__memcpy_chk", LV(0) | LCV(1)},
  {"__memmove_chk", LV(0) | LCV(1)},
  {"__memset_chk", LV(0)},
  {"pthread_mutexattr_init", LV(0)},
  {"pthread_mutexattr_destroy", LV(0)},
  {"pthread_cond_init", LV(0) | LV(1)},
  {"pthread_cond_destroy", LV(0)},
  {"sem_trywait", LV(0)},
  {"sem_getvalue", LV(0) | LV(1)},
  {"__xstat", LC(1) | LV(2)},
  {"__lxstat", LC(1) | LV(2)},
  {"__fxstat", LV(2)},
  {"stat64", LC(0) | LV(1)},
  {"lstat64", LC(0) | LV(1)},
  {"send", LCV(1)},
  {"recv", LV(1)},
  {"sendto", LCV(1) | LCV(4)},
  {"recvfrom", LV(1) | LV(4) | LV(5)},
  {"connect", LCV(1)},
  {"bind", LCV(1)},
  {"accept", LV(1) | LV(2)},
  {"getsockname", LV(1) | LV(2)},
  {"getpeername", LV(1) | LV(2)},
  {"poll", LV(0)},
  {"nanosleep", LCV(0) | LV(1)},
  {"localtime_r", LCV(0) | LV(1)},
  {"gmtime_r", LCV(0) | LV(1)},
  {"strftime", LC(0) | LC(2) | LCV(3)},
  {"regcomp", LV(0) | LC(1)},
  {"regexec", LCV(0) | LC(1) | LV(3)},
  {"regfree", LV(0)},
  {"getcwd", LC(0)},
  {"readlink", LC(0) | LC(1)},
  {"symlink", LC(0) | LC(1)},
  {"link", LC(0) | LC(1)},
  {"chmod", LC(0)},
  {"chown", LC(0)},
  {"dlclose", LV(0)},
  {"setjmp", LV(0)},
  {"_setjmp", LV(0)},
  {"sigsetjmp", LV(0)},
  {"longjmp", LV(0)},
  {"_longjmp", LV(0)},
  {"siglongjmp", LV(0)},
  {"mkstemp", LC(0)},
  {"mkdtemp", LC(0)},
  {"getline", LV(0) | LV(1) | LV(2)},
  {"getdelim", LV(0) | LV(1) | LV(3)},
  {"sigprocmask", LCV(1) | LV(2)},
  {"sigdelset", LV(0)},
  {"sigismember", LCV(0)},
  {"sigfillset", LV(0)},
  {"pthread_mutex_trylock", LV(0)},
  {"pthread_mutex_timedlock", LV(0) | LCV(1)},
  {"pthread_cond_timedwait", LV(0) | LV(1) | LCV(2)},
  {"pthread_condattr_init", LV(0)},
  {"pthread_condattr_destroy", LV(0)},
  {"pthread_rwlock_init", LV(0) | LCV(1)},
  {"pthread_rwlock_destroy", LV(0)},
  {"pthread_rwlock_rdlock", LV(0)},
  {"pthread_rwlock_wrlock", LV(0)},
  {"pthread_rwlock_unlock", LV(0)},
  {"pthread_key_create", LV(0)},
  {"pthread_setspecific", LCV(1)},
  {"pthread_once", LV(0) | LV(1)},
  {"sem_timedwait", LV(0) | LCV(1)},
  {"shmat", LCV(1)},
  {"shmdt", LCV(0)},
  {"shmctl", LV(2)},
  {"getsockopt", LV(3) | LV(4)},
  {"setsockopt", LCV(3)},
  {"select", LV(1) | LV(2) | LV(3) | LV(4)},
  {"epoll_ctl", LV(3)},
  {"epoll_wait", LV(1)},
  {"fstat64", LV(1)},
  {"openat", LC(1)},
  {"pread", LV(1)},
  {"pwrite", LCV(1)},
  {"readv", LCV(1)},
  {"writev", LCV(1)},
  {"strtof", LC(0) | LV(1)},
  {"strtold", LC(0) | LV(1)},
  {"atexit", LV(0)},
  {"signal", LV(1)},
  {"regerror", LCV(1) | LC(2)},
  {"statvfs", LC(0) | LV(1)},
  {"fstatvfs", LV(1)},
  {"mkfifo", LC(0)},
  {"truncate", LC(0)},
  {"inet_pton", LC(1) | LV(2)},
  {"inet_ntop", LCV(1) | LC(2)},
  {"inet_aton", LC(0) | LV(1)},
  {"getaddrinfo", LC(0) | LC(1) | LCV(2) | LV(3)},
  {"freeaddrinfo", LV(0)},
  {"asprintf", LV(0) | LC(1)},
  {"vasprintf", LV(0) | LC(1)},
  {"strlcpy", LC(0) | LC(1)},
  {"strlcat", LC(0) | LC(1)},
  {"strchrnul", LC(0)},
  {"strcasestr", LC(0) | LC(1)},
  {"strsep", LV(0) | LC(1)},
  {"fgetpos", LV(0) | LV(1)},
  {"fsetpos", LV(0) | LCV(1)},
  {"setvbuf", LV(0) | LC(1)},
  {"fgetc", LV(0)},
  {"fputc", LV(1)},
};

#undef LA
#undef LC
#undef LV
#undef LCV

uint16_t lookup_libc_ptr_mask(Str fn) {
  for (uint32_t i = 0; i < sizeof(kLibcPtrArgs) / sizeof(kLibcPtrArgs[0]); ++i) {
    if (fn.eq_c(kLibcPtrArgs[i].fn)) return kLibcPtrArgs[i].mask;
  }
  return 0u;
}

// ── Type classifiers ────────────────────────────────────────────────────

static bool match_kw_ws(Str s, uint32_t& pos, const char* kw) {
  uint32_t klen = 0;
  while (kw[klen]) ++klen;
  if (pos + klen > s.n || !bytes_eq(s.p + pos, kw, klen)) return false;
  uint32_t p = pos + klen;
  if (p >= s.n || !is_ws(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  pos = p;
  return true;
}

static bool match_word_exact(Str s, uint32_t pos, const char* w, uint32_t& out_end) {
  uint32_t wlen = 0;
  while (w[wlen]) ++wlen;
  if (pos + wlen > s.n || !bytes_eq(s.p + pos, w, wlen)) return false;
  if (pos + wlen < s.n && is_word(s.p[pos + wlen])) return false;
  out_end = pos + wlen;
  return true;
}

bool is_int64_type(Str t) {
  uint32_t p = 0, e = 0;
  if (match_kw_ws(t, p, "unsigned")) {
    return match_word_exact(t, p, "__int64", e) && e == t.n;
  }
  return t.eq_c("__int64") || t.eq_c("uint64_t") || t.eq_c("uint64") ||
         t.eq_c("int64_t") || t.eq_c("uintptr_t");
}

bool is_signed32_type(Str t) {
  return t.eq_c("int") || t.eq_c("int32_t") || t.eq_c("int32") || t.eq_c("__int32");
}

bool is_unsigned32_type(Str t) {
  uint32_t p = 0, e = 0;
  if (match_kw_ws(t, p, "unsigned")) {
    return (match_word_exact(t, p, "int", e) || match_word_exact(t, p, "__int32", e)) && e == t.n;
  }
  return t.eq_c("uint32_t") || t.eq_c("uint32");
}

bool is_int_ret_type(Str t) {
  uint32_t p = 0, e = 0;
  if (!match_kw_ws(t, p, "unsigned")) match_kw_ws(t, p, "signed");
  Str rem = t.slice(p, t.n);
  if (rem.eq_c("__int8") || rem.eq_c("__int16") || rem.eq_c("__int32") || rem.eq_c("__int64") ||
      rem.eq_c("int") || rem.eq_c("char") || rem.eq_c("short") || rem.eq_c("long") ||
      rem.eq_c("uint8") || rem.eq_c("uint16") || rem.eq_c("uint32") || rem.eq_c("uint64") ||
      rem.eq_c("uint8_t") || rem.eq_c("uint16_t") || rem.eq_c("uint32_t") || rem.eq_c("uint64_t") ||
      rem.eq_c("int8_t") || rem.eq_c("int16_t") || rem.eq_c("int32_t") || rem.eq_c("int64_t") ||
      rem.eq_c("size_t") || rem.eq_c("uintptr_t") ||
      rem.eq_c("_BYTE") || rem.eq_c("_WORD") || rem.eq_c("_DWORD") || rem.eq_c("_QWORD")) {
    return true;
  }
  uint32_t lp = 0;
  if (match_kw_ws(rem, lp, "long") && match_word_exact(rem, lp, "long", e) && e == rem.n) return true;
  return false;
}

bool is_byte_elem(Str t) {
  uint32_t p = 0;
  match_kw_ws(t, p, "const");
  Str rem = t.slice(p, t.n).trim();
  char buf[32];
  uint32_t len = 0;
  bool in_ws = false;
  for (uint32_t i = 0; i < rem.n; ++i) {
    char c = rem.p[i];
    if (is_ws(c)) {
      if (!in_ws) {
        if (len >= sizeof(buf)) return false;
        buf[len++] = ' ';
        in_ws = true;
      }
    } else {
      if (len >= sizeof(buf)) return false;
      buf[len++] = c;
      in_ws = false;
    }
  }
  return deref_int_width_of({buf, len}) == 1u;
}

// ── String & syntax helpers ─────────────────────────────────────────────

Str norm_type(VolatileArena& a, Str t) {
  // String(t).replace(/\s+/g, ' ').replace(/\s*\*\s*/g, ' *').trim()
  StrBuf sb;
  bool in_ws = false;
  for (uint32_t i = 0; i < t.n; ++i) {
    char c = t.p[i];
    if (is_ws(c)) {
      if (!in_ws) {
        sb.push_ch(a, ' ');
        in_ws = true;
      }
    } else {
      sb.push_ch(a, c);
      in_ws = false;
    }
  }
  Str collapsed = sb.view();
  StrBuf out;
  for (uint32_t i = 0; i < collapsed.n; ) {
    if (collapsed.p[i] == '*' || (collapsed.p[i] == ' ' && i + 1 < collapsed.n && collapsed.p[i + 1] == '*')) {
      if (collapsed.p[i] == ' ') ++i;
      // Now at '*'
      out.push_c(a, " *");
      ++i;
      if (i < collapsed.n && collapsed.p[i] == ' ') ++i;
    } else {
      out.push_ch(a, collapsed.p[i]);
      ++i;
    }
  }
  return out.view().trim();
}

Str elem_type(VolatileArena& a, Str t) {
  // String(t).replace(/^const\s+/, '').replace(/\s+/g, ' ').trim()
  uint32_t p = 0;
  match_kw_ws(t, p, "const");
  Str rest = t.slice(p, t.n);
  StrBuf sb;
  bool in_ws = false;
  for (uint32_t i = 0; i < rest.n; ++i) {
    char c = rest.p[i];
    if (is_ws(c)) {
      if (!in_ws) {
        sb.push_ch(a, ' ');
        in_ws = true;
      }
    } else {
      sb.push_ch(a, c);
      in_ws = false;
    }
  }
  return sb.view().trim();
}

bool same_elem_type(VolatileArena& a, Str a_ty, Str b_ty) {
  Str ea = elem_type(a, a_ty);
  Str eb = elem_type(a, b_ty);
  if (ea.eq(eb)) return true;
  // B7-001 (test_ida_output_native, ptrs): char can be unsigned on
  // AArch64. Keep *(signed char*)p < 0 for char* p (0xff must be -1).
  if (ea.eq_c("char") || eb.eq_c("char")) return false;
  CanonElem ca = canon_elem_of(ea);
  return ca != CANON_NONE && ca == canon_elem_of(eb);
}

bool find_sig_param_parens(Str code, uint32_t& out_open, uint32_t& out_close) {
  int32_t close = -1;
  for (int32_t i = static_cast<int32_t>(code.n) - 1; i >= 0; --i) {
    if (code.p[i] == ')') { close = i; break; }
  }
  if (close < 0) return false;
  int32_t depth = 0;
  int32_t open = -1;
  for (int32_t i = close; i >= 0; --i) {
    if (code.p[i] == ')') depth++;
    else if (code.p[i] == '(' && --depth == 0) { open = i; break; }
  }
  if (open < 0) return false;
  out_open = static_cast<uint32_t>(open);
  out_close = static_cast<uint32_t>(close);
  return true;
}

bool is_std_member_name(Str fn_name) {
  if (!fn_name.starts_with_c("std::")) return false;
  int32_t angle = 0;
  int32_t paren = 0;
  for (uint32_t i = 5; i + 1 < fn_name.n; ++i) {
    char ch = fn_name.p[i];
    if (ch == '<') angle++;
    else if (ch == '>' && angle > 0) angle--;
    else if (ch == '(') paren++;
    else if (ch == ')' && paren > 0) paren--;
    else if (angle == 0 && paren == 0 && ch == ':' && fn_name.p[i + 1] == ':') return true;
  }
  return false;
}

int32_t match_paren(Str s, uint32_t open) {
  int32_t depth = 0;
  char quote = 0;
  for (uint32_t i = open; i < s.n; ++i) {
    char c = s.p[i];
    if (quote) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '(') depth++;
    else if (c == ')' && --depth == 0) return static_cast<int32_t>(i);
  }
  return -1;
}

bool split_top(VolatileArena& a, Str s, char sep, AVec<Str>& out) {
  int32_t depth = 0;
  uint32_t start = 0;
  char quote = 0;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    if (quote) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '(' || c == '[' || c == '{') depth++;
    else if (c == ')' || c == ']' || c == '}') depth--;
    else if (depth == 0 && c == sep) {
      if (!out.push(a, s.slice(start, i))) return false;
      start = i + 1;
    }
  }
  return out.push(a, s.slice(start, s.n));
}

Str strip_outer_parens(Str s) {
  Str t = s.trim();
  while (t.n >= 2 && t.p[0] == '(' && match_paren(t, 0) == static_cast<int32_t>(t.n - 1)) {
    t = t.slice(1, t.n - 1).trim();
  }
  return t;
}

bool parse_int_literal(Str s, uint64_t& out_val) {
  Str t = s.trim();
  if (t.n == 0) return false;
  uint32_t i = 0;
  uint64_t base = 10;
  if (t.n >= 3 && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    base = 16;
    i = 2;
    if (!is_hex(t.p[i])) return false;
  } else {
    if (!is_digit(t.p[0])) return false;
  }
  uint64_t v = 0;
  while (i < t.n) {
    char c = t.p[i];
    uint64_t d = 0;
    if (is_digit(c)) d = static_cast<uint64_t>(c - '0');
    else if (base == 16 && c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + (c - 'a'));
    else if (base == 16 && c >= 'A' && c <= 'F') d = static_cast<uint64_t>(10 + (c - 'A'));
    else break;
    if (v > (0xFFFFFFFFFFFFFFFFULL - d) / base) return false;
    v = v * base + d;
    ++i;
  }
  while (i < t.n && (t.p[i] == 'u' || t.p[i] == 'U' || t.p[i] == 'l' || t.p[i] == 'L')) ++i;
  if (i != t.n) return false;
  out_val = v;
  return true;
}

bool find_ident_positions(VolatileArena& a, Str code, Str name, AVec<uint32_t>& out) {
  if (name.n == 0 || name.n > code.n) return true;
  char quote = 0;
  for (uint32_t i = 0; i < code.n; ++i) {
    char c = code.p[i];
    if (quote) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (i + name.n <= code.n && code.p[i] == name.p[0] &&
        bytes_eq(code.p + i, name.p, name.n) &&
        (i == 0 || !is_ident_char(code.p[i - 1])) &&
        (i + name.n == code.n || !is_ident_char(code.p[i + name.n]))) {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && code.p[p] == ' ') --p;
      if (p >= 0 && (code.p[p] == '.' || (code.p[p] == '>' && p > 0 && code.p[p - 1] == '-'))) continue;
      if (!out.push(a, i)) return false;
      i += name.n - 1;
    }
  }
  return true;
}

bool contains_ident(Str code, Str name) {
  if (name.n == 0 || name.n > code.n) return false;
  char quote = 0;
  for (uint32_t i = 0; i < code.n; ++i) {
    char c = code.p[i];
    if (quote) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (i + name.n <= code.n && code.p[i] == name.p[0] &&
        bytes_eq(code.p + i, name.p, name.n) &&
        (i == 0 || !is_ident_char(code.p[i - 1])) &&
        (i + name.n == code.n || !is_ident_char(code.p[i + name.n]))) {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && code.p[p] == ' ') --p;
      if (p >= 0 && (code.p[p] == '.' || (code.p[p] == '>' && p > 0 && code.p[p - 1] == '-'))) continue;
      return true;
    }
  }
  return false;
}

static bool is_ident_exact(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1; i < s.n; ++i) {
    if (!is_ident_char(s.p[i])) return false;
  }
  return true;
}

bool is_simple_atom(Str s) {
  Str t = s.trim();
  if (t.n == 0) return false;
  if (is_ident_exact(t)) return true;
  uint64_t dummy = 0;
  return parse_int_literal(t, dummy);
}

static bool is_unary_expr_impl(Str s, int depth) {
  if (depth > 32) return false;
  Str t = s.trim();
  if (t.n == 0) return false;
  if (is_simple_atom(t)) return true;
  if (t.p[0] == '(') {
    int32_t close = match_paren(t, 0);
    if (close < 0) return false;
    if (static_cast<uint32_t>(close) == t.n - 1) return true;
    Str inner = t.slice(1, static_cast<uint32_t>(close)).trim();
    if (inner.n > 0 && is_ident_start(inner.p[0])) {
      bool ok = true;
      for (uint32_t i = 1; i < inner.n; ++i) {
        char c = inner.p[i];
        if (!is_word(c) && !is_ws(c) && c != '*') { ok = false; break; }
      }
      if (ok) return is_unary_expr_impl(t.slice(static_cast<uint32_t>(close) + 1, t.n), depth + 1);
    }
    return false;
  }
  if (t.n >= 2 && ((t.p[0] == '+' && t.p[1] == '+') || (t.p[0] == '-' && t.p[1] == '-'))) {
    return is_unary_expr_impl(t.slice(2, t.n), depth + 1);
  }
  if (t.p[0] == '*' || t.p[0] == '&' || t.p[0] == '!' || t.p[0] == '~' || t.p[0] == '-' || t.p[0] == '+') {
    return is_unary_expr_impl(t.slice(1, t.n), depth + 1);
  }
  if (is_ident_start(t.p[0])) {
    uint32_t i = 1;
    while (i < t.n && is_ident_char(t.p[i])) ++i;
    while (i < t.n) {
      if (t.p[i] == '(' || t.p[i] == '[') {
        char open_ch = t.p[i];
        char close_ch = open_ch == '(' ? ')' : ']';
        int32_t d = 0;
        char q = 0;
        uint32_t j = i;
        for (; j < t.n; ++j) {
          char c = t.p[j];
          if (q) { if (c == '\\') { ++j; continue; } if (c == q) q = 0; continue; }
          if (c == '"' || c == '\'') { q = c; continue; }
          if (c == open_ch) d++;
          else if (c == close_ch && --d == 0) break;
        }
        if (j >= t.n) return false;
        i = j + 1;
      } else if (t.p[i] == '.' || (t.p[i] == '-' && i + 1 < t.n && t.p[i + 1] == '>')) {
        i += (t.p[i] == '.') ? 1u : 2u;
        if (i >= t.n || !is_ident_start(t.p[i])) return false;
        while (i < t.n && is_ident_char(t.p[i])) ++i;
      } else {
        return false;
      }
    }
    return true;
  }
  return false;
}

bool is_unary_expr(Str s) {
  return is_unary_expr_impl(s, 0);
}

// ── Signature & declaration parsing ─────────────────────────────────────

static bool is_sig_head_char(char c) {
  return is_word(c) || is_ws(c) || c == '*' || c == ':' || c == '<' || c == '>' ||
         c == ',' || c == '~' || c == '(' || c == ')' || c == '&' || c == '\'' ||
         c == '[' || c == ']' || c == '-';
}

static bool looks_like_sig_code(Str code) {
  if (code.n < 3 || !is_ident_start(code.p[0]) || code.p[code.n - 1] != ')') return false;
  // First word must not be a keyword
  uint32_t w = 0;
  while (w < code.n && !is_ws(code.p[w]) && code.p[w] != '(') ++w;
  if (is_keyword(code.slice(0, w))) return false;
  // There must exist an '(' such that all chars before it satisfy is_sig_head_char
  for (uint32_t i = 0; i < code.n; ++i) {
    if (code.p[i] == '(') return true;
    if (!is_sig_head_char(code.p[i])) return false;
  }
  return false;
}

bool find_function_span(const HexPtrRewriteArgs* args, const Str* codes,
                        uint32_t& out_sig, uint32_t& out_open, uint32_t& out_close) {
  uint32_t n = args->rec_count;
  if (n < 2) return false;
  int32_t sig_idx = -1;
  for (uint32_t i = 0; i + 1 < n; ++i) {
    uint8_t fl = args->recs[i].flags;
    if (fl & (HEX_PTR_IN_BLANK | HEX_PTR_IN_REMOVED)) continue;
    bool is_sig = (fl & HEX_PTR_IN_IS_SIG) != 0 || looks_like_sig_code(codes[i]);
    if (!is_sig) continue;
    uint32_t j = i + 1;
    while (j < n && (args->recs[j].flags & (HEX_PTR_IN_BLANK | HEX_PTR_IN_REMOVED))) ++j;
    if (j < n && codes[j].eq_c("{")) {
      sig_idx = static_cast<int32_t>(i);
      break;
    }
    if (fl & HEX_PTR_IN_IS_SIG) return false;
  }
  if (sig_idx < 0) return false;
  uint32_t open_idx = static_cast<uint32_t>(sig_idx) + 1;
  while (open_idx < n && (args->recs[open_idx].flags & (HEX_PTR_IN_BLANK | HEX_PTR_IN_REMOVED))) ++open_idx;
  if (open_idx >= n || !codes[open_idx].eq_c("{")) return false;

  int32_t close_idx = -1;
  for (int32_t i = static_cast<int32_t>(n) - 1; i > static_cast<int32_t>(open_idx); --i) {
    if (args->recs[i].flags & (HEX_PTR_IN_BLANK | HEX_PTR_IN_REMOVED)) continue;
    if (codes[i].eq_c("}")) { close_idx = i; break; }
  }
  if (close_idx < 0) return false;
  out_sig = static_cast<uint32_t>(sig_idx);
  out_open = open_idx;
  out_close = static_cast<uint32_t>(close_idx);
  return true;
}

static Str strip_storage_specifiers(VolatileArena& a, Str s) {
  // replace(/\b(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s*/g, '')
  StrBuf out;
  uint32_t i = 0;
  while (i < s.n) {
    bool at_wb = (i == 0 || !is_word(s.p[i - 1]));
    if (at_wb) {
      const char* matched = nullptr;
      uint32_t mlen = 0;
      if (s.slice(i, s.n).starts_with_c("static") && (i + 6 == s.n || !is_word(s.p[i + 6]))) { matched = "static"; mlen = 6; }
      else if (s.slice(i, s.n).starts_with_c("inline") && (i + 6 == s.n || !is_word(s.p[i + 6]))) { matched = "inline"; mlen = 6; }
      else if (s.slice(i, s.n).starts_with_c("extern") && (i + 6 == s.n || !is_word(s.p[i + 6]))) { matched = "extern"; mlen = 6; }
      else if (s.slice(i, s.n).starts_with_c("__attribute__((")) {
        uint32_t p = i + 15;
        while (p < s.n && s.p[p] != ')') ++p;
        if (p + 1 < s.n && s.p[p] == ')' && s.p[p + 1] == ')') {
          matched = "__attribute__";
          mlen = (p + 2) - i;
        }
      }
      if (matched) {
        i += mlen;
        while (i < s.n && is_ws(s.p[i])) ++i;
        continue;
      }
    }
    out.push_ch(a, s.p[i]);
    ++i;
  }
  return out.view();
}

static bool is_name_char_simple(char c) {
  return is_word(c) || c == ':' || c == '~' || c == '<' || c == '>';
}

static bool is_tmpl_name_char(char c) {
  return is_word(c) || c == ':' || c == '~' || c == '<' || c == '>' || is_ws(c) ||
         c == ',' || c == '(' || c == ')' || c == '*' || c == '&' || c == '\'' || c == '[' || c == ']';
}

static bool is_cxx_op_char(char c) {
  return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '=' ||
         c == '<' || c == '>' || c == '!' || c == '&' || c == '|' || c == '^' || c == '~';
}

static bool match_ret_type_prefix(Str head, uint32_t& out_end) {
  // ^((?:(?:static|inline|extern|const|unsigned|signed|struct|class|enum)\s+)*(?:long\s+long|__int(?:8|16|32|64|128)|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\*+\s*|\s+))
  uint32_t p = 0;
  for (;;) {
    uint32_t save = p;
    if (match_kw_ws(head, p, "static") || match_kw_ws(head, p, "inline") ||
        match_kw_ws(head, p, "extern") || match_kw_ws(head, p, "const") ||
        match_kw_ws(head, p, "unsigned") || match_kw_ws(head, p, "signed") ||
        match_kw_ws(head, p, "struct") || match_kw_ws(head, p, "class") ||
        match_kw_ws(head, p, "enum")) {
      continue;
    }
    p = save;
    break;
  }
  if (p >= head.n || !is_ident_start(head.p[p])) return false;
  uint32_t save = p;
  uint32_t e = 0;
  if (match_kw_ws(head, p, "long") && match_word_exact(head, p, "long", e)) {
    p = e;
  } else {
    p = save;
    while (p < head.n && is_ident_char(head.p[p])) ++p;
  }
  uint32_t after_base = p;
  while (p < head.n && is_ws(head.p[p])) ++p;
  if (p < head.n && head.p[p] == '*') {
    while (p < head.n && head.p[p] == '*') ++p;
    while (p < head.n && is_ws(head.p[p])) ++p;
    out_end = p;
    return true;
  }
  if (p > after_base) {
    out_end = p;
    return true;
  }
  return false;
}

static bool match_cxx_qualified_name(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  // Check for `::`
  int32_t last_col = -1;
  for (uint32_t i = 0; i + 1 < s.n; ++i) {
    if (s.p[i] == ':' && s.p[i + 1] == ':') last_col = static_cast<int32_t>(i);
  }
  if (last_col >= 0) {
    for (uint32_t i = 0; i < static_cast<uint32_t>(last_col); ++i) {
      if (!is_tmpl_name_char(s.p[i])) return false;
    }
    Str tail = s.slice(static_cast<uint32_t>(last_col) + 2, s.n);
    if (tail.starts_with_c("operator")) {
      Str op = tail.slice(8, tail.n);
      if (op.eq_c("()") || op.eq_c("[]") || op.eq_c("->") ||
          op.eq_c("==") || op.eq_c("!=") || op.eq_c("<=") || op.eq_c(">=")) return true;
      if (op.n > 0) {
        bool all_op = true;
        for (uint32_t i = 0; i < op.n; ++i) {
          if (!is_cxx_op_char(op.p[i])) { all_op = false; break; }
        }
        if (all_op) return true;
      }
      // Otherwise fall through to normal identifier check (e.g. `operator_name`)
    }
    if (tail.n == 0 || (!is_ident_start(tail.p[0]) && tail.p[0] != '~')) return false;
    for (uint32_t i = 1; i < tail.n; ++i) {
      char c = tail.p[i];
      if (!is_word(c) && c != '~' && c != '<' && c != '>' && !is_ws(c) &&
          c != ',' && c != '*' && c != '&' && c != '\'' && c != '[' && c != ']') return false;
    }
    return true;
  }
  for (uint32_t i = 1; i < s.n; ++i) {
    if (!is_name_char_simple(s.p[i])) return false;
  }
  return true;
}

bool parse_signature(VolatileArena& a, Str code, ParsedSig& out) {
  uint32_t open = 0, close = 0;
  if (!find_sig_param_parens(code, open, close)) return false;
  Str head = code.slice(0, open).trim();

  Str ret_raw = {nullptr, 0};
  Str name_raw = {nullptr, 0};

  // Check thunk: ^(.*?)((?:non-)?virtual\s+thunk\s+to\s+.+)$
  int32_t thunk_pos = -1;
  for (uint32_t i = 0; i < head.n; ++i) {
    uint32_t p = i;
    if (head.slice(p, head.n).starts_with_c("non-")) p += 4;
    if (match_kw_ws(head, p, "virtual") && match_kw_ws(head, p, "thunk") && match_kw_ws(head, p, "to") && p < head.n) {
      thunk_pos = static_cast<int32_t>(i);
      break;
    }
  }
  if (thunk_pos >= 0) {
    ret_raw = head.slice(0, static_cast<uint32_t>(thunk_pos));
    name_raw = head.slice(static_cast<uint32_t>(thunk_pos), head.n).trim();
  } else {
    uint32_t split_at = 0;
    bool matched = false;
    if (match_ret_type_prefix(head, split_at) && split_at < head.n &&
        match_cxx_qualified_name(head.slice(split_at, head.n))) {
      ret_raw = head.slice(0, split_at);
      name_raw = head.slice(split_at, head.n).trim();
      matched = true;
    }
    if (!matched) {
      // Fallback: ^(.*?)([A-Za-z_][A-Za-z0-9_:~<>]*)$ (non-greedy prefix -> longest valid name suffix)
      int32_t best = -1;
      for (uint32_t i = 0; i < head.n; ++i) {
        if (!is_ident_start(head.p[i])) continue;
        bool ok = true;
        for (uint32_t j = i + 1; j < head.n; ++j) {
          if (!is_name_char_simple(head.p[j])) { ok = false; break; }
        }
        if (ok) { best = static_cast<int32_t>(i); break; }
      }
      if (best < 0) return false;
      ret_raw = head.slice(0, static_cast<uint32_t>(best));
      name_raw = head.slice(static_cast<uint32_t>(best), head.n).trim();
    }
  }

  Str ret = norm_type(a, strip_storage_specifiers(a, ret_raw));
  Str name = name_raw;

  AVec<SigParam> params;
  Str inner = code.slice(open + 1, close).trim();
  if (inner.n > 0 && !inner.eq_c("void")) {
    AVec<Str> raw_params;
    if (!split_top(a, inner, ',', raw_params)) return false;
    for (uint32_t i = 0; i < raw_params.len; ++i) {
      Str p = raw_params[i].trim();
      if (p.eq_c("...")) return false;
      // ^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$
      int32_t id_start = static_cast<int32_t>(p.n);
      while (id_start > 0 && is_ident_char(p.p[id_start - 1])) --id_start;
      if (id_start <= 0 || id_start >= static_cast<int32_t>(p.n) || !is_ident_start(p.p[id_start])) return false;
      char prev = p.p[id_start - 1];
      if (!is_ws(prev) && prev != '*') return false;
      SigParam sp;
      sp.name = p.slice(static_cast<uint32_t>(id_start), p.n);
      sp.type = norm_type(a, p.slice(0, static_cast<uint32_t>(id_start)));
      sp.raw = p;
      if (!params.push(a, sp)) return false;
    }
  }

  out.ret = ret;
  out.name = name;
  out.params = params.data;
  out.param_count = params.len;
  out.open = open;
  out.close = close;
  return true;
}

bool parse_local_decl(VolatileArena& a, Str code, LocalDecl& out) {
  if (code.n < 4 || code.p[code.n - 1] != ';') return false;
  Str body = code.slice(0, code.n - 1);

  // 1. Array decl: ^((?:const\s+)?[A-Za-z_][\w\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\](?:\s*=\s*.*)?;$
  int32_t lbr = body.find_char('[');
  if (lbr > 0) {
    int32_t rbr = body.find_char(']', static_cast<uint32_t>(lbr) + 1);
    if (rbr > lbr + 1) {
      // Check tail after `]` is empty or `\s*=\s*.*`
      Str after_br = body.slice(static_cast<uint32_t>(rbr) + 1, body.n).trim_start();
      if (after_br.n == 0 || after_br.p[0] == '=') {
        // Before `[`: `<type>\s+<name>\s*`
        Str before_br = body.slice(0, static_cast<uint32_t>(lbr)).trim_end();
        int32_t nm_start = static_cast<int32_t>(before_br.n);
        while (nm_start > 0 && is_ident_char(before_br.p[nm_start - 1])) --nm_start;
        if (nm_start > 0 && nm_start < static_cast<int32_t>(before_br.n) &&
            is_ident_start(before_br.p[nm_start]) && is_ws(before_br.p[nm_start - 1])) {
          Str ty_part = before_br.slice(0, static_cast<uint32_t>(nm_start)).trim_end();
          if (ty_part.n > 0 && is_ident_start(ty_part.p[0])) {
            bool ty_ok = true;
            for (uint32_t i = 0; i < ty_part.n; ++i) {
              if (!is_word(ty_part.p[i]) && !is_ws(ty_part.p[i])) { ty_ok = false; break; }
            }
            if (ty_ok) {
              uint32_t w = 0;
              while (w < ty_part.n && !is_ws(ty_part.p[w])) ++w;
              if (!is_keyword(ty_part.slice(0, w))) {
                out.kind = DECL_ARRAY;
                out.type = norm_type(a, ty_part);
                out.name = before_br.slice(static_cast<uint32_t>(nm_start), before_br.n);
                out.has_init = false;
                out.init = {nullptr, 0};
                return true;
              }
            }
          }
        }
      }
    }
  }

  // 2. Scalar/pointer decl (with backtrack if `unsigned`/`signed` is standalone base type):
  uint32_t p_after_const = 0;
  match_kw_ws(body, p_after_const, "const");
  uint32_t p_with_sign = p_after_const;
  bool consumed_sign = match_kw_ws(body, p_with_sign, "unsigned") || match_kw_ws(body, p_with_sign, "signed");

  for (int attempt = 0; attempt < (consumed_sign ? 2 : 1); ++attempt) {
    uint32_t p = (attempt == 0 && consumed_sign) ? p_with_sign : p_after_const;
    if (p >= body.n || !is_ident_start(body.p[p])) continue;

    uint32_t save = p;
    uint32_t e = 0;
    if (match_kw_ws(body, p, "long") && match_word_exact(body, p, "long", e)) {
      p = e;
    } else {
      p = save;
      while (p < body.n && is_ident_char(body.p[p])) ++p;
      uint32_t p2 = p;
      if (p2 < body.n && is_ws(body.p[p2])) {
        while (p2 < body.n && is_ws(body.p[p2])) ++p2;
        if (body.slice(p2, body.n).starts_with_c("__int")) {
          uint32_t q = p2 + 5;
          if (q < body.n && is_digit(body.p[q])) {
            while (q < body.n && is_digit(body.p[q])) ++q;
            if (q == body.n || !is_word(body.p[q])) p = q;
          }
        } else if (match_word_exact(body, p2, "int", e) || match_word_exact(body, p2, "char", e) ||
                   match_word_exact(body, p2, "short", e) || match_word_exact(body, p2, "long", e)) {
          p = e;
        }
      }
    }

    uint32_t after_base = p;
    while (p < body.n && is_ws(body.p[p])) ++p;
    if (p < body.n && body.p[p] == '*') {
      while (p < body.n && body.p[p] == '*') ++p;
      while (p < body.n && is_ws(body.p[p])) ++p;
    } else if (p == after_base) {
      continue;
    }

    Str type_raw = body.slice(0, p);
    uint32_t fw = 0;
    while (fw < type_raw.n && !is_ws(type_raw.p[fw]) && type_raw.p[fw] != '*') ++fw;
    if (is_keyword(type_raw.slice(0, fw))) continue;

    if (p >= body.n || !is_ident_start(body.p[p])) continue;
    uint32_t nm_start = p;
    while (p < body.n && is_ident_char(body.p[p])) ++p;
    Str name = body.slice(nm_start, p);

    bool has_init = false;
    Str init = {nullptr, 0};
    if (p < body.n) {
      while (p < body.n && is_ws(body.p[p])) ++p;
      if (p >= body.n || body.p[p] != '=') continue;
      ++p;
      while (p < body.n && is_ws(body.p[p])) ++p;
      if (p >= body.n) continue;
      has_init = true;
      init = body.slice(p, body.n).trim();
      AVec<Str> parts;
      if (!split_top(a, init, ',', parts)) return false;
      if (parts.len > 1) return false;
    }

    Str type = norm_type(a, type_raw);
    out.kind = (type.n > 0 && type.p[type.n - 1] == '*') ? DECL_PTR : DECL_SCALAR;
    out.type = type;
    out.name = name;
    out.has_init = has_init;
    out.init = init;
    return true;
  }
  return false;
}

Str c11_elem_type(Str elem) {
  if (elem.eq_c("_BYTE") || elem.eq_c("unsigned __int8") || elem.eq_c("uint8") || elem.eq_c("unsigned char")) {
    return str_c("uint8_t");
  }
  if (elem.eq_c("__int8") || elem.eq_c("signed char")) {
    return str_c("int8_t");
  }
  if (elem.eq_c("_WORD") || elem.eq_c("unsigned __int16") || elem.eq_c("uint16") || elem.eq_c("unsigned short")) {
    return str_c("uint16_t");
  }
  if (elem.eq_c("__int16") || elem.eq_c("short")) {
    return str_c("int16_t");
  }
  if (elem.eq_c("_DWORD") || elem.eq_c("unsigned __int32") || elem.eq_c("uint32") || elem.eq_c("unsigned int")) {
    return str_c("uint32_t");
  }
  if (elem.eq_c("__int32") || elem.eq_c("int32") || elem.eq_c("int")) {
    return str_c("int32_t");
  }
  if (elem.eq_c("_QWORD") || elem.eq_c("unsigned __int64") || elem.eq_c("uint64_t") ||
      elem.eq_c("unsigned long") || elem.eq_c("unsigned long long") ||
      elem.eq_c("uintptr_t") || elem.eq_c("size_t") || elem.eq_c("uint64")) {
    // Reexecutable output has only <stdint.h>; the IDA-style `uint64` typedef may be absent.
    return str_c("uint64_t");
  }
  if (elem.eq_c("__int64") || elem.eq_c("long") || elem.eq_c("long long")) {
    return str_c("int64_t");
  }
  if (elem.eq_c("_OWORD") || elem.eq_c("unsigned __int128") || elem.eq_c("__int128") ||
      elem.eq_c("uint128_t") || elem.eq_c("int128") || elem.eq_c("int128_t")) {
    return str_c("uint128");
  }
  return elem;
}

bool parse_multi_local_decl(VolatileArena& a, Str code, Str& out_type, AVec<MultiDeclItem>& out_items) {
  out_items.len = 0;
  if (code.n < 6 || code.p[code.n - 1] != ';') return false;
  Str body = code.slice(0, code.n - 1).trim();
  if (body.find_char(',') < 0) return false;

  // Match leading int64 scalar type (e.g. `uint64`, `uint64_t`, `int64_t`, `uintptr_t`, `unsigned __int64`, `__int64`).
  uint32_t p = 0;
  uint32_t save = 0;
  uint32_t e = 0;
  if (match_kw_ws(body, p, "unsigned")) {
    if (match_word_exact(body, p, "__int64", e)) {
      p = e;
    } else {
      return false;
    }
  } else {
    p = save;
    while (p < body.n && is_ident_char(body.p[p])) ++p;
    if (p == 0 || p >= body.n) return false;
  }
  Str raw_ty = norm_type(a, body.slice(0, p));
  if (!is_int64_type(raw_ty)) return false;
  if (p >= body.n || !is_ws(body.p[p])) return false;
  while (p < body.n && is_ws(body.p[p])) ++p;
  if (p >= body.n) return false;

  Str rest = body.slice(p, body.n);
  AVec<Str> parts;
  if (!split_top(a, rest, ',', parts) || parts.len < 2) return false;

  for (uint32_t i = 0; i < parts.len; ++i) {
    Str item = parts[i].trim();
    if (item.n == 0 || !is_ident_start(item.p[0])) return false;
    uint32_t q = 0;
    while (q < item.n && is_ident_char(item.p[q])) ++q;
    Str nm = item.slice(0, q);
    if (is_keyword(nm)) return false;
    while (q < item.n && is_ws(item.p[q])) ++q;
    bool has_init = false;
    Str init = {nullptr, 0};
    if (q < item.n) {
      if (item.p[q] != '=') return false; // reject arrays/pointers/invalid syntax
      ++q;
      while (q < item.n && is_ws(item.p[q])) ++q;
      if (q >= item.n) return false;
      has_init = true;
      init = item.slice(q, item.n).trim();
    }
    if (!out_items.push(a, {nm, has_init, init})) return false;
  }
  out_type = raw_ty;
  return out_items.len >= 2;
}

// ── Additive expression & divisibility algebra ──────────────────────────

static bool is_prev_op_char(char c) {
  return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' ||
         c == '|' || c == '^' || c == '!' || c == '<' || c == '>' || c == '=' ||
         c == '?' || c == ':' || c == ',' || c == '(' || c == '~';
}

static bool split_additive_terms_impl(VolatileArena& a, Str raw_expr, AVec<Term>& out, int rec_depth) {
  if (rec_depth > 32) return false;
  Str s = strip_outer_parens(raw_expr);
  if (s.n == 0) return false;
  AVec<Term> terms;
  int32_t depth = 0;
  char quote = 0;
  uint32_t start = 0;
  char cur_sign = '+';

  uint32_t i = 0;
  if (s.p[0] == '+' || s.p[0] == '-') {
    cur_sign = s.p[0];
    i = 1;
    while (i < s.n && s.p[i] == ' ') ++i;
    start = i;
  }

  for (; i < s.n; ++i) {
    char c = s.p[i];
    if (quote) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '(' || c == '[' || c == '{') { depth++; continue; }
    if (c == ')' || c == ']' || c == '}') { depth--; continue; }
    if (depth == 0 && (c == '+' || c == '-')) {
      if (i + 1 < s.n && (s.p[i + 1] == c || (c == '-' && s.p[i + 1] == '>'))) { ++i; continue; }
      Str prev = s.slice(start, i).trim();
      if (prev.n == 0) continue;
      if (is_prev_op_char(prev.p[prev.n - 1])) continue;
      if (!terms.push(a, {cur_sign, prev})) return false;
      cur_sign = c;
      start = i + 1;
    }
  }
  Str tail = s.slice(start, s.n).trim();
  if (tail.n == 0) return false;
  if (!terms.push(a, {cur_sign, tail})) return false;

  for (uint32_t k = 0; k < terms.len; ++k) {
    Term t = terms[k];
    Str inner = strip_outer_parens(t.expr);
    if (inner.n != t.expr.n && t.sign == '+') {
      AVec<Term> sub;
      if (split_additive_terms_impl(a, inner, sub, rec_depth + 1) && sub.len > 1) {
        for (uint32_t m = 0; m < sub.len; ++m) {
          if (!out.push(a, sub[m])) return false;
        }
        continue;
      }
    }
    if (!out.push(a, t)) return false;
  }
  return true;
}

bool split_additive_terms(VolatileArena& a, Str raw_expr, AVec<Term>& out) {
  return split_additive_terms_impl(a, raw_expr, out, 0);
}

bool has_lower_prec_than_mul(Str s) {
  int32_t depth = 0;
  char quote = 0;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    if (quote) { if (c == '\\') { ++i; continue; } if (c == quote) quote = 0; continue; }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '(' || c == '[' || c == '{') { depth++; continue; }
    if (c == ')' || c == ']' || c == '}') { depth--; continue; }
    if (depth == 0) {
      if (c == '?' || c == ':' || c == ',' || c == '|' || c == '&' || c == '^' ||
          c == '=' || c == '<' || c == '>') {
        if (c == '&' && i == 0) continue;
        return true;
      }
      if ((c == '+' || c == '-') && i > 0) {
        if (i + 1 < s.n && (s.p[i + 1] == c || (c == '-' && s.p[i + 1] == '>'))) { ++i; continue; }
        Str prev = s.slice(0, i).trim();
        if (prev.n > 0 && !is_prev_op_char(prev.p[prev.n - 1])) return true;
      }
    }
  }
  return false;
}

bool split_top_binary_op(Str raw_expr, const char* op, Str& out_lhs, Str& out_rhs) {
  Str s = strip_outer_parens(raw_expr);
  uint32_t olen = 0;
  while (op[olen]) ++olen;
  int32_t depth = 0;
  char quote = 0;
  int32_t found = -1;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    if (quote) { if (c == '\\') { ++i; continue; } if (c == quote) quote = 0; continue; }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '(' || c == '[' || c == '{') { depth++; continue; }
    if (c == ')' || c == ']' || c == '}') { depth--; continue; }
    if (depth == 0 && i + olen <= s.n && bytes_eq(s.p + i, op, olen)) {
      if (olen == 1 && op[0] == '*') {
        Str prev = s.slice(0, i).trim();
        if (prev.n == 0 || is_prev_op_char(prev.p[prev.n - 1])) continue;
      }
      if (olen == 2 && op[0] == '<' && op[1] == '<' && i + 2 < s.n && s.p[i + 2] == '=') continue;
      found = static_cast<int32_t>(i);
      break;
    }
  }
  if (found < 0) return false;
  Str lhs = s.slice(0, static_cast<uint32_t>(found)).trim();
  Str rhs = s.slice(static_cast<uint32_t>(found) + olen, s.n).trim();
  if (lhs.n == 0 || rhs.n == 0) return false;
  out_lhs = lhs;
  out_rhs = rhs;
  return true;
}

Str lookup_var_type(const AVec<VarTypeEntry>& var_types, Str name) {
  for (uint32_t i = 0; i < var_types.len; ++i) {
    if (var_types[i].name.eq(name)) return var_types[i].type;
  }
  return {nullptr, 0};
}

void set_var_type(VolatileArena& a, AVec<VarTypeEntry>& var_types, Str name, Str type) {
  for (uint32_t i = 0; i < var_types.len; ++i) {
    if (var_types[i].name.eq(name)) { var_types[i].type = type; return; }
  }
  var_types.push(a, {name, type});
}

int32_t find_existing_ptr(const AVec<ExistingPtr>& ptrs, Str name) {
  for (uint32_t i = 0; i < ptrs.len; ++i) {
    if (ptrs[i].name.eq(name)) return static_cast<int32_t>(i);
  }
  return -1;
}

void set_existing_ptr(VolatileArena& a, AVec<ExistingPtr>& ptrs, Str name, Str elem, bool is_const, bool is_array) {
  for (uint32_t i = 0; i < ptrs.len; ++i) {
    if (ptrs[i].name.eq(name)) {
      ptrs[i].elem = elem;
      ptrs[i].is_const = is_const;
      ptrs[i].is_array = is_array;
      return;
    }
  }
  ptrs.push(a, {name, elem, is_const, is_array});
}

int32_t find_candidate(const AVec<Candidate>& cands, Str name) {
  for (uint32_t i = 0; i < cands.len; ++i) {
    if (cands[i].name.eq(name)) return static_cast<int32_t>(i);
  }
  return -1;
}

int32_t find_promoted(const AVec<PromotedInfo>& prom, Str name) {
  for (uint32_t i = 0; i < prom.len; ++i) {
    if (prom[i].active && prom[i].name.eq(name)) return static_cast<int32_t>(i);
  }
  return -1;
}

static bool match_safe64_or_signed_cast(Str t) {
  // ^\(\s*(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|size_t|uintptr_t|int|int32_t|__int32)\s*\)
  if (t.n < 3 || t.p[0] != '(') return false;
  int32_t cl = match_paren(t, 0);
  if (cl < 2) return false;
  Str inner = t.slice(1, static_cast<uint32_t>(cl)).trim();
  bool type_ok = is_int64_type(inner) || inner.eq_c("size_t") ||
                 inner.eq_c("int") || inner.eq_c("int32_t") || inner.eq_c("__int32");
  if (!type_ok) return false;
  Str rest = t.slice(static_cast<uint32_t>(cl) + 1u, t.n).trim();
  return !rest.empty() && is_unary_expr(rest);
}

static bool has_lower_prec_than_shift(Str s) {
  int32_t depth = 0;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == '[') ++depth;
    else if (c == ')' || c == ']') { if (depth > 0) --depth; }
    else if (depth == 0) {
      if (c == '|' || c == '&' || c == '^' || c == '?' || c == ':' || c == ',' || c == '=') {
        return true;
      }
      if (c == '<' || c == '>') {
        bool is_shift = (i + 1u < s.n && s.p[i + 1u] == c) || (i > 0u && s.p[i - 1u] == c);
        bool is_arrow = (c == '>' && i > 0u && s.p[i - 1u] == '-');
        if (!is_shift && !is_arrow) return true;
      }
    }
  }
  return false;
}

static bool match_safe64_or_signed_deref(Str t) {
  // ^\*\(\s*(?:const\s+)?(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|int|int32_t|__int32|_QWORD)\s*\*\s*\)
  if (t.n < 5 || t.p[0] != '*' || t.p[1] != '(') return false;
  int32_t cl = match_paren(t, 1);
  if (cl < 3) return false;
  Str inner = t.slice(2, static_cast<uint32_t>(cl)).trim();
  if (inner.n == 0 || inner.p[inner.n - 1] != '*') return false;
  inner = inner.slice(0, inner.n - 1).trim();
  uint32_t p = 0;
  match_kw_ws(inner, p, "const");
  Str base = inner.slice(p, inner.n).trim();
  uint32_t bp = 0, e = 0;
  if (match_kw_ws(base, bp, "unsigned")) {
    return match_word_exact(base, bp, "__int64", e) && e == base.n;
  }
  return base.eq_c("__int64") || base.eq_c("uint64_t") || base.eq_c("uint64") ||
         base.eq_c("int64_t") || base.eq_c("int") || base.eq_c("int32_t") ||
         base.eq_c("__int32") || base.eq_c("_QWORD");
}

static bool match_any_int_cast(Str t) {
  if (t.n < 3 || t.p[0] != '(') return false;
  int32_t cl = match_paren(t, 0);
  if (cl < 2) return false;
  Str inner = t.slice(1, static_cast<uint32_t>(cl)).trim();
  uint32_t p = 0, e = 0;
  if (match_kw_ws(inner, p, "unsigned")) {
    Str rem = inner.slice(p, inner.n);
    if (rem.eq_c("__int8") || rem.eq_c("__int16") || rem.eq_c("__int32") || rem.eq_c("__int64") ||
        rem.eq_c("char") || rem.eq_c("short") || rem.eq_c("int") || rem.eq_c("long")) return true;
    uint32_t lp = 0;
    return match_kw_ws(rem, lp, "long") && match_word_exact(rem, lp, "long", e) && e == rem.n;
  }
  p = 0;
  if (match_kw_ws(inner, p, "signed")) {
    Str rem = inner.slice(p, inner.n);
    if (rem.eq_c("char") || rem.eq_c("short") || rem.eq_c("int") || rem.eq_c("long")) return true;
    uint32_t lp = 0;
    return match_kw_ws(rem, lp, "long") && match_word_exact(rem, lp, "long", e) && e == rem.n;
  }
  if (inner.eq_c("__int8") || inner.eq_c("__int16") || inner.eq_c("__int32") || inner.eq_c("__int64") ||
      inner.eq_c("int") || inner.eq_c("char") || inner.eq_c("short") || inner.eq_c("long") ||
      inner.eq_c("uint8") || inner.eq_c("uint16") || inner.eq_c("uint32") || inner.eq_c("uint64") ||
      inner.eq_c("uint8_t") || inner.eq_c("uint16_t") || inner.eq_c("uint32_t") || inner.eq_c("uint64_t") ||
      inner.eq_c("int8_t") || inner.eq_c("int16_t") || inner.eq_c("int32_t") || inner.eq_c("int64_t") ||
      inner.eq_c("size_t") || inner.eq_c("uintptr_t") ||
      inner.eq_c("_BYTE") || inner.eq_c("_WORD") || inner.eq_c("_DWORD") || inner.eq_c("_QWORD")) {
    return true;
  }
  uint32_t lp = 0;
  return match_kw_ws(inner, lp, "long") && match_word_exact(inner, lp, "long", e) && e == inner.n;
}

bool is_safe_64_or_signed_expr(VolatileArena& a, Str expr, const AVec<VarTypeEntry>& var_types, int depth) {
  if (depth > 6) return false;
  Str t = strip_outer_parens(expr);
  if (match_safe64_or_signed_cast(t)) return true;
  if (match_safe64_or_signed_deref(t)) return true;
  if (is_ident_exact(t)) {
    Str ty = lookup_var_type(var_types, t);
    if (ty.empty()) return false;
    return is_int64_type(ty) || is_signed32_type(ty);
  }
  uint64_t lit = 0;
  if (parse_int_literal(t, lit)) return true;
  AVec<Term> add_terms;
  if (split_additive_terms(a, t, add_terms) && add_terms.len > 1) {
    for (uint32_t i = 0; i < add_terms.len; ++i) {
      if (!is_safe_64_or_signed_expr(a, add_terms[i].expr, var_types, depth + 1)) return false;
    }
    return true;
  }
  Str lhs, rhs;
  if (split_top_binary_op(t, "<<", lhs, rhs)) {
    uint64_t k = 0;
    if (parse_int_literal(rhs, k) && k < 64ULL) {
      return is_safe_64_or_signed_expr(a, lhs, var_types, depth + 1);
    }
  }
  if (!has_lower_prec_than_mul(t)) {
    if (split_top_binary_op(t, "*", lhs, rhs)) {
      return is_safe_64_or_signed_expr(a, lhs, var_types, depth + 1) &&
             is_safe_64_or_signed_expr(a, rhs, var_types, depth + 1);
    }
  }
  return false;
}

bool is_safe_any_int_expr(VolatileArena& a, Str expr, const AVec<VarTypeEntry>& var_types) {
  if (is_safe_64_or_signed_expr(a, expr, var_types)) return true;
  Str t = strip_outer_parens(expr);
  if (match_any_int_cast(t)) return true;
  if (is_ident_exact(t)) {
    Str ty = lookup_var_type(var_types, t);
    if (ty.empty()) return false;
    return is_unsigned32_type(ty) || is_int_ret_type(ty);
  }
  return false;
}

Str strip_redundant_u64_cast(Str expr, const AVec<VarTypeEntry>& var_types) {
  Str t = strip_outer_parens(expr);
  if (t.n < 3 || t.p[0] != '(') return t;
  int32_t cl = match_paren(t, 0);
  if (cl < 2 || static_cast<uint32_t>(cl) + 1 >= t.n) return t;
  Str cast_ty = t.slice(1, static_cast<uint32_t>(cl)).trim();
  uint32_t p = 0, e = 0;
  bool is_u64 = false;
  if (match_kw_ws(cast_ty, p, "unsigned")) {
    is_u64 = match_word_exact(cast_ty, p, "__int64", e) && e == cast_ty.n;
  } else {
    is_u64 = cast_ty.eq_c("uint64_t") || cast_ty.eq_c("uint64") || cast_ty.eq_c("size_t");
  }
  if (!is_u64) return t;
  Str rhs = t.slice(static_cast<uint32_t>(cl) + 1, t.n).trim();
  if (!is_unary_expr(rhs)) return t;
  Str inner = strip_outer_parens(rhs);
  // ^\(\s*(?:int|unsigned\s+int|int32_t|uint32_t|short|unsigned\s+short)\s*\)\s*[A-Za-z_][A-Za-z0-9_]*$
  if (inner.n >= 3 && inner.p[0] == '(') {
    int32_t icl = match_paren(inner, 0);
    if (icl >= 2 && static_cast<uint32_t>(icl) + 1 < inner.n) {
      Str ity = inner.slice(1, static_cast<uint32_t>(icl)).trim();
      Str irhs = inner.slice(static_cast<uint32_t>(icl) + 1, inner.n).trim();
      if (is_ident_exact(irhs)) {
        uint32_t ip = 0, ie = 0;
        bool ok_ity = false;
        if (match_kw_ws(ity, ip, "unsigned")) {
          ok_ity = (match_word_exact(ity, ip, "int", ie) || match_word_exact(ity, ip, "short", ie)) && ie == ity.n;
        } else {
          ok_ity = ity.eq_c("int") || ity.eq_c("int32_t") || ity.eq_c("uint32_t") || ity.eq_c("short");
        }
        if (ok_ity) return inner;
      }
    }
  }
  if (is_ident_exact(inner)) {
    Str ty = lookup_var_type(var_types, inner);
    if (!ty.empty() && (is_int64_type(ty) || is_signed32_type(ty) || is_unsigned32_type(ty))) {
      return inner;
    }
  }
  return t;
}

static int32_t log2_u64(uint64_t n) {
  if (n == 0ULL || (n & (n - 1ULL)) != 0ULL) return -1;
  int32_t k = 0;
  while (n > 1ULL) { n >>= 1; ++k; }
  return k;
}

bool needs_parens_in_add(Str expr) {
  Str t = expr.trim();
  if (is_unary_expr(t)) return false;
  if (!has_lower_prec_than_mul(t)) return false;
  return true;
}

bool match_lit64_suffix(Str s) {
  Str t = s.trim();
  if (t.n == 0) return false;
  char last = t.p[t.n - 1];
  return last == 'L' || last == 'l';
}

bool divide_term_by_size(VolatileArena& a, Str raw_term, uint64_t D,
                         const AVec<VarTypeEntry>& var_types, Str& out_expr, bool& out_is_zero) {
  if (D == 0ULL) return false;
  Str term = strip_outer_parens(raw_term);
  if (D == 1ULL) {
    uint64_t lit = 0;
    if (parse_int_literal(term, lit) && lit == 0ULL) {
      out_expr = str_c("0");
      out_is_zero = true;
      return true;
    }
    out_expr = term;
    out_is_zero = false;
    return true;
  }

  // 1. Constant literal
  uint64_t lit = 0;
  if (parse_int_literal(term, lit)) {
    if (lit % D != 0ULL) return false;
    uint64_t q = lit / D;
    StrBuf sb;
    sb.push_u64(a, q);
    out_expr = sb.view();
    out_is_zero = (q == 0ULL);
    return true;
  }

  // 2. Left shift: E << s
  Str lhs, rhs;
  if (!has_lower_prec_than_shift(term) && split_top_binary_op(term, "<<", lhs, rhs)) {
    uint64_t shift_amt = 0;
    if (parse_int_literal(rhs, shift_amt) && shift_amt < 64ULL &&
        is_safe_64_or_signed_expr(a, lhs, var_types)) {
      int32_t log_d = log2_u64(D);
      if (log_d >= 0 && shift_amt >= static_cast<uint64_t>(log_d)) {
        uint64_t rem = shift_amt - static_cast<uint64_t>(log_d);
        if (rem == 0ULL) {
          out_expr = strip_redundant_u64_cast(lhs, var_types);
          out_is_zero = false;
          return true;
        }
        StrBuf sb;
        sb.push_ch(a, '(');
        if (is_unary_expr(lhs)) {
          sb.push_str(a, lhs);
        } else {
          sb.push_ch(a, '(');
          sb.push_str(a, lhs);
          sb.push_ch(a, ')');
        }
        sb.push_c(a, " << ");
        sb.push_u64(a, rem);
        sb.push_ch(a, ')');
        out_expr = sb.view();
        out_is_zero = false;
        return true;
      }
    }
  }

  // 3. Product: E * K or K * E
  if (!has_lower_prec_than_mul(term)) {
    if (split_top_binary_op(term, "*", lhs, rhs)) {
      uint64_t rhs_lit = 0;
      bool rhs_is64 = match_lit64_suffix(rhs);
      if (parse_int_literal(rhs, rhs_lit) && rhs_lit > 0ULL && rhs_lit % D == 0ULL &&
          (is_safe_64_or_signed_expr(a, lhs, var_types) || (rhs_is64 && is_safe_any_int_expr(a, lhs, var_types)))) {
        uint64_t q = rhs_lit / D;
        Str lhs_clean = strip_redundant_u64_cast(lhs, var_types);
        if (q == 1ULL) { out_expr = lhs_clean; out_is_zero = false; return true; }
        StrBuf sb;
        if (is_unary_expr(lhs_clean)) {
          sb.push_str(a, lhs_clean);
        } else {
          sb.push_ch(a, '('); sb.push_str(a, lhs_clean); sb.push_ch(a, ')');
        }
        sb.push_c(a, " * ");
        sb.push_u64(a, q);
        if (rhs_is64) sb.push_c(a, "ULL");
        out_expr = sb.view();
        out_is_zero = false;
        return true;
      }
      uint64_t lhs_lit = 0;
      bool lhs_is64 = match_lit64_suffix(lhs);
      if (parse_int_literal(lhs, lhs_lit) && lhs_lit > 0ULL && lhs_lit % D == 0ULL &&
          (is_safe_64_or_signed_expr(a, rhs, var_types) || (lhs_is64 && is_safe_any_int_expr(a, rhs, var_types)))) {
        uint64_t q = lhs_lit / D;
        Str rhs_clean = strip_redundant_u64_cast(rhs, var_types);
        if (q == 1ULL) { out_expr = rhs_clean; out_is_zero = false; return true; }
        StrBuf sb;
        if (is_unary_expr(rhs_clean)) {
          sb.push_str(a, rhs_clean);
        } else {
          sb.push_ch(a, '('); sb.push_str(a, rhs_clean); sb.push_ch(a, ')');
        }
        sb.push_c(a, " * ");
        sb.push_u64(a, q);
        if (lhs_is64) sb.push_c(a, "ULL");
        out_expr = sb.view();
        out_is_zero = false;
        return true;
      }
    }
  }
  return false;
}

bool divide_offsets_by_size(VolatileArena& a, const Term* offset_terms, uint32_t count, uint64_t D,
                            const AVec<VarTypeEntry>& var_types, DividedOffsets& out) {
  if (count == 0u) {
    out.text = str_c("0");
    out.is_zero = true;
    out.term_count = 0;
    out.lead_sign = '+';
    out.parts = nullptr;
    out.part_count = 0;
    return true;
  }
  AVec<Term> parts;
  // Sign-magnitude accumulator to avoid signed overflow / INT64_MIN UB
  uint64_t const_mag = 0ULL;
  bool const_neg = false;
  bool has_const = false;

  for (uint32_t i = 0; i < count; ++i) {
    Str div_expr;
    bool div_zero = false;
    if (!divide_term_by_size(a, offset_terms[i].expr, D, var_types, div_expr, div_zero)) return false;
    if (div_zero) continue;
    uint64_t as_lit = 0;
    if (parse_int_literal(div_expr, as_lit)) {
      bool term_neg = (offset_terms[i].sign == '-');
      if (!has_const || const_mag == 0ULL) {
        const_mag = as_lit;
        const_neg = term_neg;
      } else if (const_neg == term_neg) {
        if (const_mag > 0xFFFFFFFFFFFFFFFFULL - as_lit) return false;
        const_mag += as_lit;
      } else if (const_mag >= as_lit) {
        const_mag -= as_lit;
      } else {
        const_mag = as_lit - const_mag;
        const_neg = term_neg;
      }
      has_const = true;
    } else {
      if (!parts.push(a, {offset_terms[i].sign, div_expr})) return false;
    }
  }

  if (has_const && const_mag != 0ULL) {
    StrBuf sb;
    sb.push_u64(a, const_mag);
    if (!parts.push(a, {const_neg ? '-' : '+', sb.view()})) return false;
  }

  if (parts.len == 0) {
    out.text = str_c("0");
    out.is_zero = true;
    out.term_count = 0;
    out.lead_sign = '+';
    out.parts = nullptr;
    out.part_count = 0;
    return true;
  }

  StrBuf tb;
  for (uint32_t i = 0; i < parts.len; ++i) {
    bool wrap = needs_parens_in_add(parts[i].expr);
    if (i == 0) {
      if (parts[i].sign == '-') tb.push_ch(a, '-');
    } else {
      tb.push_ch(a, ' ');
      tb.push_ch(a, parts[i].sign);
      tb.push_ch(a, ' ');
    }
    if (wrap) tb.push_ch(a, '(');
    tb.push_str(a, parts[i].expr);
    if (wrap) tb.push_ch(a, ')');
  }

  out.text = tb.view();
  out.is_zero = false;
  out.term_count = parts.len;
  out.lead_sign = parts[0].sign;
  out.parts = parts.data;
  out.part_count = parts.len;
  return true;
}

Str format_ptr_add(VolatileArena& a, Str base, const DividedOffsets& divided) {
  if (divided.is_zero) return base;
  StrBuf sb;
  sb.push_str(a, base);
  for (uint32_t i = 0; i < divided.part_count; ++i) {
    bool wrap = needs_parens_in_add(divided.parts[i].expr);
    sb.push_ch(a, ' ');
    sb.push_ch(a, divided.parts[i].sign);
    sb.push_ch(a, ' ');
    if (wrap) sb.push_ch(a, '(');
    sb.push_str(a, divided.parts[i].expr);
    if (wrap) sb.push_ch(a, ')');
  }
  return sb.view();
}

bool match_u64_cast_prefix(Str s, uint32_t& out_len) {
  // ^\(\s*(?:unsigned\s+__int64|__int64|uintptr_t|uint64_t|uint64|int64_t)\s*\)\s*
  if (s.n < 3 || s.p[0] != '(') return false;
  int32_t cl = match_paren(s, 0);
  if (cl < 2) return false;
  Str inner = s.slice(1, static_cast<uint32_t>(cl)).trim();
  if (!is_int64_type(inner)) return false;
  uint32_t p = static_cast<uint32_t>(cl) + 1;
  while (p < s.n && is_ws(s.p[p])) ++p;
  out_len = p;
  return true;
}

Str unwrap_u64_cast(Str expr) {
  Str t = strip_outer_parens(expr);
  for (;;) {
    uint32_t plen = 0;
    if (!match_u64_cast_prefix(t, plen)) break;
    Str rest = t.slice(plen, t.n).trim();
    if (!is_unary_expr(rest)) break;
    t = strip_outer_parens(rest);
  }
  return t;
}

bool decompose_addr_expr(VolatileArena& a, Str addr_expr, Str X, AVec<Term>& out_offsets) {
  Str unwrapped = unwrap_u64_cast(addr_expr);
  AVec<Term> terms;
  if (!split_additive_terms(a, unwrapped, terms)) return false;
  int32_t found_idx = -1;
  for (uint32_t i = 0; i < terms.len; ++i) {
    Str t = unwrap_u64_cast(terms[i].expr);
    if (t.eq(X)) {
      if (terms[i].sign != '+' || found_idx >= 0) return false;
      found_idx = static_cast<int32_t>(i);
    } else if (contains_ident(terms[i].expr, X)) {
      return false;
    }
  }
  if (found_idx < 0) return false;
  for (uint32_t i = 0; i < terms.len; ++i) {
    if (static_cast<int32_t>(i) == found_idx) continue;
    if (!out_offsets.push(a, terms[i])) return false;
  }
  return true;
}

// ── Deref / Cast / Libc scanners ────────────────────────────────────────

bool match_deref_type(Str s, uint32_t& out_len) {
  uint32_t p = 0;
  match_kw_ws(s, p, "const");
  uint32_t e = 0;
  uint32_t save = p;
  if (match_kw_ws(s, p, "unsigned")) {
    if (match_word_exact(s, p, "__int8", e) || match_word_exact(s, p, "__int16", e) ||
        match_word_exact(s, p, "__int32", e) || match_word_exact(s, p, "__int64", e) ||
        match_word_exact(s, p, "__int128", e) ||
        match_word_exact(s, p, "char", e) || match_word_exact(s, p, "short", e) ||
        match_word_exact(s, p, "int", e)) {
      out_len = e;
      return true;
    }
    uint32_t lp = p;
    if (match_kw_ws(s, lp, "long") && match_word_exact(s, lp, "long", e)) {
      out_len = e;
      return true;
    }
    if (match_word_exact(s, p, "long", e)) {
      out_len = e;
      return true;
    }
    return false;
  }
  p = save;
  if (match_kw_ws(s, p, "signed")) {
    if (match_word_exact(s, p, "char", e)) { out_len = e; return true; }
    return false;
  }
  p = save;
  {
    uint32_t lp = p;
    if (match_kw_ws(s, lp, "long") && match_word_exact(s, lp, "long", e)) {
      out_len = e;
      return true;
    }
  }
  static const char* const kSingleTypes[] = {
    "__int128", "__uint128_t", "__int128_t", "uint128_t", "int128_t", "uint128", "int128", "__int64", "__int32", "__int16", "__int8",
    "uint64_t", "uint32_t", "uint16_t", "uint8_t",
    "uint64", "uint32", "uint16", "uint8",
    "int64_t", "int32_t", "int16_t", "int8_t",
    "size_t", "uintptr_t",
    "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD",
    "int", "char", "short", "long", "float", "double",
  };
  for (uint32_t i = 0; i < sizeof(kSingleTypes) / sizeof(kSingleTypes[0]); ++i) {
    if (match_word_exact(s, p, kSingleTypes[i], e)) { out_len = e; return true; }
  }
  return false;
}

bool match_cast_ptr_type(Str s, uint32_t& out_len) {
  uint32_t p = 0;
  match_kw_ws(s, p, "const");
  uint32_t e = 0;
  if (match_word_exact(s, p, "void", e)) { out_len = e; return true; }
  uint32_t dlen = 0;
  if (match_deref_type(s.slice(p, s.n), dlen)) {
    out_len = p + dlen;
    return true;
  }
  return false;
}

bool match_simple_ptr_cast(Str s, Str& out_type, Str& out_rhs) {
  // ^\(\s*(CAST_PTR_TYPE_SRC)\s*\*\s*\)\s*(.+)$
  if (s.n < 5 || s.p[0] != '(') return false;
  uint32_t p = 1;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t tlen = 0;
  if (!match_cast_ptr_type(s.slice(p, s.n), tlen)) return false;
  Str ty = s.slice(p, p + tlen);
  p += tlen;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '*') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n) return false;
  out_type = ty;
  out_rhs = s.slice(p, s.n);
  return true;
}

static Str collapse_ws(VolatileArena& a, Str s) {
  StrBuf sb;
  bool in_ws = false;
  for (uint32_t i = 0; i < s.n; ++i) {
    if (is_ws(s.p[i])) {
      if (!in_ws) { sb.push_ch(a, ' '); in_ws = true; }
    } else {
      sb.push_ch(a, s.p[i]);
      in_ws = false;
    }
  }
  return sb.view().trim();
}

bool find_deref_and_cast_spans(VolatileArena& a, Str code, AVec<DerefCastSpan>& out) {
  uint32_t i = 0;
  while (i < code.n) {
    bool is_deref = false;
    uint32_t start = i;
    uint32_t paren_at = i;
    if (code.p[i] == '*' && i + 1 < code.n && code.p[i + 1] == '(') {
      is_deref = true;
      paren_at = i + 1;
    } else if (code.p[i] == '(') {
      is_deref = false;
      paren_at = i;
    } else {
      ++i;
      continue;
    }

    uint32_t p = paren_at + 1;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t tlen = 0;
    if (!match_cast_ptr_type(code.slice(p, code.n), tlen)) {
      ++i;
      continue;
    }
    Str raw_type_slice = code.slice(p, p + tlen);
    p += tlen;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != '*') { ++i; continue; }
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != ')') { ++i; continue; }
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t after_cast = p;

    // Advance regex cursor past match (JS DEREF_CAST_RE advances past `after_cast`)
    i = after_cast;

    if (after_cast >= code.n) continue;
    if (!is_deref && start > 0 && is_ident_char(code.p[start - 1])) continue;

    uint32_t op_start = after_cast;
    for (;;) {
      uint32_t ulen = 0;
      if (!match_u64_cast_prefix(code.slice(op_start, code.n), ulen)) break;
      op_start += ulen;
    }
    if (op_start >= code.n) continue;

    int32_t op_end = -1;
    bool parenthesized = false;
    if (code.p[op_start] == '(') {
      int32_t close = match_paren(code, op_start);
      if (close < 0) continue;
      if (static_cast<uint32_t>(close) + 1 < code.n) {
        char nc = code.p[close + 1];
        if (nc == '[' || nc == '(' || nc == '.') continue;
      }
      op_end = close + 1;
      parenthesized = true;
    } else {
      if (!is_ident_start(code.p[op_start])) continue;
      uint32_t after_id = op_start + 1;
      while (after_id < code.n && is_ident_char(code.p[after_id])) ++after_id;
      uint32_t q = after_id;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q < code.n) {
        char nc = code.p[q];
        if (nc == '[' || nc == '(' || nc == '.') continue;
        if (q + 1 < code.n && ((nc == '-' && code.p[q + 1] == '>') ||
                               (nc == '+' && code.p[q + 1] == '+') ||
                               (nc == '-' && code.p[q + 1] == '-'))) continue;
      }
      op_end = static_cast<int32_t>(after_id);
    }

    Str raw_type = collapse_ws(a, raw_type_slice);
    Str elem = elem_type(a, raw_type);
    uint32_t cp = 0;
    bool is_const = match_kw_ws(raw_type, cp, "const");

    DerefCastSpan sp;
    sp.is_deref = is_deref;
    sp.start = start;
    sp.end = static_cast<uint32_t>(op_end);
    sp.op_start = op_start;
    sp.op_end = static_cast<uint32_t>(op_end);
    sp.raw_type = raw_type;
    sp.elem = elem;
    sp.is_const = is_const;
    sp.operand = code.slice(op_start, static_cast<uint32_t>(op_end));
    sp.parenthesized = parenthesized;
    if (!out.push(a, sp)) return false;
  }
  return true;
}

static bool parse_hex_u64(Str s, uint64_t& out) {
  if (s.n == 0) return false;
  uint64_t v = 0;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    uint64_t d = 0;
    if (is_digit(c)) d = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + (c - 'a'));
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(10 + (c - 'A'));
    else return false;
    if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 16ULL) return false;
    v = (v << 4) | d;
  }
  out = v;
  return true;
}

struct FmtSpec {
  uint32_t offset;
  uint8_t  kind; // LIBC_CHAR or LIBC_VOID
};

static bool parse_format_ptr_specs(VolatileArena& a, Str fmt_text,
                                   const HexPtrRewriteArgs* args, uint32_t rec_idx,
                                   AVec<FmtSpec>& out) {
  Str raw = fmt_text.trim();
  // ^__hexlit(\d+)__$
  if (raw.starts_with_c("__hexlit") && raw.ends_with_c("__") && raw.n > 10) {
    Str num = raw.slice(8, raw.n - 2);
    uint64_t lit_idx = 0;
    bool all_digits = num.n > 0;
    for (uint32_t i = 0; i < num.n; ++i) {
      if (!is_digit(num.p[i])) { all_digits = false; break; }
    }
    if (all_digits && parse_int_literal(num, lit_idx) && args && rec_idx < args->rec_count) {
      const HexPtrInRec& r = args->recs[rec_idx];
      if (lit_idx < r.lit_count && r.lit_start + lit_idx < args->lit_count) {
        const HexPtrSpan& sp = args->lits[r.lit_start + static_cast<uint32_t>(lit_idx)];
        if (sp.off <= args->lit_text_len && sp.len <= args->lit_text_len - sp.off) {
          raw = {args->lit_text_buf + sp.off, sp.len};
        } else {
          raw = {nullptr, 0};
        }
      } else {
        raw = {nullptr, 0};
      }
    }
  }
  // Unwrap optional outer parens and leading pointer/int64 casts before matching &global_HEX or 0xHEX
  if (args && args->global_str_count > 0 && raw.n > 2 && raw.p[0] != '"') {
    Str cand = raw.trim();
    for (int step = 0; step < 3; ++step) {
      while (cand.n >= 2 && cand.p[0] == '(' && cand.p[cand.n - 1] == ')') {
        int32_t depth = 0;
        bool wraps = true;
        for (uint32_t ci = 0; ci < cand.n - 1; ++ci) {
          if (cand.p[ci] == '(') ++depth;
          else if (cand.p[ci] == ')') { --depth; if (depth == 0) { wraps = false; break; } }
        }
        if (!wraps) break;
        cand = cand.slice(1, cand.n - 1).trim();
      }
      if (cand.n > 2 && cand.p[0] == '(') {
        int32_t cl = -1;
        bool valid_cast = true;
        for (uint32_t ci = 1; ci < cand.n; ++ci) {
          char ch = cand.p[ci];
          if (ch == ')') { cl = static_cast<int32_t>(ci); break; }
          if (!(is_word(ch) || ch == ' ' || ch == '\t' || ch == '*')) {
            valid_cast = false;
            break;
          }
        }
        if (valid_cast && cl > 1) {
          cand = cand.slice(static_cast<uint32_t>(cl) + 1, cand.n).trim();
          continue;
        }
      }
      break;
    }
    uint64_t addr = 0;
    bool has_addr = false;
    if (cand.n > 1 && cand.p[0] == '&') {
      Str after_amp = cand.slice(1, cand.n).trim();
      if (after_amp.starts_with_c("global_") && after_amp.n > 7) {
        has_addr = parse_hex_u64(after_amp.slice(7, after_amp.n), addr);
      }
    } else if (cand.starts_with_c("global_") && cand.n > 7) {
      has_addr = parse_hex_u64(cand.slice(7, cand.n), addr);
    } else if (cand.n >= 3 && cand.p[0] == '0' && (cand.p[1] == 'x' || cand.p[1] == 'X')) {
      uint32_t end = cand.n;
      while (end > 2 && (cand.p[end - 1] == 'u' || cand.p[end - 1] == 'U' ||
                         cand.p[end - 1] == 'l' || cand.p[end - 1] == 'L')) --end;
      if (end - 2u >= 3u) {
        has_addr = parse_hex_u64(cand.slice(2, end), addr);
      }
    }
    if (has_addr) {
      for (uint32_t g = 0; g < args->global_str_count; ++g) {
        if (args->global_strs[g].addr == addr) {
          const HexPtrGlobalStr& gs = args->global_strs[g];
          if (gs.str_off <= args->lit_text_len && gs.str_len <= args->lit_text_len - gs.str_off) {
            raw = {args->lit_text_buf + gs.str_off, gs.str_len};
          }
          break;
        }
      }
    }
  }

  if (raw.n < 2 || raw.p[0] != '"' || raw.p[raw.n - 1] != '"') return false;
  Str body = raw.slice(1, raw.n - 1);
  uint32_t arg_offset = 0;
  for (uint32_t i = 0; i < body.n; ++i) {
    if (body.p[i] == '\\') { ++i; continue; }
    if (body.p[i] != '%') continue;
    ++i;
    if (i >= body.n) break;
    if (body.p[i] == '%') continue;
    while (i < body.n && (body.p[i] == '-' || body.p[i] == '+' || body.p[i] == ' ' ||
                          body.p[i] == '#' || body.p[i] == '0' || body.p[i] == '\'')) ++i;
    if (i < body.n && body.p[i] == '*') { arg_offset++; ++i; }
    else { while (i < body.n && is_digit(body.p[i])) ++i; }
    if (i < body.n && body.p[i] == '.') {
      ++i;
      if (i < body.n && body.p[i] == '*') { arg_offset++; ++i; }
      else { while (i < body.n && is_digit(body.p[i])) ++i; }
    }
    while (i < body.n && (body.p[i] == 'h' || body.p[i] == 'l' || body.p[i] == 'j' ||
                          body.p[i] == 'z' || body.p[i] == 't' || body.p[i] == 'L')) ++i;
    if (i >= body.n) break;
    char conv = body.p[i];
    if (conv == 's') {
      if (!out.push(a, {arg_offset, LIBC_CHAR})) return false;
    } else if (conv == 'p' || conv == 'n') {
      if (!out.push(a, {arg_offset, LIBC_VOID})) return false;
    }
    arg_offset++;
  }
  return out.len > 0;
}

bool find_libc_calls(VolatileArena& a, Str code, const HexPtrRewriteArgs* args,
                     uint32_t rec_idx, AVec<LibcCall>& out) {
  for (uint32_t i = 0; i < code.n; ++i) {
    if (!is_ident_start(code.p[i]) || (i > 0 && is_word(code.p[i - 1]))) continue;
    uint32_t fn_start = i;
    while (i < code.n && is_ident_char(code.p[i])) ++i;
    Str fn = code.slice(fn_start, i);
    uint32_t q = i;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q >= code.n || code.p[q] != '(') continue;

    uint16_t mask = lookup_libc_ptr_mask(fn);
    if (mask == 0u) continue;

    uint32_t open = q;
    int32_t close_i = match_paren(code, open);
    if (close_i < 0) continue;
    uint32_t close = static_cast<uint32_t>(close_i);

    LibcCall call;
    call.fn = fn;
    bytes_zero(call.spec, sizeof(call.spec));
    for (uint32_t k = 0; k < 6; ++k) {
      call.spec[k] = static_cast<uint8_t>((mask >> (k * 2)) & 3u);
    }
    call.open = open;
    call.close = close;
    call.arg_str = code.slice(open + 1, close);

    AVec<LibcCallArg> call_args;
    int32_t depth = 0;
    char quote = 0;
    uint32_t seg_start = open + 1;
    for (uint32_t p = open + 1; p <= close; ++p) {
      char c = (p < code.n) ? code.p[p] : '\0';
      if (quote) {
        if (c == '\\') { ++p; continue; }
        if (c == quote) quote = 0;
        continue;
      }
      if (p < close && (c == '"' || c == '\'')) { quote = c; continue; }
      if (p < close && (c == '(' || c == '[' || c == '{')) depth++;
      else if (p < close && (c == ')' || c == ']' || c == '}')) depth--;
      else if (p == close || (depth == 0 && c == ',')) {
        Str raw = code.slice(seg_start, p);
        uint32_t lead = 0;
        while (lead < raw.n && is_ws(raw.p[lead])) ++lead;
        Str trimmed = raw.trim();
        LibcCallArg lca;
        lca.index = call_args.len;
        lca.start = seg_start + lead;
        lca.end = seg_start + lead + trimmed.n;
        lca.text = trimmed;
        if (!call_args.push(a, lca)) return false;
        seg_start = p + 1;
      }
    }
    call.args = call_args.data;
    call.arg_count = call_args.len;

    int32_t fmt_idx = printf_fmt_arg_idx(fn);
    if (fmt_idx >= 0 && static_cast<uint32_t>(fmt_idx) < call.arg_count) {
      AVec<FmtSpec> fspecs;
      if (parse_format_ptr_specs(a, call.args[fmt_idx].text, args, rec_idx, fspecs)) {
        for (uint32_t f = 0; f < fspecs.len; ++f) {
          uint32_t target = static_cast<uint32_t>(fmt_idx) + 1u + fspecs[f].offset;
          if (target < call.arg_count && target < MAX_LIBC_SPEC_ARGS && call.spec[target] == LIBC_NONE) {
            call.spec[target] = fspecs[f].kind;
          }
        }
      }
    }
    if (!out.push(a, call)) return false;
  }
  return true;
}

static bool match_qword_deref_prefix(Str s, bool allow_const) {
  if (s.n < 5 || s.p[0] != '*' || s.p[1] != '(') return false;
  int32_t cl = match_paren(s, 1);
  if (cl < 3) return false;
  Str inner = s.slice(2, static_cast<uint32_t>(cl)).trim();
  if (inner.n == 0 || inner.p[inner.n - 1] != '*') return false;
  inner = inner.slice(0, inner.n - 1).trim();
  uint32_t p = 0;
  if (allow_const) match_kw_ws(inner, p, "const");
  Str base = inner.slice(p, inner.n).trim();
  uint32_t bp = 0, e = 0;
  if (match_kw_ws(base, bp, "unsigned")) {
    return match_word_exact(base, bp, "__int64", e) && e == base.n;
  }
  return base.eq_c("_QWORD") || base.eq_c("__int64") || base.eq_c("uint64_t") ||
         base.eq_c("uint64") || base.eq_c("uintptr_t");
}

bool is_simple_pointer_source_rhs(VolatileArena& a, Str rhs,
                                  const AVec<ExistingPtr>& existing_ptrs,
                                  const AVec<Candidate>& candidates,
                                  PtrSource& out) {
  out = {};
  Str t = rhs.trim();
  if (t.eq_c("0") || t.eq_c("NULL")) { out.kind = PSRC_NULL; return true; }

  Str cast_ty, cast_rhs;
  if (match_simple_ptr_cast(t, cast_ty, cast_rhs) && is_unary_expr(cast_rhs)) {
    out.kind = PSRC_CAST;
    out.elem = elem_type(a, cast_ty);
    return true;
  }

  Str uncast = unwrap_u64_cast(t);
  // operator new(...) / operator new[](...)
  {
    uint32_t p = 0;
    if (match_kw_ws(uncast, p, "operator")) {
      uint32_t e = 0;
      if (match_word_exact(uncast, p, "new", e)) {
        p = e;
        if (p + 1 < uncast.n && uncast.p[p] == '[' && uncast.p[p + 1] == ']') p += 2;
        while (p < uncast.n && is_ws(uncast.p[p])) ++p;
        if (p < uncast.n && uncast.p[p] == '(' &&
            match_paren(uncast, p) == static_cast<int32_t>(uncast.n - 1)) {
          out.kind = PSRC_ALLOC;
          out.expr = uncast;
          return true;
        }
      }
    }
  }
  // ^([A-Za-z_][A-Za-z0-9_]*)\s*\(
  if (uncast.n > 2 && is_ident_start(uncast.p[0])) {
    uint32_t p = 1;
    while (p < uncast.n && is_ident_char(uncast.p[p])) ++p;
    Str fn = uncast.slice(0, p);
    uint32_t q = p;
    while (q < uncast.n && is_ws(uncast.p[q])) ++q;
    // Note: JS line 1187 checks matchParen(uncast, allocM[1].length) === uncast.length - 1
    if (q < uncast.n && uncast.p[q] == '(' &&
        match_paren(uncast, p) == static_cast<int32_t>(uncast.n - 1)) {
      if (is_alloc_func(fn)) { out.kind = PSRC_ALLOC; out.expr = uncast; return true; }
      if (is_char_ptr_ret_func(fn)) { out.kind = PSRC_CHARRET; out.expr = uncast; return true; }
    }
  }

  if (match_qword_deref_prefix(uncast, true)) { out.kind = PSRC_MEMLOAD; return true; }

  // ^(?:\*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\[[^\]]+\])$
  if (uncast.n >= 2 && uncast.p[0] == '*' && is_ident_exact(uncast.slice(1, uncast.n))) {
    int32_t ex = find_existing_ptr(existing_ptrs, uncast.slice(1, uncast.n));
    if (ex >= 0 && elem_size_of(existing_ptrs[ex].elem) == 8u) { out.kind = PSRC_MEMLOAD; return true; }
  } else if (uncast.n >= 4 && is_ident_start(uncast.p[0]) && uncast.p[uncast.n - 1] == ']') {
    uint32_t p = 1;
    while (p < uncast.n && is_ident_char(uncast.p[p])) ++p;
    if (p < uncast.n - 2 && uncast.p[p] == '[') {
      bool no_inner_rbr = true;
      for (uint32_t j = p + 1; j < uncast.n - 1; ++j) {
        if (uncast.p[j] == ']') { no_inner_rbr = false; break; }
      }
      if (no_inner_rbr) {
        int32_t ex = find_existing_ptr(existing_ptrs, uncast.slice(0, p));
        if (ex >= 0 && elem_size_of(existing_ptrs[ex].elem) == 8u) { out.kind = PSRC_MEMLOAD; return true; }
      }
    }
  }

  AVec<Term> terms;
  if (split_additive_terms(a, uncast, terms)) {
    for (uint32_t i = 0; i < terms.len; ++i) {
      if (terms[i].sign != '+') continue;
      Str base = unwrap_u64_cast(terms[i].expr);
      if (find_candidate(candidates, base) >= 0 || find_existing_ptr(existing_ptrs, base) >= 0) {
        AVec<Term> rest;
        bool self_ref = false;
        for (uint32_t j = 0; j < terms.len; ++j) {
          if (j == i) continue;
          if (contains_ident(terms[j].expr, base)) { self_ref = true; break; }
          if (!rest.push(a, terms[j])) return false;
        }
        if (!self_ref) {
          out.kind = PSRC_COPY;
          out.base = base;
          out.offset_terms = rest.data;
          out.offset_count = rest.len;
          return true;
        }
      }
      if ((base.n >= 2 && base.p[0] == '&' && is_ident_exact(base.slice(1, base.n))) || base.eq_c("sp")) {
        out.kind = PSRC_ADDR;
        return true;
      }
    }
  }
  return false;
}

// ── Pattern helpers shared by analyze & rewrite ─────────────────────────

bool match_step_stmt(Str code, Str X, char& out_op, Str& out_rhs) {
  // ^X\s*([-+])=\s*(.+);$
  if (code.n < X.n + 4 || code.p[code.n - 1] != ';') return false;
  if (!bytes_eq(code.p, X.p, X.n)) return false;
  uint32_t p = X.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2 >= code.n) return false;
  if ((code.p[p] != '+' && code.p[p] != '-') || code.p[p + 1] != '=') return false;
  char op = code.p[p];
  p += 2;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1) return false;
  out_op = op;
  out_rhs = code.slice(p, code.n - 1);
  return true;
}

bool match_inc_dec_stmt(Str code, Str X) {
  // ^(?:(?:\+\+|--)\s*X|X\s*(?:\+\+|--));$
  if (code.n < X.n + 3 || code.p[code.n - 1] != ';') return false;
  Str b = code.slice(0, code.n - 1);
  if ((b.starts_with_c("++") || b.starts_with_c("--"))) {
    uint32_t p = 2;
    while (p < b.n && is_ws(b.p[p])) ++p;
    return b.slice(p, b.n).eq(X);
  }
  if (b.n >= X.n + 2 && bytes_eq(b.p, X.p, X.n)) {
    uint32_t p = X.n;
    while (p < b.n && is_ws(b.p[p])) ++p;
    Str tail = b.slice(p, b.n);
    return tail.eq_c("++") || tail.eq_c("--");
  }
  return false;
}

bool match_assign_stmt(Str code, Str X, Str& out_rhs) {
  // ^X\s*=(?!=)\s*(.+);$
  if (code.n < X.n + 3 || code.p[code.n - 1] != ';') return false;
  if (!bytes_eq(code.p, X.p, X.n)) return false;
  uint32_t p = X.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1 < code.n && code.p[p + 1] == '=')) return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1) return false;
  out_rhs = code.slice(p, code.n - 1);
  return true;
}

bool match_any_assign_stmt(Str code, Str& out_lhs, Str& out_rhs) {
  // ^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$
  if (code.n < 4 || !is_ident_start(code.p[0]) || code.p[code.n - 1] != ';') return false;
  uint32_t p = 1;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str lhs = code.slice(0, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1 < code.n && code.p[p + 1] == '=')) return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1) return false;
  out_lhs = lhs;
  out_rhs = code.slice(p, code.n - 1);
  return true;
}

bool match_return_ident(Str code, Str& out_ident) {
  // ^return\s+([A-Za-z_][A-Za-z0-9_]*);$
  if (code.n < 9 || code.p[code.n - 1] != ';') return false;
  uint32_t p = 0;
  if (!match_kw_ws(code, p, "return")) return false;
  Str id = code.slice(p, code.n - 1);
  if (!is_ident_exact(id)) return false;
  out_ident = id;
  return true;
}

bool match_mem_store_stmt(Str code, Str& out_lhs, Str& out_rhs) {
  // ^(\*\(\s*(?:_QWORD|unsigned\s+__int64|__int64|uint64_t|uint64|uintptr_t)\s*\*\s*\)[^=]+|\*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\[[^\]]+\])\s*=(?!=)\s*([A-Za-z_][A-Za-z0-9_]*);$
  if (code.n < 5 || code.p[code.n - 1] != ';') return false;
  // JS `[^=]+\s*=(?!=)\s*([A-Za-z_][A-Za-z0-9_]*);$`: first `=` only, no `=` in LHS, no trailing ws before `;`
  int32_t eq = code.find_char('=');
  if (eq <= 0 || (static_cast<uint32_t>(eq) + 1 < code.n && code.p[eq + 1] == '=')) return false;
  if (code.p[eq - 1] == '!' || code.p[eq - 1] == '<' || code.p[eq - 1] == '>') return false;
  Str rhs = code.slice(static_cast<uint32_t>(eq) + 1, code.n - 1).trim_start();
  if (!is_ident_exact(rhs)) return false;
  Str lhs = code.slice(0, static_cast<uint32_t>(eq)).trim();
  bool lhs_ok = false;
  if (match_qword_deref_prefix(lhs, false)) {
    // Must have at least 1 char after `)` ([^=]+)
    int32_t cl = match_paren(lhs, 1);
    if (cl > 0 && static_cast<uint32_t>(cl) + 1 < lhs.n) lhs_ok = true;
  } else if (lhs.n >= 2 && lhs.p[0] == '*' && is_ident_exact(lhs.slice(1, lhs.n))) {
    lhs_ok = true;
  } else if (lhs.n >= 4 && is_ident_start(lhs.p[0]) && lhs.p[lhs.n - 1] == ']') {
    uint32_t p = 1;
    while (p < lhs.n && is_ident_char(lhs.p[p])) ++p;
    if (p < lhs.n - 2 && lhs.p[p] == '[') {
      bool ok_br = true;
      for (uint32_t j = p + 1; j < lhs.n - 1; ++j) {
        if (lhs.p[j] == ']') { ok_br = false; break; }
      }
      if (ok_br) lhs_ok = true;
    }
  }
  if (!lhs_ok) return false;
  out_lhs = lhs;
  out_rhs = rhs;
  return true;
}

static bool has_valid_delim_before(Str code, uint32_t pos, bool allow_return, bool allow_excl, bool allow_plus, bool allow_eq) {
  // Trim trailing whitespace before `pos`
  int32_t p = static_cast<int32_t>(pos) - 1;
  while (p >= 0 && is_ws(code.p[p])) --p;
  if (p < 0) return true; // ^
  char c = code.p[p];
  if (c == '(' || c == '?' || c == ':' || c == ',') return true;
  if (allow_excl && c == '!') return true;
  if (allow_plus && c == '+') return true;
  if (allow_eq && c == '=') {
    if (p == 0) return true;
    char prev = code.p[p - 1];
    if (prev != '=' && prev != '!' && prev != '<' && prev != '>') return true;
  }
  if (c == '&' && p > 0 && code.p[p - 1] == '&') return true;
  if (c == '|' && p > 0 && code.p[p - 1] == '|') return true;
  if (allow_return && p >= 5 && pos > static_cast<uint32_t>(p + 1) && is_ws(code.p[p + 1])) {
    // Check `\breturn\s` ending at p+1
    uint32_t rstart = static_cast<uint32_t>(p) - 5;
    if (bytes_eq(code.p + rstart, "return", 6) && (rstart == 0 || !is_word(code.p[rstart - 1]))) {
      return true;
    }
  }
  return false;
}

static bool is_ident_at(Str code, uint32_t i, Str X) {
  return i + X.n <= code.n && code.p[i] == X.p[0] &&
         bytes_eq(code.p + i, X.p, X.n) &&
         (i == 0 || !is_word(code.p[i - 1])) &&
         (i + X.n == code.n || !is_word(code.p[i + X.n]));
}

static bool is_after_expr_delim(Str code, uint32_t p, bool allow_semi, bool allow_plus) {
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return true;
  char c = code.p[p];
  if (c == ')' || c == ',' || c == '?' || c == ':') return true;
  if (allow_semi && c == ';') return true;
  if (allow_plus && c == '+') return true;
  if (p + 1 < code.n && ((c == '&' && code.p[p + 1] == '&') || (c == '|' && code.p[p + 1] == '|'))) return true;
  return false;
}

void collect_null_and_cond_matches(VolatileArena& a, Str code, Str X,
                                   AVec<uint32_t>& out_positions, bool include_map_fail) {
  for (uint32_t i = 0; i < code.n; ++i) {
    if (!is_ident_at(code, i, X)) continue;
    uint32_t after = i + X.n;
    // nullCmp1: ((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)X\b\s*[!=]=\s*0\b(?![xX.])
    if (has_valid_delim_before(code, i, true, true, false, true)) {
      uint32_t q = after;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q + 2 < code.n && (code.p[q] == '=' || code.p[q] == '!') && code.p[q + 1] == '=') {
        q += 2;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && code.p[q] == '0' &&
            (q + 1 == code.n || (!is_word(code.p[q + 1]) && code.p[q + 1] != '.'))) {
          out_positions.push(a, i);
        }
      }
    }
    // nullCmp2: ((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*0\b(?![xX.])\s*[!=]=\s*)X\b(?![\s]*[+\-*/%&|^<>=])
    {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(code.p[p])) --p;
      if (p >= 1 && code.p[p] == '=' && (code.p[p - 1] == '=' || code.p[p - 1] == '!')) {
        p -= 2;
        while (p >= 0 && is_ws(code.p[p])) --p;
        if (p >= 0 && code.p[p] == '0' && (p == 0 || !is_word(code.p[p - 1]))) {
          if (has_valid_delim_before(code, static_cast<uint32_t>(p), false, true, false, true)) {
            uint32_t q = after;
            while (q < code.n && is_ws(code.p[q])) ++q;
            bool bad_next = (q < code.n && (code.p[q] == '+' || code.p[q] == '-' || code.p[q] == '*' ||
                                            code.p[q] == '/' || code.p[q] == '%' || code.p[q] == '&' ||
                                            code.p[q] == '|' || code.p[q] == '^' || code.p[q] == '<' ||
                                            code.p[q] == '>' || code.p[q] == '='));
            if (!bad_next) out_positions.push(a, i);
          }
        }
      }
    }
    // boolNot: ((?:^|[(?:,]|&&|\|\|)\s*!\s*)X\b(?=\s*(?:[),?:]|&&|\|\||$))
    {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(code.p[p])) --p;
      if (p >= 0 && code.p[p] == '!' &&
          has_valid_delim_before(code, static_cast<uint32_t>(p), false, false, false, false) &&
          is_after_expr_delim(code, after, false, false)) {
        out_positions.push(a, i);
      }
    }
    // condBare: (\b(?:if|while)\s*\(\s*)X\b(?=\s*\))
    {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(code.p[p])) --p;
      if (p >= 0 && code.p[p] == '(') {
        --p;
        while (p >= 0 && is_ws(code.p[p])) --p;
        bool is_kw = false;
        if (p >= 1 && code.p[p - 1] == 'i' && code.p[p] == 'f' && (p == 1 || !is_word(code.p[p - 2]))) is_kw = true;
        if (p >= 4 && bytes_eq(code.p + p - 4, "while", 5) && (p == 4 || !is_word(code.p[p - 5]))) is_kw = true;
        if (is_kw) {
          uint32_t q = after;
          while (q < code.n && is_ws(code.p[q])) ++q;
          if (q < code.n && code.p[q] == ')') out_positions.push(a, i);
        }
      }
    }
    // mapFailCmp: ((?:^|[(?:,!]|&&|\|\|)\s*)X\b(?:\s*[!=]=\s*-1ULL\b|\s*\+\s*1\s*[!=]=\s*0\b)
    if (include_map_fail && has_valid_delim_before(code, i, false, true, false, false)) {
      uint32_t q = after;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q + 2 < code.n && (code.p[q] == '=' || code.p[q] == '!') && code.p[q + 1] == '=') {
        q += 2;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (code.slice(q, code.n).starts_with_c("-1ULL") && (q + 5 == code.n || !is_word(code.p[q + 5]))) {
          out_positions.push(a, i);
        }
      } else if (q < code.n && code.p[q] == '+') {
        ++q;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && code.p[q] == '1') {
          ++q;
          while (q < code.n && is_ws(code.p[q])) ++q;
          if (q + 2 < code.n && (code.p[q] == '=' || code.p[q] == '!') && code.p[q + 1] == '=') {
            q += 2;
            while (q < code.n && is_ws(code.p[q])) ++q;
            if (q < code.n && code.p[q] == '0' && (q + 1 == code.n || !is_word(code.p[q + 1]))) {
              out_positions.push(a, i);
            }
          }
        }
      }
    }
  }
}

static bool match_cmp_op_fwd(Str code, uint32_t p, uint32_t& out_end) {
  if (p + 1 < code.n && ((code.p[p] == '=' && code.p[p + 1] == '=') ||
                         (code.p[p] == '!' && code.p[p + 1] == '=') ||
                         (code.p[p] == '<' && code.p[p + 1] == '=') ||
                         (code.p[p] == '>' && code.p[p + 1] == '='))) {
    out_end = p + 2;
    return true;
  }
  if (p < code.n && (code.p[p] == '<' || code.p[p] == '>')) {
    out_end = p + 1;
    return true;
  }
  return false;
}

static bool match_cmp_op_bwd(Str code, int32_t p, int32_t& out_before) {
  if (p < 0) return false;
  if (p >= 1 && code.p[p] == '=' &&
      (code.p[p - 1] == '=' || code.p[p - 1] == '!' || code.p[p - 1] == '<' || code.p[p - 1] == '>')) {
    out_before = p - 2;
    return true;
  }
  if (code.p[p] == '<' || code.p[p] == '>') {
    out_before = p - 1;
    return true;
  }
  return false;
}

void collect_ptr_cmp_matches(VolatileArena& a, Str code, Str X,
                             AVec<uint32_t>& out_at, AVec<Str>& out_other) {
  for (uint32_t i = 0; i < code.n; ++i) {
    if (!is_ident_at(code, i, X)) continue;
    uint32_t after = i + X.n;
    // ptrCmpL: ((?:^|[(?:,!]|&&|\|\||(?<![=!<>])=)\s*)X\b\s*(==|!=|<|<=|>|>=)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*(?:[),?:;]|&&|\|\||$))
    if (has_valid_delim_before(code, i, false, true, false, true)) {
      uint32_t q = after;
      while (q < code.n && is_ws(code.p[q])) ++q;
      uint32_t op_end = 0;
      if (match_cmp_op_fwd(code, q, op_end)) {
        q = op_end;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && is_ident_start(code.p[q])) {
          uint32_t os = q;
          while (q < code.n && is_ident_char(code.p[q])) ++q;
          if (is_after_expr_delim(code, q, true, false)) {
            out_at.push(a, i);
            out_other.push(a, code.slice(os, q));
          }
        }
      }
    }
    // ptrCmpR: ((?:^|[(?:,!]|&&|\|\||(?<![=!<>])=)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:==|!=|<|<=|>|>=)\s*)X\b(?=\s*(?:[),?:;]|&&|\|\||$))
    if (is_after_expr_delim(code, after, true, false)) {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(code.p[p])) --p;
      int32_t before_op = 0;
      if (match_cmp_op_bwd(code, p, before_op)) {
        p = before_op;
        while (p >= 0 && is_ws(code.p[p])) --p;
        int32_t oe = p + 1;
        while (p >= 0 && is_ident_char(code.p[p])) --p;
        int32_t os = p + 1;
        if (os < oe && is_ident_start(code.p[os]) &&
            has_valid_delim_before(code, static_cast<uint32_t>(os), false, true, false, true)) {
          out_at.push(a, i);
          out_other.push(a, code.slice(static_cast<uint32_t>(os), static_cast<uint32_t>(oe)));
        }
      }
    }
  }
}

void collect_ptr_sub_matches(VolatileArena& a, Str code, Str X,
                             AVec<uint32_t>& out_at, AVec<Str>& out_other) {
  for (uint32_t i = 0; i < code.n; ++i) {
    if (!is_ident_at(code, i, X)) continue;
    uint32_t after = i + X.n;
    // ptrSubL: ((?:^|[(?:,!+]|&&|\|\||(?<![=!<>])=)\s*)X\b\s*-\s*([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*(?:[),?:;+]|&&|\|\||$))
    if (has_valid_delim_before(code, i, false, true, true, true)) {
      uint32_t q = after;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q < code.n && code.p[q] == '-' && (q + 1 >= code.n || (code.p[q + 1] != '-' && code.p[q + 1] != '>' && code.p[q + 1] != '='))) {
        ++q;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && is_ident_start(code.p[q])) {
          uint32_t os = q;
          while (q < code.n && is_ident_char(code.p[q])) ++q;
          if (is_after_expr_delim(code, q, true, true)) {
            out_at.push(a, i);
            out_other.push(a, code.slice(os, q));
          }
        }
      }
    }
    // ptrSubR: ((?:^|[(?:,!+]|&&|\|\||(?<![=!<>])=)\s*([A-Za-z_][A-Za-z0-9_]*)\s*-\s*)X\b(?=\s*(?:[),?:;+]|&&|\|\||$))
    if (is_after_expr_delim(code, after, true, true)) {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(code.p[p])) --p;
      if (p >= 0 && code.p[p] == '-' && (p == 0 || code.p[p - 1] != '-')) {
        --p;
        while (p >= 0 && is_ws(code.p[p])) --p;
        int32_t oe = p + 1;
        while (p >= 0 && is_ident_char(code.p[p])) --p;
        int32_t os = p + 1;
        if (os < oe && is_ident_start(code.p[os]) &&
            has_valid_delim_before(code, static_cast<uint32_t>(os), false, true, true, true)) {
          out_at.push(a, i);
          out_other.push(a, code.slice(static_cast<uint32_t>(os), static_cast<uint32_t>(oe)));
        }
      }
    }
  }
}

static bool is_char_sub_call_fn(Str fn) {
  return fn.eq_c("stpcpy") || fn.eq_c("stpncpy") || fn.eq_c("strchr") || fn.eq_c("strrchr") ||
         fn.eq_c("strstr") || fn.eq_c("strpbrk") || fn.eq_c("memchr") || fn.eq_c("memrchr");
}

void collect_char_call_sub_matches(VolatileArena& a, Str code, Str X, AVec<uint32_t>& out_at) {
  // ((?:\(\s*unsigned\s+__int64\s*\)\s*)?(?:stpcpy|stpncpy|strchr|strrchr|strstr|strpbrk|memchr|memrchr)\s*\([^;]*\)\s*-\s*)X\b(?=\s*(?:[),?:;+]|&&|\|\||$))
  for (uint32_t i = 0; i < code.n; ++i) {
    if (!is_ident_at(code, i, X)) continue;
    uint32_t after = i + X.n;
    if (!is_after_expr_delim(code, after, true, true)) continue;
    int32_t p = static_cast<int32_t>(i) - 1;
    while (p >= 0 && is_ws(code.p[p])) --p;
    if (p < 0 || code.p[p] != '-') continue;
    --p;
    while (p >= 0 && is_ws(code.p[p])) --p;
    if (p < 0 || code.p[p] != ')') continue;
    // Scan backwards without crossing ';' to find matching char-ret call `fn(`
    bool matched = false;
    for (int32_t q = p - 1; q >= 0 && code.p[q] != ';'; --q) {
      if (code.p[q] == '(') {
        int32_t fe = q - 1;
        while (fe >= 0 && is_ws(code.p[fe])) --fe;
        int32_t fs = fe;
        while (fs >= 0 && is_ident_char(code.p[fs])) --fs;
        ++fs;
        if (fs <= fe && is_char_sub_call_fn(code.slice(static_cast<uint32_t>(fs), static_cast<uint32_t>(fe + 1)))) {
          matched = true;
          break;
        }
      }
    }
    if (matched) out_at.push(a, i);
  }
}

bool has_addr_of(Str code, Str name) {
  // (?<!&)&(?!&)[\s(]*name\b
  for (uint32_t i = 0; i < code.n; ++i) {
    if (code.p[i] != '&') continue;
    if (i + 1 < code.n && code.p[i + 1] == '&') { ++i; continue; }
    if (i > 0 && code.p[i - 1] == '&') continue;
    uint32_t q = i + 1;
    while (q < code.n && (is_ws(code.p[q]) || code.p[q] == '(')) ++q;
    if (q + name.n <= code.n && bytes_eq(code.p + q, name.p, name.n) &&
        (q + name.n == code.n || !is_word(code.p[q + name.n]))) {
      return true;
    }
  }
  return false;
}

bool has_bracket_ident(Str text, Str name) {
  // \[[^\]]*\bname\b[^\]]*\]
  for (uint32_t i = 0; i < text.n; ++i) {
    if (text.p[i] != '[') continue;
    uint32_t j = i + 1;
    while (j < text.n && text.p[j] != ']') ++j;
    if (j >= text.n) break;
    if (text.slice(i + 1, j).has_word(name)) return true;
    i = j;
  }
  return false;
}

bool has_plus_pair(Str text, Str a_name, Str b_name) {
  // \bA\s*\+\s*B\b|\bB\s*\+\s*A\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (text.p[i] != '+') continue;
    // Check LHS word ending before +
    int32_t p = static_cast<int32_t>(i) - 1;
    while (p >= 0 && is_ws(text.p[p])) --p;
    int32_t le = p + 1;
    while (p >= 0 && is_word(text.p[p])) --p;
    int32_t ls = p + 1;
    Str lhs = text.slice(static_cast<uint32_t>(ls), static_cast<uint32_t>(le));
    // Check RHS word starting after +
    uint32_t q = i + 1;
    while (q < text.n && is_ws(text.p[q])) ++q;
    uint32_t rs = q;
    while (q < text.n && is_word(text.p[q])) ++q;
    Str rhs = text.slice(rs, q);
    if ((lhs.eq(a_name) && rhs.eq(b_name)) || (lhs.eq(b_name) && rhs.eq(a_name))) return true;
  }
  return false;
}

} // namespace hex_pointers
