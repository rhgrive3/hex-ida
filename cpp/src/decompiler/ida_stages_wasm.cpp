#include "hex_ida_stages.hpp"

extern "C" void* hex_engine_scratch_alloc(uint32_t bytes);

namespace {

static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}
static inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
static inline bool is_alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
static inline bool is_ident_start(char c) { return is_alpha(c) || c == '_'; }
static inline bool is_word(char c) { return is_ident_start(c) || is_digit(c); }
static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static inline int32_t match_paren(const char* s, uint32_t len, uint32_t open) {
  int32_t depth = 0;
  char quote = 0;
  for (uint32_t i = open; i < len; ++i) {
    char c = s[i];
    if (quote) {
      if (c == '\\') {
        ++i;
        continue;
      }
      if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') {
      quote = c;
      continue;
    }
    if (c == '(') ++depth;
    else if (c == ')' && --depth == 0) return static_cast<int32_t>(i);
  }
  return -1;
}

// ============================================================================
// 1. ida-webs.js: Reaching Definitions & Backward Liveness + Interference
// ============================================================================

__attribute__((noinline)) static int32_t webs_run_rd_impl(const HexWebsRdArgs* a) {
  if (!a || a->node_count == 0u || a->word_count == 0u ||
      a->entry_id >= a->node_count ||
      !a->rpo_no_entry || !a->pred_off || !a->succ_off ||
      !a->node_def_id || !a->in_bits || !a->out_bits) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  if (a->var_count > 0u && !a->var_mask) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

  const uint32_t N = a->node_count;
  const uint32_t V = a->var_count;
  const uint32_t W = a->word_count;
  if (N > 0x100000u || W > 0x10000u || N > (0x3FFFFFFFu / W) ||
      (V > 0u && V > (0x3FFFFFFFu / W)) || a->rpo_count > N) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  for (uint32_t i = 0u; i < N; ++i) {
    if (a->pred_off[i] > a->pred_off[i + 1u] || a->succ_off[i] > a->succ_off[i + 1u]) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
  }
  const uint32_t pred_total = a->pred_off[N];
  const uint32_t succ_total = a->succ_off[N];
  if ((pred_total > 0u && !a->pred_ids) || (succ_total > 0u && !a->succ_ids)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }

  uint8_t* dirty = static_cast<uint8_t*>(hex_engine_scratch_alloc(N));
  if (!dirty) return -static_cast<int32_t>(HEX_ERR_OOM);

  const uint32_t total_words = N * W;
  for (uint32_t i = 0u; i < total_words; ++i) {
    a->in_bits[i] = 0u;
    a->out_bits[i] = 0u;
  }
  for (uint32_t i = 0u; i < N; ++i) dirty[i] = 1u;

  const uint32_t entry_off = a->entry_id * W;
  for (uint32_t i = 0u; i < V; ++i) {
    uint32_t w = i >> 5;
    if (w < W) a->out_bits[entry_off + w] |= (1u << (i & 31u));
  }

  const uint32_t max_iters = a->max_iters ? a->max_iters : 250u;
  bool rd_changed = true;
  for (uint32_t guard = 0u; rd_changed && guard < max_iters; ++guard) {
    rd_changed = false;
    for (uint32_t idx = 0u; idx < a->rpo_count; ++idx) {
      uint32_t id = a->rpo_no_entry[idx];
      if (id >= N || !dirty[id]) continue;
      dirty[id] = 0u;

      const uint32_t in_off = id * W;
      const uint32_t out_off = id * W;
      const uint32_t p_start = a->pred_off[id];
      const uint32_t p_end = a->pred_off[id + 1u];
      if (p_start > p_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      const uint32_t plen = p_end - p_start;
      if (plen > 0u && !a->pred_ids) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

      if (plen == 1u) {
        uint32_t pid0 = a->pred_ids[p_start];
        if (pid0 >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t p0 = pid0 * W;
        for (uint32_t w = 0u; w < W; ++w) a->in_bits[in_off + w] = a->out_bits[p0 + w];
      } else if (plen == 2u) {
        uint32_t pid0 = a->pred_ids[p_start];
        uint32_t pid1 = a->pred_ids[p_start + 1u];
        if (pid0 >= N || pid1 >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t p0 = pid0 * W;
        uint32_t p1 = pid1 * W;
        for (uint32_t w = 0u; w < W; ++w) {
          a->in_bits[in_off + w] = a->out_bits[p0 + w] | a->out_bits[p1 + w];
        }
      } else {
        for (uint32_t w = 0u; w < W; ++w) a->in_bits[in_off + w] = 0u;
        for (uint32_t pi = p_start; pi < p_end; ++pi) {
          uint32_t pid = a->pred_ids[pi];
          if (pid >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
          uint32_t p_off = pid * W;
          for (uint32_t w = 0u; w < W; ++w) a->in_bits[in_off + w] |= a->out_bits[p_off + w];
        }
      }

      bool node_changed = false;
      int32_t d = a->node_def_id[id];
      if (d >= 0) {
        if (!a->def_var) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t ud = static_cast<uint32_t>(d);
        uint32_t dw = ud >> 5;
        if (ud >= a->def_count || dw >= W) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t vi = a->def_var[ud];
        if (vi >= V) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t m_off = vi * W;
        uint32_t dm = 1u << (ud & 31u);
        for (uint32_t w = 0u; w < W; ++w) {
          uint32_t val = a->in_bits[in_off + w] & ~a->var_mask[m_off + w];
          if (w == dw) val |= dm;
          if (a->out_bits[out_off + w] != val) {
            a->out_bits[out_off + w] = val;
            node_changed = true;
          }
        }
      } else {
        for (uint32_t w = 0u; w < W; ++w) {
          uint32_t val = a->in_bits[in_off + w];
          if (a->out_bits[out_off + w] != val) {
            a->out_bits[out_off + w] = val;
            node_changed = true;
          }
        }
      }

      if (node_changed) {
        rd_changed = true;
        uint32_t s_start = a->succ_off[id];
        uint32_t s_end = a->succ_off[id + 1u];
        if (s_start > s_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        if (s_end > s_start && !a->succ_ids) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        for (uint32_t si = s_start; si < s_end; ++si) {
          uint32_t sid = a->succ_ids[si];
          if (sid < N) dirty[sid] = 1u;
        }
      }
    }
  }
  return rd_changed ? 1 : 0;
}

__attribute__((noinline)) static int32_t webs_run_liveness_adj_impl(const HexWebsLivenessArgs* a) {
  if (!a || a->node_count == 0u || a->web_count == 0u || a->word_count == 0u ||
      !a->po || !a->rpo_no_entry || !a->pred_off || !a->succ_off ||
      !a->node_flags || !a->node_def_w || !a->node_skip_src || !a->use_w_off ||
      !a->live_in || !a->live_out || !a->adj) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  const uint32_t N = a->node_count;
  const uint32_t K = a->web_count;
  const uint32_t Ww = a->word_count;
  if (N > 0x100000u || K > 0x100000u || Ww > 0x10000u ||
      N > (0x3FFFFFFFu / Ww) || K > (0x3FFFFFFFu / Ww)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }

  uint8_t* dirty = static_cast<uint8_t*>(hex_engine_scratch_alloc(N));
  uint32_t* tmp_in = static_cast<uint32_t*>(hex_engine_scratch_alloc(Ww * 4u));
  if (!dirty || !tmp_in) return -static_cast<int32_t>(HEX_ERR_OOM);

  const uint32_t nw = N * Ww;
  for (uint32_t i = 0u; i < nw; ++i) {
    a->live_in[i] = 0u;
    a->live_out[i] = 0u;
  }
  for (uint32_t i = 0u; i < N; ++i) dirty[i] = 1u;

  if (a->po_count > N || a->rpo_count > N) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  for (uint32_t i = 0u; i < N; ++i) {
    if (a->pred_off[i] > a->pred_off[i + 1u] ||
        a->succ_off[i] > a->succ_off[i + 1u] ||
        a->use_w_off[i] > a->use_w_off[i + 1u]) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
  }
  if ((a->pred_off[N] > 0u && !a->pred_ids) ||
      (a->succ_off[N] > 0u && !a->succ_ids) ||
      (a->use_w_off[N] > 0u && !a->use_ws)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  const uint32_t max_iters = a->max_iters ? a->max_iters : 250u;
  bool l_changed = true;
  for (uint32_t guard = 0u; l_changed && guard < max_iters; ++guard) {
    l_changed = false;
    for (uint32_t idx = 0u; idx < a->po_count; ++idx) {
      uint32_t id = a->po[idx];
      if (id >= N || !dirty[id]) continue;
      dirty[id] = 0u;

      const uint32_t out_off = id * Ww;
      const uint32_t in_off = id * Ww;
      const uint32_t s_start = a->succ_off[id];
      const uint32_t s_end = a->succ_off[id + 1u];
      if (s_start > s_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      const uint32_t slen = s_end - s_start;
      if (slen > 0u && !a->succ_ids) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

      if (slen == 0u) {
        for (uint32_t w = 0u; w < Ww; ++w) {
          a->live_out[out_off + w] = 0u;
          tmp_in[w] = 0u;
        }
      } else if (slen == 1u) {
        uint32_t sid0 = a->succ_ids[s_start];
        if (sid0 >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t s0 = sid0 * Ww;
        for (uint32_t w = 0u; w < Ww; ++w) {
          uint32_t v = a->live_in[s0 + w];
          a->live_out[out_off + w] = v;
          tmp_in[w] = v;
        }
      } else if (slen == 2u) {
        uint32_t sid0 = a->succ_ids[s_start];
        uint32_t sid1 = a->succ_ids[s_start + 1u];
        if (sid0 >= N || sid1 >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        uint32_t s0 = sid0 * Ww;
        uint32_t s1 = sid1 * Ww;
        for (uint32_t w = 0u; w < Ww; ++w) {
          uint32_t v = a->live_in[s0 + w] | a->live_in[s1 + w];
          a->live_out[out_off + w] = v;
          tmp_in[w] = v;
        }
      } else {
        for (uint32_t w = 0u; w < Ww; ++w) tmp_in[w] = 0u;
        for (uint32_t si = s_start; si < s_end; ++si) {
          uint32_t sid = a->succ_ids[si];
          if (sid >= N) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
          uint32_t s_off = sid * Ww;
          for (uint32_t w = 0u; w < Ww; ++w) tmp_in[w] |= a->live_in[s_off + w];
        }
        for (uint32_t w = 0u; w < Ww; ++w) a->live_out[out_off + w] = tmp_in[w];
      }

      int32_t dw = a->node_def_w[id];
      if (dw >= 0) {
        uint32_t udw = static_cast<uint32_t>(dw);
        if (udw < K && (udw >> 5) < Ww) {
          tmp_in[udw >> 5] &= ~(1u << (udw & 31u));
        }
      }
      uint32_t u_start = a->use_w_off[id];
      uint32_t u_end = a->use_w_off[id + 1u];
      if (u_start > u_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      if (u_end > u_start && !a->use_ws) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      for (uint32_t ui = u_start; ui < u_end; ++ui) {
        uint32_t uw = a->use_ws[ui];
        if (uw < K && (uw >> 5) < Ww) {
          tmp_in[uw >> 5] |= (1u << (uw & 31u));
        }
      }

      bool in_changed = false;
      for (uint32_t w = 0u; w < Ww; ++w) {
        uint32_t val = tmp_in[w];
        if (a->live_in[in_off + w] != val) {
          a->live_in[in_off + w] = val;
          in_changed = true;
        }
      }
      if (in_changed) {
        l_changed = true;
        uint32_t p_start = a->pred_off[id];
        uint32_t p_end = a->pred_off[id + 1u];
        if (p_start > p_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        if (p_end > p_start && !a->pred_ids) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
        for (uint32_t pi = p_start; pi < p_end; ++pi) {
          uint32_t pid = a->pred_ids[pi];
          if (pid < N) dirty[pid] = 1u;
        }
      }
    }
  }
  if (l_changed) return 1;

  // Build symmetric interference matrix `adj`
  const uint32_t kw = K * Ww;
  for (uint32_t i = 0u; i < kw; ++i) a->adj[i] = 0u;

  for (uint32_t idx = 0u; idx < a->rpo_count; ++idx) {
    uint32_t id = a->rpo_no_entry[idx];
    if (id >= N) continue;
    if ((a->node_flags[id] & HEX_WEBS_NODE_REMOVED) != 0u) continue;
    int32_t d_i = a->node_def_w[id];
    if (d_i < 0) continue;
    uint32_t d = static_cast<uint32_t>(d_i);
    if (d >= K || (d >> 5) >= Ww) continue;
    int32_t skip_src = a->node_skip_src[id];
    const uint32_t out_off = id * Ww;
    const uint32_t d_off = d * Ww;
    const uint32_t d_word = d >> 5;
    const uint32_t d_mask = 1u << (d & 31u);

    for (uint32_t w = 0u; w < Ww; ++w) {
      uint32_t bits = a->live_out[out_off + w];
      while (bits) {
        uint32_t bit = static_cast<uint32_t>(__builtin_ctz(bits));
        uint32_t lsb = 1u << bit;
        uint32_t u = (w << 5) + bit;
        if (u < K && u != d && static_cast<int32_t>(u) != skip_src) {
          a->adj[d_off + w] |= lsb;
          a->adj[u * Ww + d_word] |= d_mask;
        }
        bits ^= lsb;
      }
    }
    if ((a->node_flags[id] & HEX_WEBS_NODE_IS_FOR) != 0u) {
      uint32_t u_start = a->use_w_off[id];
      uint32_t u_end = a->use_w_off[id + 1u];
      if (u_start > u_end) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      if (u_end > u_start && !a->use_ws) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
      for (uint32_t ui = u_start; ui < u_end; ++ui) {
        uint32_t u = a->use_ws[ui];
        if (u < K && (u >> 5) < Ww && u != d) {
          a->adj[d_off + (u >> 5)] |= (1u << (u & 31u));
          a->adj[u * Ww + d_word] |= d_mask;
        }
      }
    }
  }
  return 0;
}

// ============================================================================
// 2. ida-frame.js: Slot Reference Matcher & Stack-Protector Line Classifier
// ============================================================================

static inline bool parse_frame_lit(const char* s, uint32_t len, uint32_t& p, int64_t* out_val) {
  uint32_t i = p;
  uint64_t val = 0ULL;
  bool overflow = false;
  if (i + 2u < len && s[i] == '0' && (s[i + 1u] == 'x' || s[i + 1u] == 'X') && is_hex(s[i + 2u])) {
    i += 2u;
    while (i < len && is_hex(s[i])) {
      char c = s[i++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(10 + c - 'a')
                 : static_cast<uint64_t>(10 + c - 'A');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) overflow = true;
      else val = (val << 4) | d;
    }
  } else if (i < len && is_digit(s[i])) {
    while (i < len && is_digit(s[i])) {
      uint64_t d = static_cast<uint64_t>(s[i++] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) overflow = true;
      else val = val * 10ULL + d;
    }
  } else {
    return false;
  }
  // Optional [uU]?[lL]{0,2}
  if (i < len && (s[i] == 'u' || s[i] == 'U')) ++i;
  if (i < len && (s[i] == 'l' || s[i] == 'L')) ++i;
  if (i < len && (s[i] == 'l' || s[i] == 'L')) ++i;
  p = i;
  // Reject >UINT64_MAX or [2^63, 2^64-65536) which cannot match int64_t JS num()
  if (overflow || (val >= 0x8000000000000000ULL && val < 0xFFFFFFFFFFFF0000ULL)) {
    return false;
  }
  *out_val = static_cast<int64_t>(val);
  return true;
}

// Matches `slotRefRe(base)` = /(?:\(\(uintptr_t\)\(BASE\)\s*\+\s*LIT\)|\(uintptr_t\)BASE\b(?!\s*[-+]))/g
__attribute__((noinline)) static uint32_t frame_slot_ref_matches_impl(
    const char* s, uint32_t len, uint32_t base_is_x29, int64_t target_off) {
  const char* base = base_is_x29 ? "x29" : "sp";
  const uint32_t blen = base_is_x29 ? 3u : 2u;
  for (uint32_t i = 0u; i + 11u + blen <= len; ++i) {
    if (s[i] != '(') continue;
    // Branch 1: ((uintptr_t)(BASE)\s*\+\s*LIT)
    if (i + 14u + blen <= len && bytes_eq(s + i, "((uintptr_t)(", 13u) &&
        bytes_eq(s + i + 13u, base, blen) && s[i + 13u + blen] == ')') {
      uint32_t q = i + 14u + blen;
      while (q < len && is_ws(s[q])) ++q;
      if (q < len && s[q] == '+') {
        ++q;
        while (q < len && is_ws(s[q])) ++q;
        int64_t parsed = 0;
        if (parse_frame_lit(s, len, q, &parsed) && q < len && s[q] == ')') {
          if (parsed == target_off) return 1u;
        }
      }
    }
    // Branch 2: (uintptr_t)BASE\b(?!\s*[-+])
    if (bytes_eq(s + i, "(uintptr_t)", 11u) &&
        bytes_eq(s + i + 11u, base, blen)) {
      uint32_t after = i + 11u + blen;
      if (after >= len || !is_word(s[after])) {
        uint32_t q = after;
        while (q < len && is_ws(s[q])) ++q;
        if (q >= len || (s[q] != '+' && s[q] != '-')) {
          if (target_off == 0) return 1u;
        }
      }
    }
  }
  return 0u;
}

__attribute__((noinline)) static uint32_t frame_classify_line_impl(const char* s, uint32_t len) {
  uint32_t flags = 0u;
  // CTRL_OR_LABEL_RE = /^(?:if|else|while|for|do|switch|case|default|goto)\b|[{}]|^[A-Za-z_]\w*:$/
  bool has_brace = false;
  for (uint32_t i = 0u; i < len; ++i) {
    if (s[i] == '{' || s[i] == '}') { has_brace = true; break; }
  }
  if (has_brace) {
    flags |= HEX_FRAME_LINE_CTRL_LBL;
  } else if (len > 0u && is_ident_start(s[0])) {
    uint32_t p = 1u;
    while (p < len && is_word(s[p])) ++p;
    if (p + 1u == len && s[p] == ':') {
      flags |= HEX_FRAME_LINE_CTRL_LBL;
    } else {
      static constexpr const char* kCtrlKws[] = {
        "if", "else", "while", "for", "do", "switch", "case", "default", "goto"
      };
      static constexpr uint8_t kCtrlLens[] = {2, 4, 5, 3, 2, 6, 4, 7, 4};
      for (uint32_t k = 0u; k < 9u; ++k) {
        if (p == kCtrlLens[k] && bytes_eq(s, kCtrlKws[k], p)) {
          flags |= HEX_FRAME_LINE_CTRL_LBL;
          break;
        }
      }
    }
  }

  // SP_MUT_RE = /\bsp\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)/
  for (uint32_t i = 0u; i + 2u <= len; ++i) {
    if (s[i] == 's' && s[i + 1u] == 'p' &&
        (i == 0u || !is_word(s[i - 1u])) &&
        (i + 2u == len || !is_word(s[i + 2u]))) {
      uint32_t p = i + 2u;
      while (p < len && is_ws(s[p])) ++p;
      if (p < len) {
        char c0 = s[p];
        char c1 = (p + 1u < len) ? s[p + 1u] : '\0';
        char c2 = (p + 2u < len) ? s[p + 2u] : '\0';
        if ((c0 == '=' && c1 != '=') ||
            (c0 == '+' && c1 == '+') || (c0 == '-' && c1 == '-') ||
            (c1 == '=' && c2 != '=' && (c0 == '-' || c0 == '+' || c0 == '*' || c0 == '/' ||
                                        c0 == '%' || c0 == '&' || c0 == '|' || c0 == '^'))) {
          flags |= HEX_FRAME_LINE_SP_MUT;
          break;
        }
      }
    }
  }
  return flags;
}

// ============================================================================
// 3. ida-pointers.js: Pointer Deref & Cast Span Scanner (L1014-1072)
// ============================================================================

struct PtrTypeEntry {
  const char* name;
  uint8_t len;
  uint8_t elem_size;
};

// All 37 types matched by CAST_PTR_TYPE_SRC (void + 36 ELEM_SIZE types)
static constexpr PtrTypeEntry kPtrTypes[] = {
  {"void", 4, 0},
  {"_BYTE", 5, 1},
  {"char", 4, 1},
  {"signed char", 11, 1},
  {"unsigned char", 13, 1},
  {"__int8", 6, 1},
  {"unsigned __int8", 15, 1},
  {"int8_t", 6, 1},
  {"uint8_t", 7, 1},
  {"uint8", 5, 1},
  {"_WORD", 5, 2},
  {"short", 5, 2},
  {"unsigned short", 14, 2},
  {"__int16", 7, 2},
  {"unsigned __int16", 16, 2},
  {"int16_t", 7, 2},
  {"uint16_t", 8, 2},
  {"uint16", 6, 2},
  {"_DWORD", 6, 4},
  {"int", 3, 4},
  {"unsigned int", 12, 4},
  {"__int32", 7, 4},
  {"unsigned __int32", 16, 4},
  {"int32_t", 7, 4},
  {"uint32_t", 8, 4},
  {"uint32", 6, 4},
  {"float", 5, 4},
  {"_QWORD", 6, 8},
  {"__int64", 7, 8},
  {"unsigned __int64", 16, 8},
  {"int64_t", 7, 8},
  {"uint64_t", 8, 8},
  {"uint64", 6, 8},
  {"long", 4, 8},
  {"unsigned long", 13, 8},
  {"long long", 9, 8},
  {"unsigned long long", 18, 8},
  {"double", 6, 8},
  {"size_t", 6, 8},
  {"uintptr_t", 9, 8},
  {"_OWORD", 6, 16},
  {"__int128", 8, 16},
  {"unsigned __int128", 17, 16},
};

static inline bool match_ptr_type_norm(
    const char* s, uint32_t t_start, uint32_t t_end,
    uint8_t* out_size, bool* out_is_const) {
  char buf[32];
  uint32_t n = 0u;
  bool pending_ws = false;
  for (uint32_t i = t_start; i < t_end; ++i) {
    char c = s[i];
    if (is_ws(c)) {
      pending_ws = true;
    } else {
      if (pending_ws && n > 0u) {
        if (n >= sizeof(buf)) return false;
        buf[n++] = ' ';
      }
      pending_ws = false;
      if (n >= sizeof(buf)) return false;
      buf[n++] = c;
    }
  }
  uint32_t off = 0u;
  bool is_const = false;
  if (n > 6u && bytes_eq(buf, "const ", 6u)) {
    is_const = true;
    off = 6u;
  }
  uint32_t rem = n - off;
  for (uint32_t k = 0u; k < sizeof(kPtrTypes) / sizeof(kPtrTypes[0]); ++k) {
    if (kPtrTypes[k].len == rem && bytes_eq(buf + off, kPtrTypes[k].name, rem)) {
      *out_size = kPtrTypes[k].elem_size;
      *out_is_const = is_const;
      return true;
    }
  }
  return false;
}

// U64_CAST_PREFIX_RE = /^\(\s*(?:unsigned\s+__int64|__int64|uintptr_t|uint64_t|uint64|int64_t)\s*\)\s*/
static inline uint32_t skip_u64_cast_prefix(const char* s, uint32_t len, uint32_t pos) {
  while (pos < len && s[pos] == '(') {
    uint32_t p = pos + 1u;
    while (p < len && is_ws(s[p])) ++p;
    uint32_t ts = p;
    while (p < len && s[p] != ')' && s[p] != '(') ++p;
    if (p >= len || s[p] != ')') break;
    uint32_t te = p;
    while (te > ts && is_ws(s[te - 1u])) --te;
    char buf[24];
    uint32_t n = 0u;
    bool pws = false;
    bool ok = true;
    for (uint32_t i = ts; i < te; ++i) {
      if (is_ws(s[i])) pws = true;
      else {
        if (pws && n > 0u) { if (n >= sizeof(buf)) { ok = false; break; } buf[n++] = ' '; }
        pws = false;
        if (n >= sizeof(buf)) { ok = false; break; }
        buf[n++] = s[i];
      }
    }
    if (!ok) break;
    bool is_u64 = (n == 16u && bytes_eq(buf, "unsigned __int64", 16u)) ||
                  (n == 7u && bytes_eq(buf, "__int64", 7u)) ||
                  (n == 9u && bytes_eq(buf, "uintptr_t", 9u)) ||
                  (n == 8u && bytes_eq(buf, "uint64_t", 8u)) ||
                  (n == 6u && bytes_eq(buf, "uint64", 6u)) ||
                  (n == 7u && bytes_eq(buf, "int64_t", 7u));
    if (!is_u64) break;
    pos = p + 1u;
    while (pos < len && is_ws(s[pos])) ++pos;
  }
  return pos;
}

// REG-OBJC-IR-SLOT: v2 = *(_QWORD *)unk_102924708 reads RootViewController.
// An unk_ symbol is the address of the slot. Mark only a complete pointer
// read, never the bare address, a store, a narrower read, or multiplication.
// The caller supplies code with comments masked and checks the Mach-O fixup.
// See pointer_spans() in test_pr9993_recovery_contracts_native.cpp and
// tests/decompiler/objc-data-slots.test.mjs.
static bool slot_load_context(const char* s, uint32_t len, uint32_t start,
                              uint32_t ts, uint32_t te, uint32_t op, uint32_t end) {
  if (end - op < 7u || end - op > 20u || !bytes_eq(s + op, "unk_", 4u)) return false;
  for (uint32_t i = op + 4u; i < end; ++i) if (!is_hex(s[i])) return false;
  // Only the integer spellings used by the IR printer and Clean View. An
  // eight-byte floating load has the same size but a different value.
  if (!((te - ts == 6u && bytes_eq(s + ts, "_QWORD", 6u)) ||
        (te - ts == 8u && bytes_eq(s + ts, "uint64_t", 8u)) ||
        (te - ts == 16u && bytes_eq(s + ts, "unsigned __int64", 16u)))) return false;
  uint32_t left = start, right = end;
  while (left && is_ws(s[left - 1u])) --left;
  while (right < len && is_ws(s[right])) ++right;
  if (!left || right == len) return false;
  const char prev = s[left - 1u], next = s[right];
  if (prev == '[' && right > end && is_ident_start(next)) return true; // ObjC receiver
  if (next != ';' && next != ',' && next != ')') return false;
  if (prev == '=' || prev == ',') return true;
  // REG-OBJC-IR-SLOT: UICKeyChainStore also passes a class as the first
  // argument of a cast callee, ((T (*)(uint64_t))fn)(*(_QWORD *)unk_X).
  if (prev == '(' && left >= 2u && s[left - 2u] == ')') return true;
  if (prev == '(' && left >= 2u && is_word(s[left - 2u])) {
    // A grouped lvalue (&(*...)) and sizeof(*...) are not argument reads.
    return !(left >= 7u && bytes_eq(s + left - 7u, "sizeof", 6u));
  }
  return left >= 6u && bytes_eq(s + left - 6u, "return", 6u) &&
         (left == 6u || !is_word(s[left - 7u]));
}

__attribute__((noinline)) static int32_t ptr_scan_spans_impl(
    const char* s, uint32_t len, HexPtrSpan* out_spans, uint32_t out_cap) {
  uint32_t count = 0u;
  uint32_t i = 0u;
  while (i < len) {
    if (s[i] == '"' || s[i] == '\'') {
      char q = s[i++];
      while (i < len && s[i] != q) {
        if (s[i] == '\\' && i + 1u < len) ++i;
        ++i;
      }
      if (i < len) ++i;
      continue;
    }
    // Match optional '*' followed by '('
    bool is_deref = false;
    uint32_t start = i;
    uint32_t lp = i;
    if (s[i] == '*' && i + 1u < len && s[i + 1u] == '(') {
      is_deref = true;
      lp = i + 1u;
    } else if (s[i] == '(') {
      lp = i;
    } else {
      ++i;
      continue;
    }

    uint32_t p = lp + 1u;
    while (p < len && is_ws(s[p])) ++p;
    uint32_t t_start = p;
    // Scan until '*' (single pointer cast)
    while (p < len && s[p] != '*' && s[p] != ')' && s[p] != '(') ++p;
    if (p >= len || s[p] != '*') {
      ++i;
      continue;
    }
    uint32_t t_end = p;
    while (t_end > t_start && is_ws(s[t_end - 1u])) --t_end;
    ++p;  // consume '*'
    while (p < len && is_ws(s[p])) ++p;
    if (p >= len || s[p] != ')') {
      ++i;
      continue;
    }
    ++p;  // consume ')'
    while (p < len && is_ws(s[p])) ++p;
    uint32_t after_cast = p;

    uint8_t elem_size = 0u;
    bool is_const = false;
    if (!match_ptr_type_norm(s, t_start, t_end, &elem_size, &is_const)) {
      ++i;
      continue;
    }

    // Advance search cursor to `after_cast` (matches JS DEREF_CAST_RE.exec progression!)
    i = after_cast;

    if (after_cast >= len) continue;
    if (!is_deref && start > 0u && is_word(s[start - 1u])) continue;

    uint32_t op_start = skip_u64_cast_prefix(s, len, after_cast);
    if (op_start >= len) continue;

    uint32_t op_end = 0u;
    bool parenthesized = false;
    if (s[op_start] == '(') {
      int32_t close = match_paren(s, len, op_start);
      if (close < 0) continue;
      uint32_t uclose = static_cast<uint32_t>(close);
      if (uclose + 1u < len) {
        char nxt = s[uclose + 1u];
        if (nxt == '[' || nxt == '(' || nxt == '.') continue;
      }
      op_end = uclose + 1u;
      parenthesized = true;
    } else if (is_ident_start(s[op_start])) {
      uint32_t after_id = op_start + 1u;
      while (after_id < len && is_word(s[after_id])) ++after_id;
      uint32_t r = after_id;
      while (r < len && is_ws(s[r])) ++r;
      if (r < len) {
        char r0 = s[r];
        char r1 = (r + 1u < len) ? s[r + 1u] : '\0';
        if (r0 == '[' || r0 == '(' || r0 == '.' ||
            (r0 == '-' && r1 == '>') ||
            (r0 == '+' && r1 == '+') ||
            (r0 == '-' && r1 == '-')) {
          continue;
        }
      }
      op_end = after_id;
    } else {
      continue;
    }

    // PR #9993 B7/43: a 65536-byte "unsigned ... int" span cannot fit
    // type_len. Do not return a partial success: ptrScanSpansWasm needs
    // a negative status to retry *all* spans. See pointer_spans() in
    // test_pr9993_recovery_contracts_native.cpp.
    if (t_end < t_start || (t_end - t_start) > 0xFFFFu) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
    if (count >= out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    uint8_t flags = (is_deref ? HEX_PTR_SPAN_DEREF : 0u) |
                    (is_const ? HEX_PTR_SPAN_CONST : 0u) |
                    (parenthesized ? HEX_PTR_SPAN_PARENS : 0u);
    if (is_deref && elem_size == 8u && op_start == after_cast && !parenthesized &&
        slot_load_context(s, len, start, t_start, t_end, op_start, op_end)) {
      flags |= HEX_PTR_SPAN_SLOT_LOAD;
    }
    out_spans[count++] = {
      start,
      op_end,
      op_start,
      t_start,
      static_cast<uint16_t>(t_end - t_start),
      elem_size,
      flags,
    };
  }
  return static_cast<int32_t>(count);
}

// ============================================================================
// 4. ida-names.js: Hex Flag Scanner & Safe Pointer Hex Context
// ============================================================================

__attribute__((noinline)) static uint32_t names_scan_hex_flags_impl(const char* s, uint32_t len) {
  uint32_t flags = 0u;
  for (uint32_t i = 0u; i + 2u < len; ++i) {
    if (s[i] != '0' || (s[i + 1u] != 'x' && s[i + 1u] != 'X')) continue;
    if (i > 0u && is_word(s[i - 1u])) {
      ++i;
      continue;
    }
    uint32_t j = i + 2u;
    while (j < len && is_hex(s[j])) ++j;
    uint32_t digits = j - (i + 2u);
    if (digits == 0u) {
      ++i;
      continue;
    }
    flags |= HEX_NAMES_ANY;
    if (digits == 2u) {
      char hi = s[i + 2u];
      if (hi >= '2' && hi <= '7') {
        char lo = s[i + 3u];
        if (!(hi == '7' && (lo == 'F' || lo == 'f'))) {
          flags |= HEX_NAMES_2_PRINTABLE;
        }
      }
    } else if (digits >= 3u) {
      flags |= HEX_NAMES_3_PLUS;
      if (digits >= 12u && digits <= 16u) flags |= HEX_NAMES_16_ASCII;
      if (digits == 8u || digits == 16u) {
        char d0 = s[i + 2u];
        char d_last = s[j - 1u];
        if ((d0 == '8' && d_last == '0') ||
            ((d0 == '7' || d0 == 'F' || d0 == 'f') && (d_last == 'F' || d_last == 'f'))) {
          flags |= HEX_NAMES_LIMIT_CAND;
        }
      }
    }
    if (flags == 31u) break;
    i = j - 1u;
  }
  return flags;
}

__attribute__((noinline)) static uint32_t names_is_safe_ptr_hex_impl(
    const char* s, uint32_t len, uint32_t start, uint32_t end) {
  if (!s || start > len || end > len || end < start) return 0u;
  uint32_t li = start;
  while (li > 0u && is_ws(s[li - 1u])) --li;
  uint32_t ri = end;
  while (ri < len && is_ws(s[ri])) ++ri;

  if (ri < len) {
    char rc = s[ri];
    bool right_delim = (rc == ';' || rc == ',' || rc == ')' || rc == ':' || rc == '?');
    if (!right_delim) {
      char rc2 = (ri + 1u < len) ? s[ri + 1u] : '\0';
      if (!((rc == '=' || rc == '!') && rc2 == '=')) return 0u;
    }
  }

  if (li == 0u) return 1u;
  const uint32_t lidx = li - 1u;
  char lc = s[lidx];
  if (lc == '(' || lc == ')' || lc == ',' || lc == '?' || lc == ':') return 1u;
  if (lc == '=') {
    if (lidx == 0u) return 1u;
    char prev = s[lidx - 1u];
    if (prev == '=' || prev == '!') return 1u;
    if (prev == '+' || prev == '-' || prev == '*' || prev == '/' || prev == '%' ||
        prev == '&' || prev == '|' || prev == '^' || prev == '<' || prev == '>') {
      return 0u;
    }
    return 1u;
  }
  if (lc == 'n' && lidx >= 5u &&
      s[lidx - 1u] == 'r' && s[lidx - 2u] == 'u' && s[lidx - 3u] == 't' &&
      s[lidx - 4u] == 'e' && s[lidx - 5u] == 'r' &&
      (lidx == 5u || !is_word(s[lidx - 6u]))) {
    return 1u;
  }
  return 0u;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_webs_run_rd")
int32_t hex_webs_run_rd(const struct HexWebsRdArgs* args) {
  return webs_run_rd_impl(args);
}

HEX_WASM_EXPORT("hex_webs_run_liveness_adj")
int32_t hex_webs_run_liveness_adj(const struct HexWebsLivenessArgs* args) {
  return webs_run_liveness_adj_impl(args);
}

HEX_WASM_EXPORT("hex_frame_classify_line")
uint32_t hex_frame_classify_line(const char* code, uint32_t code_len) {
  if (!code && code_len > 0u) return 0u;
  return frame_classify_line_impl(code ? code : "", code_len);
}

HEX_WASM_EXPORT("hex_frame_slot_ref_matches")
uint32_t hex_frame_slot_ref_matches(
    const char* code, uint32_t code_len, uint32_t base_is_x29, int64_t target_off) {
  if (!code && code_len > 0u) return 0u;
  return frame_slot_ref_matches_impl(code ? code : "", code_len, base_is_x29, target_off);
}

HEX_WASM_EXPORT("hex_ptr_scan_spans")
int32_t hex_ptr_scan_spans(
    const char* code, uint32_t code_len, struct HexPtrSpan* out_spans, uint32_t out_cap) {
  if ((!code && code_len > 0u) || (!out_spans && out_cap > 0u)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  return ptr_scan_spans_impl(code ? code : "", code_len, out_spans, out_cap);
}

HEX_WASM_EXPORT("hex_names_scan_hex_flags")
uint32_t hex_names_scan_hex_flags(const char* code, uint32_t code_len) {
  if (!code && code_len > 0u) return 0u;
  return names_scan_hex_flags_impl(code ? code : "", code_len);
}

HEX_WASM_EXPORT("hex_names_is_safe_ptr_hex")
uint32_t hex_names_is_safe_ptr_hex(
    const char* code, uint32_t code_len, uint32_t start, uint32_t end) {
  if (!code && code_len > 0u) return 0u;
  return names_is_safe_ptr_hex_impl(code ? code : "", code_len, start, end);
}

}  // extern "C"
