#include "hex_ida_structure.hpp"
#include "decompiler/ida_condition.hpp"

extern "C" {
void* hex_engine_scratch_alloc(uint32_t size);
}

namespace hex_struct {

struct Str {
  const char* p;
  uint32_t n;
};

static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

static inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}
static inline bool is_alpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}
static inline bool is_ident_start(char c) { return is_alpha(c) || c == '_'; }
static inline bool is_word(char c) { return is_alpha(c) || is_digit(c) || c == '_'; }

static bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static bool str_eq_c(Str s, const char* lit) {
  uint32_t n = 0;
  while (lit[n]) ++n;
  return s.n == n && bytes_eq(s.p, lit, n);
}

static bool in_nul_list(Str tok, const char* blob) {
  const char* p = blob;
  while (*p) {
    uint32_t len = 0;
    while (p[len]) ++len;
    if (tok.n == len && bytes_eq(tok.p, p, len)) return true;
    p += len + 1u;
  }
  return false;
}

static Str str_trim(Str s) {
  uint32_t b = 0, e = s.n;
  while (b < e && is_ws(s.p[b])) ++b;
  while (e > b && is_ws(s.p[e - 1u])) --e;
  return {s.p + b, e - b};
}

// C7-006 (test_part3_c7_native): the ')' inside !(foo(")")) is data.
// Return the closing quote or the end for an unterminated literal.
static uint32_t skip_literal(Str s, uint32_t open) {
  for (uint32_t i = open + 1u; i < s.n; ++i) {
    if (s.p[i] == '\\' && i + 1u < s.n) ++i;
    else if (s.p[i] == s.p[open]) return i;
  }
  return s.n;
}

static int32_t match_paren(Str s, uint32_t open) {
  int32_t depth = 0;
  for (uint32_t i = open; i < s.n; ++i) {
    if (s.p[i] == '"' || s.p[i] == '\'') {
      i = skip_literal(s, i);
      if (i == s.n) return -1;
    } else if (s.p[i] == '(') ++depth;
    else if (s.p[i] == ')') {
      if (--depth == 0) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

static Str strip_outer_parens(Str s) {
  s = str_trim(s);
  while (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')' &&
         match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u)) {
    s = str_trim({s.p + 1u, s.n - 2u});
  }
  return s;
}

static bool is_float_reg(Str name) {
  // /^(?:[dsqhb]\d+|[xyz]mm\d+)$/
  if (name.n < 2u) return false;
  char c0 = name.p[0];
  if (c0 == 'd' || c0 == 's' || c0 == 'q' || c0 == 'h' || c0 == 'b') {
    for (uint32_t i = 1u; i < name.n; ++i) if (!is_digit(name.p[i])) return false;
    return true;
  }
  if (name.n >= 4u && (c0 == 'x' || c0 == 'y' || c0 == 'z') &&
      name.p[1u] == 'm' && name.p[2u] == 'm') {
    for (uint32_t i = 3u; i < name.n; ++i) if (!is_digit(name.p[i])) return false;
    return true;
  }
  return false;
}

static constexpr char kFloatMacrosBlob[] =
    "NAN\0INFINITY\0HUGE_VAL\0HUGE_VALF\0HUGE_VALL\0";

static constexpr char kFloatFuncsBlob[] =
    "fabs\0fabsf\0fabsl\0sqrt\0sqrtf\0sin\0cos\0tan\0asin\0acos\0atan\0atan2\0"
    "floor\0ceil\0round\0trunc\0fmin\0fmax\0fma\0pow\0exp\0log\0log2\0log10\0"
    "isnan\0isinf\0isfinite\0copysign\0";

static bool in_blob_bounded(Str tok, const char* blob, uint32_t blob_len) {
  if (!blob || blob_len == 0u) return false;
  uint32_t i = 0;
  while (i < blob_len) {
    uint32_t s = i;
    while (i < blob_len && blob[i] != '\0') ++i;
    uint32_t len = i - s;
    if (len == tok.n && len > 0u && bytes_eq(tok.p, blob + s, len)) return true;
    ++i;
  }
  return false;
}

__attribute__((noinline)) static bool could_be_float_expr(
    Str expr, const char* float_names_blob, uint32_t float_names_len) {
  // 1. Float literals: \d+\.\d* | \.\d+ | \d+[eE][+-]?\d+ | 0x...p[+-]?\d+
  for (uint32_t i = 0; i < expr.n; ++i) {
    char c = expr.p[i];
    // Cast: \(\s*(?:long\s+)?(?:float|double)\s*\)
    if (c == '(') {
      uint32_t p = i + 1u;
      while (p < expr.n && is_ws(expr.p[p])) ++p;
      if (p + 5u <= expr.n && bytes_eq(expr.p + p, "long", 4u) && is_ws(expr.p[p + 4u])) {
        p += 5u;
        while (p < expr.n && is_ws(expr.p[p])) ++p;
      }
      if (p + 5u <= expr.n && bytes_eq(expr.p + p, "float", 5u)) {
        p += 5u;
        while (p < expr.n && is_ws(expr.p[p])) ++p;
        if (p < expr.n && expr.p[p] == ')') return true;
      } else if (p + 6u <= expr.n && bytes_eq(expr.p + p, "double", 6u)) {
        p += 6u;
        while (p < expr.n && is_ws(expr.p[p])) ++p;
        if (p < expr.n && expr.p[p] == ')') return true;
      }
    }
    // `.digit` not preceded by word char
    if (c == '.' && i + 1u < expr.n && is_digit(expr.p[i + 1u]) &&
        (i == 0u || !is_word(expr.p[i - 1u]))) {
      return true;
    }
    // Numeric literal starting at digit not preceded by word char
    if (is_digit(c) && (i == 0u || !is_word(expr.p[i - 1u]))) {
      if (c == '0' && i + 2u < expr.n && (expr.p[i + 1u] == 'x' || expr.p[i + 1u] == 'X')) {
        uint32_t p = i + 2u;
        uint32_t hex_cnt = 0;
        while (p < expr.n && is_hex(expr.p[p])) { ++p; ++hex_cnt; }
        if (p < expr.n && expr.p[p] == '.') {
          ++p;
          while (p < expr.n && is_hex(expr.p[p])) { ++p; ++hex_cnt; }
        }
        if (hex_cnt > 0u && p < expr.n && (expr.p[p] == 'p' || expr.p[p] == 'P')) {
          ++p;
          if (p < expr.n && (expr.p[p] == '+' || expr.p[p] == '-')) ++p;
          if (p < expr.n && is_digit(expr.p[p])) return true;
        }
      } else {
        uint32_t p = i;
        while (p < expr.n && is_digit(expr.p[p])) ++p;
        if (p < expr.n && expr.p[p] == '.') return true;
        if (p < expr.n && (expr.p[p] == 'e' || expr.p[p] == 'E')) {
          ++p;
          if (p < expr.n && (expr.p[p] == '+' || expr.p[p] == '-')) ++p;
          if (p < expr.n && is_digit(expr.p[p])) return true;
        }
      }
    }
  }

  // 2. Identifiers: float macros, float math calls, float regs, float_names_blob
  for (uint32_t i = 0; i < expr.n; ) {
    if (is_ident_start(expr.p[i]) && (i == 0u || !is_digit(expr.p[i - 1u]))) {
      uint32_t s = i;
      while (i < expr.n && is_word(expr.p[i])) ++i;
      Str tok{expr.p + s, i - s};
      bool left_wb = (s == 0u || !is_word(expr.p[s - 1u]));
      if (left_wb && in_nul_list(tok, kFloatMacrosBlob)) return true;
      if (left_wb && in_nul_list(tok, kFloatFuncsBlob)) {
        uint32_t q = i;
        while (q < expr.n && is_ws(expr.p[q])) ++q;
        if (q < expr.n && expr.p[q] == '(') return true;
      }
      if (is_float_reg(tok)) return true;
      if (in_blob_bounded(tok, float_names_blob, float_names_len)) return true;
      continue;
    }
    ++i;
  }
  return false;
}

__attribute__((noinline)) static bool find_top_cmp_impl(Str expr, HexStructTopCmp* out) {
  bool found = false;
  HexStructTopCmp res{0u, 0u, HEX_STRUCT_CMP_NONE, 0u};
  int32_t depth = 0;
  for (uint32_t k = 0; k < expr.n; ++k) {
    char c = expr.p[k];
    if (c == '"' || c == '\'') {
      k = skip_literal(expr, k);
      if (k == expr.n) return false;
      continue;
    }
    if (c == '(' || c == '[') {
      ++depth;
    } else if (c == ')' || c == ']') {
      --depth;
    } else if (depth == 0) {
      if (c == '?' || c == ':' || c == ',' || c == '|' || c == '^') return false;
      char nxt = (k + 1u < expr.n) ? expr.p[k + 1u] : '\0';
      if (c == '&') {
        if (nxt == '&' || nxt == '=') return false;
        int32_t p = static_cast<int32_t>(k) - 1;
        while (p >= 0 && is_ws(expr.p[p])) --p;
        if (p >= 0 && (is_word(expr.p[p]) || expr.p[p] == ')' || expr.p[p] == ']' || expr.p[p] == '"' || expr.p[p] == '\'' ||
                       (p >= 1 && ((expr.p[p] == '+' && expr.p[p - 1] == '+') ||
                                   (expr.p[p] == '-' && expr.p[p - 1] == '-'))))) {
          return false;
        }
        continue;
      }
      if ((c == '=' && nxt == '=') || (c == '!' && nxt == '=') ||
          (c == '<' && nxt == '=') || (c == '>' && nxt == '=')) {
        if (found) return false;
        uint8_t code = (c == '=') ? HEX_STRUCT_CMP_EQ
                     : (c == '!') ? HEX_STRUCT_CMP_NE
                     : (c == '<') ? HEX_STRUCT_CMP_LE
                                  : HEX_STRUCT_CMP_GE;
        res = {k, 2u, code, 0u};
        found = true;
        ++k;
      } else if (c == '=') {
        return false;
      } else if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%') && nxt == '=') {
        return false;
      } else if ((c == '<' && nxt == '<') || (c == '>' && nxt == '>')) {
        if (k + 2u < expr.n && expr.p[k + 2u] == '=') return false;
        ++k;
      } else if (c == '-' && nxt == '>') {
        ++k;
      } else if (c == '<' || c == '>') {
        if (found) return false;
        res = {k, 1u, (c == '<') ? HEX_STRUCT_CMP_LT : HEX_STRUCT_CMP_GT, 0u};
        found = true;
      }
    }
  }
  if (!found) return false;
  *out = res;
  return true;
}

__attribute__((noinline)) static int32_t negate_cond_impl(
    Str cond,
    const char* float_names_blob,
    uint32_t float_names_len,
    uint32_t flags,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  Str s = strip_outer_parens(cond);
  if (s.n == 0u) return 0;

  auto emit_str = [&](Str x, int32_t rc) -> int32_t {
    if (x.n > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    if (x.n > 0u) __builtin_memcpy(out_buf, x.p, x.n);
    *out_len = x.n;
    return rc;
  };

  auto emit_bang_wrap = [&](Str x) -> int32_t {
    uint32_t need = x.n + 3u;
    if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    out_buf[0] = '!';
    out_buf[1] = '(';
    if (x.n > 0u) __builtin_memcpy(out_buf + 2u, x.p, x.n);
    out_buf[2u + x.n] = ')';
    *out_len = need;
    return HEX_STRUCT_NEG_OK;
  };

  if (s.p[0] == '!') {
    Str rest = str_trim({s.p + 1u, s.n - 1u});
    if (rest.n >= 2u && rest.p[0] == '(' && rest.p[rest.n - 1u] == ')' &&
        match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
      const Str inner = strip_outer_parens(rest);
      return emit_str(needs_logical_group(inner) ? rest : inner, HEX_STRUCT_NEG_OK);
    }
    if (rest.n > 0u && is_ident_start(rest.p[0])) {
      bool all_word = true;
      for (uint32_t i = 1u; i < rest.n; ++i) {
        if (!is_word(rest.p[i])) { all_word = false; break; }
      }
      if (all_word) return emit_str(rest, HEX_STRUCT_NEG_OK);
    }
  }

  auto is_float = [&]() -> bool {
    return ((flags & HEX_STRUCT_NEG_FORCE_FLOAT) != 0u) ||
           could_be_float_expr(s, float_names_blob, float_names_len);
  };

  HexStructTopCmp cmp{};
  if (find_top_cmp_impl(s, &cmp)) {
    Str lhs = str_trim({s.p, cmp.op_off});
    Str rhs = str_trim({s.p + cmp.op_off + cmp.op_len, s.n - (cmp.op_off + cmp.op_len)});
    const char* inv = nullptr;
    uint32_t inv_len = 0u;
    bool is_rel = false;
    switch (cmp.op_code) {
      case HEX_STRUCT_CMP_EQ: inv = "!="; inv_len = 2u; break;
      case HEX_STRUCT_CMP_NE: inv = "=="; inv_len = 2u; break;
      case HEX_STRUCT_CMP_LT: inv = ">="; inv_len = 2u; is_rel = true; break;
      case HEX_STRUCT_CMP_LE: inv = ">";  inv_len = 1u; is_rel = true; break;
      case HEX_STRUCT_CMP_GT: inv = "<="; inv_len = 2u; is_rel = true; break;
      case HEX_STRUCT_CMP_GE: inv = "<";  inv_len = 1u; is_rel = true; break;
      default: break;
    }
    if (inv) {
      if (is_rel && is_float()) return emit_bang_wrap(s);
      uint32_t need = lhs.n + 1u + inv_len + 1u + rhs.n;
      if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
      uint32_t wp = 0u;
      if (lhs.n > 0u) { __builtin_memcpy(out_buf + wp, lhs.p, lhs.n); wp += lhs.n; }
      out_buf[wp++] = ' ';
      __builtin_memcpy(out_buf + wp, inv, inv_len); wp += inv_len;
      out_buf[wp++] = ' ';
      if (rhs.n > 0u) { __builtin_memcpy(out_buf + wp, rhs.p, rhs.n); wp += rhs.n; }
      *out_len = wp;
      return HEX_STRUCT_NEG_OK;
    }
  }

  if ((flags & HEX_STRUCT_NEG_HAS_CUSTOM_CB) != 0u && !is_float()) {
    return emit_str(s, HEX_STRUCT_NEG_NEEDS_CUSTOM);
  }
  return emit_bang_wrap(s);
}

// ============================================================================
// Numeric CFG Jump-Threading + Cooper-Harvey-Kennedy Dominators + Reducibility
// ============================================================================

__attribute__((noinline)) static int32_t analyse_cfg_impl(HexCfgAnalyseIo* io) {
  if (!io || !io->blocks || io->block_count == 0u ||
      !io->out_rpo || !io->out_rpo_index || !io->out_idom ||
      !io->out_tin || !io->out_tout) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t n = io->block_count;
  if (io->entry < 0 || static_cast<uint32_t>(io->entry) >= n) return HEX_ERR_INVALID_ARG;

  HexCfgBlock* blocks = io->blocks;
  for (uint32_t i = 0; i < n; ++i) {
    uint8_t tk = blocks[i].term_kind;
    if (tk == HEX_CFG_TERM_GOTO) {
      if (blocks[i].succ0 < 0 || static_cast<uint32_t>(blocks[i].succ0) >= n) return HEX_ERR_INVALID_ARG;
    } else if (tk == HEX_CFG_TERM_IF) {
      if (blocks[i].succ0 < 0 || static_cast<uint32_t>(blocks[i].succ0) >= n ||
          blocks[i].succ1 < 0 || static_cast<uint32_t>(blocks[i].succ1) >= n) {
        return HEX_ERR_INVALID_ARG;
      }
    }
  }

  // Scratch arrays: visiting[n], post[n], pred_head[n], pred_next[2*n], pred_src[2*n],
  //                 dom_head[n], dom_next[n], dfs_stk[2*n]
  if (n > 0x100000u) return HEX_ERR_OOM;
  uint32_t* visiting = static_cast<uint32_t*>(hex_engine_scratch_alloc(n * 4u));
  int32_t*  post     = static_cast<int32_t*>(hex_engine_scratch_alloc(n * 4u));
  int32_t*  pred_hd  = static_cast<int32_t*>(hex_engine_scratch_alloc(n * 4u));
  int32_t*  pred_nxt = static_cast<int32_t*>(hex_engine_scratch_alloc((n * 2u + 1u) * 4u));
  int32_t*  pred_src = static_cast<int32_t*>(hex_engine_scratch_alloc((n * 2u + 1u) * 4u));
  int32_t*  dom_hd   = static_cast<int32_t*>(hex_engine_scratch_alloc(n * 4u));
  int32_t*  dom_nxt  = static_cast<int32_t*>(hex_engine_scratch_alloc(n * 4u));
  int32_t*  stk_id   = static_cast<int32_t*>(hex_engine_scratch_alloc((n + 2u) * 4u));
  uint8_t*  stk_st   = static_cast<uint8_t*>(hex_engine_scratch_alloc(n + 2u));
  if (!visiting || !post || !pred_hd || !pred_nxt || !pred_src ||
      !dom_hd || !dom_nxt || !stk_id || !stk_st) {
    return HEX_ERR_OOM;
  }

  // 1. Optional jump threading with memoization (`threadJumps`, ida-structure.js:568-606)
  if ((io->flags & HEX_CFG_FLAG_THREAD_JUMPS) != 0u) {
    int32_t* resolved = post;
    int32_t* path = stk_id;
    for (uint32_t i = 0; i < n; ++i) {
      resolved[i] = -1;
      visiting[i] = 0u;
    }
    uint32_t stamp = 0u;
    auto resolve = [&](int32_t id) -> int32_t {
      if (resolved[id] >= 0) return resolved[id];
      ++stamp;
      uint32_t path_len = 0u;
      int32_t cur = id;
      while (resolved[cur] < 0 && visiting[cur] != stamp) {
        const HexCfgBlock& b = blocks[cur];
        if ((b.flags & HEX_CFG_BLK_EMPTY_ITEMS) == 0u || b.term_kind != HEX_CFG_TERM_GOTO) {
          resolved[cur] = cur;
          break;
        }
        visiting[cur] = stamp;
        path[path_len++] = cur;
        cur = b.succ0;
      }
      int32_t target = (resolved[cur] >= 0) ? resolved[cur] : cur;
      for (uint32_t k = 0u; k < path_len; ++k) resolved[path[k]] = target;
      return target;
    };
    for (uint32_t i = 0; i < n; ++i) {
      HexCfgBlock& b = blocks[i];
      if (b.term_kind == HEX_CFG_TERM_GOTO) {
        b.succ0 = resolve(b.succ0);
      } else if (b.term_kind == HEX_CFG_TERM_IF) {
        b.succ0 = resolve(b.succ0);
        b.succ1 = resolve(b.succ1);
        if (b.succ0 == b.succ1 && (b.flags & HEX_CFG_BLK_COND_SIDE_EFFECT) == 0u) {
          b.term_kind = HEX_CFG_TERM_GOTO;
          b.succ1 = -1;
          b.flags |= HEX_CFG_BLK_THREADED_TO_GOTO;
        }
      }
    }
    io->entry = resolve(io->entry);
  }

  // 2. Iterative DFS for RPO (`analyse`, ida-structure.js:604-640)
  for (uint32_t i = 0; i < n; ++i) {
    visiting[i] = 0u;
    io->out_rpo_index[i] = -1;
    io->out_idom[i] = -1;
    io->out_tin[i] = 0;
    io->out_tout[i] = 0;
    pred_hd[i] = -1;
    dom_hd[i] = -1;
  }

  uint32_t post_n = 0u;
  uint32_t sp = 0u;
  stk_id[sp] = io->entry;
  stk_st[sp] = 0u;
  visiting[io->entry] = 1u;
  ++sp;

  while (sp > 0u) {
    int32_t u = stk_id[sp - 1u];
    uint8_t st = stk_st[sp - 1u];
    const HexCfgBlock& b = blocks[u];
    int32_t nxt = -1;
    if (st == 0u) {
      stk_st[sp - 1u] = 1u;
      if (b.term_kind == HEX_CFG_TERM_GOTO || b.term_kind == HEX_CFG_TERM_IF) nxt = b.succ0;
    } else if (st == 1u) {
      stk_st[sp - 1u] = 2u;
      if (b.term_kind == HEX_CFG_TERM_IF) nxt = b.succ1;
    } else {
      post[post_n++] = u;
      --sp;
      continue;
    }
    if (nxt >= 0 && visiting[nxt] == 0u) {
      visiting[nxt] = 1u;
      stk_id[sp] = nxt;
      stk_st[sp] = 0u;
      ++sp;
    }
  }

  io->out_rpo_count = post_n;
  for (uint32_t i = 0; i < post_n; ++i) {
    int32_t u = post[post_n - 1u - i];
    io->out_rpo[i] = u;
    io->out_rpo_index[u] = static_cast<int32_t>(i);
  }

  // Build reachable predecessor lists
  uint32_t edge_cnt = 0u;
  auto add_pred = [&](int32_t u, int32_t v) {
    pred_src[edge_cnt] = u;
    pred_nxt[edge_cnt] = pred_hd[v];
    pred_hd[v] = static_cast<int32_t>(edge_cnt++);
  };
  for (uint32_t i = 0; i < post_n; ++i) {
    int32_t u = io->out_rpo[i];
    const HexCfgBlock& b = blocks[u];
    if (b.term_kind == HEX_CFG_TERM_GOTO) {
      add_pred(u, b.succ0);
    } else if (b.term_kind == HEX_CFG_TERM_IF) {
      add_pred(u, b.succ0);
      add_pred(u, b.succ1);
    }
  }

  // 3. Cooper-Harvey-Kennedy immediate dominators
  io->out_idom[io->entry] = io->entry;
  auto intersect = [&](int32_t a, int32_t b) -> int32_t {
    while (a != b) {
      while (io->out_rpo_index[a] > io->out_rpo_index[b]) a = io->out_idom[a];
      while (io->out_rpo_index[b] > io->out_rpo_index[a]) b = io->out_idom[b];
    }
    return a;
  };
  bool changed = true;
  while (changed) {
    changed = false;
    for (uint32_t i = 1u; i < post_n; ++i) {
      int32_t b = io->out_rpo[i];
      int32_t d = -1;
      for (int32_t e = pred_hd[b]; e >= 0; e = pred_nxt[e]) {
        int32_t p = pred_src[e];
        if (io->out_idom[p] < 0) continue;
        d = (d < 0) ? p : intersect(p, d);
      }
      if (d >= 0 && io->out_idom[b] != d) {
        io->out_idom[b] = d;
        changed = true;
      }
    }
  }

  // 4. Dominator tree tin/tout (iterative DFS)
  for (uint32_t i = 0; i < post_n; ++i) {
    int32_t b = io->out_rpo[i];
    if (b == io->entry) continue;
    int32_t p = io->out_idom[b];
    if (p >= 0) {
      dom_nxt[b] = dom_hd[p];
      dom_hd[p] = b;
    }
  }
  int32_t timer = 0;
  sp = 0u;
  stk_id[sp] = io->entry;
  stk_st[sp] = 0u;
  ++sp;
  while (sp > 0u) {
    int32_t u = stk_id[sp - 1u];
    if (stk_st[sp - 1u] == 0u) {
      io->out_tin[u] = ++timer;
      stk_st[sp - 1u] = 1u;
      for (int32_t c = dom_hd[u]; c >= 0; c = dom_nxt[c]) {
        stk_id[sp] = c;
        stk_st[sp] = 0u;
        ++sp;
      }
    } else {
      io->out_tout[u] = timer;
      --sp;
    }
  }

  // 5. Reducibility check: every retreating edge (rpoIndex[v] <= rpoIndex[u]) must be a back-edge (dominates(v, u))
  auto dominates = [&](int32_t a, int32_t b) -> bool {
    return io->out_tin[a] > 0 && io->out_tin[b] > 0 &&
           io->out_tin[a] <= io->out_tin[b] && io->out_tout[b] <= io->out_tout[a];
  };
  uint8_t reducible = 1u;
  for (uint32_t i = 0; i < post_n && reducible; ++i) {
    int32_t u = io->out_rpo[i];
    const HexCfgBlock& b = blocks[u];
    auto chk = [&](int32_t v) {
      if (v >= 0 && io->out_rpo_index[v] <= io->out_rpo_index[u] && !dominates(v, u)) {
        reducible = 0u;
      }
    };
    if (b.term_kind == HEX_CFG_TERM_GOTO) chk(b.succ0);
    else if (b.term_kind == HEX_CFG_TERM_IF) { chk(b.succ0); chk(b.succ1); }
  }
  io->out_reducible = reducible;
  return HEX_OK;
}

}  // namespace hex_struct

extern "C" {

HEX_WASM_EXPORT("hex_struct_find_top_cmp")
int32_t hex_struct_find_top_cmp(
    const char* expr,
    uint32_t expr_len,
    struct HexStructTopCmp* out_cmp) {
  if ((!expr && expr_len > 0u) || !out_cmp) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  return hex_struct::find_top_cmp_impl({expr ? expr : "", expr_len}, out_cmp) ? 1 : 0;
}

HEX_WASM_EXPORT("hex_struct_negate_cond")
int32_t hex_struct_negate_cond(
    const char* cond,
    uint32_t cond_len,
    const char* float_names_blob,
    uint32_t float_names_len,
    uint32_t flags,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!cond && cond_len > 0u) || (!float_names_blob && float_names_len > 0u) || !out_buf || !out_len) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  *out_len = 0u;
  return hex_struct::negate_cond_impl(
      {cond ? cond : "", cond_len},
      float_names_blob, float_names_len, flags, out_buf, out_cap, out_len);
}

HEX_WASM_EXPORT("hex_struct_analyse_cfg")
int32_t hex_struct_analyse_cfg(struct HexCfgAnalyseIo* io) {
  return hex_struct::analyse_cfg_impl(io);
}

}  // extern "C"
