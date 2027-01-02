#include "decompiler/ir/ir_frame_display.hpp"

namespace hex::decompiler::ir {

namespace {

constexpr uint32_t kMaxSlots = 4096u;     // distinct (offset, size, type) accesses
constexpr uint32_t kMaxNodes = 1u << 20u;  // AST nodes visited per walk
constexpr uint32_t kMaxDepth = 400u;
constexpr uint32_t kMaxSaves = 24u;
constexpr uint32_t kLineWidth = 100u;
const hex::StringView kFrame("stack_frame", 11u);
const hex::StringView kSaveHelper("__hex_save_entry_registers", 26u);

uint32_t type_bytes(const CType& t) {
  if (t.ptr_depth != 0u) return 8u;
  switch (t.kind) {
    case CTYPE_BOOL: return 1u;
    case CTYPE_INT:
    case CTYPE_UINT:
    case CTYPE_FLOAT:
    case CTYPE_CUSTOM: return t.width_bits % 8u ? 0u : t.width_bits / 8u;
    case CTYPE_PTR:
    case CTYPE_FUNC_PTR: return 8u;
    default: return 0u;
  }
}

struct Text {
  char* buf;
  uint32_t cap;
  uint32_t n = 0u;
  bool ok = true;
  void ch(char c) {
    if (n < cap) buf[n++] = c;
    else ok = false;
  }
  void str(hex::StringView s) {
    for (size_t i = 0u; i < s.size(); ++i) ch(s[i]);
  }
  void num(uint64_t v, uint32_t radix) {
    char d[24];
    uint32_t k = 0u;
    do { d[k++] = "0123456789abcdef"[v % radix]; v /= radix; } while (v != 0u);
    while (k > 0u) ch(d[--k]);
  }
  hex::StringView view() const { return hex::StringView(buf, n); }
};

// Spelling of a type that a member can be declared with. False: use bytes.
bool type_text(const CType& t, Text& out) {
  if (t.is_const || t.array_len) return false;
  switch (t.kind) {
    case CTYPE_VOID:
      if (t.ptr_depth == 0u) return false;
      out.str("void");
      break;
    case CTYPE_INT:
    case CTYPE_UINT:
      if (t.width_bits == 128u && t.kind == CTYPE_UINT) {
        out.str("unsigned __int128");
      } else {
        if (t.width_bits != 8u && t.width_bits != 16u && t.width_bits != 32u && t.width_bits != 64u) return false;
        out.str(t.kind == CTYPE_INT ? "int" : "uint");
        out.num(t.width_bits, 10u);
        out.str("_t");
      }
      break;
    case CTYPE_FLOAT:
      if (t.width_bits != 32u && t.width_bits != 64u) return false;
      out.str(t.width_bits == 32u ? "float" : "double");
      break;
    case CTYPE_CUSTOM:
      if (t.custom_name.empty()) return false;
      out.str(t.custom_name);
      break;
    default:
      return false;
  }
  for (uint32_t i = 0u; i < t.ptr_depth; ++i) out.ch('*');
  return out.ok;
}

struct Slot {
  int64_t off;
  uint32_t bytes;  // 0: the address is used as a value
  CType type;
  uint32_t count;
};

struct Field {
  int64_t off;
  uint32_t elem;   // element size
  uint32_t count;  // > 1 or `array`: declared as an array
  CType type;
  bool array;
  hex::StringView name;
  CExpr* expr;  // shared by all uses
  int64_t end() const { return off + static_cast<int64_t>(elem) * count; }
};

struct Save {
  CStmt* stmt;
  uint32_t index;  // position in the body
  int64_t off;
  const CDecl* reg;
};

struct Addr {
  bool ok = false;
  int64_t off = 0;
  CType type{};
};

class FrameNamer {
 public:
  FrameNamer(hex::Arena& arena, hex::Arena& scratch, CFuncAst& f, uint64_t size)
      : b_(&arena), scratch_(scratch), f_(f), size_(static_cast<int64_t>(size)) {}

  void run() {
    slots_ = scratch_.alloc<Slot>(kMaxSlots);
    if (!slots_ || !f_.body || f_.body->kind != CSTMT_BLOCK) return;
    // The names must be new, and every use of the frame must have a place.
    walk(Mode::Collect);
    if (failed_) return;
    find_saves();
    if (size_ != 0 && slot_count_ != 0u) {
      if (!layout()) return;
      if (!declare()) return;
      emit_saves(true);
      walk(Mode::Rewrite);
    } else if (size_ == 0 && !prefix_taken_) {
      emit_saves(false);
    }
    drop_unused_entry_values();
  }

 private:
  enum class Mode { Collect, Rewrite, Count };

  // --- Frame address arithmetic --------------------------------------------
  Addr address(const CExpr* e, uint32_t depth = 0u) const {
    Addr a{};
    if (!e || depth > 16u || size_ == 0) return a;
    if (e->kind == CEXPR_VAR) {
      a.ok = e->text == kFrame;
      a.type = CType::ptr_to(CType::u(8u));
      return a;
    }
    if (e->kind == CEXPR_CAST) {
      a = address(e->lhs, depth + 1u);
      // A cast to fewer than 64 bits is not the address any more.
      a.ok = a.ok && type_bytes(e->type) == 8u && (e->type.ptr_depth != 0u || e->type.kind != CTYPE_FLOAT);
      a.type = e->type;
      return a;
    }
    if (e->kind == CEXPR_ADDR_OF && e->lhs && e->lhs->kind == CEXPR_DEREF) return address(e->lhs->lhs, depth + 1u);
    if (e->kind != CEXPR_BINARY || (e->op != CBIN_ADD && e->op != CBIN_SUB) || !e->lhs || !e->rhs) return a;
    const CExpr* base = e->lhs;
    const CExpr* k = e->rhs;
    if (e->op == CBIN_ADD && base->kind == CEXPR_CONST_INT) { base = e->rhs; k = e->lhs; }
    if (k->kind != CEXPR_CONST_INT) return a;
    a = address(base, depth + 1u);
    if (!a.ok) return a;
    int64_t v = static_cast<int64_t>(k->int_val);
    if (k->type.ptr_depth == 0u && k->type.width_bits == 32u)
      v = (k->flags & kCExprFlagSigned) ? static_cast<int32_t>(k->int_val) : static_cast<uint32_t>(k->int_val);
    uint32_t scale = 1u;
    if (a.type.ptr_depth != 0u) {
      CType elem = a.type;
      --elem.ptr_depth;
      scale = elem.kind == CTYPE_VOID && elem.ptr_depth == 0u ? 1u : type_bytes(elem);
    }
    // Bounded so that neither the product nor the sum can overflow.
    constexpr int64_t kLimit = 1LL << 40u;
    if (scale == 0u || a.type.kind == CTYPE_FUNC_PTR || v > kLimit || v < -kLimit || a.off > kLimit || a.off < -kLimit) {
      a.ok = false;
      return a;
    }
    v *= static_cast<int64_t>(scale);
    a.off += e->op == CBIN_ADD ? v : -v;
    return a;
  }

  static CType pointee(CType t) {
    if (t.ptr_depth == 0u || t.kind == CTYPE_FUNC_PTR) return CType::unknown();
    --t.ptr_depth;
    return t;
  }

  // --- Walk ----------------------------------------------------------------
  void note(int64_t off, uint32_t bytes, const CType& t) {
    if (off < 0 || off + static_cast<int64_t>(bytes) > size_) { failed_ = true; return; }
    for (uint32_t i = 0u; i < slot_count_; ++i) {
      if (slots_[i].off == off && slots_[i].bytes == bytes && (bytes == 0u || slots_[i].type.equals(t))) {
        ++slots_[i].count;
        return;
      }
    }
    if (slot_count_ == kMaxSlots) { failed_ = true; return; }
    slots_[slot_count_++] = Slot{off, bytes, t, 1u};
  }

  // `implicit`: a T* converts to void* here without a cast. `lvalue`: the
  // object itself is meant and not its value.
  void expr(CExpr** at, Mode m, uint32_t depth, bool implicit, bool lvalue = false) {
    CExpr* e = *at;
    if (!e || failed_) return;
    if (m != Mode::Rewrite && (depth > kMaxDepth || ++nodes_ > kMaxNodes)) { failed_ = true; return; }
    if (m == Mode::Count) {
      if (e->kind == CEXPR_VAR && e->text == counted_) ++uses_;
    } else {
      if (m == Mode::Collect && (e->kind == CEXPR_VAR || e->kind == CEXPR_CALL)) name(e->text);
      if (e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX) {
        Addr a = address(e->lhs);
        const CType type = pointee(a.type);  // What the C text reads, whatever the node says.
        const uint32_t bytes = type_bytes(type);
        if (a.ok && e->kind == CEXPR_INDEX) {
          a.ok = e->rhs && e->rhs->kind == CEXPR_CONST_INT && e->rhs->int_val <= static_cast<uint64_t>(size_);
          if (a.ok) a.off += static_cast<int64_t>(e->rhs->int_val) * bytes;
        }
        if (a.ok && bytes != 0u) {
          if (m == Mode::Collect) note(a.off, bytes, type);
          else *at = access(e, type, a.off, bytes, lvalue);
          return;
        }
      }
      const Addr a = address(e);
      if (a.ok) {
        if (m == Mode::Collect) note(a.off, 0u, CType::unknown());
        else *at = pointer(a.off, e->type.is_known() ? e->type : a.type, e, implicit);
        return;
      }
    }
    // The operands of a rewritten parent stay shared with other trees, so
    // only child links change and never the contents of a frame address.
    const bool arg = e->kind == CEXPR_CALL;
    const bool lhs_object = e->kind == CEXPR_ASSIGN || e->kind == CEXPR_ADDR_OF || e->kind == CEXPR_FIELD ||
                            (e->kind == CEXPR_UNARY && e->op >= CUN_PRE_INC);
    expr(&e->lhs, m, depth + 1u, false, lhs_object);
    expr(&e->rhs, m, depth + 1u, e->kind == CEXPR_ASSIGN);
    expr(&e->third, m, depth + 1u, false);
    for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) expr(&e->args[i], m, depth + 1u, arg);
  }

  void stmt(CStmt* s, Mode m, uint32_t depth) {
    if (!s || failed_) return;
    if (m != Mode::Rewrite && (depth > kMaxDepth || ++nodes_ > kMaxNodes)) { failed_ = true; return; }
    expr(&s->cond, m, 0u, false);
    const bool assign = s->kind == CSTMT_ASSIGN;
    if (m == Mode::Rewrite && assign && s->assign_op == CASSIGN_EQ && s->expr && s->expr->kind == CEXPR_DEREF && s->rhs) {
      // Store through the member's own type: the conversion keeps all bits.
      const Addr a = address(s->expr->lhs);
      const CType type = pointee(a.type);
      Field* d = a.ok ? field_at(a.off) : nullptr;
      if (d && !d->array && d->off == a.off && !d->type.equals(type) && same_bits(d->type, type)) {
        expr(&s->rhs, m, 0u, false);
        s->rhs = cast(d->type, s->rhs);
        s->expr = member(*d);
        return;
      }
    }
    expr(&s->expr, m, 0u, s->kind == CSTMT_RETURN, assign);
    expr(&s->rhs, m, 0u, true);
    for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) stmt(s->stmts[i], m, depth + 1u);
    stmt(s->body, m, depth + 1u);
    stmt(s->else_body, m, depth + 1u);
    for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) stmt(s->cases[i].body, m, depth + 1u);
  }

  void walk(Mode m) {
    if (m == Mode::Collect) {
      name(f_.name);
      for (uint32_t i = 0u; i < f_.param_count; ++i) name(f_.params[i].name);
      for (uint32_t i = 0u; i < f_.local_count; ++i) name(f_.locals[i].name);
    }
    for (uint32_t i = 0u; i < f_.local_count; ++i) expr(&f_.locals[i].init, m, 0u, true);
    stmt(f_.body, m, 0u);
  }

  void name(hex::StringView n) {
    auto starts = [&](const char* p) {
      size_t i = 0u;
      for (; p[i] != '\0'; ++i)
        if (i >= n.size() || n[i] != p[i]) return false;
      return true;
    };
    // The new names must not capture an existing one.
    if (n == kFrameObject || n == kSaveHelper) failed_ = true;
    if (starts("local_") || starts("saved_")) prefix_taken_ = true;
  }

  uint32_t count_uses(hex::StringView n) {
    counted_ = n;
    uses_ = 0u;
    nodes_ = 0u;
    walk(Mode::Count);
    return uses_;
  }

  // --- Entry-register saves --------------------------------------------------
  // in_x19..in_x30 / in_v8..in_v15, declared as a snapshot of the entry value.
  const CDecl* entry_value(const CExpr* e) const {
    while (e && (e->kind == CEXPR_CAST || e->kind == CEXPR_BIT_CAST) && type_bytes(e->type) == 8u) e = e->lhs;
    if (!e || e->kind != CEXPR_VAR) return nullptr;
    for (uint32_t i = 0u; i < f_.local_count; ++i)
      if (f_.locals[i].name == e->text) return is_entry_decl(f_.locals[i]) ? &f_.locals[i] : nullptr;
    // A register that the body also reads as data stays a parameter; before
    // the first assignment to it, it still holds the entry value.
    for (uint32_t i = 0u; i < f_.param_count; ++i)
      if (f_.params[i].name == e->text) return is_callee_saved_name(e->text) ? &f_.params[i] : nullptr;
    return nullptr;
  }

  static bool is_callee_saved_name(hex::StringView n) {  // in_x19..in_x30, in_v8..in_v15
    if (n.size() < 5u || n.size() > 6u || n[0] != 'i' || n[1] != 'n' || n[2] != '_') return false;
    uint32_t v = 0u;
    for (size_t i = 4u; i < n.size(); ++i) {
      if (n[i] < '0' || n[i] > '9') return false;
      v = v * 10u + static_cast<uint32_t>(n[i] - '0');
    }
    return n[3] == 'x' ? v >= 19u && v <= 30u : n[3] == 'v' && v >= 8u && v <= 15u;
  }

  static bool is_entry_decl(const CDecl& d) {
    const CExpr* init = d.init;
    while (init && init->kind == CEXPR_CAST) init = init->lhs;
    return init && init->kind == CEXPR_CALL && !init->lhs &&
           (init->text == hex::StringView("__hex_entry_register") || init->text == hex::StringView("__hex_entry_fp_register"));
  }

  // Slot of a promoted `sv_<N>` local at entry SP - N, or 1.
  int64_t promoted_slot(const CExpr* e) const {
    if (!e || e->kind != CEXPR_VAR || e->text.size() < 4u || e->text.size() > 10u) return 1;
    if (e->text[0] != 's' || e->text[1] != 'v' || e->text[2] != '_') return 1;
    int64_t v = 0;
    for (size_t i = 3u; i < e->text.size(); ++i) {
      if (e->text[i] < '0' || e->text[i] > '9') return 1;
      v = v * 10 + (e->text[i] - '0');
    }
    return -v;
  }

  // Free of calls, writes and frame accesses. Taking a frame address is fine,
  // but no later memory read may then come before the last save.
  bool neutral(const CExpr* e, uint32_t depth = 0u) {
    if (!e) return true;
    if (address(e).ok) { frame_address_taken_ = true; return true; }
    if (depth > 32u || e->kind == CEXPR_CALL || e->kind == CEXPR_ASSIGN || e->kind == CEXPR_RESUME_ERROR ||
        (e->kind == CEXPR_UNARY && e->op >= CUN_PRE_INC) ||
        ((e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX || (e->kind == CEXPR_FIELD && (e->flags & kCExprFlagArrow))) &&
         (frame_address_taken_ || address(e->lhs).ok)) ||
        (e->kind == CEXPR_VAR && (e->text == kFrame || promoted_slot(e) <= 0))) return false;
    return neutral(e->lhs, depth + 1u) && neutral(e->rhs, depth + 1u) && neutral(e->third, depth + 1u);
  }

  void find_saves() {
    const CStmt* body = f_.body;
    for (uint32_t i = 0u; i < body->stmt_count && save_count_ < kMaxSaves; ++i) {
      CStmt* s = body->stmts[i];
      // Only the straight-line start of the body: nothing there can observe
      // the slots, so the saves may be stated together at the first one.
      if (!s || s->kind != CSTMT_ASSIGN || s->assign_op != CASSIGN_EQ || !s->expr || !s->rhs) break;
      const CDecl* reg = entry_value(s->rhs);
      if (reg) {
        int64_t off = 1;
        if (size_ != 0 && s->expr->kind == CEXPR_DEREF) {
          const Addr a = address(s->expr->lhs);
          if (a.ok && type_bytes(pointee(a.type)) == 8u) off = a.off - size_;
        } else if (size_ == 0 && type_bytes(s->expr->type) == 8u) {
          off = promoted_slot(s->expr);
          // A promoted slot that is read again keeps its own name.
          if (off <= 0 && count_uses(s->expr->text) != 1u) off = 1;
        }
        if (off <= -8 && off % 8 == 0) {
          // B6-002 (test_ir_frame_display_native): two saves of x19 at +8
          // and +16 cannot both be named saved_x19. Keep both ordinary
          // slots. A reused offset also requires the original store order.
          for (uint32_t k = 0u; k < save_count_; ++k)
            if (saves_[k].off == off || saves_[k].reg->name == reg->name) {
              save_count_ = 0u;
              return;
            }
          saves_[save_count_++] = Save{s, i, off, reg};
          continue;
        }
      }
      if (s->expr->kind != CEXPR_VAR || is_callee_saved_name(s->expr->text) || !neutral(s->rhs)) break;
    }
    for (uint32_t i = 1u; i < save_count_; ++i)
      for (uint32_t j = i; j > 0u && saves_[j - 1u].off > saves_[j].off; --j) {
        const Save t = saves_[j];
        saves_[j] = saves_[j - 1u];
        saves_[j - 1u] = t;
      }
  }

  uint32_t save_run(uint32_t i) const {
    uint32_t n = 1u;
    while (i + n < save_count_ && saves_[i + n].off == saves_[i].off + 8 * static_cast<int64_t>(n)) ++n;
    // One or two stores read better as they are (the FP/LR pair alone).
    return save_count_ >= 3u && n >= 2u ? n : 1u;
  }

  hex::StringView save_name(uint32_t i) {
    // The highest run is the usual one; others carry their offset.
    char buf[40];
    Text t{buf, sizeof(buf)};
    t.str("saved_regs");
    if (i + save_run(i) != save_count_) {
      t.ch('_');
      t.num(static_cast<uint64_t>(-saves_[i].off), 16u);
    }
    return b_.clone_str(t.view());
  }

  void emit_saves(bool in_struct) {
    uint32_t kept = 0u;
    for (uint32_t i = 0u; i < save_count_;) {
      const uint32_t n = save_run(i);
      if (n < 2u) { ++i; continue; }
      char buf[160];
      Text regs{buf, sizeof(buf)};
      regs.ch('"');
      uint32_t first = i;
      for (uint32_t k = i; k < i + n; ++k) {
        const hex::StringView nm = saves_[k].reg->name;  // in_x19 / in_v8
        if (k != i) regs.ch(' ');
        regs.ch(nm[3] == 'v' ? 'd' : nm[3]);
        for (size_t c = 4u; c < nm.size(); ++c) regs.ch(nm[c]);
        if (saves_[k].index < saves_[first].index) first = k;
      }
      regs.ch('"');
      const hex::StringView nm = save_name(i);
      CExpr* base = in_struct ? b_.make_field(object(), nm, false, CType::ptr_to(CType::u(64u)))
                              : b_.make_var(nm, CType::ptr_to(CType::u(64u)));
      CStmt* at = saves_[first].stmt;
      CExpr* args[] = {base, b_.make_var(regs.view(), CType::ptr_to(CType::i(8u)))};
      CExpr* call = b_.make_call(kSaveHelper, args, 2u, CType::void_t(), at->source_addr, at->source_block);
      CStmt* s = b_.make_expr_stmt(call, at->source_addr, at->source_block);
      if (!in_struct && !append_local(array_decl(nm, "uint64_t", n))) return;
      // REG-FRAME-DISPLAY-SAVE-LINES: the line map must still lead from the later
      // stores (`stp x29,x30` after `stp x20,x19`) to this statement.
      uint64_t* addrs = b_.alloc_zero<uint64_t>(n);
      if (!s || !base || !args[1] || !call || !addrs) return;
      for (uint32_t k = i; k < i + n; ++k) addrs[k - i] = saves_[k].stmt->source_addr;
      s->folded_addrs = addrs;
      s->folded_count = n;
      for (uint32_t k = i; k < i + n; ++k) f_.body->stmts[saves_[k].index] = nullptr;
      f_.body->stmts[saves_[first].index] = s;
      if (!in_struct)
        for (uint32_t k = i; k < i + n; ++k) remove_local(saves_[k].stmt->expr->text);
      f_.arm64_save_registers_helper = true;
      i += n;
    }
    for (uint32_t i = 0u; i < f_.body->stmt_count; ++i)
      if (f_.body->stmts[i]) f_.body->stmts[kept++] = f_.body->stmts[i];
    f_.body->stmt_count = kept;
  }

  // --- Layout ------------------------------------------------------------------
  bool overlaps(int64_t lo, int64_t hi) const {
    for (uint32_t i = 0u; i < field_count_; ++i)
      if (fields_[i].off < hi && lo < fields_[i].end()) return true;
    return false;
  }

  hex::StringView slot_name(const char* prefix, int64_t off) {
    char buf[40];
    Text t{buf, sizeof(buf)};
    t.str(prefix);
    t.num(static_cast<uint64_t>(size_ - off), 16u);
    return b_.clone_str(t.view());
  }

  // REG-FRAME-CROSSING-WORDS (test_ir_frame_display_native): an escaped
  // address with 8-byte accesses at +0 and +7 needs at least 15 bytes.
  // A scalar member makes the latter access run into the following gap.
  // Group only intersecting ranges. Contained subwords keep their scalar,
  // and adjacent accesses alone give no evidence for a common buffer.
  void name_crossing_ranges(uint32_t* order) {
    for (uint32_t i = 0u; i < slot_count_; ++i) {
      uint32_t j = i;
      while (j && slots_[order[j - 1u]].off > slots_[i].off) {
        order[j] = order[j - 1u];
        --j;
      }
      order[j] = i;
    }
    for (uint32_t i = 0u; i < slot_count_;) {
      const int64_t start = slots_[order[i]].off;
      int64_t end = start, first_end = start;
      bool escaped = false;
      do {
        const Slot& slot = slots_[order[i++]];
        if (slot.off + slot.bytes > end) end = slot.off + slot.bytes;
        if (slot.off == start) {
          first_end = end;
          escaped |= slot.bytes == 0u;
        }
      } while (i < slot_count_ && (slots_[order[i]].off == start || slots_[order[i]].off < end));
      if (escaped && end > first_end && !overlaps(start, end)) {
        fields_[field_count_++] = Field{start, 1u, static_cast<uint32_t>(end - start), CType::u(8u), true,
                                        slot_name("local_", start), nullptr};
      }
    }
  }

  bool layout() {
    // Gaps at most double the slots; each slot bounds two of them.
    const uint32_t cap = 4u * slot_count_ + 4u * kMaxSaves + 4u;
    fields_ = scratch_.alloc<Field>(cap);
    uint32_t* order = scratch_.alloc<uint32_t>(slot_count_ + 1u);
    uint64_t* rank = scratch_.alloc<uint64_t>(slot_count_ + 1u);
    if (!fields_ || !order || !rank) return false;
    for (uint32_t i = 0u; i < save_count_;) {
      const uint32_t n = save_run(i);
      const int64_t off = size_ + saves_[i].off;
      if (n >= 2u) {
        fields_[field_count_++] = Field{off, 8u, n, CType::u(64u), true, save_name(i), nullptr};
      } else {
        const hex::StringView reg = saves_[i].reg->name;
        char buf[24];
        Text t{buf, sizeof(buf)};
        t.str("saved_");
        for (size_t c = 3u; c < reg.size(); ++c) t.ch(reg[c]);
        fields_[field_count_++] = Field{off, 8u, 1u, reg[3] == 'v' ? CType::f(64u) : CType::u(64u), false, b_.clone_str(t.view()), nullptr};
      }
      i += n;
    }
    name_crossing_ranges(order);
    // Name the most used slots. An access that overlaps a named slot in
    // another way stays an explicit `*(T*)` at its address.
    uint32_t n = 0u;
    for (uint32_t i = 0u; i < slot_count_; ++i) {
      if (slots_[i].bytes == 0u) continue;
      uint64_t uses = 0u;
      for (uint32_t k = 0u; k < slot_count_; ++k)
        if (slots_[k].off == slots_[i].off && slots_[k].bytes == slots_[i].bytes) uses += slots_[k].count;
      rank[i] = (uses << 32u) | (static_cast<uint64_t>(slots_[i].bytes) << 24u) |
                (slots_[i].count < 0xFFFFFFu ? slots_[i].count : 0xFFFFFFu);
      uint32_t j = n++;
      for (; j > 0u && (rank[order[j - 1u]] < rank[i] ||
                        (rank[order[j - 1u]] == rank[i] && slots_[order[j - 1u]].off > slots_[i].off)); --j)
        order[j] = order[j - 1u];
      order[j] = i;
    }
    for (uint32_t k = 0u; k < n; ++k) {
      const Slot& s = slots_[order[k]];
      char buf[128];
      Text t{buf, sizeof(buf)};
      // Natural alignment keeps every member at its offset without padding.
      if ((s.bytes & (s.bytes - 1u)) != 0u || s.bytes > 16u || s.off % s.bytes != 0 || !type_text(s.type, t) ||
          overlaps(s.off, s.off + s.bytes)) continue;
      fields_[field_count_++] = Field{s.off, s.bytes, 1u, s.type, false, slot_name("local_", s.off), nullptr};
    }
    sort_fields();
    const uint32_t named = field_count_;
    int64_t at = 0;
    for (uint32_t i = 0u; i <= named; ++i) {
      const int64_t to = i < named ? fields_[i].off : size_;
      while (at < to) {
        // Bytes start a new member wherever an access or an address starts.
        int64_t next = to;
        bool used = false;
        for (uint32_t k = 0u; k < slot_count_; ++k) {
          if (slots_[k].off > at && slots_[k].off < next) next = slots_[k].off;
          if (slots_[k].off == at) used = true;
        }
        if (field_count_ == cap) return false;
        fields_[field_count_++] = Field{at, 1u, static_cast<uint32_t>(next - at), CType::u(8u), true,
                                        slot_name(used ? "local_" : "gap_", at), nullptr};
        at = next;
      }
      if (i < named) at = fields_[i].end();
    }
    sort_fields();
    // REG-FRAME-DISPLAY-LAYOUT: check the C layout itself. Members at offsets
    // 0,4,8 for slots at 0,1,8 would silently name the wrong bytes.
    int64_t c = 0;
    for (uint32_t i = 0u; i < field_count_; ++i) {
      if (fields_[i].off != c || c % fields_[i].elem != 0) return false;
      c = fields_[i].end();
    }
    if (c != size_ || size_ % 16 != 0) return false;
    return true;
  }

  void sort_fields() {
    for (uint32_t i = 1u; i < field_count_; ++i) {
      const Field t = fields_[i];
      uint32_t j = i;
      for (; j > 0u && fields_[j - 1u].off > t.off; --j) fields_[j] = fields_[j - 1u];
      fields_[j] = t;
    }
  }

  Field* field_at(int64_t off) const {
    for (uint32_t i = 0u; i < field_count_; ++i)
      if (fields_[i].off <= off && off < fields_[i].end()) return &fields_[i];
    return nullptr;
  }

  // --- Declarations --------------------------------------------------------------
  CDecl array_decl(hex::StringView nm, const char* elem, uint32_t count) {
    char buf[80];
    Text t{buf, sizeof(buf)};
    t.str(nm);
    t.ch('[');
    t.num(count, 10u);
    t.ch(']');
    const CType ty = CType::custom(b_.clone_str(hex::StringView(elem)));
    return b_.make_decl(t.view(), ty, nullptr, {}, 0ULL, f_.entry_block, false);
  }

  bool append_local(const CDecl& d) {
    CDecl* np = b_.alloc_zero<CDecl>(f_.local_count + 1u);
    if (!np) return false;
    // Ahead of the entry values, where the frame was declared.
    for (uint32_t i = 0u; i < f_.local_count; ++i) np[i] = f_.locals[i];
    np[f_.local_count++] = d;
    f_.locals = np;
    return true;
  }

  void remove_local(hex::StringView nm) {
    uint32_t w = 0u;
    for (uint32_t i = 0u; i < f_.local_count; ++i)
      if (!(f_.locals[i].name == nm)) f_.locals[w++] = f_.locals[i];
    f_.local_count = w;
  }

  bool declare() {
    uint32_t at = f_.local_count;
    for (uint32_t i = 0u; i < f_.local_count; ++i) {
      const hex::StringView n = f_.locals[i].name;
      if (n.size() > 12u && hex::StringView(n.data(), 11u) == kFrame && n[11] == '[') at = i;
    }
    if (at == f_.local_count) return false;
    // One contiguous object: a callee that gets &frame.local_50 may walk to the
    // next slot, and separate variables would not keep that relation.
    const uint32_t cap = 256u + field_count_ * 160u;
    char* buf = scratch_.alloc<char>(cap);
    if (!buf) return false;
    Text t{buf, cap};
    t.str("struct stack_frame {");
    uint32_t line = kLineWidth;
    const CType* open = nullptr;  // `uint64_t a, b` for consecutive members
    for (uint32_t i = 0u; i < field_count_; ++i) {
      const Field& d = fields_[i];
      const bool same = open && !d.array && d.type.ptr_depth == 0u && open->equals(d.type) && line < kLineWidth - 20u;
      if (same) {
        t.str(", ");
      } else {
        if (open || i) t.ch(';');
        t.str("\n        ");
        line = 8u;
        if (!type_text(d.type, t)) return false;
        t.ch(' ');
      }
      t.str(d.name);
      line += static_cast<uint32_t>(d.name.size()) + 2u;
      if (d.array) { t.ch('['); t.num(d.count, 10u); t.ch(']'); }
      open = d.array || d.type.ptr_depth ? nullptr : &d.type;
    }
    t.str(";\n    }");
    if (!t.ok) return false;
    f_.locals[at] = b_.make_decl(kFrameObject, CType::custom(b_.clone_str(t.view())), nullptr, {}, 0ULL, f_.entry_block, false);
    return !b_.oom();
  }

  // --- Rewriting -------------------------------------------------------------------
  CExpr* object() { return b_.make_var(kFrameObject, CType::custom(kFrame)); }

  CExpr* member(Field& d) {
    const CType t = d.array ? CType::ptr_to(d.type) : d.type;
    if (!d.expr) {
      d.expr = b_.make_field(object(), d.name, false, t);
      if (d.expr) d.expr->flags |= kCExprFlagFrameMember;
    }
    return d.expr;
  }

  CExpr* cast(CType t, CExpr* e, uint8_t flags = kCExprFlagKeepCast) {
    CExpr* c = b_.make_cast(t, e);
    if (c) c->flags |= flags;
    return c;
  }

  CExpr* pointer(int64_t off, const CType& want, const CExpr* from, bool implicit) {
    const uint64_t pc = from->source_addr;
    const uint32_t blk = from->source_block;
    const CType bytes = CType::ptr_to(CType::u(8u));
    CExpr* e = nullptr;
    int64_t delta = 0;
    if (Field* d = field_at(off)) {
      delta = off - d->off;
      e = member(*d);
      if (!d->array) e = b_.make_addr_of(e, pc, blk);
      if (delta != 0 && d->array && delta % d->elem == 0) {
        e = b_.make_binary(CBIN_ADD, e, b_.make_const_int(static_cast<uint64_t>(delta) / d->elem), e ? e->type : bytes, pc, blk);
        delta = 0;
      }
    } else {
      e = b_.make_addr_of(object(), pc, blk);  // One past the frame: the entry SP.
      delta = off;
    }
    if (delta != 0) e = b_.make_binary(CBIN_ADD, cast(bytes, e), b_.make_const_int(static_cast<uint64_t>(delta)), bytes, pc, blk);
    if (!e || e->type.equals(want)) return e;
    if (implicit && want.kind == CTYPE_VOID && want.ptr_depth == 1u) return e;
    return cast(want, e, static_cast<uint8_t>((from->kind == CEXPR_CAST ? from->flags : 0u) | kCExprFlagKeepCast));
  }

  // Integers and data pointers of one size: a C conversion between them is the
  // identity on the bits (int32_t/uint32_t, uint64_t/void*).
  static bool same_bits(const CType& a, const CType& b) {
    auto plain = [](const CType& t) {
      return t.ptr_depth ? t.kind != CTYPE_FUNC_PTR : t.kind == CTYPE_INT || t.kind == CTYPE_UINT;
    };
    return plain(a) && plain(b) && type_bytes(a) != 0u && type_bytes(a) == type_bytes(b);
  }

  CExpr* access(const CExpr* from, const CType& type, int64_t off, uint32_t bytes, bool lvalue) {
    Field* d = field_at(off);
    if (d && !d->array && d->off == off && d->elem == bytes && d->type.equals(type))
      return member(*d);
    if (d && !d->array && d->off == off && !lvalue && same_bits(d->type, type))
      return cast(type, member(*d));
    CExpr* p = pointer(off, CType::ptr_to(type), from, false);
    return b_.make_deref(p, type, from->source_addr, from->source_block);
  }

  void drop_unused_entry_values() {
    bool gp = false, fp = false;
    for (uint32_t i = 0u; i < f_.local_count;) {
      if (!is_entry_decl(f_.locals[i])) { ++i; continue; }
      const hex::StringView nm = f_.locals[i].name;
      if (count_uses(nm) == 0u && !failed_) { remove_local(nm); continue; }
      (nm[3] == 'v' ? fp : gp) = true;
      ++i;
    }
    f_.arm64_entry_register_helper = gp;
    f_.arm64_entry_fp_register_helper = fp;
  }

  CAstBuilder b_;
  hex::Arena& scratch_;
  CFuncAst& f_;
  int64_t size_;
  Slot* slots_ = nullptr;
  uint32_t slot_count_ = 0u;
  Field* fields_ = nullptr;
  uint32_t field_count_ = 0u;
  Save saves_[kMaxSaves]{};
  uint32_t save_count_ = 0u;
  uint32_t nodes_ = 0u;
  bool frame_address_taken_ = false;
  bool prefix_taken_ = false;  // local_* / saved_* exists outside the struct
  bool failed_ = false;
  hex::StringView counted_{};
  uint32_t uses_ = 0u;
};

}  // namespace

void name_frame_objects(hex::Arena& arena, hex::Arena& scratch, CFuncAst* func, uint64_t frame_size) {
  // REG-FRAME-DISPLAY-ONE-ARENA: the scope would release the new names.
  if (!func || frame_size > (1ULL << 20u) || &arena == &scratch) return;
  hex::ArenaScope scope(scratch);
  FrameNamer(arena, scratch, *func, frame_size).run();
}

}  // namespace hex::decompiler::ir
