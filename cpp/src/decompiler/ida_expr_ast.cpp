#include "ida_expr_ast.hpp"

namespace hex_expr {

namespace {

static bool in_list(Str s, const char* const* list, uint32_t count) {
  for (uint32_t i = 0; i < count; ++i) {
    if (s.eq_c(list[i])) return true;
  }
  return false;
}

static constexpr const char* kTypeTokens[] = {
  "unsigned", "signed", "const", "volatile", "struct", "union", "enum", "void",
  "char", "short", "int", "long", "float", "double", "bool", "_Bool",
  "__int8", "__int16", "__int32", "__int64", "__int128",
  "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD",
  "uint64", "uint32", "uint16", "uint8", "uint128",
  "int64", "int32", "int16", "int8", "int128",
  "id", "SEL", "Class", "BOOL", "__fastcall", "__cdecl",
};

static constexpr const char* kVoidPtrCalls[] = {
  "free", "memcpy", "memmove", "memset", "memcmp", "memchr", "bzero", "bcopy",
  "realloc", "qsort", "bsearch", "munmap", "mprotect", "pthread_setspecific",
  "fread", "fwrite", "read", "write", "send", "recv", "sendto", "recvfrom", "shmdt",
};

static constexpr const char* kCharPtrCalls[] = {
  "puts", "fputs", "perror", "strlen", "strnlen", "strcmp", "strncmp",
  "strcasecmp", "strncasecmp", "strcoll", "strcpy", "stpcpy", "strncpy",
  "strcat", "strncat", "strchr", "strrchr", "strstr", "strpbrk", "strspn",
  "strcspn", "strtok", "strtok_r", "strdup", "strndup", "strxfrm", "fopen",
  "remove", "rename", "getenv", "system", "atoi", "atol", "atoll", "atof",
  "strtol", "strtoll", "strtoul", "strtoull", "strtod", "strtof", "strtold",
};

static constexpr const char* kVarargsCalls[] = {
  "printf", "fprintf", "sprintf", "snprintf", "dprintf", "scanf", "fscanf",
  "sscanf", "syslog", "open", "openat", "fcntl", "ioctl", "execl", "execlp",
  "execle", "prctl", "syscall", "err", "errx", "warn", "warnx", "NSLog",
  "objc_msgSend", "__printf_chk", "__fprintf_chk", "__sprintf_chk", "__snprintf_chk",
};

static constexpr const char* kPrintfVarargsCalls[] = {
  "printf", "fprintf", "sprintf", "snprintf", "dprintf", "syslog", "err",
  "errx", "warn", "warnx", "NSLog", "__printf_chk", "__fprintf_chk",
  "__sprintf_chk", "__snprintf_chk",
};

static constexpr const char* kZeroEqIntCalls[] = {
  "mprotect", "munmap", "mlock", "munlock", "msync",
  "pthread_mutex_lock", "pthread_mutex_unlock", "pthread_mutex_init",
  "pthread_mutex_destroy", "pthread_cond_wait", "pthread_cond_signal",
  "pthread_cond_broadcast",
};

static constexpr const char* kKnownIntRetCalls[] = {
  "strcmp", "strncmp", "memcmp", "printf", "fprintf", "sprintf", "snprintf",
  "vprintf", "vfprintf", "vsprintf", "vsnprintf", "scanf", "fscanf", "sscanf",
  "puts", "fputs", "fputc", "putc", "putchar", "fgetc", "getc", "getchar",
  "ungetc", "fclose", "fflush", "fseek", "fgetpos", "fsetpos", "feof", "ferror",
  "remove", "rename", "atoi", "abs", "rand", "system",
  "isalpha", "isdigit", "isalnum", "isspace", "isupper", "islower", "isxdigit",
  "ispunct", "isprint", "isgraph", "iscntrl", "isblank", "tolower", "toupper",
};

static constexpr const char* kNeonBases[] = {
  "vadd", "vsub", "vmul", "vand", "vorr", "veor", "vbic", "vmin", "vmax",
  "vabs", "vneg", "vshl", "vshr", "vmov", "vdup", "vzip", "vuzp", "vtrn",
  "vext", "vrev", "vtbl", "vcnt", "vclz", "vcls",
};

static bool is_suffix_upper_word(Str s) {
  // /_t$|^_[A-Z]+WORD$|^_BOOL\d$/
  if (s.ends_with_c("_t")) return true;
  if (s.n >= 6u && s.p[0] == '_' && s.ends_with_c("WORD")) {
    bool all_up = true;
    for (uint32_t i = 1u; i + 4u < s.n; ++i) {
      if (s.p[i] < 'A' || s.p[i] > 'Z') { all_up = false; break; }
    }
    if (all_up && s.n > 5u) return true;
  }
  if (s.n == 6u && bytes_eq(s.p, "_BOOL", 5u) && is_digit(s.p[5])) return true;
  return false;
}

static bool is_ctrl_prefix(Str s) {
  static constexpr const char* kCtrl[] = {
    "if", "while", "for", "do", "switch", "else", "case", "default"
  };
  uint32_t i = 0u;
  while (i < s.n && is_word(s.p[i])) ++i;
  if (i == 0u) return false;
  return in_list(s.slice(0u, i), kCtrl, 8u);
}

static bool is_no_expr_line(Str s) {
  // /^(\{|\}|\}\s*else\s*\{|else\s*\{|do\s*\{|break;|continue;|return;|goto\s+\w+;|[A-Za-z_]\w*:|case\s+[-\w]+:|default:)$/
  if (s.eq_c("{") || s.eq_c("}") || s.eq_c("break;") || s.eq_c("continue;") ||
      s.eq_c("return;") || s.eq_c("default:")) {
    return true;
  }
  if (s.starts_with_c("}")) {
    Str r = s.slice(1u, s.n).trim_start();
    if (r.starts_with_c("else")) {
      Str r2 = r.slice(4u, r.n).trim_start();
      if (r2.eq_c("{")) return true;
    }
  }
  if (s.starts_with_c("else")) {
    Str r = s.slice(4u, s.n).trim_start();
    if (r.eq_c("{")) return true;
  }
  if (s.starts_with_c("do")) {
    Str r = s.slice(2u, s.n).trim_start();
    if (r.eq_c("{")) return true;
  }
  if (s.starts_with_c("goto") && s.n > 5u && is_ws(s.p[4])) {
    Str r = s.slice(4u, s.n).trim_start();
    if (r.n >= 2u && r.p[r.n - 1u] == ';') {
      bool ok = true;
      for (uint32_t i = 0u; i + 1u < r.n; ++i) {
        if (!is_word(r.p[i])) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  if (s.starts_with_c("case") && s.n > 5u && is_ws(s.p[4])) {
    Str r = s.slice(4u, s.n).trim_start();
    if (r.n >= 2u && r.p[r.n - 1u] == ':') {
      bool ok = true;
      for (uint32_t i = 0u; i + 1u < r.n; ++i) {
        if (!(is_word(r.p[i]) || r.p[i] == '-')) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  if (s.n >= 2u && is_ident_start(s.p[0]) && s.p[s.n - 1u] == ':') {
    bool ok = true;
    for (uint32_t i = 1u; i + 1u < s.n; ++i) {
      if (!is_word(s.p[i])) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

static int bin_prec(Str op) {
  if (op.eq_c("||")) return 4;
  if (op.eq_c("&&")) return 5;
  if (op.eq_c("|"))  return 6;
  if (op.eq_c("^"))  return 7;
  if (op.eq_c("&"))  return 8;
  if (op.eq_c("==") || op.eq_c("!=")) return 9;
  if (op.eq_c("<") || op.eq_c(">") || op.eq_c("<=") || op.eq_c(">=")) return 10;
  if (op.eq_c("<<") || op.eq_c(">>")) return 11;
  if (op.eq_c("+") || op.eq_c("-")) return 12;
  if (op.eq_c("*") || op.eq_c("/") || op.eq_c("%")) return 13;
  return 0;
}

static int node_prec(const ExprNode& n) {
  switch (n.kind) {
    case NK_ASG:  return 2;
    case NK_TERN: return 3;
    case NK_BIN:  return bin_prec(n.text);
    case NK_CAST:
    case NK_UN:   return 15;
    default:      return 16;
  }
}

enum OpFamily : uint8_t { FAM_OTHER = 0, FAM_SHIFT, FAM_BIT, FAM_LOGIC };

static OpFamily op_family(Str op) {
  if (op.eq_c("<<") || op.eq_c(">>")) return FAM_SHIFT;
  if (op.eq_c("&") || op.eq_c("|") || op.eq_c("^")) return FAM_BIT;
  if (op.eq_c("&&") || op.eq_c("||")) return FAM_LOGIC;
  return FAM_OTHER;
}

// Normalize cast type text identically to JS ida-expr.js L339-343
static Str normalize_cast_type(VolatileArena& arena, const HexExprToken* toks,
                               uint32_t from, uint32_t to, Str src) {
  StrBuf raw;
  for (uint32_t k = from; k < to; ++k) {
    if (k > from) raw.push_ch(arena, ' ');
    raw.push_str(arena, src.slice(toks[k].off, toks[k].off + toks[k].len));
  }
  Str r = raw.view();
  if (r.find_c("( *") >= 0) {
    // Exact JS L343 chain:
    // .replace(/\(\s*\*\s*\)\s*\(/g, '(*)(')
    // .replace(/\s*,\s*/g, ', ')
    // .replace(/\(\s+/g, '(')
    // .replace(/\s+\)/g, ')')
    // .replace(/\s+\*/g, ' *')
    // .replace(/\* \*/g, '**')
    // .replace(/\* \(\*\)/g, '*(*)')
    // .trim()
    auto rep_str = [&](Str in, auto&& fn) -> Str {
      StrBuf out;
      fn(in, out);
      return out.view();
    };
    Str s = r;
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (in.p[i] == '(') {
          uint32_t j = i + 1u;
          while (j < in.n && is_ws(in.p[j])) ++j;
          if (j < in.n && in.p[j] == '*') {
            ++j;
            while (j < in.n && is_ws(in.p[j])) ++j;
            if (j < in.n && in.p[j] == ')') {
              ++j;
              while (j < in.n && is_ws(in.p[j])) ++j;
              if (j < in.n && in.p[j] == '(') {
                out.push_c(arena, "(*)(");
                i = j + 1u;
                continue;
              }
            }
          }
        }
        out.push_ch(arena, in.p[i++]);
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        uint32_t j = i;
        while (j < in.n && is_ws(in.p[j])) ++j;
        if (j < in.n && in.p[j] == ',') {
          ++j;
          while (j < in.n && is_ws(in.p[j])) ++j;
          out.push_c(arena, ", ");
          i = j;
        } else {
          out.push_ch(arena, in.p[i++]);
        }
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (in.p[i] == '(') {
          out.push_ch(arena, '(');
          ++i;
          while (i < in.n && is_ws(in.p[i])) ++i;
        } else {
          out.push_ch(arena, in.p[i++]);
        }
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (is_ws(in.p[i])) {
          uint32_t j = i;
          while (j < in.n && is_ws(in.p[j])) ++j;
          if (j < in.n && in.p[j] == ')') {
            out.push_ch(arena, ')');
            i = j + 1u;
            continue;
          }
        }
        out.push_ch(arena, in.p[i++]);
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (is_ws(in.p[i])) {
          uint32_t j = i;
          while (j < in.n && is_ws(in.p[j])) ++j;
          if (j < in.n && in.p[j] == '*') {
            out.push_c(arena, " *");
            i = j + 1u;
            continue;
          }
        }
        out.push_ch(arena, in.p[i++]);
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (i + 3u <= in.n && in.p[i] == '*' && in.p[i + 1u] == ' ' && in.p[i + 2u] == '*') {
          out.push_c(arena, "**");
          i += 3u;
        } else {
          out.push_ch(arena, in.p[i++]);
        }
      }
    });
    s = rep_str(s, [&](Str in, StrBuf& out) {
      for (uint32_t i = 0u; i < in.n; ) {
        if (i + 5u <= in.n && bytes_eq(in.p + i, "* (*)", 5u)) {
          out.push_c(arena, "*(*)");
          i += 5u;
        } else {
          out.push_ch(arena, in.p[i++]);
        }
      }
    });
    return s.trim();
  }

  // Normal cast: rawType.replace(/\s*\*\s*/g, ' *').replace(/\* \*/g, '**').replace(/\s+\*/g, ' *').trim()
  StrBuf s1;
  for (uint32_t i = 0u; i < r.n; ) {
    uint32_t j = i;
    while (j < r.n && is_ws(r.p[j])) ++j;
    if (j < r.n && r.p[j] == '*') {
      ++j;
      while (j < r.n && is_ws(r.p[j])) ++j;
      s1.push_c(arena, " *");
      i = j;
    } else {
      s1.push_ch(arena, r.p[i++]);
    }
  }
  Str v1 = s1.view();
  StrBuf s2;
  for (uint32_t i = 0u; i < v1.n; ) {
    if (i + 3u <= v1.n && v1.p[i] == '*' && v1.p[i + 1u] == ' ' && v1.p[i + 2u] == '*') {
      s2.push_c(arena, "**");
      i += 3u;
    } else {
      s2.push_ch(arena, v1.p[i++]);
    }
  }
  Str v2 = s2.view();
  StrBuf s3;
  for (uint32_t i = 0u; i < v2.n; ) {
    if (is_ws(v2.p[i])) {
      uint32_t j = i;
      while (j < v2.n && is_ws(v2.p[j])) ++j;
      if (j < v2.n && v2.p[j] == '*') {
        s3.push_c(arena, " *");
        i = j + 1u;
        continue;
      }
    }
    s3.push_ch(arena, v2.p[i++]);
  }
  return s3.view().trim();
}

// C8-003 (test_part3_c8_native.cpp): the ';' in s[i] != ';' and the
// semicolon in find("a\";b") belong to literals, not the for header.
static bool skip_literal(Str text, uint32_t& pos) {
  const uint32_t start = pos;
  const char quote = text.p[pos++];
  while (pos < text.n) {
    const char ch = text.p[pos++];
    if (ch == quote) return quote == '"' || pos - start > 2u;
    if (ch == '\\' && pos < text.n) ++pos;
    else if (ch == '\n' || ch == '\r') return false;
  }
  return false;
}

static bool split_for_parts(Str text, Str parts[3]) {
  uint32_t start = 0u, count = 0u;
  for (uint32_t p = 0u; p < text.n;) {
    const char ch = text.p[p];
    if (ch == '\'' || ch == '"') {
      if (!skip_literal(text, p)) return false;
      continue;
    }
    if (ch == ';') {
      if (count == 2u) return false;
      parts[count++] = text.slice(start, p).trim();
      start = p + 1u;
    }
    ++p;
  }
  if (count != 2u) return false;
  parts[2] = text.slice(start, text.n).trim();
  return true;
}

// The shared tokenizer has no character-constant token. Keep those spans
// as C integer literals and tokenize the intervening text unchanged.
static int32_t tokenize_ast(Str text, HexExprToken* toks, uint32_t cap) {
  if (text.find_char('\'') < 0) return hex_expr_tokenize(text.p, text.n, toks, cap);
  uint32_t start = 0u, count = 0u;
  auto tokenize_span = [&](uint32_t end) {
    int32_t n = hex_expr_tokenize(text.p + start, end - start, toks + count, cap - count);
    if (n < 0) return false;
    for (int32_t j = 0; j < n; ++j) toks[count++].off += start;
    return true;
  };
  for (uint32_t p = 0u; p < text.n;) {
    const char ch = text.p[p];
    if (ch != '"' && ch != '\'') { ++p; continue; }
    const uint32_t begin = p;
    if (!skip_literal(text, p)) return HEX_EXPR_ERR_PARSE;
    if (ch == '"') continue;
    if (!tokenize_span(begin) || count >= cap) return HEX_EXPR_ERR_PARSE;
    toks[count++] = {begin, p - begin, HEX_EXPR_TOK_NUM};
    start = p;
  }
  if (!tokenize_span(text.n)) return HEX_EXPR_ERR_PARSE;
  return static_cast<int32_t>(count);
}

struct Parser {
  AstPool& pool;
  Str src;
  const HexExprToken* toks;
  uint32_t ntoks;
  uint32_t i = 0u;
  IsVarFn is_var;
  void* ctx;
  bool err = false;

  Str tok_str(uint32_t idx) const {
    return src.slice(toks[idx].off, toks[idx].off + toks[idx].len);
  }
  bool at_end() const { return i >= ntoks; }
  bool is_op(const char* op, uint32_t off = 0u) const {
    return (i + off) < ntoks && toks[i + off].kind == HEX_EXPR_TOK_OP &&
           tok_str(i + off).eq_c(op);
  }
  bool take_op(const char* op) {
    if (!is_op(op)) { err = true; return false; }
    ++i;
    return true;
  }
  uint32_t checked(uint32_t id) {
    if (id == kNoNode) err = true;
    return id;
  }

  int32_t type_ahead() const {
    if (!is_op("(")) return -1;
    uint32_t j = i + 1u;
    uint32_t words = 0u, plain = 0u;
    while (j < ntoks && toks[j].kind == HEX_EXPR_TOK_ID) {
      Str v = tok_str(j);
      // C8-003: a local named foo does not hide the tag in sizeof(struct foo).
      // See check_expressions in test_part3_c8_native.cpp.
      const Str prev = j > i + 1u ? tok_str(j - 1u) : Str{};
      const bool tag = prev.eq_c("struct") || prev.eq_c("union") || prev.eq_c("enum");
      if (!tag && is_var && is_var(ctx, v)) break;
      if (is_type_token(v) || is_suffix_upper_word(v) || tag) {
        ++words;
        ++j;
      } else if (v.find_c("::") < 0 && !is_hexlit_name(v)) {
        ++plain;
        ++j;
      } else {
        break;
      }
    }
    if (words == 0u && plain == 0u) return -1;
    uint32_t stars = 0u;
    while (j < ntoks && toks[j].kind == HEX_EXPR_TOK_OP && tok_str(j).eq_c("*")) {
      ++stars; ++j;
    }
    // Function-pointer cast: T (*)(...)
    if (j < ntoks && toks[j].kind == HEX_EXPR_TOK_OP && tok_str(j).eq_c("(") &&
        j + 1u < ntoks && toks[j + 1u].kind == HEX_EXPR_TOK_OP && tok_str(j + 1u).eq_c("*")) {
      uint32_t k = j + 1u;
      while (k < ntoks && toks[k].kind == HEX_EXPR_TOK_OP && tok_str(k).eq_c("*")) ++k;
      if (k < ntoks && toks[k].kind == HEX_EXPR_TOK_OP && tok_str(k).eq_c(")") &&
          k + 1u < ntoks && toks[k + 1u].kind == HEX_EXPR_TOK_OP && tok_str(k + 1u).eq_c("(")) {
        int32_t d = 1;
        k += 2u;
        while (k < ntoks && d > 0) {
          if (toks[k].kind == HEX_EXPR_TOK_OP) {
            Str ov = tok_str(k);
            if (ov.eq_c("(")) ++d;
            else if (ov.eq_c(")")) --d;
          }
          ++k;
        }
        if (d == 0 && k < ntoks && toks[k].kind == HEX_EXPR_TOK_OP && tok_str(k).eq_c(")")) {
          return static_cast<int32_t>(k);
        }
      }
      return -1;
    }
    if (plain > 0u && !(stars > 0u && plain + words <= 3u)) return -1;
    return (j < ntoks && toks[j].kind == HEX_EXPR_TOK_OP && tok_str(j).eq_c(")"))
        ? static_cast<int32_t>(j) : -1;
  }

  uint32_t primary(uint32_t depth) {
    if (err || depth > kMaxDepth || at_end()) { err = true; return kNoNode; }
    if (is_op("(")) {
      ++i;
      uint32_t e = parse_assign(depth + 1u);
      if (err || !take_op(")")) return kNoNode;
      return e;
    }
    const HexExprToken& t = toks[i];
    Str tv = tok_str(i);
    if (t.kind == HEX_EXPR_TOK_NUM) {
      ++i;
      return checked(pool.make_num(tv));
    }
    if (t.kind == HEX_EXPR_TOK_FNUM) {
      ++i;
      return checked(pool.make_fnum(tv));
    }
    if (t.kind == HEX_EXPR_TOK_STR) {
      ++i;
      ExprNode n;
      n.kind = NK_STR;
      n.text = tv;
      return checked(pool.add(n));
    }
    if (t.kind == HEX_EXPR_TOK_ID) {
      if (is_type_token(tv) && !tv.eq_c("id")) { err = true; return kNoNode; }
      ++i;
      ExprNode n;
      n.kind = NK_ID;
      n.text = tv;
      return checked(pool.add(n));
    }
    err = true;
    return kNoNode;
  }

  uint32_t postfix(uint32_t depth) {
    uint32_t e = primary(depth);
    while (!err && !at_end()) {
      if (is_op("(")) {
        ++i;
        AVec<uint32_t> args;
        if (!is_op(")")) {
          while (!err) {
            uint32_t a = parse_assign(depth + 1u);
            if (err) return kNoNode;
            if (!args.push(pool.arena, a)) { err = true; return kNoNode; }
            if (is_op(",")) { ++i; continue; }
            break;
          }
        }
        if (err || !take_op(")")) return kNoNode;
        uint32_t aoff = pool.call_args.len;
        for (uint32_t k = 0u; k < args.len; ++k) {
          if (!pool.call_args.push(pool.arena, args[k])) { err = true; return kNoNode; }
        }
        ExprNode n;
        n.kind = NK_CALL;
        n.a = e;
        n.b = aoff;
        n.c = args.len;
        e = checked(pool.add(n));
      } else if (is_op("[")) {
        ++i;
        uint32_t idx = parse_assign(depth + 1u);
        if (err || !take_op("]")) return kNoNode;
        ExprNode n;
        n.kind = NK_IDX;
        n.a = e;
        n.b = idx;
        e = checked(pool.add(n));
      } else if (is_op(".") || is_op("->")) {
        Str op = tok_str(i++);
        if (at_end() || toks[i].kind != HEX_EXPR_TOK_ID) { err = true; return kNoNode; }
        Str mname = tok_str(i++);
        ExprNode n;
        n.kind = NK_MEM;
        n.text = mname;
        n.a = e;
        n.flags = op.eq_c("->") ? 1u : 0u;
        e = checked(pool.add(n));
      } else if (is_op("++") || is_op("--")) {
        Str op = tok_str(i++);
        ExprNode n;
        n.kind = NK_POST;
        n.text = op;
        n.a = e;
        e = checked(pool.add(n));
      } else {
        break;
      }
    }
    return e;
  }

  uint32_t unary(uint32_t depth) {
    if (err || depth > kMaxDepth) { err = true; return kNoNode; }
    int32_t close = type_ahead();
    if (close >= 0) {
      Str norm = normalize_cast_type(pool.arena, toks, i + 1u, static_cast<uint32_t>(close), src);
      i = static_cast<uint32_t>(close) + 1u;
      uint32_t sub = unary(depth + 1u);
      if (err) return kNoNode;
      return checked(pool.make_cast(norm, sub));
    }
    if (!at_end() && toks[i].kind == HEX_EXPR_TOK_OP) {
      Str op = tok_str(i);
      if (op.eq_c("-") || op.eq_c("+") || op.eq_c("~") || op.eq_c("!") ||
          op.eq_c("*") || op.eq_c("&") || op.eq_c("++") || op.eq_c("--")) {
        ++i;
        uint32_t sub = unary(depth + 1u);
        if (err) return kNoNode;
        return checked(pool.make_un(op, sub));
      }
    }
    if (!at_end() && toks[i].kind == HEX_EXPR_TOK_ID && tok_str(i).eq_c("sizeof")) {
      ++i;
      // C8-003 (test_part3_c8_native.cpp): validate sizeof(struct foo),
      // sizeof(void *) and sizeof(x + 1), keeping the unevaluated operand
      // verbatim so later passes cannot fold away a type-changing cast.
      // PR #10201 (test_sizeof_dependencies). Keep x + 1 for the use
      // walker too. A narrower x would change sizeof(x + 1) from 8 to 4.
      const int32_t type_end = type_ahead();
      if (!take_op("(") || at_end()) { err = true; return kNoNode; }
      const uint32_t begin = toks[i].off;
      ExprNode n;
      n.kind = NK_SIZEOF;
      if (type_end >= 0) {
        i = static_cast<uint32_t>(type_end);
      } else {
        n.a = parse_assign(depth + 1u);
      }
      if (err || !take_op(")")) return kNoNode;
      n.text = src.slice(begin, toks[i - 1u].off).trim();
      return checked(pool.add(n));
    }
    return postfix(depth);
  }

  uint32_t binary(int min_p, uint32_t depth) {
    uint32_t l = unary(depth);
    while (!err && !at_end() && toks[i].kind == HEX_EXPR_TOK_OP) {
      Str op = tok_str(i);
      int p = bin_prec(op);
      if (p == 0 || p < min_p) break;
      ++i;
      uint32_t r = binary(p + 1, depth + 1u);
      if (err) return kNoNode;
      l = checked(pool.make_bin(op, l, r));
    }
    return l;
  }

  uint32_t ternary(uint32_t depth) {
    uint32_t c = binary(4, depth);
    if (!err && is_op("?")) {
      ++i;
      uint32_t a = parse_assign(depth + 1u);
      if (err || !take_op(":")) return kNoNode;
      uint32_t b = ternary(depth + 1u);
      if (err) return kNoNode;
      return checked(pool.make_tern(c, a, b));
    }
    return c;
  }

  uint32_t parse_assign(uint32_t depth) {
    if (err || depth > kMaxDepth) { err = true; return kNoNode; }
    uint32_t l = ternary(depth);
    if (!err && !at_end() && toks[i].kind == HEX_EXPR_TOK_OP && is_assign_op(tok_str(i))) {
      // Guard (REG-TYPED-DECL-AS-PRODUCT): `hex_s_1 *s = (hex_s_1 *)v;` nested in
      // a block read as the product `hex_s_1 * s` being assigned, and came out
      // as `(hex_s_1 * s) = ...`. No operator result is an lvalue, so such text
      // is not an expression. Mirrors ida-expr.js; regression:
      // tests/decompiler/ida-nested-typed-decl.test.mjs
      if (l == kNoNode || pool.nodes[l].kind == NK_BIN || pool.nodes[l].kind == NK_TERN) {
        err = true;
        return kNoNode;
      }
      Str op = tok_str(i++);
      uint32_t r = parse_assign(depth + 1u);
      if (err) return kNoNode;
      return checked(pool.make_asg(op, l, r));
    }
    return l;
  }
};

} // namespace

// ----------------------------------------------------------------------------
// Static table lookups
// ----------------------------------------------------------------------------
bool is_type_token(Str s) { return in_list(s, kTypeTokens, sizeof(kTypeTokens) / sizeof(kTypeTokens[0])); }
bool is_void_ptr_call(Str s) { return in_list(s, kVoidPtrCalls, sizeof(kVoidPtrCalls) / sizeof(kVoidPtrCalls[0])); }
bool is_char_ptr_call(Str s) { return in_list(s, kCharPtrCalls, sizeof(kCharPtrCalls) / sizeof(kCharPtrCalls[0])); }
bool is_varargs_call(Str s) { return in_list(s, kVarargsCalls, sizeof(kVarargsCalls) / sizeof(kVarargsCalls[0])); }
bool is_printf_varargs_call(Str s) { return in_list(s, kPrintfVarargsCalls, sizeof(kPrintfVarargsCalls) / sizeof(kPrintfVarargsCalls[0])); }
bool is_zero_eq_int_call(Str s) { return in_list(s, kZeroEqIntCalls, sizeof(kZeroEqIntCalls) / sizeof(kZeroEqIntCalls[0])); }
bool is_known_int_ret_call(Str s) { return in_list(s, kKnownIntRetCalls, sizeof(kKnownIntRetCalls) / sizeof(kKnownIntRetCalls[0])); }

bool is_neon_vec_call(Str s) {
  // /^v(?:add|sub|...)q?_[su](?:8|16|32|64)$/
  if (s.n < 7u || s.p[0] != 'v') return false;
  for (uint32_t i = 0u; i < sizeof(kNeonBases) / sizeof(kNeonBases[0]); ++i) {
    Str b = str_c(kNeonBases[i]);
    if (s.n > b.n && bytes_eq(s.p, b.p, b.n)) {
      uint32_t p = b.n;
      if (p < s.n && s.p[p] == 'q') ++p;
      if (p + 2u < s.n && s.p[p] == '_' && (s.p[p + 1u] == 's' || s.p[p + 1u] == 'u')) {
        Str suf = s.slice(p + 2u, s.n);
        if (suf.eq_c("8") || suf.eq_c("16") || suf.eq_c("32") || suf.eq_c("64")) return true;
      }
    }
  }
  return false;
}

bool is_atomic_builtin(Str s) {
  return s.eq_c("__atomic_fetch_add") || s.eq_c("__atomic_fetch_sub") ||
         s.eq_c("__atomic_fetch_and") || s.eq_c("__atomic_fetch_or") ||
         s.eq_c("__atomic_fetch_xor") || s.eq_c("__atomic_exchange_n") ||
         s.eq_c("__atomic_compare_exchange_n") || s.eq_c("__atomic_load_n") ||
         s.eq_c("__atomic_store_n") || s.eq_c("__atomic_load") ||
         s.eq_c("__atomic_store") || s.starts_with_c("__atomic_");
}

bool is_sub_call_name(Str s) {
  if (s.n <= 4u || !bytes_eq(s.p, "sub_", 4u)) return false;
  for (uint32_t i = 4u; i < s.n; ++i) if (!is_hex(s.p[i])) return false;
  return true;
}

bool is_hexlit_name(Str s) {
  if (s.n <= 10u || !bytes_eq(s.p, "__hexlit", 8u) || !s.ends_with_c("__")) return false;
  for (uint32_t i = 8u; i + 2u < s.n; ++i) if (!is_digit(s.p[i])) return false;
  return true;
}

bool is_global_name(Str s) {
  if (s.n <= 7u || !bytes_eq(s.p, "global_", 7u)) return false;
  for (uint32_t i = 7u; i < s.n; ++i) if (!is_hex(s.p[i])) return false;
  return true;
}

bool is_sp_or_dunder(Str s) {
  return s.starts_with_c("sp") || s.starts_with_c("__");
}

bool is_zero_lit(Str s) {
  if (s.n == 0u || s.p[0] != '0') return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    char c = s.p[i];
    if (c != 'u' && c != 'U' && c != 'l' && c != 'L') return false;
  }
  return true;
}

bool is_one_lit(Str s) {
  if (s.n == 0u || s.p[0] != '1') return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    char c = s.p[i];
    if (c != 'u' && c != 'U' && c != 'l' && c != 'L') return false;
  }
  return true;
}

bool is_modular_bin_op(Str op) {
  return op.eq_c("+") || op.eq_c("-") || op.eq_c("*") || op.eq_c("&") ||
         op.eq_c("|") || op.eq_c("^") || op.eq_c("<<");
}

bool is_cmp_logic_op(Str op) {
  return op.eq_c("==") || op.eq_c("!=") || op.eq_c("<") || op.eq_c(">") ||
         op.eq_c("<=") || op.eq_c(">=") || op.eq_c("&&") || op.eq_c("||");
}

bool is_uac_op(Str op) {
  return op.eq_c("+") || op.eq_c("-") || op.eq_c("*") || op.eq_c("/") ||
         op.eq_c("%") || op.eq_c("&") || op.eq_c("|") || op.eq_c("^") ||
         op.eq_c("==") || op.eq_c("!=") || op.eq_c("<") || op.eq_c(">") ||
         op.eq_c("<=") || op.eq_c(">=");
}

bool is_compound_mod_op(Str op) {
  return op.eq_c("=") || op.eq_c("+=") || op.eq_c("-=") || op.eq_c("*=") ||
         op.eq_c("&=") || op.eq_c("|=") || op.eq_c("^=");
}

bool is_assign_op(Str op) {
  return is_compound_mod_op(op) || op.eq_c("/=") || op.eq_c("%=") ||
         op.eq_c("<<=") || op.eq_c(">>=");
}

bool lookup_helper_sig(Str name, HelperSig* out) {
  if (name.eq_c("vaddvq_s8"))  { *out = {kI8,  1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_s16")) { *out = {kI16, 1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_s32")) { *out = {kI32, 1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_s64")) { *out = {kI64, 1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_u8"))  { *out = {kU8,  1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_u16")) { *out = {kU16, 1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_u32")) { *out = {kU32, 1, {kU128}}; return true; }
  if (name.eq_c("vaddvq_u64")) { *out = {kU64, 1, {kU128}}; return true; }
  if (name.eq_c("__hex_u32_to_f32")) { *out = {kF32, 1, {kU32}}; return true; }
  if (name.eq_c("__hex_u64_to_f64")) { *out = {kF64, 1, {kU64}}; return true; }
  if (name.eq_c("__hex_f32_to_u32")) { *out = {kU32, 1, {kF32}}; return true; }
  if (name.eq_c("__hex_f64_to_u64")) { *out = {kU64, 1, {kF64}}; return true; }
  if (name.eq_c("__builtin_clzll") || name.eq_c("__builtin_ctzll") || name.eq_c("__builtin_popcountll")) {
    *out = {kI32, 1, {kU64}}; return true;
  }
  if (name.eq_c("__builtin_clz") || name.eq_c("__builtin_ctz") || name.eq_c("__builtin_popcount")) {
    *out = {kI32, 1, {kU32}}; return true;
  }
  if (name.eq_c("__builtin_bswap32")) { *out = {kU32, 1, {kU32}}; return true; }
  if (name.eq_c("__builtin_bswap64")) { *out = {kU64, 1, {kU64}}; return true; }
  if (name.eq_c("pthread_create")) {
    *out = {kI32, 4, {make_ptr_c("pthread_t"), make_ptr_c("pthread_attr_t"), make_ptr_c("fn"), make_ptr_c("void")}};
    return true;
  }
  if (name.eq_c("pthread_join")) {
    *out = {kI32, 2, {kU64, make_ptr_c("void*")}};
    return true;
  }
  if (name.eq_c("_setjmp") || name.eq_c("setjmp") || name.eq_c("sigsetjmp")) {
    *out = {kI32, 0, {}};
    return true;
  }
  if (name.eq_c("fileno")) {
    *out = {kI32, 1, {make_ptr_c("FILE")}};
    return true;
  }
  return false;
}

bool lookup_fixed_variadic_param(Str name, uint32_t arg_idx, Type* out) {
  if (name.eq_c("__printf_chk")) {
    if (arg_idx == 0u) { *out = kI32; return true; }
  } else if (name.eq_c("__fprintf_chk")) {
    if (arg_idx == 1u) { *out = kI32; return true; }
  } else if (name.eq_c("__sprintf_chk")) {
    if (arg_idx == 1u) { *out = kI32; return true; }
    if (arg_idx == 2u) { *out = kU64; return true; }
  } else if (name.eq_c("__snprintf_chk")) {
    if (arg_idx == 1u) { *out = kU64; return true; }
    if (arg_idx == 2u) { *out = kI32; return true; }
    if (arg_idx == 3u) { *out = kU64; return true; }
  }
  return false;
}

// ----------------------------------------------------------------------------
// Core Type & Literal functions (reusing Phase 7 C++ kernels!)
// ----------------------------------------------------------------------------
Type parse_type_arena(VolatileArena& arena, Str text) {
  if (text.empty()) return make_other({nullptr, 0});
  uint32_t cap = text.n + 4u;
  char* buf = arena.alloc_n<char>(cap);
  if (!buf) return kUnknown;
  HexExprTypeOut out{};
  int32_t rc = hex_expr_parse_type(text.p, text.n, buf, cap, &out);
  if (rc <= 0) return kUnknown;
  switch (out.kind) {
    case HEX_EXPR_TYPE_INT:
      return make_int(out.width, (out.flags & HEX_EXPR_TF_SIGNED) != 0u);
    case HEX_EXPR_TYPE_FLOAT:
      return out.width == 32u ? kF32 : kF64;
    case HEX_EXPR_TYPE_PTR:
      if ((out.flags & HEX_EXPR_TF_PTR_FN) != 0u) return make_ptr_c("fn");
      return make_ptr({buf, out.str_len});
    case HEX_EXPR_TYPE_OTHER:
      return make_other({buf, out.str_len});
    default:
      return kUnknown;
  }
}

bool same_type(VolatileArena& arena, const Type& a, const Type& b, uint32_t depth) {
  if (a.k != b.k || depth > 8u) return false;
  if (a.k == TK_INT) return a.w == b.w && a.s == b.s;
  if (a.k == TK_FLOAT) return a.w == b.w;
  if (a.k == TK_PTR) {
    if (a.str.eq(b.str)) return true;
    if (a.str.eq_c("?") || b.str.eq_c("?") || a.str.eq_c("fn") || b.str.eq_c("fn") ||
        a.str.eq_c("_BYTE") || b.str.eq_c("_BYTE")) {
      return false;
    }
    return same_type(arena, parse_type_arena(arena, a.str), parse_type_arena(arena, b.str), depth + 1u);
  }
  return false;
}

Type arith_type(const Type& a, const Type& b) {
  if (!is_int(a) || !is_int(b)) return kUnknown;
  Type x = promote(a);
  Type y = promote(b);
  if (x.s == y.s) return make_int(x.w > y.w ? x.w : y.w, x.s);
  const Type& u = x.s ? y : x;
  const Type& s = x.s ? x : y;
  return u.w >= s.w ? make_int(u.w, false) : make_int(s.w, true);
}

Type literal_type_str(Str text) {
  if (text.n >= 3u && text.p[0] == '\'' && text.p[text.n - 1u] == '\'') return kI32;
  uint32_t k = hex_expr_literal_type(text.p, text.n);
  switch (k) {
    case HEX_EXPR_LIT_I32: return kI32;
    case HEX_EXPR_LIT_U32: return kU32;
    case HEX_EXPR_LIT_I64: return kI64;
    case HEX_EXPR_LIT_U64: return kU64;
    default: return kUnknown;
  }
}

bool parse_u64_lit(Str text, uint64_t* out_val, bool* out_ovf) {
  if (text.empty()) return false;
  uint32_t i = 0u;
  uint64_t val = 0ULL;
  bool ovf = false;
  if (text.n >= 3u && text.p[0] == '0' && (text.p[1] == 'x' || text.p[1] == 'X') && is_hex(text.p[2])) {
    i = 2u;
    while (i < text.n && is_hex(text.p[i])) {
      char c = text.p[i++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(10 + c - 'a')
                 : static_cast<uint64_t>(10 + c - 'A');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) ovf = true;
      else val = (val << 4) | d;
    }
  } else if (text.p[0] == '0' && text.n > 1u && is_digit(text.p[1])) {
    i = 1u;
    while (i < text.n && is_digit(text.p[i])) {
      char c = text.p[i++];
      if (c > '7') return false;
      uint64_t d = static_cast<uint64_t>(c - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 3)) ovf = true;
      else val = (val << 3) | d;
    }
  } else if (is_digit(text.p[0])) {
    while (i < text.n && is_digit(text.p[i])) {
      uint64_t d = static_cast<uint64_t>(text.p[i++] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) ovf = true;
      else val = val * 10ULL + d;
    }
  } else {
    return false;
  }
  while (i < text.n) {
    char c = text.p[i];
    if (c == 'u' || c == 'U' || c == 'l' || c == 'L') ++i;
    else return false;
  }
  *out_val = val;
  *out_ovf = ovf;
  return true;
}

NumVal parse_num_val(Str text) {
  NumVal nv;
  if (text.empty()) return nv;
  uint32_t i = 0u;
  uint64_t val = 0ULL;
  bool ovf = false;
  if (text.n >= 3u && text.p[0] == '0' && (text.p[1] == 'x' || text.p[1] == 'X') && is_hex(text.p[2])) {
    i = 2u;
    while (i < text.n && is_hex(text.p[i])) {
      char c = text.p[i++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(10 + c - 'a')
                 : static_cast<uint64_t>(10 + c - 'A');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) ovf = true;
      else val = (val << 4) | d;
    }
  } else if (text.p[0] == '0' && text.n > 1u && is_digit(text.p[1])) {
    i = 1u;
    while (i < text.n && is_digit(text.p[i])) {
      char c = text.p[i++];
      if (c > '7') return nv;
      uint64_t d = static_cast<uint64_t>(c - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 3)) ovf = true;
      else val = (val << 3) | d;
    }
  } else if (is_digit(text.p[0])) {
    while (i < text.n && is_digit(text.p[i])) {
      uint64_t d = static_cast<uint64_t>(text.p[i++] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) ovf = true;
      else val = val * 10ULL + d;
    }
  } else {
    return nv;
  }
  uint32_t raw_end = i;
  while (i < text.n) {
    char c = text.p[i];
    if (c == 'u' || c == 'U' || c == 'l' || c == 'L') ++i;
    else return nv;
  }
  nv.raw = text.slice(0u, raw_end);
  nv.suf = text.slice(raw_end, text.n);
  nv.val = val;
  nv.overflow_u64 = ovf;
  nv.valid = true;
  return nv;
}

// Conservative exact decimal->float32 check matching JS `Math.fround(Number(s)) === Number(s)`
// Handles all exact dyadic decimal floats (e.g. 0.0, 0.5, 0.25, 1.5, 2.0, integers <= 2^24, 1e2 etc.)
bool parse_f64_exact_f32(Str text) {
  if (text.empty() || text.n > 48u) return false;
  uint32_t i = 0u;
  int32_t dot_pos = -1;
  bool seen_digit = false;
  while (i < text.n) {
    char c = text.p[i];
    if (is_digit(c)) {
      seen_digit = true;
      ++i;
    } else if (c == '.' && dot_pos < 0) {
      dot_pos = static_cast<int32_t>(i);
      ++i;
    } else {
      break;
    }
  }
  if (!seen_digit) return false;
  uint32_t mant_end = i;
  // Strip trailing fractional zeros before accumulating mantissa
  if (dot_pos >= 0) {
    while (mant_end > static_cast<uint32_t>(dot_pos) + 1u && text.p[mant_end - 1u] == '0') {
      --mant_end;
    }
  }
  uint64_t mant = 0ULL;
  int32_t frac_digits = 0;
  for (uint32_t k = 0u; k < mant_end; ++k) {
    char c = text.p[k];
    if (c == '.') continue;
    uint64_t d = static_cast<uint64_t>(c - '0');
    if (mant > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
    mant = mant * 10ULL + d;
    if (dot_pos >= 0 && k > static_cast<uint32_t>(dot_pos)) ++frac_digits;
  }
  int32_t exp10 = -frac_digits;
  if (i < text.n && (text.p[i] == 'e' || text.p[i] == 'E')) {
    ++i;
    int32_t sign = 1;
    if (i < text.n && (text.p[i] == '+' || text.p[i] == '-')) {
      if (text.p[i] == '-') sign = -1;
      ++i;
    }
    if (i >= text.n || !is_digit(text.p[i])) return false;
    int32_t ev = 0;
    while (i < text.n && is_digit(text.p[i])) {
      ev = ev * 10 + (text.p[i++] - '0');
      if (ev > 400) return false;
    }
    exp10 += sign * ev;
  }
  if (i != text.n) return false;
  if (mant == 0ULL) return true;
  // Strip trailing decimal zeros from mant
  while (mant % 10ULL == 0ULL) { mant /= 10ULL; ++exp10; }
  // For exact binary representation (mant * 10^exp10 = mant * 2^exp10 * 5^exp10):
  // If exp10 < 0, mant must be divisible by 5^(-exp10) so the fraction is dyadic!
  int32_t exp2 = exp10;
  if (exp10 < 0) {
    int32_t need5 = -exp10;
    for (int32_t k = 0; k < need5; ++k) {
      if (mant % 5ULL != 0ULL) return false;
      mant /= 5ULL;
    }
  } else {
    for (int32_t k = 0; k < exp10; ++k) {
      if (mant > 0xFFFFFFFFFFFFFFFFULL / 5ULL) return false;
      mant *= 5ULL;
    }
  }
  // Now exact value is mant * 2^exp2. Strip trailing binary zeros:
  while ((mant & 1ULL) == 0ULL) { mant >>= 1; ++exp2; }
  // IEEE-754 float32 exact iff mant fits in 24 bits and exponent in normal/subnormal range
  if (mant >= (1ULL << 24)) return false;
  int32_t msb = 0;
  uint64_t tmp = mant;
  while (tmp > 1ULL) { tmp >>= 1; ++msb; }
  int32_t e_unbiased = exp2 + msb;
  if (e_unbiased > 127) return false;
  if (e_unbiased >= -126) return true;
  return exp2 >= -149;
}

// ----------------------------------------------------------------------------
// Expression Parser & Printer
// ----------------------------------------------------------------------------
uint32_t parse_expr(AstPool& pool, Str text, IsVarFn is_var, void* ctx) {
  if (text.empty()) return kNoNode;
  uint32_t cap = text.n + 1u;
  HexExprToken* toks = pool.arena.alloc_n<HexExprToken>(cap);
  if (!toks) return kNoNode;
  int32_t nt = tokenize_ast(text, toks, cap);
  if (nt <= 0) return kNoNode;
  Parser p{pool, text, toks, static_cast<uint32_t>(nt), 0u, is_var, ctx, false};
  uint32_t root = p.parse_assign(0u);
  if (p.err || !p.at_end()) return kNoNode;
  return root;
}

static uint8_t unsigned_lit_width_str(Str s) {
  if (s.empty() || (!is_digit(s.p[0]) && s.p[0] != '\'')) return 0u;
  bool has_u = false;
  uint32_t l_cnt = 0u;
  for (uint32_t i = s.n; i > 0u; --i) {
    char c = s.p[i - 1u];
    if (c == 'u' || c == 'U') has_u = true;
    else if (c == 'l' || c == 'L') ++l_cnt;
    else break;
  }
  if (!has_u) return 0u;
  if (l_cnt > 0u) return 64u;
  uint64_t val = 0ULL;
  bool ovf = false;
  if (parse_u64_lit(s, &val, &ovf) && (ovf || val > 0xFFFFFFFFULL)) return 64u;
  return 32u;
}

static uint8_t unsigned_cast_width_str(Str t) {
  Str s = t.trim();
  if (s.eq_c("unsigned __int128") || s.eq_c("uint128")) return 128u;
  if (s.eq_c("unsigned long") || s.eq_c("unsigned long long") ||
      s.eq_c("unsigned __int64") || s.eq_c("uint64_t") || s.eq_c("uint64") ||
      s.eq_c("size_t") || s.eq_c("uintptr_t") || s.eq_c("_QWORD")) {
    return 64u;
  }
  if (s.eq_c("unsigned") || s.eq_c("unsigned int") || s.eq_c("unsigned __int32") ||
      s.eq_c("uint32_t") || s.eq_c("uint32") || s.eq_c("_DWORD")) {
    return 32u;
  }
  return 0u;
}

static uint8_t expr_uniform_unsigned_width(const AstPool& pool, uint32_t id, uint32_t depth = 0u) {
  if (id == kNoNode || id >= pool.nodes.len || depth > 16u) return 0u;
  const ExprNode& n = pool.nodes[id];
  if (n.kind == NK_NUM) return unsigned_lit_width_str(n.text);
  if (n.kind == NK_CAST) return unsigned_cast_width_str(n.text);
  if (n.kind == NK_BIN) {
    if (n.text.eq_c("+") || n.text.eq_c("*") || n.text.eq_c("-") ||
        n.text.eq_c("&") || n.text.eq_c("|") || n.text.eq_c("^") ||
        n.text.eq_c("<<") || n.text.eq_c(">>")) {
      uint8_t wa = expr_uniform_unsigned_width(pool, n.a, depth + 1u);
      uint8_t wb = expr_uniform_unsigned_width(pool, n.b, depth + 1u);
      return (wa != 0u && wa == wb) ? wa : 0u;
    }
  }
  return 0u;
}

static bool is_bit_or_logic_assoc_op(Str op) {
  return op.eq_c("&") || op.eq_c("|") || op.eq_c("^") || op.eq_c("&&") || op.eq_c("||");
}

static bool bin_child_needs_paren(const AstPool& pool, const ExprNode& parent, const ExprNode& child, bool right) {
  int p = node_prec(parent);
  int cp = node_prec(child);
  if (cp < p) return true;
  if (right && cp == p) {
    if (child.kind == NK_BIN && child.text.eq(parent.text)) {
      if (is_bit_or_logic_assoc_op(parent.text)) return false;
      if (parent.text.eq_c("+") || parent.text.eq_c("*")) {
        uint8_t wa = expr_uniform_unsigned_width(pool, parent.a);
        uint8_t wb = expr_uniform_unsigned_width(pool, parent.b);
        if (wa != 0u && wa == wb) return false;
      }
    }
    return true;
  }
  if (child.kind != NK_BIN) return false;
  OpFamily fam = op_family(parent.text);
  OpFamily cf = op_family(child.text);
  if (fam == FAM_LOGIC || cf == FAM_LOGIC) {
    return fam == FAM_LOGIC && cf == FAM_LOGIC && !child.text.eq(parent.text);
  }
  if (cf != fam && (fam == FAM_SHIFT || fam == FAM_BIT || cf == FAM_SHIFT || cf == FAM_BIT)) {
    if (fam == FAM_SHIFT && (child.text.eq_c("*") || child.text.eq_c("/") || child.text.eq_c("%"))) {
      return false;
    }
    return true;
  }
  if (fam == FAM_BIT && cf == FAM_BIT && !child.text.eq(parent.text)) return true;
  return false;
}

bool print_expr(const AstPool& pool, uint32_t id, StrBuf& out, uint32_t depth) {
  if (id == kNoNode || id >= pool.nodes.len || depth > kMaxDepth) return false;
  const ExprNode& n = pool.nodes[id];
  VolatileArena& a = pool.arena;
  auto wrap = [&](uint32_t cid, bool need) -> bool {
    if (need) {
      if (!out.push_ch(a, '(')) return false;
      if (!print_expr(pool, cid, out, depth + 1u)) return false;
      return out.push_ch(a, ')');
    }
    return print_expr(pool, cid, out, depth + 1u);
  };
  switch (n.kind) {
    case NK_NUM:
    case NK_FNUM:
    case NK_STR:
    case NK_ID:
      return out.push_str(a, n.text);
    case NK_SIZEOF:
      return out.push_c(a, "sizeof(") && out.push_str(a, n.text) && out.push_ch(a, ')');
    case NK_CAST:
      return out.push_ch(a, '(') && out.push_str(a, n.text) && out.push_ch(a, ')') &&
             wrap(n.a, node_prec(pool.nodes[n.a]) < 15);
    case NK_UN: {
      StrBuf inner;
      if (!print_expr(pool, n.a, inner, depth + 1u)) return false;
      bool need_p = node_prec(pool.nodes[n.a]) < 15;
      Str iv = inner.view();
      bool sep = !need_p && iv.n > 0u &&
                 (n.text.eq_c("-") || n.text.eq_c("+") || n.text.eq_c("&")) &&
                 iv.p[0] == n.text.p[0];
      if (!out.push_str(a, n.text)) return false;
      if (sep && !out.push_ch(a, ' ')) return false;
      if (need_p && !out.push_ch(a, '(')) return false;
      if (!out.push_str(a, iv)) return false;
      if (need_p && !out.push_ch(a, ')')) return false;
      return true;
    }
    case NK_POST:
      return wrap(n.a, node_prec(pool.nodes[n.a]) < 16) && out.push_str(a, n.text);
    case NK_CALL:
      if (!wrap(n.a, node_prec(pool.nodes[n.a]) < 16)) return false;
      if (!out.push_ch(a, '(')) return false;
      for (uint32_t k = 0u; k < n.c; ++k) {
        if (k > 0u && !out.push_c(a, ", ")) return false;
        if (!print_expr(pool, pool.call_args[n.b + k], out, depth + 1u)) return false;
      }
      return out.push_ch(a, ')');
    case NK_IDX:
      return wrap(n.a, node_prec(pool.nodes[n.a]) < 16) && out.push_ch(a, '[') &&
             print_expr(pool, n.b, out, depth + 1u) && out.push_ch(a, ']');
    case NK_MEM:
      return wrap(n.a, node_prec(pool.nodes[n.a]) < 16) &&
             out.push_c(a, n.flags ? "->" : ".") && out.push_str(a, n.text);
    case NK_BIN:
      return wrap(n.a, bin_child_needs_paren(pool, n, pool.nodes[n.a], false)) &&
             out.push_ch(a, ' ') && out.push_str(a, n.text) && out.push_ch(a, ' ') &&
             wrap(n.b, bin_child_needs_paren(pool, n, pool.nodes[n.b], true));
    case NK_TERN:
      return wrap(n.a, node_prec(pool.nodes[n.a]) <= 3) && out.push_c(a, " ? ") &&
             wrap(n.b, node_prec(pool.nodes[n.b]) <= 2) && out.push_c(a, " : ") &&
             wrap(n.c, node_prec(pool.nodes[n.c]) < 3);
    case NK_ASG:
      return wrap(n.a, node_prec(pool.nodes[n.a]) < 15) &&
             out.push_ch(a, ' ') && out.push_str(a, n.text) && out.push_ch(a, ' ') &&
             wrap(n.b, node_prec(pool.nodes[n.b]) < 2);
  }
  return false;
}

Str print_expr_str(const AstPool& pool, uint32_t id) {
  StrBuf sb;
  if (!print_expr(pool, id, sb, 0u)) return {nullptr, 0u};
  return sb.view();
}

// ----------------------------------------------------------------------------
// Statement Parser & Printer (1:1 with ida-expr.js L463-516)
// ----------------------------------------------------------------------------
bool parse_statement(AstPool& pool, Str code, IsVarFn is_var, void* ctx, Stmt* out) {
  *out = Stmt{};
  Str s = code.trim();
  if (s.empty()) return false;
  if (is_no_expr_line(s)) {
    out->kind = SK_NONE;
    return true;
  }
  // case X: rest / default: rest
  if (s.starts_with_c("case") || s.starts_with_c("default")) {
    int32_t colon = s.find_char(':');
    if (colon > 0 && static_cast<uint32_t>(colon + 1) < s.n && is_ws(s.p[colon + 1])) {
      Str head = s.slice(0u, static_cast<uint32_t>(colon + 1));
      bool valid_head = head.eq_c("default:") ||
                        (head.starts_with_c("case") && head.n >= 7u && is_ws(head.p[4]) &&
                         !head.slice(5u, head.n - 1u).trim().empty());
      if (valid_head) {
        Str rest = s.slice(static_cast<uint32_t>(colon + 1), s.n).trim_start();
        if (is_no_expr_line(rest)) {
          out->kind = SK_NONE;
          return true;
        }
        if (rest.starts_with_c("return") && rest.n > 7u && is_ws(rest.p[6]) && rest.p[rest.n - 1u] == ';') {
          Str expr_s = rest.slice(6u, rest.n - 1u).trim();
          uint32_t e = parse_expr(pool, expr_s, is_var, ctx);
          if (e == kNoNode) return false;
          out->kind = SK_CASE_RETURN;
          out->head = head;
          out->e = e;
          return true;
        }
        if (rest.p[rest.n - 1u] == ';' && !is_ctrl_prefix(rest)) {
          uint32_t e = parse_expr(pool, rest.slice(0u, rest.n - 1u), is_var, ctx);
          if (e == kNoNode) return false;
          out->kind = SK_CASE_EXPR;
          out->head = head;
          out->e = e;
          return true;
        }
        return false;
      }
    }
  }
  // for (init; cond; step) {
  if (s.starts_with_c("for") && s.ends_with_c("{")) {
    uint32_t p = 3u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(') {
      uint32_t close = s.n - 1u;
      while (close > p && is_ws(s.p[close - 1u])) --close;
      if (close > p && s.p[close - 1u] == ')') {
        Str inside = s.slice(p + 1u, close - 1u);
        Str parts[3];
        if (split_for_parts(inside, parts)) {
          const auto& [p1, p2, p3] = parts;
          uint32_t e1 = p1.empty() ? kNoNode : parse_expr(pool, p1, is_var, ctx);
          uint32_t e2 = p2.empty() ? kNoNode : parse_expr(pool, p2, is_var, ctx);
          uint32_t e3 = p3.empty() ? kNoNode : parse_expr(pool, p3, is_var, ctx);
          if ((!p1.empty() && e1 == kNoNode) || (!p2.empty() && e2 == kNoNode) || (!p3.empty() && e3 == kNoNode)) {
            return false;
          }
          out->kind = SK_FOR;
          out->e = e1;
          out->b = e2;
          out->c = e3;
          return true;
        }
      }
    }
  }
  // return X;
  if (s.starts_with_c("return") && s.n > 7u && is_ws(s.p[6]) && s.p[s.n - 1u] == ';') {
    uint32_t e = parse_expr(pool, s.slice(6u, s.n - 1u).trim(), is_var, ctx);
    if (e == kNoNode) return false;
    out->kind = SK_RETURN;
    out->e = e;
    return true;
  }
  // (if | } else if) (X) {
  {
    Str head{nullptr, 0u};
    uint32_t after = 0u;
    if (s.starts_with_c("if") && (s.n > 2u && (is_ws(s.p[2]) || s.p[2] == '('))) {
      head = s.slice(0u, 2u);
      after = 2u;
    } else if (s.starts_with_c("}")) {
      uint32_t p = 1u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p + 4u <= s.n && bytes_eq(s.p + p, "else", 4u) && p + 4u < s.n && is_ws(s.p[p + 4u])) {
        p += 4u;
        while (p < s.n && is_ws(s.p[p])) ++p;
        if (p + 2u <= s.n && bytes_eq(s.p + p, "if", 2u) &&
            (p + 2u < s.n && (is_ws(s.p[p + 2u]) || s.p[p + 2u] == '('))) {
          head = s.slice(0u, p + 2u);
          after = p + 2u;
        }
      }
    }
    if (!head.empty() && (s.ends_with_c("{") || s.ends_with_c(")"))) {
      const bool has_brace = s.ends_with_c("{");
      uint32_t p = after;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        uint32_t close = has_brace ? (s.n - 1u) : s.n;
        while (close > p && is_ws(s.p[close - 1u])) --close;
        if (close > p + 1u && s.p[close - 1u] == ')') {
          uint32_t e = parse_expr(pool, s.slice(p + 1u, close - 1u), is_var, ctx);
          if (e == kNoNode) return false;
          out->kind = SK_IF;
          out->head = head;
          out->e = e;
          out->b = has_brace ? 1u : 0u;
          return true;
        }
      }
    }
  }
  // while (X) [{]  /  switch (X) [{]
  for (int pass = 0; pass < 2; ++pass) {
    const char* kw = pass == 0 ? "while" : "switch";
    uint32_t kwl = pass == 0 ? 5u : 6u;
    if (s.n > kwl + 2u && bytes_eq(s.p, kw, kwl) && (is_ws(s.p[kwl]) || s.p[kwl] == '(') &&
        (s.ends_with_c("{") || s.ends_with_c(")"))) {
      const bool has_brace = s.ends_with_c("{");
      uint32_t p = kwl;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        uint32_t close = has_brace ? (s.n - 1u) : s.n;
        while (close > p && is_ws(s.p[close - 1u])) --close;
        if (close > p + 1u && s.p[close - 1u] == ')') {
          uint32_t e = parse_expr(pool, s.slice(p + 1u, close - 1u), is_var, ctx);
          if (e == kNoNode) return false;
          out->kind = pass == 0 ? SK_WHILE : SK_SWITCH;
          out->e = e;
          out->b = has_brace ? 1u : 0u;
          return true;
        }
      }
    }
  }
  // } while (X);
  if (s.starts_with_c("}") && s.ends_with_c(";")) {
    uint32_t p = 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + 5u <= s.n && bytes_eq(s.p + p, "while", 5u)) {
      p += 5u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        uint32_t close = s.n - 1u;
        if (close > p + 1u && s.p[close - 1u] == ')') {
          uint32_t e = parse_expr(pool, s.slice(p + 1u, close - 1u), is_var, ctx);
          if (e == kNoNode) return false;
          out->kind = SK_DOWHILE;
          out->e = e;
          return true;
        }
      }
    }
  }
  // General expr;
  if (s.p[s.n - 1u] == ';' && !is_ctrl_prefix(s)) {
    uint32_t e = parse_expr(pool, s.slice(0u, s.n - 1u), is_var, ctx);
    if (e == kNoNode) return false;
    out->kind = SK_EXPR;
    out->e = e;
    return true;
  }
  return false;
}

bool print_statement(const AstPool& pool, const Stmt& st, StrBuf& out) {
  VolatileArena& a = pool.arena;
  switch (st.kind) {
    case SK_EXPR:
      return print_expr(pool, st.e, out) && out.push_ch(a, ';');
    case SK_RETURN:
      return out.push_c(a, "return ") && print_expr(pool, st.e, out) && out.push_ch(a, ';');
    case SK_IF:
      return out.push_str(a, st.head) && out.push_c(a, " (") &&
             print_expr(pool, st.e, out) && out.push_c(a, st.b == 0u ? ")" : ") {");
    case SK_WHILE:
      return out.push_c(a, "while (") && print_expr(pool, st.e, out) && out.push_c(a, st.b == 0u ? ")" : ") {");
    case SK_DOWHILE:
      return out.push_c(a, "} while (") && print_expr(pool, st.e, out) && out.push_c(a, ");");
    case SK_SWITCH:
      return out.push_c(a, "switch (") && print_expr(pool, st.e, out) && out.push_c(a, st.b == 0u ? ")" : ") {");
    case SK_FOR:
      if (!out.push_c(a, "for (")) return false;
      if (st.e != kNoNode && !print_expr(pool, st.e, out)) return false;
      if (!out.push_c(a, "; ")) return false;
      if (st.b != kNoNode && !print_expr(pool, st.b, out)) return false;
      if (!out.push_c(a, "; ")) return false;
      if (st.c != kNoNode && !print_expr(pool, st.c, out)) return false;
      return out.push_c(a, ") {");
    case SK_CASE_EXPR:
      return out.push_str(a, st.head) && out.push_ch(a, ' ') &&
             print_expr(pool, st.e, out) && out.push_ch(a, ';');
    case SK_CASE_RETURN:
      return out.push_str(a, st.head) && out.push_c(a, " return ") &&
             print_expr(pool, st.e, out) && out.push_ch(a, ';');
    default:
      return false;
  }
}

bool is_modular_node(const AstPool& pool, uint32_t id) {
  if (id == kNoNode) return false;
  const ExprNode& n = pool.nodes[id];
  if (n.kind == NK_BIN) return is_modular_bin_op(n.text);
  if (n.kind == NK_UN) return n.text.eq_c("-") || n.text.eq_c("~");
  return false;
}

bool is_pure_node(const AstPool& pool, uint32_t id, uint32_t depth) {
  if (id == kNoNode || depth > kMaxDepth) return false;
  const ExprNode& n = pool.nodes[id];
  switch (n.kind) {
    // PR #10201 (test_volatile_reads). Even y & 0 must load volatile y.
    case NK_ID:
      return !(n.flags & ExprNode::kVolatileId);
    case NK_CALL:
    case NK_ASG:
    case NK_POST:
    case NK_IDX:
    case NK_MEM:
      return false;
    case NK_UN:
      if (n.text.eq_c("++") || n.text.eq_c("--") || n.text.eq_c("*")) return false;
      return is_pure_node(pool, n.a, depth + 1u);
    case NK_CAST:
      return is_pure_node(pool, n.a, depth + 1u);
    case NK_BIN:
      return is_pure_node(pool, n.a, depth + 1u) && is_pure_node(pool, n.b, depth + 1u);
    case NK_TERN:
      return is_pure_node(pool, n.a, depth + 1u) && is_pure_node(pool, n.b, depth + 1u) &&
             is_pure_node(pool, n.c, depth + 1u);
    default:
      return true;
  }
}

bool has_id_node(const AstPool& pool, uint32_t id, Str name, uint32_t depth) {
  if (id == kNoNode || depth > kMaxDepth) return false;
  const ExprNode& n = pool.nodes[id];
  if (n.kind == NK_ID) return n.text.eq(name);
  switch (n.kind) {
    case NK_CAST:
    case NK_UN:
    case NK_POST:
    case NK_MEM:
      return has_id_node(pool, n.a, name, depth + 1u);
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      return has_id_node(pool, n.a, name, depth + 1u) ||
             has_id_node(pool, n.b, name, depth + 1u);
    case NK_TERN:
      return has_id_node(pool, n.a, name, depth + 1u) ||
             has_id_node(pool, n.b, name, depth + 1u) ||
             has_id_node(pool, n.c, name, depth + 1u);
    case NK_CALL:
      if (has_id_node(pool, n.a, name, depth + 1u)) return true;
      for (uint32_t k = 0u; k < n.c; ++k) {
        if (has_id_node(pool, pool.call_args[n.b + k], name, depth + 1u)) return true;
      }
      return false;
    default:
      return false;
  }
}

} // namespace hex_expr
