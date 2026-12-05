#include "decompiler/ir/c_printer.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxPrintDepth = 128u;

// Fallback global names (`unk_<hex>`) referenced by a function, sorted by
// address. Bounded: past the cap the highest addresses stay undeclared.
struct UnkExternSet {
  static constexpr uint32_t kCap = 256u;
  static constexpr uint32_t kMaxDepth = 1024u;
  hex::StringView names[kCap];
  uint64_t addrs[kCap];
  uint32_t count = 0u;
};

static bool parse_unk_ident(hex::StringView s, uint64_t* out_addr) {
  if (s.size() <= 4u || s.size() > 4u + 16u) return false;
  if (s[0] != 'u' || s[1] != 'n' || s[2] != 'k' || s[3] != '_') return false;
  uint64_t v = 0ULL;
  for (size_t i = 4u; i < s.size(); ++i) {
    const char c = s[i];
    uint64_t d;
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else return false;
    v = (v << 4u) | d;
  }
  *out_addr = v;
  return true;
}

static bool func_declares_name(const CFuncAst& func, hex::StringView name) {
  for (uint32_t i = 0u; func.params && i < func.param_count; ++i) {
    if (func.params[i].name == name) return true;
  }
  for (uint32_t i = 0u; func.locals && i < func.local_count; ++i) {
    if (func.locals[i].name == name) return true;
  }
  return false;
}

static void unk_extern_add(UnkExternSet& set, const CFuncAst& func, hex::StringView name) {
  uint64_t addr = 0ULL;
  if (!parse_unk_ident(name, &addr)) return;
  uint32_t pos = 0u;
  while (pos < set.count && (set.addrs[pos] < addr ||
                             (set.addrs[pos] == addr && set.names[pos] < name))) {
    ++pos;
  }
  if (pos < set.count && set.addrs[pos] == addr && set.names[pos] == name) return;
  if (pos >= UnkExternSet::kCap) return;
  if (func_declares_name(func, name)) return;
  const uint32_t last = set.count < UnkExternSet::kCap ? set.count : UnkExternSet::kCap - 1u;
  for (uint32_t i = last; i > pos; --i) {
    set.names[i] = set.names[i - 1u];
    set.addrs[i] = set.addrs[i - 1u];
  }
  set.names[pos] = name;
  set.addrs[pos] = addr;
  if (set.count < UnkExternSet::kCap) ++set.count;
}

static void collect_unk_expr(UnkExternSet& set, const CFuncAst& func, const CExpr* e, uint32_t depth) {
  if (!e || depth >= UnkExternSet::kMaxDepth) return;
  if (e->kind == CEXPR_VAR) unk_extern_add(set, func, e->text);
  collect_unk_expr(set, func, e->lhs, depth + 1u);
  collect_unk_expr(set, func, e->rhs, depth + 1u);
  collect_unk_expr(set, func, e->third, depth + 1u);
  for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) {
    collect_unk_expr(set, func, e->args[i], depth + 1u);
  }
}

static void collect_unk_stmt(UnkExternSet& set, const CFuncAst& func, const CStmt* s, uint32_t depth) {
  if (!s || depth >= UnkExternSet::kMaxDepth) return;
  collect_unk_expr(set, func, s->cond, 0u);
  collect_unk_expr(set, func, s->expr, 0u);
  collect_unk_expr(set, func, s->rhs, 0u);
  for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) {
    collect_unk_stmt(set, func, s->stmts[i], depth + 1u);
  }
  collect_unk_stmt(set, func, s->body, depth + 1u);
  collect_unk_stmt(set, func, s->else_body, depth + 1u);
  for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) {
    collect_unk_stmt(set, func, s->cases[i].body, depth + 1u);
  }
}

// C operator precedence (higher = binds tighter).
static inline uint8_t expr_precedence(const CExpr* e) {
  if (!e) return 15u;
  switch (e->kind) {
    case CEXPR_CONST_INT:
    case CEXPR_CONST_FLOAT:
    case CEXPR_CONST_STR:
    case CEXPR_VAR:
    case CEXPR_CALL:
    case CEXPR_INDEX:
    case CEXPR_FIELD:
    case CEXPR_BIT_CAST:
      return 15u;
    case CEXPR_UNARY: {
      const CUnaryOp op = static_cast<CUnaryOp>(e->op);
      if (op == CUN_POST_INC || op == CUN_POST_DEC) return 15u;
      return 14u;
    }
    case CEXPR_CAST:
    case CEXPR_DEREF:
    case CEXPR_ADDR_OF:
      return 14u;
    case CEXPR_BINARY:
      switch (static_cast<CBinaryOp>(e->op)) {
        case CBIN_MUL:
        case CBIN_DIV:
        case CBIN_MOD:
          return 13u;
        case CBIN_ADD:
        case CBIN_SUB:
          return 12u;
        case CBIN_SHL:
        case CBIN_SHR:
          return 11u;
        case CBIN_BIT_AND:
          return 8u;
        case CBIN_BIT_XOR:
          return 7u;
        case CBIN_BIT_OR:
          return 6u;
        case CBIN_LOG_AND:
          return 5u;
        case CBIN_LOG_OR:
          return 4u;
        case CBIN_COMMA:
          return 1u;
      }
      return 12u;
    case CEXPR_COMPARE:
      switch (static_cast<CCmpOp>(e->op)) {
        case CCMP_LT:
        case CCMP_LE:
        case CCMP_GT:
        case CCMP_GE:
          return 10u;
        case CCMP_EQ:
        case CCMP_NE:
          return 9u;
      }
      return 9u;
    case CEXPR_TERNARY:
      return 3u;
    case CEXPR_ASSIGN:
      return 2u;
  }
  return 15u;
}

static inline bool is_associative_same_binary_op(const CExpr* parent, const CExpr* child) {
  if (!parent || !child || parent->kind != CEXPR_BINARY || child->kind != CEXPR_BINARY) {
    return false;
  }
  if (parent->op != child->op) return false;
  switch (static_cast<CBinaryOp>(parent->op)) {
    case CBIN_ADD:
    case CBIN_MUL:
    case CBIN_BIT_AND:
    case CBIN_BIT_XOR:
    case CBIN_BIT_OR:
    case CBIN_LOG_AND:
    case CBIN_LOG_OR:
    case CBIN_COMMA:
      return true;
    default:
      return false;
  }
}

static inline const char* assign_op_str(CAssignOp op) {
  switch (op) {
    case CASSIGN_EQ: return " = ";
    case CASSIGN_ADD: return " += ";
    case CASSIGN_SUB: return " -= ";
    case CASSIGN_MUL: return " *= ";
    case CASSIGN_DIV: return " /= ";
    case CASSIGN_MOD: return " %= ";
    case CASSIGN_AND: return " &= ";
    case CASSIGN_OR: return " |= ";
    case CASSIGN_XOR: return " ^= ";
    case CASSIGN_SHL: return " <<= ";
    case CASSIGN_SHR: return " >>= ";
  }
  return " = ";
}

static inline const char* binary_op_str(CBinaryOp op) {
  switch (op) {
    case CBIN_ADD: return " + ";
    case CBIN_SUB: return " - ";
    case CBIN_MUL: return " * ";
    case CBIN_DIV: return " / ";
    case CBIN_MOD: return " % ";
    case CBIN_SHL: return " << ";
    case CBIN_SHR: return " >> ";
    case CBIN_BIT_AND: return " & ";
    case CBIN_BIT_XOR: return " ^ ";
    case CBIN_BIT_OR: return " | ";
    case CBIN_LOG_AND: return " && ";
    case CBIN_LOG_OR: return " || ";
    case CBIN_COMMA: return ", ";
  }
  return " + ";
}

static inline const char* cmp_op_str(CCmpOp op) {
  switch (op) {
    case CCMP_EQ: return " == ";
    case CCMP_NE: return " != ";
    case CCMP_LT: return " < ";
    case CCMP_LE: return " <= ";
    case CCMP_GT: return " > ";
    case CCMP_GE: return " >= ";
  }
  return " == ";
}

class CPrinter {
 public:
  CPrinter(hex::Arena& arena, const CPrinterOptions& opts)
      : arena_(arena), opts_(opts), linemap_(&arena) {
    const size_t raw_max = static_cast<size_t>(opts.max_text_bytes);
    const size_t max_safe = (SIZE_MAX - 1u) < static_cast<size_t>(UINT32_MAX)
                                ? (SIZE_MAX - 1u)
                                : static_cast<size_t>(UINT32_MAX);
    max_text_bytes_ = (raw_max <= max_safe) ? raw_max : max_safe;
  }

  CPrintResult finish() {
    CPrintResult res{};
    if (oom_) {
      res.ok = false;
      return res;
    }
    if (!buf_) {
      buf_ = arena_.alloc<char>(1u);
      if (!buf_) {
        oom_ = true;
        res.ok = false;
        return res;
      }
      cap_ = 1u;
    }
    // Capacity always includes the trailing NUL byte (len_ < cap_),
    // so NUL-termination writes in-place with zero reallocation.
    buf_[len_] = '\0';
    res.text = buf_;
    res.text_len = static_cast<uint32_t>(len_);
    res.linemap = linemap_.empty() ? nullptr : linemap_.data();
    res.linemap_count = static_cast<uint32_t>(linemap_.size());
    res.line_count = (res.text_len > 0u && res.text[res.text_len - 1u] == '\n')
                         ? (current_line_ - 1u)
                         : current_line_;
    res.ok = true;
    res.truncated = truncated_;
    return res;
  }

  void print_function(const CFuncAst& func) {
    if (opts_.emit_function_header) {
      if (opts_.emit_stdint_header) {
        emit_c("#include <stdint.h>\n");
      }
      if (func.arm64_q_helpers) {
        emit_c(
            "#ifndef HEX_A64_Q_COPY\n"
            "#define HEX_A64_Q_COPY\n"
            "static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n"
            "    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n"
            "}\n"
            "static inline void __hex_a64_store_q(void* p, unsigned __int128 v) {\n"
            "    __builtin_memcpy(p, &v, 16);\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_vec64_typedef) {
        emit_c(
            "#ifndef HEX_A64_VEC64_TYPEDEF\n"
            "#define HEX_A64_VEC64_TYPEDEF\n"
            "typedef unsigned char hex_vec64_t __attribute__((vector_size(8)));\n"
            "#endif\n");
      }
      if (func.arm64_vec128_typedef) {
        emit_c(
            "#ifndef HEX_A64_VEC128_TYPEDEF\n"
            "#define HEX_A64_VEC128_TYPEDEF\n"
            "typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));\n"
            "#endif\n");
      }
      if (func.arm64_fp_to_int_helper) {
        // Value semantics only: FPSR/FPCR exception side effects are not
        // represented by this C backend. Never execute an out-of-range cast.
        emit_c(
            "#ifndef HEX_A64_FP_TO_INT_VALUE\n"
            "#define HEX_A64_FP_TO_INT_VALUE\n"
            "static inline uint64_t __hex_a64_fp_to_int(double x, unsigned bits, unsigned sign, unsigned mode)\n"
            "{\n"
            "    if (x != x) return 0;\n"
            "    unsigned negative = x < 0;\n"
            "    if (negative && !sign) return 0;\n"
            "    double mag = negative ? -x : x;\n"
            "    uint64_t high = (uint64_t)1 << (bits - 1);\n"
            "    uint64_t limit = sign ? high - !negative : high | (high - 1);\n"
            "    uint64_t value = limit;\n"
            "    if (mag < 0x1p64) {\n"
            "        value = (uint64_t)mag;\n"
            "        if (value < limit) {\n"
            "            double fraction = mag - (double)value;\n"
            "            if ((mode == 1 && (fraction > 0.5 || (fraction == 0.5 && (value & 1)))) ||\n"
            "                (mode == 4 && fraction >= 0.5) ||\n"
            "                (fraction > 0 && ((mode == 2 && !negative) || (mode == 3 && negative)))) ++value;\n"
            "        } else value = limit;\n"
            "    }\n"
            "    return negative ? (uint64_t)0 - value : value;\n"
            "}\n"
            "#endif\n");
      }
      if (opts_.emit_unk_extern_decls) {
        emit_unk_extern_decls(func);
      }
      record_line(func.entry_addr, func.entry_block);
      emit_type(func.ret_type);
      emit_ch(' ');
      if (func.name.empty()) {
        emit_c("sub_func");
      } else {
        emit_sv(func.name);
      }
      emit_ch('(');
      if (func.param_count == 0u || !func.params) {
        emit_c("void");
      } else {
        for (uint32_t i = 0u; i < func.param_count; ++i) {
          if (i > 0u) emit_c(", ");
          emit_type(func.params[i].type);
          if (!func.params[i].name.empty()) {
            emit_ch(' ');
            emit_sv(func.params[i].name);
          }
        }
      }
      emit_c(")\n{\n");
    }

    const uint32_t body_indent = opts_.emit_function_header ? 1u : 0u;
    bool emitted_decls = false;
    if (opts_.emit_decls_at_top && func.local_count > 0u && func.locals) {
      for (uint32_t i = 0u; i < func.local_count; ++i) {
        emit_decl(func.locals[i], body_indent);
        emitted_decls = true;
      }
    }

    const bool has_body_stmts =
        func.body && (func.body->kind != CSTMT_BLOCK || func.body->stmt_count > 0u);
    if (emitted_decls && has_body_stmts) {
      emit_ch('\n');
    }

    if (func.body) {
      if (func.body->kind == CSTMT_BLOCK) {
        for (uint32_t i = 0u; i < func.body->stmt_count; ++i) {
          emit_stmt(func.body->stmts[i], body_indent, 0u);
          if (oom_ || truncated_) break;
        }
      } else {
        emit_stmt(func.body, body_indent, 0u);
      }
    }

    if (opts_.emit_function_header) {
      emit_c("}\n");
    }
  }

  void print_standalone_stmt(const CStmt* stmt) {
    if (!stmt) return;
    emit_stmt(stmt, 0u, 0u);
  }

  void print_standalone_expr(const CExpr* expr) {
    if (!expr) return;
    record_line(expr->source_addr, expr->source_block);
    emit_expr(expr, 0u);
  }

 private:
  void emit_unk_extern_decls(const CFuncAst& func) {
    UnkExternSet set;
    for (uint32_t i = 0u; func.locals && i < func.local_count; ++i) {
      collect_unk_expr(set, func, func.locals[i].init, 0u);
    }
    collect_unk_stmt(set, func, func.body, 0u);
    for (uint32_t i = 0u; i < set.count; ++i) {
      emit_c("extern unsigned char ");
      emit_sv(set.names[i]);
      emit_c("[];\n");
    }
  }

  bool ensure_capacity_for_text(size_t needed_text_len) {
    if (needed_text_len > max_text_bytes_) {
      oom_ = true;
      return false;
    }
    const size_t needed_total = needed_text_len + 1u;
    if (needed_total <= cap_) return true;
    const size_t max_total = max_text_bytes_ + 1u;
    size_t new_cap = (cap_ == 0u) ? 256u : cap_;
    if (new_cap > max_total) new_cap = max_total;
    while (new_cap < needed_total) {
      if (new_cap >= (max_total >> 1u)) {
        new_cap = max_total;
        break;
      }
      new_cap <<= 1u;
    }
    char* next = arena_.alloc<char>(new_cap);
    if (!next) {
      oom_ = true;
      return false;
    }
    if (len_ > 0u && buf_) {
      hex::mem_copy(next, buf_, len_);
    }
    buf_ = next;
    cap_ = new_cap;
    return true;
  }

  void emit_ch(char c) {
    if (oom_ || truncated_) return;
    if (len_ >= max_text_bytes_) {
      truncated_ = true;
      return;
    }
    if (len_ + 1u >= cap_ && !ensure_capacity_for_text(len_ + 1u)) {
      return;
    }
    buf_[len_++] = c;
    if (c == '\n') {
      ++current_line_;
    }
  }

  void emit_sv(hex::StringView sv) {
    for (size_t i = 0u; i < sv.size(); ++i) {
      emit_ch(sv[i]);
      if (oom_ || truncated_) return;
    }
  }

  void emit_c(const char* s) {
    if (!s) return;
    for (size_t i = 0u; s[i] != '\0'; ++i) {
      emit_ch(s[i]);
      if (oom_ || truncated_) return;
    }
  }

  void emit_indent(uint32_t level) {
    const uint32_t spaces = level * opts_.indent_spaces;
    for (uint32_t i = 0u; i < spaces; ++i) {
      emit_ch(' ');
      if (oom_ || truncated_) return;
    }
  }

  void record_line(uint64_t addr, uint32_t block_id) {
    if (oom_ || truncated_ || addr == 0ULL) return;
    if (linemap_.size() >= opts_.max_linemap_entries) return;
    if (!linemap_.empty()) {
      const HexLineMapEntry& prev = linemap_.back();
      if (prev.line_no == current_line_ && prev.addr == addr) return;
    }
    HexLineMapEntry entry{};
    entry.line_no = current_line_;
    entry.block_id = block_id;
    entry.addr = addr;
    if (!linemap_.push_back(entry)) {
      oom_ = true;
    }
  }

  void emit_u64_dec(uint64_t v) {
    char tmp[24];
    uint32_t n = 0u;
    if (v == 0ULL) {
      emit_ch('0');
      return;
    }
    while (v > 0ULL) {
      tmp[n++] = static_cast<char>('0' + (v % 10ULL));
      v /= 10ULL;
    }
    while (n > 0u) emit_ch(tmp[--n]);
  }

  void emit_i64_dec(int64_t v) {
    if (v == INT64_MIN) {
      emit_c("(-9223372036854775807LL-1)");
      return;
    }
    if (v < 0) {
      emit_ch('-');
      const uint64_t mag = static_cast<uint64_t>(-(v + 1)) + 1ULL;
      emit_u64_dec(mag);
    } else {
      emit_u64_dec(static_cast<uint64_t>(v));
    }
  }

  void emit_u64_hex(uint64_t v) {
    static constexpr char kHex[] = "0123456789ABCDEF";
    emit_c("0x");
    if (v == 0ULL) {
      emit_ch('0');
      return;
    }
    char tmp[16];
    uint32_t n = 0u;
    while (v > 0ULL) {
      tmp[n++] = kHex[v & 0xFu];
      v >>= 4u;
    }
    while (n > 0u) emit_ch(tmp[--n]);
  }

  // Pure freestanding IEEE-754 float/double formatter (zero libm, zero libc).
  void emit_float_bits(uint64_t bits, bool is_f32) {
    uint64_t sign = 0ULL;
    int32_t exp = 0;
    uint64_t mant = 0ULL;
    uint32_t mant_bits = 0u;
    uint32_t exp_mask = 0u;
    int32_t bias = 0;

    if (is_f32) {
      const uint32_t b32 = static_cast<uint32_t>(bits);
      sign = (b32 >> 31u) & 1u;
      exp_mask = 0xFFu;
      bias = 127;
      mant_bits = 23u;
      exp = static_cast<int32_t>((b32 >> 23u) & exp_mask);
      mant = static_cast<uint64_t>(b32 & 0x7FFFFFu);
    } else {
      sign = (bits >> 63u) & 1ULL;
      exp_mask = 0x7FFu;
      bias = 1023;
      mant_bits = 52u;
      exp = static_cast<int32_t>((bits >> 52u) & exp_mask);
      mant = bits & 0x000FFFFFFFFFFFFFULL;
    }

    if (exp == static_cast<int32_t>(exp_mask) && mant != 0ULL) {
      // A NaN keeps its exact bits (sign, quiet bit, payload): no header
      // macro is needed and no payload is lost.
      emit_c(is_f32 ? "((union { uint32_t u; float f; }){ .u = " : "((union { uint64_t u; double f; }){ .u = ");
      emit_u64_hex(is_f32 ? (bits & 0xFFFFFFFFULL) : bits);
      emit_c(is_f32 ? "u }).f" : "ULL }).f");
      return;
    }
    if (sign) emit_ch('-');
    if (exp == static_cast<int32_t>(exp_mask)) {
      emit_c(is_f32 ? "__builtin_inff()" : "__builtin_inf()");
      return;
    }
    if (exp == 0 && mant == 0ULL) {
      emit_c(is_f32 ? "0.0f" : "0.0");
      return;
    }

    const int32_t unbiased = exp - bias;
    // Exact decimal for moderate exponents [-10, 40] when the binary fraction
    // ends within 12 decimal digits (e.g. 0.5, 0.00390625). Every other value takes
    // the lossless hex-float form below: a rounded decimal would change the
    // constant (0.00390625 must not print as 0.003906).
    if (exp != 0 && unbiased >= -10 && unbiased <= 40) {
      const uint64_t sig = (1ULL << mant_bits) | mant;
      uint64_t int_part = 0ULL;
      uint64_t frac_bits = 0ULL;
      uint32_t frac_shift = 0u;

      if (unbiased >= static_cast<int32_t>(mant_bits)) {
        int_part = sig << (unbiased - static_cast<int32_t>(mant_bits));
      } else if (unbiased >= 0) {
        const uint32_t rshift = mant_bits - static_cast<uint32_t>(unbiased);
        int_part = sig >> rshift;
        frac_bits = sig & ((1ULL << rshift) - 1ULL);
        frac_shift = rshift;
      } else {
        int_part = 0ULL;
        frac_bits = sig;
        frac_shift = mant_bits + static_cast<uint32_t>(-unbiased);
      }

      char digs[16];
      uint32_t len = 0u;
      bool exact = true;
      if (frac_bits != 0ULL) {
        uint64_t rem = frac_bits;
        // rem * 10 must not overflow: drop only zero low bits, else give up.
        while (frac_shift > 56u && (rem & 1ULL) == 0ULL) {
          rem >>= 1u;
          --frac_shift;
        }
        if (frac_shift > 56u) {
          exact = false;
        } else {
          const uint64_t denom = 1ULL << frac_shift;
          for (uint32_t d = 0u; d < 12u && rem != 0ULL; ++d) {
            rem *= 10ULL;
            const uint64_t digit = rem / denom;
            rem %= denom;
            digs[len++] = static_cast<char>('0' + digit);
          }
          if (rem != 0ULL) exact = false;
        }
      }
      if (exact) {
        emit_u64_dec(int_part);
        emit_ch('.');
        if (len == 0u) {
          emit_ch('0');
        } else {
          while (len > 1u && digs[len - 1u] == '0') --len;
          for (uint32_t i = 0u; i < len; ++i) emit_ch(digs[i]);
        }
        if (is_f32) emit_ch('f');
        return;
      }
    }

    // Fallback: exact C99 hex-float literal 0x1.<hex>p<+/-exp> (lossless, zero libm).
    static constexpr char kHex[] = "0123456789abcdef";
    emit_c(exp == 0 ? "0x0." : "0x1.");
    const uint32_t hex_nibbles = is_f32 ? 6u : 13u;
    const uint64_t aligned_mant = is_f32 ? (mant << 1u) : mant;
    uint32_t last_nz = 0u;
    for (uint32_t i = 0u; i < hex_nibbles; ++i) {
      const uint32_t shift = (hex_nibbles - 1u - i) * 4u;
      if (((aligned_mant >> shift) & 0xFu) != 0u) last_nz = i;
    }
    for (uint32_t i = 0u; i <= last_nz; ++i) {
      const uint32_t shift = (hex_nibbles - 1u - i) * 4u;
      emit_ch(kHex[(aligned_mant >> shift) & 0xFu]);
    }
    emit_ch('p');
    const int32_t pexp = (exp == 0) ? (1 - bias) : unbiased;
    if (pexp >= 0) emit_ch('+');
    emit_i64_dec(pexp);
    if (is_f32) emit_ch('f');
  }

  void emit_type(const CType& t) {
    if (t.is_const) emit_c("const ");
    switch (t.kind) {
      case CTYPE_VOID:
        emit_c("void");
        break;
      case CTYPE_BOOL:
        emit_c("bool");
        break;
      case CTYPE_INT:
        switch (t.width_bits) {
          case 8u: emit_c("int8_t"); break;
          case 16u: emit_c("int16_t"); break;
          case 32u: emit_c("int32_t"); break;
          case 64u: emit_c("int64_t"); break;
          case 128u: emit_c("__int128"); break;
          default: emit_c("int"); break;
        }
        break;
      case CTYPE_UINT:
        switch (t.width_bits) {
          case 8u: emit_c("uint8_t"); break;
          case 16u: emit_c("uint16_t"); break;
          case 32u: emit_c("uint32_t"); break;
          case 64u: emit_c("uint64_t"); break;
          case 128u: emit_c("unsigned __int128"); break;
          default: emit_c("unsigned int"); break;
        }
        break;
      case CTYPE_FLOAT:
        if (t.width_bits == 32u) emit_c("float");
        else if (t.width_bits == 16u) emit_c("_Float16");
        else emit_c("double");
        break;
      case CTYPE_STRUCT:
        emit_c("struct ");
        emit_sv(t.custom_name.empty() ? hex::StringView("anon") : t.custom_name);
        break;
      case CTYPE_CUSTOM:
        emit_sv(t.custom_name.empty() ? hex::StringView("int64_t") : t.custom_name);
        break;
      case CTYPE_PTR:
        emit_c("void");
        if (t.ptr_depth == 0u) emit_ch('*');
        break;
      case CTYPE_ARRAY:
        if (!t.custom_name.empty()) {
          emit_sv(t.custom_name);
        } else {
          switch (t.width_bits) {
            case 8u: emit_c("uint8_t"); break;
            case 16u: emit_c("uint16_t"); break;
            case 32u: emit_c("uint32_t"); break;
            case 64u: emit_c("uint64_t"); break;
            default: emit_c("int64_t"); break;
          }
        }
        break;
      case CTYPE_UNKNOWN:
      default:
        emit_c("int64_t");
        break;
    }
    for (uint8_t i = 0u; i < t.ptr_depth; ++i) {
      emit_ch('*');
    }
  }

  void emit_decl(const CDecl& d, uint32_t indent) {
    record_line(d.source_addr, d.source_block);
    emit_indent(indent);
    emit_type(d.type);
    emit_ch(' ');
    emit_sv(d.name);
    if (d.type.kind == CTYPE_ARRAY && d.type.array_len > 0u) {
      emit_ch('[');
      emit_u64_dec(d.type.array_len);
      emit_ch(']');
    }
    if (d.init) {
      emit_c(" = ");
      const CExpr* init_e = unwrap_cast(d.init, 0u);
      emit_child_expr(init_e, expr_precedence(init_e) < 2u, 0u);
    }
    emit_ch(';');
    if (!d.comment.empty()) {
      emit_c(" // ");
      emit_comment_inline(d.comment);
    }
    emit_ch('\n');
  }

  // Unwrap redundant casts when minimal cast elision is enabled.
  const CExpr* unwrap_cast(const CExpr* e, uint32_t depth) const {
    if (!opts_.elide_redundant_casts || !e) return e;
    while (e && e->kind == CEXPR_CAST && e->lhs && depth < kMaxPrintDepth) {
      if ((e->flags & kCExprFlagKeepCast) != 0u) break;
      if (e->type.is_known() && e->lhs->type.is_known() && e->type.equals(e->lhs->type)) {
        e = e->lhs;
        ++depth;
        continue;
      }
      if (e->lhs->kind == CEXPR_CAST && e->type.equals(e->lhs->type)) {
        e = e->lhs;
        ++depth;
        continue;
      }
      break;
    }
    return e;
  }

  void emit_child_expr(const CExpr* child, bool need_parens, uint32_t depth) {
    if (!child) {
      emit_ch('0');
      return;
    }
    if (need_parens) emit_ch('(');
    emit_expr(child, depth + 1u);
    if (need_parens) emit_ch(')');
  }

  void emit_expr(const CExpr* raw_e, uint32_t depth) {
    if (!raw_e) {
      emit_ch('0');
      return;
    }
    if (depth >= kMaxPrintDepth) {
      emit_c("/*...*/");
      return;
    }

    const CExpr* e = unwrap_cast(raw_e, depth);
    if (!e) {
      emit_ch('0');
      return;
    }

    switch (e->kind) {
      case CEXPR_CONST_INT: {
        const bool is_signed = (e->flags & kCExprFlagSigned) != 0u;
        const bool prefer_hex = (e->flags & kCExprFlagPreferHex) != 0u;
        if (prefer_hex) {
          emit_u64_hex(e->int_val);
        } else if (is_signed) {
          emit_i64_dec(static_cast<int64_t>(e->int_val));
        } else {
          emit_u64_dec(e->int_val);
        }
        break;
      }

      case CEXPR_CONST_FLOAT:
        emit_float_bits(e->int_val, (e->flags & kCExprFlagFloat32) != 0u);
        break;

      case CEXPR_CONST_STR:
        emit_ch('"');
        for (size_t i = 0u; i < e->text.size(); ++i) {
          const char ch = e->text[i];
          const unsigned char uch = static_cast<unsigned char>(ch);
          if (ch == '"' || ch == '\\') {
            emit_ch('\\');
            emit_ch(ch);
          } else if (ch == '\n') {
            emit_c("\\n");
          } else if (ch == '\r') {
            emit_c("\\r");
          } else if (ch == '\t') {
            emit_c("\\t");
          } else if (uch < 0x20u || uch >= 0x7fu) {
            static constexpr char kHex[] = "0123456789abcdef";
            emit_c("\\x");
            emit_ch(kHex[(uch >> 4u) & 0xFu]);
            emit_ch(kHex[uch & 0xFu]);
            if (i + 1u < e->text.size()) {
              const char nxt = e->text[i + 1u];
              if ((nxt >= '0' && nxt <= '9') || (nxt >= 'a' && nxt <= 'f') ||
                  (nxt >= 'A' && nxt <= 'F')) {
                emit_c("\"\"");
              }
            }
          } else {
            emit_ch(ch);
          }
        }
        emit_ch('"');
        break;

      case CEXPR_VAR:
        emit_sv(e->text);
        break;

      case CEXPR_UNARY: {
        const CUnaryOp uop = static_cast<CUnaryOp>(e->op);
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool postfix = (uop == CUN_POST_INC || uop == CUN_POST_DEC);
        bool need_p = opts_.minimal_parens ? (iprec < (postfix ? 15u : 14u)) : (iprec < 15u);
        if (uop == CUN_NEG && inner) {
          if (inner->kind == CEXPR_UNARY &&
              (inner->op == CUN_NEG || inner->op == CUN_PRE_DEC)) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_INT &&
                     (inner->flags & kCExprFlagSigned) != 0u &&
                     (inner->flags & kCExprFlagPreferHex) == 0u &&
                     static_cast<int64_t>(inner->int_val) < 0 &&
                     static_cast<int64_t>(inner->int_val) != INT64_MIN) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_FLOAT) {
            const bool is_f32 = (inner->flags & kCExprFlagFloat32) != 0u;
            const bool neg_fp = is_f32 ? (((static_cast<uint32_t>(inner->int_val) >> 31u) & 1u) != 0u)
                                       : (((inner->int_val >> 63u) & 1ULL) != 0ULL);
            if (neg_fp) need_p = true;
          }
        }

        if (postfix) {
          emit_child_expr(inner, need_p, depth);
          emit_c(uop == CUN_POST_INC ? "++" : "--");
        } else {
          switch (uop) {
            case CUN_NEG: emit_ch('-'); break;
            case CUN_BIT_NOT: emit_ch('~'); break;
            case CUN_LOG_NOT: emit_ch('!'); break;
            case CUN_PRE_INC: emit_c("++"); break;
            case CUN_PRE_DEC: emit_c("--"); break;
            default: break;
          }
          emit_child_expr(inner, need_p, depth);
        }
        break;
      }

      case CEXPR_DEREF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('*');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_ADDR_OF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('&');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_BIT_CAST: {
        // C union representation conversion evaluates the source exactly once.
        emit_c("((union { ");
        emit_type(e->lhs->type);
        emit_c(" from; ");
        emit_type(e->type);
        emit_c(" to; }){ .from = ");
        emit_expr(e->lhs, depth + 1u);
        emit_c(" }).to");
        break;
      }

      case CEXPR_CAST: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('(');
        emit_type(e->type);
        emit_ch(')');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_BINARY: {
        const uint8_t pprec = expr_precedence(e);
        // Keep a shift operand's cast only when it is not redundant: it fixes
        // the logical-shift width/signedness. An identity cast is elided.
        const bool keep_shr_cast =
            (static_cast<CBinaryOp>(e->op) == CBIN_SHR && e->lhs && e->lhs->kind == CEXPR_CAST &&
             unwrap_cast(e->lhs, depth + 1u) == e->lhs);
        const CExpr* l = keep_shr_cast ? e->lhs : unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        const uint8_t lprec = expr_precedence(l);
        const uint8_t rprec = expr_precedence(r);

        bool lp = opts_.minimal_parens ? (lprec < pprec) : (lprec < 15u);
        bool rp = opts_.minimal_parens
                      ? (rprec < pprec || (rprec == pprec && !is_associative_same_binary_op(e, r)))
                      : (rprec < 15u);
        if (keep_shr_cast) {
          const CExpr* inner = unwrap_cast(l->lhs, depth + 2u);
          const uint8_t iprec = expr_precedence(inner);
          const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
          if (lp) emit_ch('(');
          emit_ch('(');
          emit_type(l->type);
          emit_ch(')');
          emit_child_expr(inner, need_p, depth + 1u);
          if (lp) emit_ch(')');
        } else {
          emit_child_expr(l, lp, depth);
        }
        emit_c(binary_op_str(static_cast<CBinaryOp>(e->op)));
        emit_child_expr(r, rp, depth);
        break;
      }

      case CEXPR_COMPARE: {
        const uint8_t pprec = expr_precedence(e);
        const CExpr* l = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        const uint8_t lprec = expr_precedence(l);
        const uint8_t rprec = expr_precedence(r);
        const bool lp = opts_.minimal_parens ? (lprec < pprec) : (lprec < 15u);
        const bool rp = opts_.minimal_parens ? (rprec <= pprec) : (rprec < 15u);
        emit_child_expr(l, lp, depth);
        emit_c(cmp_op_str(static_cast<CCmpOp>(e->op)));
        emit_child_expr(r, rp, depth);
        break;
      }

      case CEXPR_CALL: {
        if (e->lhs) {
          const CExpr* callee = unwrap_cast(e->lhs, depth + 1u);
          const bool need_p = expr_precedence(callee) < 15u;
          emit_child_expr(callee, need_p, depth);
        } else {
          emit_sv(e->text);
        }
        emit_ch('(');
        for (uint32_t i = 0u; i < e->arg_count; ++i) {
          if (i > 0u) emit_c(", ");
          const CExpr* arg = unwrap_cast(e->args[i], depth + 1u);
          emit_child_expr(arg, expr_precedence(arg) < 2u, depth);
        }
        emit_ch(')');
        break;
      }

      case CEXPR_INDEX: {
        const CExpr* base = unwrap_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        emit_child_expr(base, need_p, depth);
        emit_ch('[');
        emit_expr(e->rhs, depth + 1u);
        emit_ch(']');
        break;
      }

      case CEXPR_FIELD: {
        const CExpr* base = unwrap_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        emit_child_expr(base, need_p, depth);
        emit_c((e->flags & kCExprFlagArrow) != 0u ? "->" : ".");
        emit_sv(e->text);
        break;
      }

      case CEXPR_TERNARY: {
        const CExpr* c = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* t = unwrap_cast(e->rhs, depth + 1u);
        const CExpr* f = unwrap_cast(e->third, depth + 1u);
        const bool cp = opts_.minimal_parens ? (expr_precedence(c) <= 3u) : (expr_precedence(c) < 15u);
        const bool tp = opts_.minimal_parens ? (expr_precedence(t) < 2u) : (expr_precedence(t) < 15u);
        const bool fp = opts_.minimal_parens ? (expr_precedence(f) < 3u) : (expr_precedence(f) < 15u);
        emit_child_expr(c, cp, depth);
        emit_c(" ? ");
        emit_child_expr(t, tp, depth);
        emit_c(" : ");
        emit_child_expr(f, fp, depth);
        break;
      }

      case CEXPR_ASSIGN: {
        const CExpr* l = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        emit_child_expr(l, expr_precedence(l) < 14u, depth);
        emit_c(assign_op_str(static_cast<CAssignOp>(e->op)));
        emit_child_expr(r, expr_precedence(r) < 2u, depth);
        break;
      }
    }
  }

  void emit_comment_inline(hex::StringView sv) {
    for (size_t i = 0u; i < sv.size(); ++i) {
      const char ch = sv[i];
      if (ch == '\n' || ch == '\r') emit_ch(' ');
      else emit_ch(ch);
      if (oom_ || truncated_) return;
    }
  }

  void emit_trailing_comment(const CStmt* s) {
    if (s && !s->comment.empty()) {
      emit_c(" // ");
      emit_comment_inline(s->comment);
    }
  }

  void emit_block_body(const CStmt* body, uint32_t indent, uint32_t depth) {
    if (!body) return;
    if (body->kind == CSTMT_BLOCK) {
      for (uint32_t i = 0u; i < body->stmt_count; ++i) {
        emit_stmt(body->stmts[i], indent, depth + 1u);
      }
    } else {
      emit_stmt(body, indent, depth + 1u);
    }
  }

  void emit_for_init(const CStmt* init, uint32_t depth) {
    if (!init) return;
    if (init->kind == CSTMT_ASSIGN) {
      const CExpr* l = unwrap_cast(init->expr, depth + 1u);
      const CExpr* r = unwrap_cast(init->rhs, depth + 1u);
      emit_child_expr(l, expr_precedence(l) < 14u, depth);
      emit_c(assign_op_str(static_cast<CAssignOp>(init->assign_op)));
      emit_child_expr(r, expr_precedence(r) < 2u, depth);
    } else if (init->kind == CSTMT_EXPR && init->expr) {
      emit_expr(init->expr, depth + 1u);
    }
  }

  void emit_stmt(const CStmt* s, uint32_t indent, uint32_t depth) {
    if (!s || oom_ || truncated_) return;
    if (depth >= kMaxPrintDepth) {
      emit_indent(indent);
      emit_c("/* depth limit */\n");
      return;
    }

    switch (s->kind) {
      case CSTMT_BLOCK:
        emit_indent(indent);
        emit_c("{\n");
        for (uint32_t i = 0u; i < s->stmt_count; ++i) {
          emit_stmt(s->stmts[i], indent + 1u, depth + 1u);
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_IF:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("if (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        if (s->else_body) {
          // Collapse `else { if (...) ... }` into `else if (...)` when else_body is a single CSTMT_IF.
          const CStmt* eb = s->else_body;
          if (eb->kind == CSTMT_BLOCK && eb->stmt_count == 1u && eb->stmts[0] && eb->stmts[0]->kind == CSTMT_IF) {
            eb = eb->stmts[0];
          }
          if (eb->kind == CSTMT_IF) {
            emit_indent(indent);
            emit_c("} else ");
            record_line(eb->source_addr, eb->source_block);
            emit_else_if_chain(eb, indent, depth + 1u);
            return;
          }
          emit_indent(indent);
          emit_c("} else {\n");
          emit_block_body(s->else_body, indent + 1u, depth);
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_WHILE:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("while (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_DO_WHILE:
        record_line(s->body ? s->body->source_addr : s->source_addr,
                    s->body ? s->body->source_block : s->source_block);
        emit_indent(indent);
        emit_c("do {\n");
        emit_block_body(s->body, indent + 1u, depth);
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("} while (");
        emit_expr(s->cond, depth + 1u);
        emit_c(");\n");
        break;

      case CSTMT_FOR:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("for (");
        emit_for_init(s->else_body, depth);
        emit_c("; ");
        if (s->cond) emit_expr(s->cond, depth + 1u);
        emit_c("; ");
        if (s->expr) emit_expr(s->expr, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_SWITCH:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("switch (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        if (s->cases) {
          for (uint32_t i = 0u; i < s->case_count; ++i) {
            const CSwitchCase& sc = s->cases[i];
            if (sc.is_default) {
              record_line(sc.source_addr, sc.source_block);
              emit_indent(indent + 1u);
              emit_c("default:\n");
            } else if (sc.values) {
              for (uint32_t v = 0u; v < sc.value_count; ++v) {
                record_line(sc.source_addr, sc.source_block);
                emit_indent(indent + 1u);
                emit_c("case ");
                emit_i64_dec(sc.values[v]);
                emit_c(":\n");
              }
            }
            emit_block_body(sc.body, indent + 2u, depth);
          }
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_BREAK:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("break;");
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_CONTINUE:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("continue;");
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_RETURN:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        if (s->expr) {
          emit_c("return ");
          emit_expr(s->expr, depth + 1u);
          emit_ch(';');
        } else {
          emit_c("return;");
        }
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_GOTO:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("goto ");
        emit_sv(s->text);
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_LABEL:
        record_line(s->source_addr, s->source_block);
        emit_sv(s->text);
        emit_c(":\n");
        if (s->body) {
          emit_stmt(s->body, indent, depth + 1u);
        }
        break;

      case CSTMT_ASSIGN: {
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        const CExpr* l = unwrap_cast(s->expr, depth + 1u);
        const CExpr* r = unwrap_cast(s->rhs, depth + 1u);
        emit_child_expr(l, expr_precedence(l) < 14u, depth);
        emit_c(assign_op_str(static_cast<CAssignOp>(s->assign_op)));
        emit_child_expr(r, expr_precedence(r) < 2u, depth);
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;
      }

      case CSTMT_EXPR:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        if (s->expr) emit_expr(s->expr, depth + 1u);
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_COMMENT:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("// ");
        for (size_t i = 0u; i < s->text.size(); ++i) {
          const char ch = s->text[i];
          if (ch == '\r') continue;
          if (ch == '\n') {
            emit_ch('\n');
            emit_indent(indent);
            emit_c("// ");
          } else {
            emit_ch(ch);
          }
          if (oom_ || truncated_) break;
        }
        emit_ch('\n');
        break;
    }
  }

  void emit_else_if_chain(const CStmt* s, uint32_t indent, uint32_t depth) {
    if (!s || oom_ || truncated_) return;
    if (depth >= kMaxPrintDepth) {
      emit_c("{\n");
      emit_indent(indent + 1u);
      emit_c("/* depth limit */\n");
      emit_indent(indent);
      emit_c("}\n");
      return;
    }
    emit_c("if (");
    emit_expr(s->cond, depth + 1u);
    emit_c(") {\n");
    emit_block_body(s->body, indent + 1u, depth);
    if (s->else_body) {
      const CStmt* eb = s->else_body;
      if (eb->kind == CSTMT_BLOCK && eb->stmt_count == 1u && eb->stmts[0] && eb->stmts[0]->kind == CSTMT_IF) {
        eb = eb->stmts[0];
      }
      if (eb->kind == CSTMT_IF) {
        emit_indent(indent);
        emit_c("} else ");
        record_line(eb->source_addr, eb->source_block);
        emit_else_if_chain(eb, indent, depth + 1u);
        return;
      }
      emit_indent(indent);
      emit_c("} else {\n");
      emit_block_body(s->else_body, indent + 1u, depth);
    }
    emit_indent(indent);
    emit_c("}\n");
  }

  hex::Arena& arena_;
  CPrinterOptions opts_{};
  char* buf_ = nullptr;
  size_t len_ = 0u;
  size_t cap_ = 0u;
  size_t max_text_bytes_ = 0u;
  hex::Vec<HexLineMapEntry> linemap_;
  uint32_t current_line_ = 1u;
  bool oom_ = false;
  bool truncated_ = false;
};

}  // namespace

CPrintResult print_c_function(hex::Arena& arena,
                              const CFuncAst& func,
                              const CPrinterOptions& opts) {
  CPrinter p(arena, opts);
  p.print_function(func);
  return p.finish();
}

CPrintResult print_c_stmt(hex::Arena& arena,
                          const CStmt* stmt,
                          const CPrinterOptions& opts) {
  CPrinter p(arena, opts);
  p.print_standalone_stmt(stmt);
  return p.finish();
}

CPrintResult print_c_expr(hex::Arena& arena,
                          const CExpr* expr,
                          const CPrinterOptions& opts) {
  CPrinter p(arena, opts);
  p.print_standalone_expr(expr);
  return p.finish();
}

}  // namespace hex::decompiler::ir
