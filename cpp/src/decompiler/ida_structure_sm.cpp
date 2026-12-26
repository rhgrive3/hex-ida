#include "ida_structure_common.hpp"

namespace hex_struct {

static bool has_top_level_op2(Str expr, char c0, char c1) {
  int32_t d = 0;
  for (uint32_t i = 0u; i + 1u < expr.n; ++i) {
    char c = expr.p[i];
    if (c == '(' || c == '[' || c == '{') { ++d; continue; }
    if (c == ')' || c == ']' || c == '}') { if (d > 0) --d; continue; }
    if (d == 0 && c == c0 && expr.p[i + 1u] == c1) return true;
  }
  return false;
}

static bool has_mem_ops_after_cast_strip(Str expr) {
  uint32_t i = 0u;
  while (i < expr.n) {
    if (expr.p[i] == '(') {
      int32_t cp = match_paren(expr, i);
      if (cp > static_cast<int32_t>(i)) {
        Str inner = expr.slice(i + 1u, static_cast<uint32_t>(cp)).trim();
        uint32_t sp = 0u;
        while (sp < inner.n && is_word(inner.p[sp])) ++sp;
        Str first = inner.slice(0u, sp);
        if (first.eq_c("unsigned") || first.eq_c("signed") || first.eq_c("int") ||
            first.eq_c("char") || first.eq_c("short") || first.eq_c("long") ||
            first.eq_c("float") || first.eq_c("double") || first.eq_c("void") ||
            first.eq_c("bool") || first.eq_c("size_t") || first.eq_c("ssize_t") ||
            first.eq_c("intptr_t") || first.eq_c("uintptr_t") ||
            first.starts_with_c("uint") || first.starts_with_c("int") ||
            first.starts_with_c("__int")) {
          i = static_cast<uint32_t>(cp) + 1u;
          continue;
        }
      }
    }
    char c = expr.p[i];
    if (c == '*' || c == '[' || c == ']') return true;
    if (c == '-' && i + 1u < expr.n && expr.p[i + 1u] == '>') return true;
    ++i;
  }
  return false;
}


namespace {

static constexpr uint32_t kNoId = 0xFFFFFFFFu;
static constexpr uint32_t kMaxTreeDepth = 64u;

// ----------------------------------------------------------------------------
// State-machine matchers (for stateVar `__(?:hex_)?state\d*`)
// ----------------------------------------------------------------------------
static bool is_state_var_name(Str s) {
  uint32_t p = 0u;
  if (s.starts_with_c("__hex_state")) p = 11u;
  else if (s.starts_with_c("__state")) p = 7u;
  else return false;
  for (uint32_t i = p; i < s.n; ++i) if (!is_digit(s.p[i])) return false;
  return true;
}

static bool is_state_decl_type(Str t) {
  if (t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("int32_t") ||
      t.eq_c("int") || t.eq_c("unsigned") || t.eq_c("uint64_t")) return true;
  if (t.starts_with_c("unsigned") && t.n > 9u && is_ws(t.p[8])) {
    Str rest = t.slice(8u, t.n).trim_start();
    return rest.eq_c("int") || rest.eq_c("__int32") || rest.eq_c("__int64");
  }
  return false;
}

static bool is_only_hexlits(Str after) {
  uint32_t p = 0u;
  while (p < after.n) {
    while (p < after.n && is_ws(after.p[p])) ++p;
    if (p >= after.n) break;
    if (p + 11u > after.n || !bytes_eq(after.p + p, "__hexlit", 8u)) return false;
    p += 8u;
    uint32_t ds = p;
    while (p < after.n && is_digit(after.p[p])) ++p;
    if (p == ds || p + 2u > after.n || after.p[p] != '_' || after.p[p + 1u] != '_') return false;
    p += 2u;
  }
  return true;
}

static bool match_while_state(Str code, Str* out_sv, int64_t* out_exit, bool* out_has_exit) {
  if (!code.starts_with_c("while") || !code.ends_with_c("{")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp < 0 || !code.slice(static_cast<uint32_t>(cp + 1), code.n).trim().eq_c("{")) return false;
  Str inner = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (inner.eq_c("1") || inner.eq_c("true")) {
    *out_sv = {nullptr, 0u};
    *out_has_exit = false;
    return true;
  }
  int32_t ne = inner.find_c("!=");
  if (ne <= 0) return false;
  Str sv = inner.slice(0u, static_cast<uint32_t>(ne)).trim();
  Str rhs = inner.slice(static_cast<uint32_t>(ne + 2), inner.n).trim();
  int64_t ev = 0;
  if (!is_state_var_name(sv) || !parse_i64_lit(rhs, &ev)) return false;
  *out_sv = sv;
  *out_exit = ev;
  *out_has_exit = true;
  return true;
}

static bool match_switch_state(Str code, Str* out_sv) {
  if (!code.starts_with_c("switch") || !code.ends_with_c("{")) return false;
  uint32_t p = 6u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp < 0 || !code.slice(static_cast<uint32_t>(cp + 1), code.n).trim().eq_c("{")) return false;
  Str sv = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (!is_state_var_name(sv)) return false;
  *out_sv = sv;
  return true;
}

static bool match_case_line(Str code, int64_t* out_val) {
  if (!code.starts_with_c("case") || code.n < 7u || !is_ws(code.p[4])) return false;
  int32_t colon = code.find_char(':');
  if (colon <= 5) return false;
  Str after = code.slice(static_cast<uint32_t>(colon + 1), code.n).trim();
  if (!after.empty() && !is_only_hexlits(after)) return false;
  return parse_i64_lit(code.slice(5u, static_cast<uint32_t>(colon)), out_val);
}

static bool match_default_line(Str code) {
  if (!code.starts_with_c("default")) return false;
  uint32_t p = 7u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  Str after = code.slice(p + 1u, code.n).trim();
  return after.empty() || is_only_hexlits(after);
}

struct StateMatchers {
  Str sv;

  bool has_word(Str s) const { return expr_has_ident(s, sv); }

  bool match_xfer_set(Str code, int64_t* out_to) const {
    Str lhs, rhs;
    if (!parse_simple_assign_expr(code, &lhs, &rhs)) return false;
    return lhs.eq(sv) && parse_i64_lit(rhs, out_to);
  }

  bool match_xfer_one(Str code, int64_t* out_to) const {
    int32_t s1 = code.find_char(';');
    if (s1 <= 0) return false;
    Str first = code.slice(0u, static_cast<uint32_t>(s1 + 1)).trim();
    Str rest = code.slice(static_cast<uint32_t>(s1 + 1), code.n).trim();
    return is_break_stmt(rest) && match_xfer_set(first, out_to);
  }

  bool match_decl(Str code, int64_t* out_init, bool* out_bare) const {
    if (code.n < 5u || code.p[code.n - 1u] != ';') return false;
    Str body = code.slice(0u, code.n - 1u).trim();
    int32_t eq = body.find_char('=');
    Str lhs = (eq >= 0) ? body.slice(0u, static_cast<uint32_t>(eq)).trim() : body;
    if (lhs.n <= sv.n + 1u || !bytes_eq(lhs.p + (lhs.n - sv.n), sv.p, sv.n)) return false;
    if (!is_ws(lhs.p[lhs.n - sv.n - 1u])) return false;
    Str tp = lhs.slice(0u, lhs.n - sv.n).trim();
    if (!is_state_decl_type(tp)) return false;
    if (eq < 0) {
      *out_bare = true;
      return true;
    }
    *out_bare = false;
    return parse_i64_lit(body.slice(static_cast<uint32_t>(eq + 1), body.n), out_init);
  }

  bool match_one_line_if_xfer(Str code, Str* out_cond, int64_t* out_to) const {
    if (!code.starts_with_c("if")) return false;
    uint32_t p = 2u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != '(') return false;
    int32_t cp = match_paren(code, p);
    if (cp < 0) return false;
    Str rest = code.slice(static_cast<uint32_t>(cp + 1), code.n).trim();
    if (!rest.starts_with_c("{") || !rest.ends_with_c("}")) return false;
    Str inner = rest.slice(1u, rest.n - 1u).trim();
    if (!match_xfer_one(inner, out_to)) return false;
    *out_cond = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
    return !out_cond->empty();
  }
};

// ----------------------------------------------------------------------------
// Stage 1: Statement AST for state-machine case bodies
// ----------------------------------------------------------------------------
enum SnKind : uint8_t { SN_STMT = 0, SN_XFER, SN_GROUP, SN_IF };

struct SnNode {
  SnKind   kind = SN_STMT;
  uint8_t  has_xfer = 0u;
  uint32_t rec_idx = 0u;     // index in `live`
  uint32_t rec_end = 0u;     // exclusive end in `live` (for SN_GROUP / opaque SN_IF)
  int64_t  to_state = 0;     // for SN_XFER
  Str      cond = {nullptr, 0u};
  uint32_t then_off = 0u;
  uint32_t then_len = 0u;
  uint32_t else_off = 0u;
  uint32_t else_len = 0u;
};

struct SnParser {
  VolatileArena& arena;
  const WorkRec* live;
  uint32_t live_len;
  const StateMatchers& sm;
  AVec<SnNode> nodes;
  AVec<uint32_t> list_buf;

  bool parse_list(uint32_t k_in, uint8_t level, uint32_t* out_off, uint32_t* out_len,
                  uint32_t* out_next, bool* out_has_xfer, uint32_t depth = 0u) {
    if (depth > kMaxTreeDepth || arena.oom) return false;
    AVec<uint32_t> items;
    bool has_xfer = false;
    uint32_t k = k_in;
    while (k < live_len) {
      const WorkRec& r = live[k];
      if (r.indent < level) break;
      if (r.indent > level) return false;
      if (r.code.n > 0u && r.code.p[0] == '}') break;

      // 1-line `if (c) { sv = N; break; }`
      Str ol_cond;
      int64_t ol_to = 0;
      if (sm.match_one_line_if_xfer(r.code, &ol_cond, &ol_to)) {
        SnNode xfer;
        xfer.kind = SN_XFER; xfer.has_xfer = 1u; xfer.rec_idx = k; xfer.to_state = ol_to;
        uint32_t xid = nodes.len;
        if (!nodes.push(arena, xfer)) return false;
        uint32_t toff = list_buf.len;
        if (!list_buf.push(arena, xid)) return false;
        SnNode ifn;
        ifn.kind = SN_IF; ifn.has_xfer = 1u; ifn.rec_idx = k; ifn.rec_end = k + 1u;
        ifn.cond = ol_cond; ifn.then_off = toff; ifn.then_len = 1u;
        uint32_t nid = nodes.len;
        if (!nodes.push(arena, ifn) || !items.push(arena, nid)) return false;
        has_xfer = true;
        ++k;
        continue;
      }

      // `if (c) {` chain
      if (r.code.starts_with_c("if")) {
        Str ic = if_head(r.code);
        if (!ic.empty()) {
          uint32_t start_k = k;
          struct Branch { uint32_t rec_idx; Str cond; uint32_t off; uint32_t len; bool hx; };
          AVec<Branch> chain;
          uint32_t else_off = 0u, else_len = 0u;
          bool else_hx = false;
          Str cur_cond = ic;
          uint32_t cur_rec = k;
          while (true) {
            uint32_t boff = 0u, blen = 0u, nxt = 0u;
            bool bhx = false;
            if (!parse_list(k + 1u, level + 1u, &boff, &blen, &nxt, &bhx, depth + 1u)) return false;
            if (nxt >= live_len || live[nxt].indent != level || live[nxt].code.empty() || live[nxt].code.p[0] != '}') {
              return false;
            }
            if (!chain.push(arena, {cur_rec, cur_cond, boff, blen, bhx})) return false;
            Str close_c = live[nxt].code;
            if (close_c.eq_c("}")) {
              k = nxt + 1u;
              break;
            }
            Str ec = if_head(close_c);
            if (!ec.empty()) {
              cur_rec = nxt;
              cur_cond = ec;
              k = nxt;
              continue;
            }
            // Check `} else {`
            Str after_brace = close_c.slice(1u, close_c.n).trim();
            if (after_brace.starts_with_c("else") && after_brace.ends_with_c("{") &&
                after_brace.slice(4u, after_brace.n - 1u).trim().empty()) {
              uint32_t enxt = 0u;
              if (!parse_list(nxt + 1u, level + 1u, &else_off, &else_len, &enxt, &else_hx, depth + 1u)) return false;
              if (enxt >= live_len || live[enxt].indent != level || !live[enxt].code.eq_c("}")) return false;
              k = enxt + 1u;
              break;
            }
            return false;
          }
          // Fold chain bottom-up
          uint32_t cur_eoff = else_off, cur_elen = else_len;
          bool cur_hx = else_hx;
          uint32_t top_nid = kNoId;
          for (int32_t bi = static_cast<int32_t>(chain.len) - 1; bi >= 0; --bi) {
            const Branch& br = chain[static_cast<uint32_t>(bi)];
            cur_hx = cur_hx || br.hx;
            SnNode ifn;
            ifn.kind = SN_IF;
            ifn.has_xfer = cur_hx ? 1u : 0u;
            ifn.rec_idx = br.rec_idx;
            ifn.rec_end = k;
            ifn.cond = br.cond;
            ifn.then_off = br.off;
            ifn.then_len = br.len;
            ifn.else_off = cur_eoff;
            ifn.else_len = cur_elen;
            uint32_t nid = nodes.len;
            if (!nodes.push(arena, ifn)) return false;
            top_nid = nid;
            if (bi > 0) {
              uint32_t eo = list_buf.len;
              if (!list_buf.push(arena, nid)) return false;
              cur_eoff = eo;
              cur_elen = 1u;
            }
          }
          if (!cur_hx) {
            nodes[top_nid].rec_idx = start_k;
            nodes[top_nid].rec_end = k;
          } else {
            has_xfer = true;
          }
          if (!items.push(arena, top_nid)) return false;
          continue;
        }
      }

      // Compound block `{ ... }` / `while` / `for` / `do` / `switch`
      if (r.code.ends_with_c("{")) {
        if (!is_group_open(r.code)) return false;
        uint32_t j = k + 1u;
        while (j < live_len && live[j].indent > level) ++j;
        if (j >= live_len || live[j].indent != level || !is_group_close(live[j].code)) return false;
        for (uint32_t m = k; m <= j; ++m) {
          if (sm.has_word(live[m].code)) return false;
        }
        SnNode gn;
        gn.kind = SN_GROUP; gn.rec_idx = k; gn.rec_end = j + 1u;
        uint32_t gid = nodes.len;
        if (!nodes.push(arena, gn) || !items.push(arena, gid)) return false;
        k = j + 1u;
        continue;
      }

      if (is_disallowed_sm_stmt(r.code)) return false;

      if (sm.has_word(r.code)) {
        int64_t to_st = 0;
        if (sm.match_xfer_one(r.code, &to_st)) {
          SnNode xn; xn.kind = SN_XFER; xn.has_xfer = 1u; xn.rec_idx = k; xn.to_state = to_st;
          uint32_t xid = nodes.len;
          if (!nodes.push(arena, xn) || !items.push(arena, xid)) return false;
          has_xfer = true;
          ++k;
          continue;
        }
        if (sm.match_xfer_set(r.code, &to_st) && k + 1u < live_len &&
            live[k + 1u].indent == level && is_break_stmt(live[k + 1u].code)) {
          SnNode xn; xn.kind = SN_XFER; xn.has_xfer = 1u; xn.rec_idx = k; xn.to_state = to_st;
          uint32_t xid = nodes.len;
          if (!nodes.push(arena, xn) || !items.push(arena, xid)) return false;
          has_xfer = true;
          k += 2u;
          continue;
        }
        return false;
      }

      if (is_break_stmt(r.code) || has_break_or_cont(r.code)) return false;

      SnNode stn; stn.kind = SN_STMT; stn.rec_idx = k; stn.rec_end = k + 1u;
      uint32_t sid = nodes.len;
      if (!nodes.push(arena, stn) || !items.push(arena, sid)) return false;
      ++k;
    }

    uint32_t off = list_buf.len;
    for (uint32_t i = 0u; i < items.len; ++i) {
      if (!list_buf.push(arena, items[i])) return false;
    }
    *out_off = off;
    *out_len = items.len;
    *out_next = k;
    *out_has_xfer = has_xfer;
    return true;
  }
};

// ----------------------------------------------------------------------------
// Stage 2: Basic Blocks & Lowering
// ----------------------------------------------------------------------------
struct BlkItem {
  uint8_t  is_group = 0u;
  uint32_t rec_start = 0u;
  uint32_t rec_end = 0u;
};

struct BasicBlock {
  uint32_t id = 0u;
  AVec<BlkItem> items;
  uint8_t  term_kind = HEX_CFG_TERM_NONE;
  int32_t  succ0 = -1;
  int32_t  succ1 = -1;
  Str      cond = {nullptr, 0u};
  uint32_t cond_rec_idx = 0u;
};

struct CaseEntry {
  int64_t  state = 0;
  uint32_t list_off = 0u;
  uint32_t list_len = 0u;
  uint32_t blk_id = 0u;
};

struct Lowerer {
  VolatileArena& arena;
  const SnParser& sp;
  AVec<BasicBlock> blocks;
  AVec<CaseEntry> cases;
  bool has_exit_state = false;
  int64_t exit_state = 0;
  uint32_t exit_blk_id = kNoId;

  uint32_t new_block() {
    uint32_t id = blocks.len;
    BasicBlock b;
    b.id = id;
    if (!blocks.push(arena, b)) return kNoId;
    return id;
  }

  int32_t target_for_state(int64_t st) const {
    if (has_exit_state && st == exit_state) return static_cast<int32_t>(exit_blk_id);
    for (uint32_t i = 0u; i < cases.len; ++i) {
      if (cases[i].state == st) return static_cast<int32_t>(cases[i].blk_id);
    }
    return -1;
  }

  static bool code_has_call(Str code) {
    // `if (`, `while (` ... are not calls.
    uint32_t w = 0u;
    if (code.starts_with_c("} ")) code = code.slice(2u, code.n);
    if (code.starts_with_c("else ")) code = code.slice(5u, code.n);
    while (w < code.n && is_word(code.p[w])) ++w;
    Str kw = code.slice(0u, w);
    if (kw.eq_c("if") || kw.eq_c("while") || kw.eq_c("for") || kw.eq_c("switch") || kw.eq_c("return")) {
      code = code.slice(w, code.n);
    }
    return has_call_side_effect(code);
  }

  bool list_has_call(uint32_t off, uint32_t len, uint32_t depth) const {
    if (depth > kMaxTreeDepth) return true;
    for (uint32_t i = 0u; i < len; ++i) {
      const SnNode& n = sp.nodes[sp.list_buf[off + i]];
      if (n.kind == SN_IF && code_has_call(n.cond)) return true;
      if (n.kind == SN_STMT && code_has_call(sp.live[n.rec_idx].code)) return true;
      if (n.kind == SN_GROUP || (n.kind == SN_IF && !n.has_xfer)) {
        for (uint32_t k = n.rec_idx; k < n.rec_end; ++k) {
          if (code_has_call(sp.live[k].code)) return true;
        }
      }
      if (n.kind == SN_IF && (list_has_call(n.then_off, n.then_len, depth + 1u) ||
                              list_has_call(n.else_off, n.else_len, depth + 1u))) {
        return true;
      }
    }
    return false;
  }

  bool lower_list(uint32_t off, uint32_t len, uint32_t cur_in, uint32_t* out_cur, uint32_t depth = 0u) {
    if (depth > kMaxTreeDepth || arena.oom) return false;
    uint32_t cur = cur_in;
    for (uint32_t i = 0u; i < len; ++i) {
      if (cur == kNoId) {
        // REG-IDA-HIDDEN-ENTRY-CALLS: code after a jump may still be entered in
        // a way the text does not show, so a call there is never dropped.
        if (list_has_call(off + i, len - i, depth)) return false;
        break;
      }
      const SnNode& n = sp.nodes[sp.list_buf[off + i]];
      if (n.kind == SN_XFER) {
        int32_t tgt = target_for_state(n.to_state);
        if (tgt < 0) return false;
        blocks[cur].term_kind = HEX_CFG_TERM_GOTO;
        blocks[cur].succ0 = tgt;
        cur = kNoId;
      } else if (n.kind == SN_STMT) {
        if (!blocks[cur].items.push(arena, {0u, n.rec_idx, n.rec_idx + 1u})) return false;
        if (is_return_stmt(sp.live[n.rec_idx].code)) {
          blocks[cur].term_kind = HEX_CFG_TERM_END;
          cur = kNoId;
        }
      } else if (n.kind == SN_GROUP || (n.kind == SN_IF && !n.has_xfer)) {
        if (!blocks[cur].items.push(arena, {1u, n.rec_idx, n.rec_end})) return false;
      } else if (n.kind == SN_IF) {
        uint32_t tb = new_block();
        uint32_t eb = new_block();
        if (tb == kNoId || eb == kNoId) return false;
        blocks[cur].term_kind = HEX_CFG_TERM_IF;
        blocks[cur].succ0 = static_cast<int32_t>(tb);
        blocks[cur].succ1 = static_cast<int32_t>(eb);
        blocks[cur].cond = n.cond;
        blocks[cur].cond_rec_idx = n.rec_idx;
        uint32_t te = kNoId, ee = kNoId;
        if (!lower_list(n.then_off, n.then_len, tb, &te, depth + 1u)) return false;
        if (!lower_list(n.else_off, n.else_len, eb, &ee, depth + 1u)) return false;
        if (te != kNoId || ee != kNoId) {
          uint32_t join = new_block();
          if (join == kNoId) return false;
          if (te != kNoId) { blocks[te].term_kind = HEX_CFG_TERM_GOTO; blocks[te].succ0 = static_cast<int32_t>(join); }
          if (ee != kNoId) { blocks[ee].term_kind = HEX_CFG_TERM_GOTO; blocks[ee].succ0 = static_cast<int32_t>(join); }
          cur = join;
        } else {
          cur = kNoId;
        }
      }
    }
    *out_cur = cur;
    return true;
  }
};

// ----------------------------------------------------------------------------
// Stage 3: Structured Tree AST (Ramsey 2022 + Tidy + Move + Inline + Emit)
// ----------------------------------------------------------------------------
enum TTag : uint8_t {
  T_LABEL = 0, T_GOTO, T_BREAK, T_CONTINUE, T_RETURN,
  T_STMT, T_GROUP, T_SIF, T_LOOP, T_WHILE, T_DO
};

struct TList {
  uint32_t off = 0u;
  uint32_t len = 0u;
};

struct TNode {
  TTag     tag = T_STMT;
  uint8_t  neg = 0u;
  uint32_t id = 0u;       // block id for T_LABEL / T_GOTO
  uint32_t rec_idx = 0u;  // index in `live` (or anchor rec)
  uint32_t rec_end = 0u;  // exclusive end for T_GROUP
  Str      cond = {nullptr, 0u};
  TList    a = {0u, 0u};  // then / body
  TList    b = {0u, 0u};  // else / do.pre
};

struct TreePool {
  VolatileArena& arena;
  const WorkRec* live;
  AVec<TNode> nodes;
  AVec<uint32_t> elems;

  explicit TreePool(VolatileArena& ar, const WorkRec* lv) : arena(ar), live(lv) {}

  uint32_t add(const TNode& n) {
    uint32_t id = nodes.len;
    if (!nodes.push(arena, n)) return kNoId;
    return id;
  }

  TList commit_list(const AVec<uint32_t>& v) {
    if (v.len == 0u) return {0u, 0u};
    uint32_t off = elems.len;
    for (uint32_t i = 0u; i < v.len; ++i) {
      if (!elems.push(arena, v[i])) return {0u, 0u};
    }
    return {off, v.len};
  }

  uint32_t make_simple(TTag t, uint32_t id_or_rec = 0u) {
    TNode n; n.tag = t;
    if (t == T_LABEL || t == T_GOTO) n.id = id_or_rec;
    else n.rec_idx = id_or_rec;
    return add(n);
  }

  bool is_jump(uint32_t nid) const {
    const TNode& n = nodes[nid];
    if (n.tag == T_GOTO || n.tag == T_BREAK || n.tag == T_CONTINUE || n.tag == T_RETURN) return true;
    return n.tag == T_STMT && is_return_stmt(live[n.rec_idx].code);
  }

  bool ends_with_jump(TList l) const {
    return l.len > 0u && is_jump(elems[l.off + l.len - 1u]);
  }

  bool has_loop_level(TList l, TTag kind, uint32_t end_idx, uint32_t depth = 0u) const {
    if (depth > kMaxTreeDepth) return true;
    if (end_idx > l.len) end_idx = l.len;
    for (uint32_t i = 0u; i < end_idx; ++i) {
      const TNode& n = nodes[elems[l.off + i]];
      if (n.tag == kind) return true;
      if (n.tag == T_SIF) {
        if (has_loop_level(n.a, kind, n.a.len, depth + 1u) || has_loop_level(n.b, kind, n.b.len, depth + 1u)) return true;
      }
    }
    return false;
  }

  bool node_has_label(uint32_t nid, uint32_t depth = 0u) const {
    if (depth > kMaxTreeDepth) return true;
    const TNode& n = nodes[nid];
    if (n.tag == T_LABEL) return true;
    if (n.tag == T_SIF) return list_has_label(n.a, depth + 1u) || list_has_label(n.b, depth + 1u);
    if (n.tag == T_LOOP || n.tag == T_WHILE) return list_has_label(n.a, depth + 1u);
    if (n.tag == T_DO) return list_has_label(n.b, depth + 1u) || list_has_label(n.a, depth + 1u);
    return false;
  }

  bool list_has_label(TList l, uint32_t depth = 0u) const {
    for (uint32_t i = 0u; i < l.len; ++i) if (node_has_label(elems[l.off + i], depth)) return true;
    return false;
  }

  TList strip_trailing_continue(TList l) const {
    while (l.len > 0u && nodes[elems[l.off + l.len - 1u]].tag == T_CONTINUE) {
      if (l.len >= 2u && nodes[elems[l.off + l.len - 2u]].tag == T_LABEL) break;
      --l.len;
    }
    return l;
  }

  bool list_terminates_with_jump(TList l, uint32_t depth = 0u) const {
    if (l.len == 0u || depth > kMaxTreeDepth) return false;
    uint32_t last = elems[l.off + l.len - 1u];
    if (is_jump(last)) return true;
    const TNode& n = nodes[last];
    if (n.tag == T_SIF && n.a.len > 0u && n.b.len > 0u) {
      return list_terminates_with_jump(n.a, depth + 1u) && list_terminates_with_jump(n.b, depth + 1u);
    }
    return false;
  }

  void count_gotos(TList l, uint32_t* counts, uint32_t nblk, uint32_t depth = 0u) const {
    if (depth > kMaxTreeDepth) return;
    for (uint32_t i = 0u; i < l.len; ++i) {
      const TNode& n = nodes[elems[l.off + i]];
      if (n.tag == T_GOTO && n.id < nblk) ++counts[n.id];
      else if (n.tag == T_SIF) { count_gotos(n.a, counts, nblk, depth + 1u); count_gotos(n.b, counts, nblk, depth + 1u); }
      else if (n.tag == T_LOOP || n.tag == T_WHILE) count_gotos(n.a, counts, nblk, depth + 1u);
      else if (n.tag == T_DO) { count_gotos(n.b, counts, nblk, depth + 1u); count_gotos(n.a, counts, nblk, depth + 1u); }
    }
  }

  bool list_contains_goto_id(TList l, uint32_t target, uint32_t depth = 0u) const {
    if (depth > kMaxTreeDepth) return true;
    for (uint32_t i = 0u; i < l.len; ++i) {
      const TNode& n = nodes[elems[l.off + i]];
      if (n.tag == T_GOTO && n.id == target) return true;
      if (n.tag == T_SIF && (list_contains_goto_id(n.a, target, depth + 1u) || list_contains_goto_id(n.b, target, depth + 1u))) return true;
      if ((n.tag == T_LOOP || n.tag == T_WHILE) && list_contains_goto_id(n.a, target, depth + 1u)) return true;
      if (n.tag == T_DO && (list_contains_goto_id(n.b, target, depth + 1u) || list_contains_goto_id(n.a, target, depth + 1u))) return true;
    }
    return false;
  }

  bool list_has_bare_group_loop_jump(TList l, uint32_t depth = 0u) const {
    if (depth > kMaxTreeDepth) return true;
    for (uint32_t i = 0u; i < l.len; ++i) {
      const TNode& n = nodes[elems[l.off + i]];
      if (n.tag == T_GROUP && n.rec_idx < n.rec_end && live[n.rec_idx].code.eq_c("{")) {
        for (uint32_t r = n.rec_idx; r < n.rec_end; ++r) {
          if (has_break_or_cont(live[r].code)) return true;
        }
      } else if (n.tag == T_SIF) {
        if (list_has_bare_group_loop_jump(n.a, depth + 1u) || list_has_bare_group_loop_jump(n.b, depth + 1u)) return true;
      }
    }
    return false;
  }

  TList clone_list(TList l, uint32_t depth = 0u) {
    if (l.len == 0u || depth > kMaxTreeDepth) return {0u, 0u};
    AVec<uint32_t> out;
    for (uint32_t i = 0u; i < l.len; ++i) {
      TNode n = nodes[elems[l.off + i]];
      if (n.tag == T_SIF) { n.a = clone_list(n.a, depth + 1u); n.b = clone_list(n.b, depth + 1u); }
      else if (n.tag == T_LOOP || n.tag == T_WHILE) { n.a = clone_list(n.a, depth + 1u); }
      else if (n.tag == T_DO) { n.b = clone_list(n.b, depth + 1u); n.a = clone_list(n.a, depth + 1u); }
      uint32_t nid = add(n);
      if (nid == kNoId || !out.push(arena, nid)) return {0u, 0u};
    }
    return commit_list(out);
  }
};

// Ramsey 2022 CFG Structurer
struct RamseyStruct {
  VolatileArena& arena;
  TreePool& tp;
  const AVec<BasicBlock>& blocks;
  uint32_t nblk;
  const int32_t* rpo;
  uint32_t rpo_len;
  const int32_t* rpo_idx;
  const int32_t* idom;
  const int32_t* tin;
  const int32_t* tout;
  bool is_void;
  bool bailed = false;

  // Derived CSRs
  uint32_t* pred_off = nullptr;
  uint32_t* pred_data = nullptr;
  uint32_t* child_off = nullptr;
  uint32_t* child_data = nullptr;
  uint8_t* is_merge = nullptr;
  uint8_t* is_header = nullptr;
  uint8_t* placed = nullptr;
  uint8_t* emitted = nullptr;
  uint32_t emitted_count = 0u;

  bool dominates(uint32_t a, uint32_t b) const {
    return tin[a] <= tin[b] && tout[b] <= tout[a];
  }
  bool back_edge(uint32_t u, uint32_t v) const {
    return rpo_idx[v] <= rpo_idx[u] && dominates(v, u);
  }

  void compute_loop_body(uint32_t h, BitSet& bs) {
    bs.init(arena, nblk);
    bs.set(h);
    AVec<uint32_t> stk;
    for (uint32_t k = pred_off[h]; k < pred_off[h + 1u]; ++k) {
      uint32_t p = pred_data[k];
      if (back_edge(p, h) && !bs.has(p)) { bs.set(p); stk.push(arena, p); }
    }
    while (stk.len > 0u) {
      uint32_t u = stk[--stk.len];
      for (uint32_t k = pred_off[u]; k < pred_off[u + 1u]; ++k) {
        uint32_t p = pred_data[k];
        if (!bs.has(p)) { bs.set(p); stk.push(arena, p); }
      }
    }
  }

  bool init_tables() {
    uint32_t* pcnt = arena.alloc_zero<uint32_t>(nblk + 1u);
    uint32_t* ccnt = arena.alloc_zero<uint32_t>(nblk + 1u);
    is_merge = arena.alloc_zero<uint8_t>(nblk);
    is_header = arena.alloc_zero<uint8_t>(nblk);
    placed = arena.alloc_zero<uint8_t>(nblk);
    emitted = arena.alloc_zero<uint8_t>(nblk);
    if (arena.oom) return false;

    for (uint32_t i = 0u; i < rpo_len; ++i) {
      uint32_t u = static_cast<uint32_t>(rpo[i]);
      const BasicBlock& b = blocks[u];
      if (b.term_kind == HEX_CFG_TERM_GOTO && b.succ0 >= 0) ++pcnt[b.succ0];
      else if (b.term_kind == HEX_CFG_TERM_IF) {
        if (b.succ0 >= 0) ++pcnt[b.succ0];
        if (b.succ1 >= 0) ++pcnt[b.succ1];
      }
      if (idom[u] >= 0 && static_cast<uint32_t>(idom[u]) != u) ++ccnt[idom[u]];
    }
    pred_off = arena.alloc_zero<uint32_t>(nblk + 1u);
    child_off = arena.alloc_zero<uint32_t>(nblk + 1u);
    if (!pred_off || !child_off || arena.oom) return false;
    for (uint32_t i = 0u; i < nblk; ++i) {
      pred_off[i + 1u] = pred_off[i] + pcnt[i];
      child_off[i + 1u] = child_off[i] + ccnt[i];
    }
    pred_data = arena.alloc_n<uint32_t>(pred_off[nblk] ? pred_off[nblk] : 1u);
    child_data = arena.alloc_n<uint32_t>(child_off[nblk] ? child_off[nblk] : 1u);
    uint32_t* pcur = arena.alloc_n<uint32_t>(nblk);
    uint32_t* ccur = arena.alloc_n<uint32_t>(nblk);
    if (arena.oom) return false;
    for (uint32_t i = 0u; i < nblk; ++i) { pcur[i] = pred_off[i]; ccur[i] = child_off[i]; }
    for (uint32_t i = 0u; i < rpo_len; ++i) {
      uint32_t u = static_cast<uint32_t>(rpo[i]);
      const BasicBlock& b = blocks[u];
      if (b.term_kind == HEX_CFG_TERM_GOTO && b.succ0 >= 0) pred_data[pcur[b.succ0]++] = u;
      else if (b.term_kind == HEX_CFG_TERM_IF) {
        if (b.succ0 >= 0) pred_data[pcur[b.succ0]++] = u;
        if (b.succ1 >= 0) pred_data[pcur[b.succ1]++] = u;
      }
      if (idom[u] >= 0 && static_cast<uint32_t>(idom[u]) != u) {
        child_data[ccur[idom[u]]++] = u; // RPO order preserved!
      }
    }
    for (uint32_t i = 0u; i < rpo_len; ++i) {
      uint32_t u = static_cast<uint32_t>(rpo[i]);
      uint32_t fwd = 0u;
      for (uint32_t k = pred_off[u]; k < pred_off[u + 1u]; ++k) {
        uint32_t p = pred_data[k];
        if (back_edge(p, u)) is_header[u] = 1u;
        else ++fwd;
      }
      if (fwd >= 2u) { is_merge[u] = 1u; placed[u] = 1u; }
    }
    for (uint32_t i = 0u; i < rpo_len; ++i) {
      uint32_t h = static_cast<uint32_t>(rpo[i]);
      if (!is_header[h]) continue;
      BitSet body;
      compute_loop_body(h, body);
      for (uint32_t k = child_off[h]; k < child_off[h + 1u]; ++k) {
        uint32_t c = child_data[k];
        if (!body.has(c)) placed[c] = 1u;
      }
    }
    return !arena.oom;
  }

  struct LoopCtx { uint32_t header; int32_t brk; };

  uint32_t first_rec_of(uint32_t x) const {
    const BasicBlock& b = blocks[x];
    if (b.items.len > 0u) return b.items[0].rec_start;
    return b.cond_rec_idx;
  }

  void branch_into(uint32_t src, uint32_t to, AVec<LoopCtx>& ctx, int32_t follow,
                   AVec<uint32_t>& out, uint32_t depth) {
    if (bailed || depth > kMaxTreeDepth) { bailed = true; return; }
    if (static_cast<int32_t>(to) == follow) return;
    if (ctx.len > 0u) {
      const LoopCtx& lc = ctx[ctx.len - 1u];
      if (to == lc.header) { out.push(arena, tp.make_simple(T_CONTINUE)); return; }
      if (static_cast<int32_t>(to) == lc.brk) { out.push(arena, tp.make_simple(T_BREAK)); return; }
    }
    if (back_edge(src, to) || placed[to] || idom[to] != static_cast<int32_t>(src)) {
      out.push(arena, tp.make_simple(T_GOTO, to));
      return;
    }
    emit_node(to, ctx, follow, out, depth + 1u);
  }

  void code_of(uint32_t x, AVec<LoopCtx>& ctx, int32_t follow, AVec<uint32_t>& out, uint32_t depth) {
    if (bailed) return;
    const BasicBlock& b = blocks[x];
    for (uint32_t i = 0u; i < b.items.len; ++i) {
      TNode n;
      n.tag = b.items[i].is_group ? T_GROUP : T_STMT;
      n.rec_idx = b.items[i].rec_start;
      n.rec_end = b.items[i].rec_end;
      out.push(arena, tp.add(n));
    }
    if (b.term_kind == HEX_CFG_TERM_GOTO && b.succ0 >= 0) {
      branch_into(x, static_cast<uint32_t>(b.succ0), ctx, follow, out, depth + 1u);
    } else if (b.term_kind == HEX_CFG_TERM_END) {
      bool ends_ret = b.items.len > 0u && !b.items[b.items.len - 1u].is_group &&
                      is_return_stmt(tp.live[b.items[b.items.len - 1u].rec_start].code);
      if (!ends_ret && (follow >= 0 || ctx.len > 0u)) {
        if (!is_void) { bailed = true; return; }
        out.push(arena, tp.make_simple(T_RETURN));
      }
    } else if (b.term_kind == HEX_CFG_TERM_IF) {
      AVec<uint32_t> tv, ev;
      if (b.succ0 >= 0) branch_into(x, static_cast<uint32_t>(b.succ0), ctx, follow, tv, depth + 1u);
      if (b.succ1 >= 0) branch_into(x, static_cast<uint32_t>(b.succ1), ctx, follow, ev, depth + 1u);
      TNode sif;
      sif.tag = T_SIF;
      sif.rec_idx = b.cond_rec_idx;
      sif.cond = b.cond;
      sif.a = tp.commit_list(tv);
      sif.b = tp.commit_list(ev);
      out.push(arena, tp.add(sif));
    }
  }

  void within(uint32_t x, const AVec<uint32_t>& merges, AVec<LoopCtx>& ctx, int32_t follow,
              AVec<uint32_t>& out, uint32_t depth) {
    int32_t first_follow = (merges.len > 0u) ? static_cast<int32_t>(merges[0]) : follow;
    code_of(x, ctx, first_follow, out, depth + 1u);
    for (uint32_t i = 0u; i < merges.len && !bailed; ++i) {
      int32_t mf = (i + 1u < merges.len) ? static_cast<int32_t>(merges[i + 1u]) : follow;
      emit_node(merges[i], ctx, mf, out, depth + 1u);
    }
  }

  void emit_node(uint32_t x, AVec<LoopCtx>& ctx, int32_t follow, AVec<uint32_t>& out, uint32_t depth) {
    if (bailed || depth > kMaxTreeDepth) { bailed = true; return; }
    if (emitted[x]) { bailed = true; return; }
    emitted[x] = 1u;
    ++emitted_count;
    out.push(arena, tp.make_simple(T_LABEL, x));
    if (is_header[x]) {
      BitSet body;
      compute_loop_body(x, body);
      AVec<uint32_t> body_merges, after;
      for (uint32_t k = child_off[x]; k < child_off[x + 1u]; ++k) {
        uint32_t c = child_data[k];
        if (body.has(c)) {
          if (is_merge[c]) body_merges.push(arena, c);
        } else {
          after.push(arena, c);
        }
      }
      int32_t brk = (after.len > 0u) ? static_cast<int32_t>(after[0]) : follow;
      ctx.push(arena, {x, brk});
      AVec<uint32_t> inner;
      within(x, body_merges, ctx, static_cast<int32_t>(x), inner, depth + 1u);
      --ctx.len;
      TNode ln;
      ln.tag = T_LOOP;
      ln.rec_idx = first_rec_of(x);
      ln.a = tp.commit_list(inner);
      out.push(arena, tp.add(ln));
      for (uint32_t i = 0u; i < after.len && !bailed; ++i) {
        int32_t af = (i + 1u < after.len) ? static_cast<int32_t>(after[i + 1u]) : follow;
        emit_node(after[i], ctx, af, out, depth + 1u);
      }
    } else {
      AVec<uint32_t> merges;
      for (uint32_t k = child_off[x]; k < child_off[x + 1u]; ++k) {
        uint32_t c = child_data[k];
        if (is_merge[c]) merges.push(arena, c);
      }
      within(x, merges, ctx, follow, out, depth + 1u);
    }
  }
};

static bool build_goto_form(TreePool& tp, const AVec<BasicBlock>& blocks,
                            const int32_t* rpo, uint32_t rpo_len, bool is_void, TList* out) {
  AVec<uint32_t> v;
  for (uint32_t i = 0u; i < rpo_len; ++i) {
    uint32_t id = static_cast<uint32_t>(rpo[i]);
    int32_t next_id = (i + 1u < rpo_len) ? rpo[i + 1u] : -1;
    v.push(tp.arena, tp.make_simple(T_LABEL, id));
    const BasicBlock& b = blocks[id];
    for (uint32_t k = 0u; k < b.items.len; ++k) {
      TNode n;
      n.tag = b.items[k].is_group ? T_GROUP : T_STMT;
      n.rec_idx = b.items[k].rec_start;
      n.rec_end = b.items[k].rec_end;
      v.push(tp.arena, tp.add(n));
    }
    if (b.term_kind == HEX_CFG_TERM_GOTO && b.succ0 >= 0 && b.succ0 != next_id) {
      v.push(tp.arena, tp.make_simple(T_GOTO, static_cast<uint32_t>(b.succ0)));
    } else if (b.term_kind == HEX_CFG_TERM_IF) {
      AVec<uint32_t> tv;
      if (b.succ0 >= 0) tv.push(tp.arena, tp.make_simple(T_GOTO, static_cast<uint32_t>(b.succ0)));
      TNode sif;
      sif.tag = T_SIF; sif.rec_idx = b.cond_rec_idx; sif.cond = b.cond;
      sif.a = tp.commit_list(tv);
      v.push(tp.arena, tp.add(sif));
      if (b.succ1 >= 0 && b.succ1 != next_id) {
        v.push(tp.arena, tp.make_simple(T_GOTO, static_cast<uint32_t>(b.succ1)));
      }
    } else if (b.term_kind == HEX_CFG_TERM_END && next_id >= 0) {
      bool ends_ret = b.items.len > 0u && !b.items[b.items.len - 1u].is_group &&
                      is_return_stmt(tp.live[b.items[b.items.len - 1u].rec_start].code);
      if (!ends_ret) {
        if (!is_void) return false;
        v.push(tp.arena, tp.make_simple(T_RETURN));
      }
    }
  }
  *out = tp.commit_list(v);
  return !tp.arena.oom;
}

// ----------------------------------------------------------------------------
// Tree Transformations: tidy, drop_labels, move_single_ref, inline_short, inline_ret
// ----------------------------------------------------------------------------
static bool is_return_block_list(const TreePool& tp, TList l) {
  if (l.len == 0u || l.len > 12u) return false;
  if (tp.list_has_label(l) || tp.has_loop_level(l, T_BREAK, l.len) ||
      tp.has_loop_level(l, T_CONTINUE, l.len) || tp.list_has_bare_group_loop_jump(l)) return false;
  const TNode& last = tp.nodes[tp.elems[l.off + l.len - 1u]];
  return last.tag == T_RETURN || (last.tag == T_STMT && is_return_stmt(tp.live[last.rec_idx].code));
}

static bool same_single_jump(const TreePool& tp, uint32_t a_id, uint32_t b_id) {
  const TNode& a = tp.nodes[a_id];
  const TNode& b = tp.nodes[b_id];
  if (a.tag != b.tag) return false;
  if (a.tag == T_GOTO) return a.id == b.id;
  if (a.tag == T_BREAK || a.tag == T_RETURN) return true;
  if (a.tag == T_STMT) {
    return !tp.live[a.rec_idx].has_lits && !tp.live[b.rec_idx].has_lits &&
           is_return_stmt(tp.live[a.rec_idx].code) &&
           tp.live[a.rec_idx].code.eq(tp.live[b.rec_idx].code);
  }
  return false;
}

static TList tidy_tree(TreePool& tp, uint32_t nblk, TList list, bool* out_changed, uint32_t depth = 0u) {
  if (depth > kMaxTreeDepth || tp.arena.oom) return list;
  bool changed = false;
  AVec<uint32_t> out;

  for (uint32_t i = 0u; i < list.len; ++i) {
    uint32_t nid = tp.elems[list.off + i];
    TNode n = tp.nodes[nid];
    if (n.tag == T_SIF) {
      bool tc = false, ec = false;
      TList tl = tidy_tree(tp, nblk, n.a, &tc, depth + 1u);
      TList el = tidy_tree(tp, nblk, n.b, &ec, depth + 1u);
      if (tc || ec) changed = true;

      // Common tail factoring
      AVec<uint32_t> common_tail;
      if (tl.len > 0u && el.len > 0u) {
        bool has_decl = false;
        for (uint32_t k = 0u; k < tl.len && !has_decl; ++k) {
          const TNode& tn = tp.nodes[tp.elems[tl.off + k]];
          if (tn.tag == T_STMT && is_simple_decl_code(tp.live[tn.rec_idx].code)) has_decl = true;
        }
        for (uint32_t k = 0u; k < el.len && !has_decl; ++k) {
          const TNode& en = tp.nodes[tp.elems[el.off + k]];
          if (en.tag == T_STMT && is_simple_decl_code(tp.live[en.rec_idx].code)) has_decl = true;
        }
        if (!has_decl) {
          uint32_t ti = tl.len, ei = el.len;
          while (ti > 0u && ei > 0u) {
            uint32_t aid = tp.elems[tl.off + ti - 1u];
            uint32_t bid = tp.elems[el.off + ei - 1u];
            const TNode& an = tp.nodes[aid];
            const TNode& bn = tp.nodes[bid];
            if (an.tag != T_STMT || bn.tag != T_STMT) break;
            const WorkRec& ar = tp.live[an.rec_idx];
            const WorkRec& br = tp.live[bn.rec_idx];
            if (!ar.code.eq(br.code) || ar.has_lits || br.has_lits) break;
            if (ar.code.find_char('{') >= 0 || ar.code.find_char('}') >= 0 ||
                has_break_or_cont(ar.code) || is_label_code(ar.code) || is_jump_code(ar.code)) break;
            if (ti >= 2u && tp.nodes[tp.elems[tl.off + ti - 2u]].tag == T_LABEL) break;
            if (ei >= 2u && tp.nodes[tp.elems[el.off + ei - 2u]].tag == T_LABEL) break;
            common_tail.push(tp.arena, aid);
            --ti; --ei;
          }
          if (common_tail.len > 0u) {
            for (uint32_t l = 0u, r = common_tail.len - 1u; l < r; ++l, --r) {
              uint32_t tmp = common_tail[l]; common_tail[l] = common_tail[r]; common_tail[r] = tmp;
            }
            tl.len = ti;
            el.len = ei;
            changed = true;
          }
        }
      }

      // Empty then -> flip
      if (tl.len == 0u && el.len > 0u) {
        n.neg = n.neg ? 0u : 1u;
        tl = el;
        el = {0u, 0u};
        changed = true;
      }
      // Both empty & pure cond -> drop
      if (tl.len == 0u && el.len == 0u && !has_side_effect_cond(n.cond)) {
        for (uint32_t k = 0u; k < common_tail.len; ++k) out.push(tp.arena, common_tail[k]);
        changed = true;
        continue;
      }
      // Lift else after jumping then
      if (el.len > 0u && tp.ends_with_jump(tl)) {
        n.a = tl; n.b = {0u, 0u};
        out.push(tp.arena, tp.add(n));
        for (uint32_t k = 0u; k < el.len; ++k) out.push(tp.arena, tp.elems[el.off + k]);
        for (uint32_t k = 0u; k < common_tail.len; ++k) out.push(tp.arena, common_tail[k]);
        changed = true;
        continue;
      }
      // Lift then after jumping else
      if (el.len > 0u && tp.ends_with_jump(el) && !tp.ends_with_jump(tl)) {
        n.neg = n.neg ? 0u : 1u;
        n.a = el; n.b = {0u, 0u};
        out.push(tp.arena, tp.add(n));
        for (uint32_t k = 0u; k < tl.len; ++k) out.push(tp.arena, tp.elems[tl.off + k]);
        for (uint32_t k = 0u; k < common_tail.len; ++k) out.push(tp.arena, common_tail[k]);
        changed = true;
        continue;
      }
      // Flip nested if-else in then when else is short (1..2 simple)
      if (el.len >= 1u && el.len <= 2u && tl.len == 1u &&
          tp.nodes[tp.elems[tl.off]].tag == T_SIF && tp.nodes[tp.elems[tl.off]].b.len > 0u &&
          !tp.list_has_label(tl) && !tp.list_has_label(el)) {
        bool ok_e = true;
        for (uint32_t k = 0u; k < el.len; ++k) {
          TTag t = tp.nodes[tp.elems[el.off + k]].tag;
          if (t != T_STMT && t != T_GOTO && t != T_RETURN && t != T_BREAK) { ok_e = false; break; }
        }
        if (ok_e) {
          n.neg = n.neg ? 0u : 1u;
          TList tmp = tl; tl = el; el = tmp;
          changed = true;
        }
      }
      n.a = tl; n.b = el;
      out.push(tp.arena, tp.add(n));
      for (uint32_t k = 0u; k < common_tail.len; ++k) out.push(tp.arena, common_tail[k]);
    } else if (n.tag == T_LOOP) {
      bool bc = false;
      TList body = tidy_tree(tp, nblk, n.a, &bc, depth + 1u);
      TList stripped = tp.strip_trailing_continue(body);
      if (bc || stripped.len != body.len) changed = true;
      body = stripped;
      uint32_t pre_cnt = 0u;
      while (pre_cnt < body.len && tp.nodes[tp.elems[body.off + pre_cnt]].tag == T_LABEL) ++pre_cnt;
      TList pre{body.off, pre_cnt};
      TList rem{body.off + pre_cnt, body.len - pre_cnt};

      // 1. Non-loop
      if (rem.len > 0u && tp.ends_with_jump(rem) &&
          !tp.has_loop_level(rem, T_CONTINUE, rem.len) &&
          !tp.has_loop_level(rem, T_BREAK, rem.len - 1u)) {
        for (uint32_t k = 0u; k < pre.len; ++k) out.push(tp.arena, tp.elems[pre.off + k]);
        uint32_t end_r = rem.len;
        if (tp.nodes[tp.elems[rem.off + end_r - 1u]].tag == T_BREAK) --end_r;
        for (uint32_t k = 0u; k < end_r; ++k) out.push(tp.arena, tp.elems[rem.off + k]);
        changed = true;
        continue;
      }
      // 2. Head break -> while
      if (rem.len > 0u) {
        const TNode& h = tp.nodes[tp.elems[rem.off]];
        if (h.tag == T_SIF && h.b.len == 0u && h.a.len == 1u &&
            tp.nodes[tp.elems[h.a.off]].tag == T_BREAK) {
          for (uint32_t k = 0u; k < pre.len; ++k) out.push(tp.arena, tp.elems[pre.off + k]);
          TNode wn;
          wn.tag = T_WHILE; wn.rec_idx = h.rec_idx; wn.cond = h.cond; wn.neg = h.neg ? 0u : 1u;
          wn.a = {rem.off + 1u, rem.len - 1u};
          out.push(tp.arena, tp.add(wn));
          changed = true;
          continue;
        }
        // 3. Head return block -> while + tail
        if (h.tag == T_SIF && h.b.len == 0u && rem.len > 1u &&
            is_return_block_list(tp, h.a) &&
            !tp.has_loop_level({rem.off + 1u, rem.len - 1u}, T_BREAK, rem.len - 1u) &&
            !tp.list_has_bare_group_loop_jump({rem.off + 1u, rem.len - 1u})) {
          for (uint32_t k = 0u; k < pre.len; ++k) out.push(tp.arena, tp.elems[pre.off + k]);
          TNode wn;
          wn.tag = T_WHILE; wn.rec_idx = h.rec_idx; wn.cond = h.cond; wn.neg = h.neg ? 0u : 1u;
          wn.a = {rem.off + 1u, rem.len - 1u};
          out.push(tp.arena, tp.add(wn));
          for (uint32_t k = 0u; k < h.a.len; ++k) out.push(tp.arena, tp.elems[h.a.off + k]);
          changed = true;
          continue;
        }
      }
      // 4. Tail break -> do-while
      if (rem.len > 0u) {
        uint32_t last_i = rem.len - 1u;
        const TNode& t = tp.nodes[tp.elems[rem.off + last_i]];
        bool prev_label = (last_i > 0u && tp.nodes[tp.elems[rem.off + last_i - 1u]].tag == T_LABEL);
        if (!prev_label && t.tag == T_SIF && t.b.len == 0u && t.a.len == 1u &&
            tp.nodes[tp.elems[t.a.off]].tag == T_BREAK &&
            !tp.has_loop_level(rem, T_CONTINUE, last_i)) {
          TNode dn;
          dn.tag = T_DO; dn.rec_idx = t.rec_idx; dn.cond = t.cond; dn.neg = t.neg ? 0u : 1u;
          dn.b = pre;
          dn.a = {rem.off, last_i};
          out.push(tp.arena, tp.add(dn));
          changed = true;
          continue;
        }
        // 5. Tail return block -> do-while + tail
        if (!prev_label && rem.len > 1u && t.tag == T_SIF && t.b.len == 0u &&
            is_return_block_list(tp, t.a) &&
            !tp.has_loop_level(rem, T_CONTINUE, last_i) &&
            !tp.has_loop_level(rem, T_BREAK, last_i) &&
            !tp.list_has_bare_group_loop_jump({rem.off, last_i})) {
          TNode dn;
          dn.tag = T_DO; dn.rec_idx = t.rec_idx; dn.cond = t.cond; dn.neg = t.neg ? 0u : 1u;
          dn.b = pre;
          dn.a = {rem.off, last_i};
          out.push(tp.arena, tp.add(dn));
          for (uint32_t k = 0u; k < t.a.len; ++k) out.push(tp.arena, tp.elems[t.a.off + k]);
          changed = true;
          continue;
        }
      }
      n.a = body;
      out.push(tp.arena, tp.add(n));
    } else if (n.tag == T_WHILE || n.tag == T_DO) {
      bool bc = false;
      TList body = tidy_tree(tp, nblk, n.a, &bc, depth + 1u);
      TList stripped = tp.strip_trailing_continue(body);
      if (bc || stripped.len != body.len) changed = true;
      n.a = stripped;
      out.push(tp.arena, tp.add(n));
    } else {
      out.push(tp.arena, nid);
    }
  }

  // Pass C1: Consecutive single-jump guards -> `||`
  if (out.len >= 2u) {
    AVec<uint32_t> merged;
    bool did = false;
    for (uint32_t i = 0u; i < out.len; ++i) {
      TNode a = tp.nodes[out[i]];
      if (a.tag == T_SIF && !a.neg && a.b.len == 0u && a.a.len == 1u && !tp.live[a.rec_idx].has_lits) {
        uint32_t aj = tp.elems[a.a.off];
        const TNode& ajn = tp.nodes[aj];
        bool ok_a = (ajn.tag == T_GOTO || ajn.tag == T_BREAK || ajn.tag == T_RETURN ||
                     (ajn.tag == T_STMT && !tp.live[ajn.rec_idx].has_lits && is_return_stmt(tp.live[ajn.rec_idx].code)));
        if (ok_a) {
          Str comb = a.cond;
          uint32_t j = i + 1u;
          while (j < out.len) {
            const TNode& b = tp.nodes[out[j]];
            if (b.tag != T_SIF || b.neg || b.b.len != 0u || b.a.len != 1u || tp.live[b.rec_idx].has_lits) break;
            if (has_side_effect_cond(b.cond) || has_cond_ternary_disallow(b.cond)) break;
            if (!same_single_jump(tp, aj, tp.elems[b.a.off])) break;
            bool w1 = needs_logical_group(comb) || comb.find_c("&&") >= 0;
            bool w2 = needs_logical_group(b.cond) || b.cond.find_c("&&") >= 0;
            uint32_t p1l = comb.n + (w1 ? 2u : 0u);
            uint32_t p2l = b.cond.n + (w2 ? 2u : 0u);
            if (p1l + p2l + 4u > 104u) break;
            StrBuf sb;
            if (w1) sb.push_ch(tp.arena, '(');
            sb.push_str(tp.arena, comb);
            if (w1) sb.push_ch(tp.arena, ')');
            sb.push_c(tp.arena, " || ");
            if (w2) sb.push_ch(tp.arena, '(');
            sb.push_str(tp.arena, b.cond);
            if (w2) sb.push_ch(tp.arena, ')');
            comb = sb.view();
            ++j;
          }
          if (j > i + 1u) {
            a.cond = comb;
            merged.push(tp.arena, tp.add(a));
            i = j - 1u;
            did = true;
            continue;
          }
        }
      }
      merged.push(tp.arena, out[i]);
    }
    if (did) { out = merged; changed = true; }
  }

  // Pass C2: Trailing early-exit flip
  if (out.len >= 2u) {
    uint32_t aid = out[out.len - 2u];
    uint32_t bid = out[out.len - 1u];
    TNode a = tp.nodes[aid];
    if (tp.is_jump(bid) && tp.nodes[bid].tag != T_CONTINUE && a.tag == T_SIF && a.b.len == 0u &&
        a.a.len >= 2u && tp.ends_with_jump(a.a) && !tp.list_has_label(a.a)) {
      TList old_then = a.a;
      AVec<uint32_t> nb;
      nb.push(tp.arena, bid);
      a.neg = a.neg ? 0u : 1u;
      a.a = tp.commit_list(nb);
      out.len -= 2u;
      out.push(tp.arena, tp.add(a));
      for (uint32_t k = 0u; k < old_then.len; ++k) out.push(tp.arena, tp.elems[old_then.off + k]);
      changed = true;
    }
  }

  // Pass C3: goto L fold & same-target merge
  bool has_goto_cand = false;
  for (uint32_t i = 0u; i < out.len; ++i) {
    const TNode& n = tp.nodes[out[i]];
    if (n.tag == T_SIF && n.b.len == 0u && n.a.len > 0u &&
        tp.nodes[tp.elems[n.a.off + n.a.len - 1u]].tag == T_GOTO) {
      has_goto_cand = true;
      break;
    }
  }
  if (has_goto_cand && out.len >= 2u) {
    int32_t* label_pos = tp.arena.alloc_n<int32_t>(nblk ? nblk : 1u);
    uint32_t* label_pfx = tp.arena.alloc_n<uint32_t>(out.len + 1u);
    if (label_pos && label_pfx) {
      for (uint32_t i = 0u; i < nblk; ++i) label_pos[i] = -1;
      label_pfx[0] = 0u;
      for (uint32_t i = 0u; i < out.len; ++i) {
        const TNode& n = tp.nodes[out[i]];
        if (n.tag == T_LABEL && n.id < nblk && label_pos[n.id] < 0) label_pos[n.id] = static_cast<int32_t>(i);
        label_pfx[i + 1u] = label_pfx[i] + (tp.node_has_label(out[i]) ? 1u : 0u);
      }
      AVec<uint32_t> folded;
      bool did = false;
      for (uint32_t i = 0u; i < out.len; ++i) {
        TNode cur = tp.nodes[out[i]];
        if (cur.tag == T_SIF && cur.b.len == 0u && cur.a.len > 0u &&
            tp.nodes[tp.elems[cur.a.off + cur.a.len - 1u]].tag == T_GOTO) {
          uint32_t tgt = tp.nodes[tp.elems[cur.a.off + cur.a.len - 1u]].id;
          int32_t la = (tgt < nblk) ? label_pos[tgt] : -1;
          if (la > static_cast<int32_t>(i + 1u) && label_pfx[la] == label_pfx[i + 1u]) {
            AVec<uint32_t> tail;
            for (uint32_t k = i + 1u; k < static_cast<uint32_t>(la); ++k) tail.push(tp.arena, out[k]);
            TList tl = tp.commit_list(tail);
            if (cur.a.len == 1u) {
              cur.neg = cur.neg ? 0u : 1u;
              cur.a = tl;
            } else {
              cur.a.len -= 1u;
              cur.b = tl;
            }
            folded.push(tp.arena, tp.add(cur));
            i = static_cast<uint32_t>(la - 1);
            did = true;
            continue;
          }
          // Same-target merge
          int32_t same_at = -1;
          for (uint32_t k = i + 1u; k < out.len; ++k) {
            if (label_pfx[k + 1u] != label_pfx[k]) break;
            const TNode& kn = tp.nodes[out[k]];
            if (kn.tag == T_GOTO) {
              if (kn.id == tgt && k > i + 1u) same_at = static_cast<int32_t>(k);
              break;
            }
          }
          if (same_at > 0) {
            AVec<uint32_t> tail;
            for (uint32_t k = i + 1u; k < static_cast<uint32_t>(same_at); ++k) tail.push(tp.arena, out[k]);
            TList tl = tp.commit_list(tail);
            if (cur.a.len == 1u) {
              cur.neg = cur.neg ? 0u : 1u;
              cur.a = tl;
            } else {
              cur.a.len -= 1u;
              cur.b = tl;
            }
            folded.push(tp.arena, tp.add(cur));
            folded.push(tp.arena, out[same_at]);
            i = static_cast<uint32_t>(same_at);
            did = true;
            continue;
          }
        }
        folded.push(tp.arena, out[i]);
      }
      if (did) { out = folded; changed = true; }
    }
  }

  *out_changed = changed;
  return changed ? tp.commit_list(out) : list;
}

static TList drop_labels_tree(TreePool& tp, const uint32_t* used, uint32_t nblk, TList l,
                              bool* out_changed, uint32_t depth = 0u) {
  if (depth > kMaxTreeDepth) return l;
  bool ch = false;
  AVec<uint32_t> v;
  for (uint32_t i = 0u; i < l.len; ++i) {
    uint32_t nid = tp.elems[l.off + i];
    TNode n = tp.nodes[nid];
    if (n.tag == T_LABEL) {
      if (n.id < nblk && used[n.id] == 0u) { ch = true; continue; }
      v.push(tp.arena, nid);
    } else if (n.tag == T_SIF) {
      bool c1 = false, c2 = false;
      TList na = drop_labels_tree(tp, used, nblk, n.a, &c1, depth + 1u);
      TList nb = drop_labels_tree(tp, used, nblk, n.b, &c2, depth + 1u);
      if (c1 || c2) { n.a = na; n.b = nb; v.push(tp.arena, tp.add(n)); ch = true; }
      else v.push(tp.arena, nid);
    } else if (n.tag == T_LOOP || n.tag == T_WHILE) {
      bool c1 = false;
      TList na = drop_labels_tree(tp, used, nblk, n.a, &c1, depth + 1u);
      if (c1) { n.a = na; v.push(tp.arena, tp.add(n)); ch = true; }
      else v.push(tp.arena, nid);
    } else if (n.tag == T_DO) {
      bool c1 = false, c2 = false;
      TList nb = drop_labels_tree(tp, used, nblk, n.b, &c1, depth + 1u);
      TList na = drop_labels_tree(tp, used, nblk, n.a, &c2, depth + 1u);
      if (c1 || c2) { n.b = nb; n.a = na; v.push(tp.arena, tp.add(n)); ch = true; }
      else v.push(tp.arena, nid);
    } else {
      v.push(tp.arena, nid);
    }
  }
  // Drop fallthrough `goto L` immediately before `L:`
  AVec<uint32_t> v2;
  for (uint32_t i = 0u; i < v.len; ++i) {
    if (i + 1u < v.len && tp.nodes[v[i]].tag == T_GOTO &&
        tp.nodes[v[i + 1u]].tag == T_LABEL && tp.nodes[v[i]].id == tp.nodes[v[i + 1u]].id) {
      ch = true;
      continue;
    }
    v2.push(tp.arena, v[i]);
  }
  *out_changed = ch;
  return ch ? tp.commit_list(v2) : l;
}

static TList move_single_ref_blocks_tree(TreePool& tp, const uint32_t* counts, uint32_t nblk,
                                         TList tree, bool* out_changed) {
  *out_changed = false;
  bool any1 = false;
  for (uint32_t i = 0u; i < nblk; ++i) if (counts[i] == 1u) { any1 = true; break; }
  if (!any1) return tree;

  TList* movable = tp.arena.alloc_zero<TList>(nblk);
  uint8_t* has_mov = tp.arena.alloc_zero<uint8_t>(nblk);
  uint8_t* blocked = tp.arena.alloc_zero<uint8_t>(nblk);
  uint32_t mov_count = 0u;
  if (tp.arena.oom) return tree;

  auto collect = [&](auto&& self, TList l, uint32_t depth) -> TList {
    if (depth > kMaxTreeDepth) return l;
    AVec<uint32_t> kept;
    for (uint32_t i = 0u; i < l.len; ++i) {
      uint32_t nid = tp.elems[l.off + i];
      TNode n = tp.nodes[nid];
      if (n.tag == T_LABEL && n.id < nblk && counts[n.id] == 1u && !blocked[n.id] &&
          kept.len > 0u && tp.list_terminates_with_jump(tp.commit_list(kept))) {
        uint32_t j = i + 1u;
        while (j < l.len && tp.nodes[tp.elems[l.off + j]].tag != T_LABEL) ++j;
        TList blk{l.off + i + 1u, j - (i + 1u)};
        if (blk.len > 0u && tp.list_terminates_with_jump(blk) && !tp.list_has_label(blk) &&
            !tp.list_contains_goto_id(blk, n.id) &&
            !tp.has_loop_level(blk, T_BREAK, blk.len) && !tp.has_loop_level(blk, T_CONTINUE, blk.len) &&
            !tp.list_has_bare_group_loop_jump(blk)) {
          uint32_t* ig = tp.arena.alloc_zero<uint32_t>(nblk);
          if (ig) {
            tp.count_gotos(blk, ig, nblk);
            bool conflict = false;
            for (uint32_t b = 0u; b < nblk; ++b) if (ig[b] > 0u && has_mov[b]) { conflict = true; break; }
            if (!conflict) {
              for (uint32_t b = 0u; b < nblk; ++b) if (ig[b] > 0u) blocked[b] = 1u;
              movable[n.id] = blk;
              has_mov[n.id] = 1u;
              ++mov_count;
              i = j - 1u;
              continue;
            }
          }
        }
      }
      if (n.tag == T_SIF) { n.a = self(self, n.a, depth + 1u); n.b = self(self, n.b, depth + 1u); kept.push(tp.arena, tp.add(n)); }
      else if (n.tag == T_LOOP || n.tag == T_WHILE) { n.a = self(self, n.a, depth + 1u); kept.push(tp.arena, tp.add(n)); }
      else if (n.tag == T_DO) { n.b = self(self, n.b, depth + 1u); n.a = self(self, n.a, depth + 1u); kept.push(tp.arena, tp.add(n)); }
      else kept.push(tp.arena, nid);
    }
    return tp.commit_list(kept);
  };

  TList stripped = collect(collect, tree, 0u);
  if (mov_count == 0u) return tree;

  uint8_t* replaced = tp.arena.alloc_zero<uint8_t>(nblk);
  uint32_t rep_count = 0u;
  auto splice = [&](auto&& self, TList l, uint32_t depth) -> TList {
    if (depth > kMaxTreeDepth) return l;
    AVec<uint32_t> out;
    for (uint32_t i = 0u; i < l.len; ++i) {
      uint32_t nid = tp.elems[l.off + i];
      TNode n = tp.nodes[nid];
      if (n.tag == T_GOTO && n.id < nblk && has_mov[n.id] && !replaced[n.id]) {
        replaced[n.id] = 1u;
        ++rep_count;
        TList blk = movable[n.id];
        for (uint32_t k = 0u; k < blk.len; ++k) out.push(tp.arena, tp.elems[blk.off + k]);
      } else if (n.tag == T_SIF) {
        n.a = self(self, n.a, depth + 1u); n.b = self(self, n.b, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_LOOP || n.tag == T_WHILE) {
        n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_DO) {
        n.b = self(self, n.b, depth + 1u); n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else {
        out.push(tp.arena, nid);
      }
    }
    return tp.commit_list(out);
  };

  TList res = splice(splice, stripped, 0u);
  if (rep_count != mov_count) return tree; // rollback!
  *out_changed = true;
  return res;
}

static TList inline_short_single_ref_tree(TreePool& tp, const uint32_t* counts, uint32_t nblk,
                                          TList tree, bool* out_changed) {
  *out_changed = false;
  bool any1 = false;
  for (uint32_t i = 0u; i < nblk; ++i) if (counts[i] == 1u) { any1 = true; break; }
  if (!any1) return tree;

  TList* inl = tp.arena.alloc_zero<TList>(nblk);
  uint8_t* has_inl = tp.arena.alloc_zero<uint8_t>(nblk);
  uint8_t* blocked = tp.arena.alloc_zero<uint8_t>(nblk);
  uint32_t inl_cnt = 0u;
  if (tp.arena.oom) return tree;

  auto scan = [&](auto&& self, TList l, uint32_t depth) -> void {
    if (depth > kMaxTreeDepth) return;
    for (uint32_t i = 0u; i < l.len; ++i) {
      const TNode& n = tp.nodes[tp.elems[l.off + i]];
      if (n.tag == T_LABEL && n.id < nblk && counts[n.id] == 1u && !blocked[n.id]) {
        uint32_t j = i + 1u;
        while (j < l.len && tp.nodes[tp.elems[l.off + j]].tag != T_LABEL) ++j;
        TList blk{l.off + i + 1u, j - (i + 1u)};
        if (blk.len >= 1u && blk.len <= 4u && tp.list_terminates_with_jump(blk) &&
            !tp.list_has_label(blk) && !tp.list_contains_goto_id(blk, n.id) &&
            !tp.has_loop_level(blk, T_BREAK, blk.len) && !tp.has_loop_level(blk, T_CONTINUE, blk.len) &&
            !tp.list_has_bare_group_loop_jump(blk)) {
          bool all_simple = true;
          for (uint32_t k = 0u; k < blk.len; ++k) {
            TTag t = tp.nodes[tp.elems[blk.off + k]].tag;
            if (t != T_STMT && t != T_GOTO && t != T_RETURN) { all_simple = false; break; }
          }
          bool len_ok = (blk.len <= 2u);
          if (!len_ok && all_simple && i > 0u) {
            const TNode& prev = tp.nodes[tp.elems[l.off + i - 1u]];
            if (prev.tag == T_SIF && prev.b.len == 0u && prev.a.len > 0u &&
                tp.nodes[tp.elems[prev.a.off + prev.a.len - 1u]].tag == T_GOTO) {
              uint32_t ptgt = tp.nodes[tp.elems[prev.a.off + prev.a.len - 1u]].id;
              const TNode& blast = tp.nodes[tp.elems[blk.off + blk.len - 1u]];
              if ((blast.tag == T_GOTO && blast.id == ptgt) ||
                  (j < l.len && tp.nodes[tp.elems[l.off + j]].tag == T_LABEL && tp.nodes[tp.elems[l.off + j]].id == ptgt)) {
                len_ok = true;
              }
            }
          }
          if (all_simple && len_ok) {
            uint32_t* ig = tp.arena.alloc_zero<uint32_t>(nblk);
            if (ig) {
              tp.count_gotos(blk, ig, nblk);
              bool conflict = false;
              for (uint32_t b = 0u; b < nblk; ++b) if (ig[b] > 0u && has_inl[b]) { conflict = true; break; }
              if (!conflict) {
                for (uint32_t b = 0u; b < nblk; ++b) if (ig[b] > 0u) blocked[b] = 1u;
                inl[n.id] = blk;
                has_inl[n.id] = 1u;
                ++inl_cnt;
              }
            }
          }
        }
      }
      if (n.tag == T_SIF) { self(self, n.a, depth + 1u); self(self, n.b, depth + 1u); }
      else if (n.tag == T_LOOP || n.tag == T_WHILE) self(self, n.a, depth + 1u);
      else if (n.tag == T_DO) { self(self, n.b, depth + 1u); self(self, n.a, depth + 1u); }
    }
  };
  scan(scan, tree, 0u);
  if (inl_cnt == 0u) return tree;

  bool ch = false;
  auto repl = [&](auto&& self, TList l, uint32_t depth) -> TList {
    if (depth > kMaxTreeDepth) return l;
    AVec<uint32_t> out;
    for (uint32_t i = 0u; i < l.len; ++i) {
      uint32_t nid = tp.elems[l.off + i];
      TNode n = tp.nodes[nid];
      if (n.tag == T_GOTO && n.id < nblk && has_inl[n.id]) {
        TList cl = tp.clone_list(inl[n.id]);
        for (uint32_t k = 0u; k < cl.len; ++k) out.push(tp.arena, tp.elems[cl.off + k]);
        ch = true;
      } else if (n.tag == T_SIF) {
        n.a = self(self, n.a, depth + 1u); n.b = self(self, n.b, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_LOOP || n.tag == T_WHILE) {
        n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_DO) {
        n.b = self(self, n.b, depth + 1u); n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else out.push(tp.arena, nid);
    }
    return tp.commit_list(out);
  };
  TList res = repl(repl, tree, 0u);
  *out_changed = ch;
  return ch ? res : tree;
}

static TList inline_return_gotos_tree(TreePool& tp, uint32_t nblk, TList tree, bool* out_changed) {
  *out_changed = false;
  TList* rmap = tp.arena.alloc_zero<TList>(nblk);
  uint8_t* has_r = tp.arena.alloc_zero<uint8_t>(nblk);
  uint32_t rcnt = 0u;
  if (tp.arena.oom) return tree;

  auto collect = [&](auto&& self, TList l, uint32_t depth) -> void {
    if (depth > kMaxTreeDepth) return;
    for (uint32_t i = 0u; i < l.len; ++i) {
      const TNode& n = tp.nodes[tp.elems[l.off + i]];
      if (n.tag == T_LABEL && n.id < nblk) {
        uint32_t j = i + 1u;
        uint32_t pref = 0u, non_rest = 0u;
        while (j < l.len && pref < 8u) {
          const TNode& cn = tp.nodes[tp.elems[l.off + j]];
          if (cn.tag != T_STMT) break;
          const WorkRec& wr = tp.live[cn.rec_idx];
          if (wr.has_lits || is_return_stmt(wr.code)) break;
          if (is_callee_restore(wr.code) || (is_void_cast_stmt(wr.code) && !has_side_effect_cond(wr.code))) {
            ++pref; ++j; continue;
          }
          Str lhs, rhs;
          if (non_rest == 0u && parse_simple_assign_expr(wr.code, &lhs, &rhs) &&
              !has_side_effect_cond(rhs) && !has_mem_ops_after_cast_strip(rhs)) {
            ++non_rest; ++pref; ++j; continue;
          }
          break;
        }
        if (j < l.len) {
          const TNode& nxt = tp.nodes[tp.elems[l.off + j]];
          bool ok_ret = (nxt.tag == T_RETURN) ||
                        (nxt.tag == T_STMT && !tp.live[nxt.rec_idx].has_lits &&
                         tp.live[nxt.rec_idx].code.n <= 72u && is_return_stmt(tp.live[nxt.rec_idx].code));
          if (ok_ret) {
            rmap[n.id] = {l.off + i + 1u, pref + 1u};
            has_r[n.id] = 1u;
            ++rcnt;
          }
        }
      }
      if (n.tag == T_SIF) { self(self, n.a, depth + 1u); self(self, n.b, depth + 1u); }
      else if (n.tag == T_LOOP || n.tag == T_WHILE) self(self, n.a, depth + 1u);
      else if (n.tag == T_DO) { self(self, n.b, depth + 1u); self(self, n.a, depth + 1u); }
    }
  };
  collect(collect, tree, 0u);
  if (rcnt == 0u) return tree;

  bool ch = false;
  auto repl = [&](auto&& self, TList l, uint32_t depth) -> TList {
    if (depth > kMaxTreeDepth) return l;
    AVec<uint32_t> out;
    for (uint32_t i = 0u; i < l.len; ++i) {
      uint32_t nid = tp.elems[l.off + i];
      TNode n = tp.nodes[nid];
      if (n.tag == T_GOTO && n.id < nblk && has_r[n.id]) {
        TList cl = tp.clone_list(rmap[n.id]);
        for (uint32_t k = 0u; k < cl.len; ++k) out.push(tp.arena, tp.elems[cl.off + k]);
        ch = true;
      } else if (n.tag == T_SIF) {
        n.a = self(self, n.a, depth + 1u); n.b = self(self, n.b, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_LOOP || n.tag == T_WHILE) {
        n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else if (n.tag == T_DO) {
        n.b = self(self, n.b, depth + 1u); n.a = self(self, n.a, depth + 1u); out.push(tp.arena, tp.add(n));
      } else out.push(tp.arena, nid);
    }
    return tp.commit_list(out);
  };
  TList res = repl(repl, tree, 0u);
  *out_changed = ch;
  return ch ? res : tree;
}

// ----------------------------------------------------------------------------
// Stage 4: Emit structured tree to WorkRec array
// ----------------------------------------------------------------------------
static bool is_block_entry_cmt(Str cmt) {
  if (cmt.n < 7u) return false;
  if (!cmt.starts_with_c("//") && !cmt.starts_with_c("/*")) return false;
  Str rest = cmt.slice(2u, cmt.n).trim_start();
  return (rest.starts_with_c("block") && (rest.n == 5u || !is_word(rest.p[5]))) ||
         (rest.starts_with_c("entry") && (rest.n == 5u || !is_word(rest.p[5])));
}

static void assign_label_numbers(const TreePool& tp, TList l, uint32_t* label_num, uint32_t nblk,
                                 uint32_t* next_num, uint32_t depth = 0u) {
  if (depth > kMaxTreeDepth) return;
  for (uint32_t i = 0u; i < l.len; ++i) {
    const TNode& n = tp.nodes[tp.elems[l.off + i]];
    if ((n.tag == T_LABEL || n.tag == T_GOTO) && n.id < nblk && label_num[n.id] == 0u) {
      label_num[n.id] = (*next_num)++;
    } else if (n.tag == T_SIF) {
      assign_label_numbers(tp, n.a, label_num, nblk, next_num, depth + 1u);
      assign_label_numbers(tp, n.b, label_num, nblk, next_num, depth + 1u);
    } else if (n.tag == T_LOOP || n.tag == T_WHILE) {
      assign_label_numbers(tp, n.a, label_num, nblk, next_num, depth + 1u);
    } else if (n.tag == T_DO) {
      assign_label_numbers(tp, n.b, label_num, nblk, next_num, depth + 1u);
      assign_label_numbers(tp, n.a, label_num, nblk, next_num, depth + 1u);
    }
  }
}

static void emit_tree_recs(StructCtx& ctx, const TreePool& tp, const uint32_t* label_num,
                           uint8_t base_ind, TList l, uint8_t ind, AVec<WorkRec>& out, uint32_t depth = 0u) {
  if (depth > kMaxTreeDepth || ctx.arena.oom) return;
  auto cond_str = [&](Str c, uint8_t neg) -> Str { return neg ? ctx.negate(c) : c; };
  auto merge_nested_if = [&](Str c1, TList t1, int32_t lits1, Str* out_c, TList* out_t) {
    Str comb = c1;
    TList cur_t = t1;
    while (lits1 < 0 && cur_t.len == 1u) {
      const TNode& inner = tp.nodes[tp.elems[cur_t.off]];
      if (inner.tag != T_SIF || inner.b.len != 0u || tp.live[inner.rec_idx].has_lits) break;
      Str bc = cond_str(inner.cond, inner.neg);
      if (bc.empty() || has_side_effect_cond(bc) || has_cond_ternary_disallow(bc)) break;
      bool w1 = needs_logical_group(comb) || comb.find_c("||") >= 0;
      bool w2 = needs_logical_group(bc) || bc.find_c("||") >= 0;
      if (comb.n + (w1 ? 2u : 0u) + bc.n + (w2 ? 2u : 0u) + 4u > 104u) break;
      StrBuf sb;
      if (w1) sb.push_ch(ctx.arena, '(');
      sb.push_str(ctx.arena, comb);
      if (w1) sb.push_ch(ctx.arena, ')');
      sb.push_c(ctx.arena, " && ");
      if (w2) sb.push_ch(ctx.arena, '(');
      sb.push_str(ctx.arena, bc);
      if (w2) sb.push_ch(ctx.arena, ')');
      comb = sb.view();
      cur_t = inner.a;
    }
    *out_c = comb;
    *out_t = cur_t;
  };

  for (uint32_t i = 0u; i < l.len; ++i) {
    const TNode& n = tp.nodes[tp.elems[l.off + i]];
    if (n.tag == T_STMT) {
      out.push(ctx.arena, clone_rec_indent(tp.live[n.rec_idx], ind));
    } else if (n.tag == T_GROUP) {
      int32_t d = static_cast<int32_t>(ind) - static_cast<int32_t>(tp.live[n.rec_idx].indent);
      for (uint32_t r = n.rec_idx; r < n.rec_end; ++r) {
        int32_t ni = static_cast<int32_t>(tp.live[r].indent) + d;
        if (ni < 0) ni = 0; if (ni > 255) ni = 255;
        out.push(ctx.arena, clone_rec_indent(tp.live[r], static_cast<uint8_t>(ni)));
      }
    } else if (n.tag == T_LABEL) {
      StrBuf sb; sb.push_c(ctx.arena, "LABEL_"); sb.push_u64(ctx.arena, label_num[n.id]); sb.push_ch(ctx.arena, ':');
      uint8_t li = base_ind > 0u ? static_cast<uint8_t>(base_ind - 1u) : 0u;
      out.push(ctx.arena, make_synth_rec(-1, li, sb.view(), -1, HEX_STRUCT_KIND_STMT, true));
    } else if (n.tag == T_GOTO) {
      StrBuf sb; sb.push_c(ctx.arena, "goto LABEL_"); sb.push_u64(ctx.arena, label_num[n.id]); sb.push_ch(ctx.arena, ';');
      out.push(ctx.arena, make_synth_rec(-1, ind, sb.view(), -1, HEX_STRUCT_KIND_STMT, true));
    } else if (n.tag == T_BREAK) {
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("break;"), -1, HEX_STRUCT_KIND_STMT, true));
    } else if (n.tag == T_CONTINUE) {
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("continue;"), -1, HEX_STRUCT_KIND_STMT, true));
    } else if (n.tag == T_RETURN) {
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("return;"), -1, HEX_STRUCT_KIND_STMT, true));
    } else if (n.tag == T_SIF) {
      const WorkRec& ref = tp.live[n.rec_idx];
      Str c_text = cond_str(n.cond, n.neg);
      // Fold assign ternary
      if (n.a.len == 1u && n.b.len == 1u &&
          tp.nodes[tp.elems[n.a.off]].tag == T_STMT && tp.nodes[tp.elems[n.b.off]].tag == T_STMT) {
        const WorkRec& tr = tp.live[tp.nodes[tp.elems[n.a.off]].rec_idx];
        const WorkRec& er = tp.live[tp.nodes[tp.elems[n.b.off]].rec_idx];
        Str l1, r1, l2, r2;
        if (!tr.has_lits && !er.has_lits && !ref.has_lits &&
            parse_simple_assign_expr(tr.code, &l1, &r1) &&
            parse_simple_assign_expr(er.code, &l2, &r2) && l1.eq(l2) &&
            can_fold_assign_ternary(l1, c_text, r1, r2, 0u)) {
          Str fc = format_assign_ternary(ctx, l1, c_text, r1, r2);
          out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, fc, -1, HEX_STRUCT_KIND_STMT, false, true));
          continue;
        }
      }
      // Fold return ternary (if/else or if + next stmt)
      if (n.a.len == 1u && tp.nodes[tp.elems[n.a.off]].tag == T_STMT) {
        const WorkRec& tr = tp.live[tp.nodes[tp.elems[n.a.off]].rec_idx];
        Str ra;
        if (!tr.has_lits && !ref.has_lits && parse_simple_ret_expr(tr.code, &ra)) {
          if (n.b.len == 0u && i + 1u < l.len && tp.nodes[tp.elems[l.off + i + 1u]].tag == T_STMT) {
            const WorkRec& er = tp.live[tp.nodes[tp.elems[l.off + i + 1u]].rec_idx];
            Str rb;
            if (!er.has_lits && parse_simple_ret_expr(er.code, &rb) &&
                can_fold_return_ternary(c_text, ra, rb, 0u)) {
              Str fc = format_return_ternary(ctx, c_text, ra, rb);
              out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, fc, -1, HEX_STRUCT_KIND_STMT, false, true));
              ++i;
              continue;
            }
          }
        }
      }

      // Emit if / else if / else
      Str head_c; TList head_t;
      if (n.b.len == 0u) merge_nested_if(c_text, n.a, ref.lits_idx, &head_c, &head_t);
      else { head_c = c_text; head_t = n.a; }
      StrBuf sb; sb.push_c(ctx.arena, "if ("); sb.push_str(ctx.arena, head_c); sb.push_c(ctx.arena, ") {");
      bool clr = is_block_entry_cmt(ref.cmt);
      out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, sb.view(), ref.lits_idx, HEX_STRUCT_KIND_CTRL, false, clr, !clr));
      emit_tree_recs(ctx, tp, label_num, base_ind, head_t, ind + 1u, out, depth + 1u);

      TList tail_e = n.b;
      while (tail_e.len == 1u && tp.nodes[tp.elems[tail_e.off]].tag == T_SIF) {
        const TNode& ei = tp.nodes[tp.elems[tail_e.off]];
        const WorkRec& eref = tp.live[ei.rec_idx];
        Str ec = cond_str(ei.cond, ei.neg);
        Str m_ec; TList m_et;
        if (ei.b.len == 0u) merge_nested_if(ec, ei.a, eref.lits_idx, &m_ec, &m_et);
        else { m_ec = ec; m_et = ei.a; }
        StrBuf esb; esb.push_c(ctx.arena, "} else if ("); esb.push_str(ctx.arena, m_ec); esb.push_c(ctx.arena, ") {");
        out.push(ctx.arena, make_synth_rec(eref.orig_idx, ind, esb.view(), eref.lits_idx, HEX_STRUCT_KIND_CTRL, false, true));
        emit_tree_recs(ctx, tp, label_num, base_ind, m_et, ind + 1u, out, depth + 1u);
        tail_e = ei.b;
      }
      if (tail_e.len > 0u) {
        out.push(ctx.arena, make_synth_rec(-1, ind, str_c("} else {"), -1, HEX_STRUCT_KIND_CTRL, true));
        emit_tree_recs(ctx, tp, label_num, base_ind, tail_e, ind + 1u, out, depth + 1u);
      }
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    } else if (n.tag == T_LOOP) {
      const WorkRec& ref = tp.live[n.rec_idx];
      out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, str_c("while (1) {"), -1, HEX_STRUCT_KIND_CTRL, false, true));
      emit_tree_recs(ctx, tp, label_num, base_ind, n.a, ind + 1u, out, depth + 1u);
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    } else if (n.tag == T_WHILE) {
      const WorkRec& ref = tp.live[n.rec_idx];
      StrBuf sb; sb.push_c(ctx.arena, "while ("); sb.push_str(ctx.arena, cond_str(n.cond, n.neg)); sb.push_c(ctx.arena, ") {");
      out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, sb.view(), ref.lits_idx, HEX_STRUCT_KIND_CTRL, false, true, false));
      emit_tree_recs(ctx, tp, label_num, base_ind, n.a, ind + 1u, out, depth + 1u);
      out.push(ctx.arena, make_synth_rec(-1, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    } else if (n.tag == T_DO) {
      const WorkRec& ref = tp.live[n.rec_idx];
      emit_tree_recs(ctx, tp, label_num, base_ind, n.b, ind, out, depth + 1u);
      out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, str_c("do {"), -1, HEX_STRUCT_KIND_CTRL, false, true));
      emit_tree_recs(ctx, tp, label_num, base_ind, n.a, ind + 1u, out, depth + 1u);
      StrBuf sb; sb.push_c(ctx.arena, "} while ("); sb.push_str(ctx.arena, cond_str(n.cond, n.neg)); sb.push_c(ctx.arena, ");");
      out.push(ctx.arena, make_synth_rec(ref.orig_idx, ind, sb.view(), ref.lits_idx, HEX_STRUCT_KIND_CTRL, false, true, false));
    }
  }
}

} // namespace

// ============================================================================
// C ABI Export: hex_struct_state_machine
// ============================================================================
extern "C" {

int32_t hex_struct_state_machine(HexStructFuncArgs* args) {
  if (!args || !args->in_recs || !args->out_recs || !args->out_code_buf) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  if (args->in_rec_count == 0u) return 0;

  StructCtx ctx;
  if (!ctx.init_base(args)) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint8_t body_ind = static_cast<uint8_t>(args->body_indent & 0xFFu);

  AVec<WorkRec> all_recs, live;
  for (uint32_t i = 0u; i < args->in_rec_count; ++i) {
    WorkRec w = make_in_work_rec(args->in_recs[i], i, ctx.text_buf);
    if (!all_recs.push(ctx.arena, w)) return -static_cast<int32_t>(HEX_ERR_OOM);
    if (!w.blank && !w.removed) {
      if (!live.push(ctx.arena, w)) return -static_cast<int32_t>(HEX_ERR_OOM);
    }
  }
  if (live.len < 4u) return 0;

  // 1. Find dispatcher `while (sv != E) { switch (sv) {` or `while (1) { switch (sv) {`
  int32_t while_at = -1;
  Str state_var{nullptr, 0u};
  int64_t exit_state = 0;
  bool has_exit_state = false;
  for (uint32_t i = 0u; i + 1u < live.len; ++i) {
    if (live[i].indent != body_ind || live[i].code.empty() || live[i].code.p[0] != 'w') continue;
    Str wsv; int64_t ev = 0; bool hev = false;
    if (!match_while_state(live[i].code, &wsv, &ev, &hev)) continue;
    if (live[i + 1u].indent != body_ind + 1u) continue;
    Str ssv;
    if (!match_switch_state(live[i + 1u].code, &ssv)) continue;
    if (hev && !wsv.eq(ssv)) continue;
    while_at = static_cast<int32_t>(i);
    state_var = ssv;
    exit_state = ev;
    has_exit_state = hev;
    break;
  }
  if (while_at < 0) return 0;

  // Must have strictly 1 switch on state_var
  uint32_t sw_cnt = 0u;
  for (uint32_t i = 0u; i < live.len; ++i) {
    Str ssv;
    if (match_switch_state(live[i].code, &ssv) && ssv.eq(state_var)) ++sw_cnt;
  }
  if (sw_cnt != 1u) return 0;

  // 2. Find state_var decl & init in 0..while_at-1
  StateMatchers sm{state_var};
  uint8_t* removed_setup = ctx.arena.alloc_zero<uint8_t>(live.len);
  if (!removed_setup) return -static_cast<int32_t>(HEX_ERR_OOM);
  bool has_init = false;
  int64_t init_state = 0;
  int32_t bare_decl_idx = -1;
  for (uint32_t i = 0u; i < static_cast<uint32_t>(while_at); ++i) {
    if (live[i].indent != body_ind) continue;
    int64_t iv = 0; bool bare = false;
    if (sm.match_decl(live[i].code, &iv, &bare)) {
      if (!bare) {
        init_state = iv; has_init = true; removed_setup[i] = 1u; break;
      } else if (bare_decl_idx < 0) {
        bare_decl_idx = static_cast<int32_t>(i);
      }
    }
  }
  if (!has_init && bare_decl_idx >= 0) {
    for (uint32_t i = static_cast<uint32_t>(bare_decl_idx) + 1u; i < static_cast<uint32_t>(while_at); ++i) {
      if (live[i].indent != body_ind) continue;
      int64_t iv = 0;
      if (sm.match_xfer_set(live[i].code, &iv)) {
        init_state = iv; has_init = true;
        removed_setup[bare_decl_idx] = 1u;
        removed_setup[i] = 1u;
        break;
      }
    }
  }
  if (!has_init) return 0;
  for (uint32_t i = 0u; i < static_cast<uint32_t>(while_at); ++i) {
    if (!removed_setup[i] && sm.has_word(live[i].code)) return 0;
  }

  // 3. Parse cases & default
  SnParser sp{ctx.arena, live.data, live.len, sm, {}, {}};
  uint8_t case_level = body_ind + 1u;
  uint32_t k = static_cast<uint32_t>(while_at) + 2u;
  AVec<CaseEntry> cases;
  bool saw_default = false;

  while (k < live.len) {
    if (live[k].indent == case_level && live[k].code.eq_c("}")) break;
    if (live[k].indent != case_level) return 0;
    if (match_default_line(live[k].code)) {
      saw_default = true;
      ++k;
      if (k < live.len && live[k].indent == case_level + 1u && is_break_stmt(live[k].code) &&
          k + 1u < live.len && live[k + 1u].indent == case_level) {
        ++k;
        continue;
      }
      uint32_t doff = 0u, dlen = 0u, dnxt = 0u;
      bool dhx = false;
      if (!sp.parse_list(k, case_level + 1u, &doff, &dlen, &dnxt, &dhx)) return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
      if (dlen != 1u) return 0;
      const SnNode& dn = sp.nodes[sp.list_buf[doff]];
      bool ok_def = (dn.kind == SN_XFER && has_exit_state && dn.to_state == exit_state) ||
                    (dn.kind == SN_STMT && is_return_stmt(live[dn.rec_idx].code));
      if (!ok_def) return 0;
      k = dnxt;
      continue;
    }
    AVec<int64_t> group_states;
    while (k < live.len && live[k].indent == case_level) {
      int64_t cv = 0;
      if (!match_case_line(live[k].code, &cv)) break;
      for (uint32_t c = 0u; c < cases.len; ++c) if (cases[c].state == cv) return 0;
      for (uint32_t c = 0u; c < group_states.len; ++c) if (group_states[c] == cv) return 0;
      if (!group_states.push(ctx.arena, cv)) return -static_cast<int32_t>(HEX_ERR_OOM);
      ++k;
    }
    if (group_states.len == 0u) return 0;
    uint32_t coff = 0u, clen = 0u, cnxt = 0u;
    bool chx = false;
    if (!sp.parse_list(k, case_level + 1u, &coff, &clen, &cnxt, &chx)) {
      return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
    }
    uint32_t group_id = cases.len;
    for (uint32_t g = 0u; g < group_states.len; ++g) {
      if (!cases.push(ctx.arena, {group_states[g], coff, clen, group_id})) return -static_cast<int32_t>(HEX_ERR_OOM);
    }
    k = cnxt;
  }
  if (!saw_default && cases.len == 0u) return 0;
  if (k >= live.len || live[k].indent != case_level || !live[k].code.eq_c("}")) return 0;
  ++k;
  if (k >= live.len || live[k].indent != body_ind || !live[k].code.eq_c("}")) return 0;
  ++k;

  // 4. Parse trailing rest after dispatcher
  for (uint32_t i = k; i < live.len; ++i) if (sm.has_word(live[i].code)) return 0;
  uint32_t rest_off = 0u, rest_len = 0u, rest_nxt = 0u;
  bool rest_hx = false;
  if (!sp.parse_list(k, body_ind, &rest_off, &rest_len, &rest_nxt, &rest_hx)) {
    return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
  }
  if (rest_nxt != live.len || rest_hx) return 0;

  // Verify init_state exists in cases
  int32_t init_case_idx = -1;
  for (uint32_t i = 0u; i < cases.len; ++i) if (cases[i].state == init_state) { init_case_idx = static_cast<int32_t>(i); break; }
  if (init_case_idx < 0) return 0;

  // 5. Lower to BasicBlocks (stacked cases in same group share ONE BasicBlock)
  Lowerer low{ctx.arena, sp, {}, cases, has_exit_state, exit_state, kNoId};
  for (uint32_t i = 0u; i < low.cases.len; ) {
    uint32_t gid = low.cases[i].blk_id;
    uint32_t bid = low.new_block();
    if (bid == kNoId) return -static_cast<int32_t>(HEX_ERR_OOM);
    uint32_t j = i;
    while (j < low.cases.len && low.cases[j].blk_id == gid) {
      low.cases[j].blk_id = bid;
      ++j;
    }
    i = j;
  }
  low.exit_blk_id = low.new_block();
  if (low.exit_blk_id == kNoId) return -static_cast<int32_t>(HEX_ERR_OOM);

  for (uint32_t i = 0u; i < low.cases.len; ++i) {
    if (i > 0u && low.cases[i].blk_id == low.cases[i - 1u].blk_id) continue;
    uint32_t end_b = kNoId;
    if (!low.lower_list(low.cases[i].list_off, low.cases[i].list_len, low.cases[i].blk_id, &end_b)) {
      return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
    }
    if (end_b != kNoId) return 0; // non-empty fallthrough -> bail!
  }
  uint32_t exit_end = kNoId;
  if (!low.lower_list(rest_off, rest_len, low.exit_blk_id, &exit_end)) {
    return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
  }
  if (exit_end != kNoId) low.blocks[exit_end].term_kind = HEX_CFG_TERM_END;

  // 6. Run Phase 6 CFG analysis (threadJumps + dominators + reducibility)
  uint32_t nblk = low.blocks.len;
  HexCfgBlock* cblks = ctx.arena.alloc_n<HexCfgBlock>(nblk);
  int32_t* out_rpo = ctx.arena.alloc_n<int32_t>(nblk);
  int32_t* out_rpo_idx = ctx.arena.alloc_n<int32_t>(nblk);
  int32_t* out_idom = ctx.arena.alloc_n<int32_t>(nblk);
  int32_t* out_tin = ctx.arena.alloc_n<int32_t>(nblk);
  int32_t* out_tout = ctx.arena.alloc_n<int32_t>(nblk);
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  for (uint32_t i = 0u; i < nblk; ++i) {
    const BasicBlock& b = low.blocks[i];
    cblks[i].succ0 = b.succ0;
    cblks[i].succ1 = b.succ1;
    cblks[i].term_kind = b.term_kind;
    uint8_t fl = 0u;
    if (b.items.len == 0u) fl |= HEX_CFG_BLK_EMPTY_ITEMS;
    if (b.term_kind == HEX_CFG_TERM_IF && has_side_effect_cond(b.cond)) fl |= HEX_CFG_BLK_COND_SIDE_EFFECT;
    cblks[i].flags = fl;
    cblks[i].reserved = 0u;
  }
  HexCfgAnalyseIo io{};
  io.blocks = cblks;
  io.block_count = nblk;
  io.entry = static_cast<int32_t>(low.cases[static_cast<uint32_t>(init_case_idx)].blk_id);
  io.flags = HEX_CFG_FLAG_THREAD_JUMPS;
  io.out_rpo = out_rpo;
  io.out_rpo_index = out_rpo_idx;
  io.out_idom = out_idom;
  io.out_tin = out_tin;
  io.out_tout = out_tout;
  int32_t cfg_rc = hex_struct_analyse_cfg(&io);
  if (cfg_rc != 0) return -cfg_rc;
  if (io.out_rpo_count == 0u) return 0;

  // Apply jump-threaded edges back to low.blocks
  for (uint32_t i = 0u; i < nblk; ++i) {
    low.blocks[i].succ0 = cblks[i].succ0;
    low.blocks[i].succ1 = cblks[i].succ1;
    low.blocks[i].term_kind = cblks[i].term_kind;
  }

  // 7. Structure (Ramsey 2022 if reducible, else gotoForm)
  TreePool tp(ctx.arena, live.data);
  TList tree{0u, 0u};
  bool used_ramsey = false;
  if (io.out_reducible) {
    RamseyStruct rs{ctx.arena, tp, low.blocks, nblk, out_rpo, io.out_rpo_count,
                    out_rpo_idx, out_idom, out_tin, out_tout, ctx.is_void};
    if (rs.init_tables()) {
      AVec<RamseyStruct::LoopCtx> lctx;
      AVec<uint32_t> tv;
      rs.emit_node(static_cast<uint32_t>(io.entry), lctx, -1, tv, 0u);
      if (!rs.bailed && rs.emitted_count == io.out_rpo_count) {
        tree = tp.commit_list(tv);
        used_ramsey = true;
      }
    }
  }
  if (!used_ramsey) {
    if (!build_goto_form(tp, low.blocks, out_rpo, io.out_rpo_count, ctx.is_void, &tree)) {
      return ctx.arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : 0;
    }
  }

  // 8. Tidy (only on Ramsey path) + up to 10-pass cleanup loop
  bool ch = false;
  if (used_ramsey) tree = tidy_tree(tp, nblk, tree, &ch);
  uint32_t* gcounts = ctx.arena.alloc_zero<uint32_t>(nblk ? nblk : 1u);
  if (!gcounts) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t last_gotos = 0u;
  for (int pass = 0; pass < 10; ++pass) {
    bytes_zero(gcounts, nblk * sizeof(uint32_t));
    tp.count_gotos(tree, gcounts, nblk);
    bool c_drop = false, c_tidy = false, c_mov = false, c_inl = false;
    tree = drop_labels_tree(tp, gcounts, nblk, tree, &c_drop);
    tree = tidy_tree(tp, nblk, tree, &c_tidy);
    uint32_t tot = 0u;
    for (uint32_t i = 0u; i < nblk; ++i) tot += gcounts[i];
    if (tot > 0u && (c_drop || c_tidy)) {
      bytes_zero(gcounts, nblk * sizeof(uint32_t));
      tp.count_gotos(tree, gcounts, nblk);
      tot = 0u;
      for (uint32_t i = 0u; i < nblk; ++i) tot += gcounts[i];
    }
    if (tot > 0u) tree = move_single_ref_blocks_tree(tp, gcounts, nblk, tree, &c_mov);
    if (!c_mov && tot > 0u) tree = inline_short_single_ref_tree(tp, gcounts, nblk, tree, &c_inl);
    last_gotos = tot;
    if (!c_drop && !c_tidy && !c_mov && !c_inl) break;
  }
  if (last_gotos > 0u) {
    bool c_ret = false;
    tree = inline_return_gotos_tree(tp, nblk, tree, &c_ret);
    if (c_ret) {
      for (int pass = 0; pass < 4; ++pass) {
        bytes_zero(gcounts, nblk * sizeof(uint32_t));
        tp.count_gotos(tree, gcounts, nblk);
        bool c1 = false, c2 = false, c3 = false;
        tree = drop_labels_tree(tp, gcounts, nblk, tree, &c1);
        tree = tidy_tree(tp, nblk, tree, &c2);
        uint32_t tot2 = 0u;
        for (uint32_t i = 0u; i < nblk; ++i) tot2 += gcounts[i];
        if (tot2 > 0u && (c1 || c2)) {
          bytes_zero(gcounts, nblk * sizeof(uint32_t));
          tp.count_gotos(tree, gcounts, nblk);
          tot2 = 0u;
          for (uint32_t i = 0u; i < nblk; ++i) tot2 += gcounts[i];
        }
        if (tot2 > 0u) tree = move_single_ref_blocks_tree(tp, gcounts, nblk, tree, &c3);
        if (!c1 && !c2 && !c3) break;
      }
      bytes_zero(gcounts, nblk * sizeof(uint32_t));
      tp.count_gotos(tree, gcounts, nblk);
      bool c_fin = false;
      tree = drop_labels_tree(tp, gcounts, nblk, tree, &c_fin);
    }
  }

  // 9. Label numbering & emit
  uint32_t* label_num = ctx.arena.alloc_zero<uint32_t>(nblk ? nblk : 1u);
  if (!label_num) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t next_lbl = 1u;
  assign_label_numbers(tp, tree, label_num, nblk, &next_lbl);

  ctx.collect_float_names(all_recs.data, all_recs.len);

  // Build final records: lead (all_recs before live[while_at], skipping removed & removed_setup) + emitted tree
  int32_t while_orig = live[while_at].orig_idx;
  uint8_t* removed_orig = ctx.arena.alloc_zero<uint8_t>(all_recs.len);
  if (!removed_orig) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t i = 0u; i < static_cast<uint32_t>(while_at); ++i) {
    if (removed_setup[i] && live[i].orig_idx >= 0) removed_orig[live[i].orig_idx] = 1u;
  }

  AVec<WorkRec> final_recs;
  for (uint32_t i = 0u; i < all_recs.len; ++i) {
    if (static_cast<int32_t>(i) == while_orig) break;
    if (all_recs[i].removed || removed_orig[i]) continue;
    WorkRec pr = all_recs[i];
    pr.passthrough = 1u;
    final_recs.push(ctx.arena, pr);
  }
  emit_tree_recs(ctx, tp, label_num, body_ind, tree, body_ind, final_recs);
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  return write_out_recs(args, final_recs.data, final_recs.len);
}

} // extern "C"

} // namespace hex_struct
