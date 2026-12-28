#include "decompiler/ir/ir_global_display.hpp"
#include "decompiler/ir/elf_display_strings.hpp"

namespace hex::decompiler::ir {

namespace {

constexpr uint32_t kMaxNodes = 1u << 20u;  // AST nodes visited; the rest keeps page + offset
constexpr uint32_t kMaxDepth = 400u;

bool is_u64(const CType& t) { return t.ptr_depth == 0u && t.kind == CTYPE_UINT && t.width_bits == 64u; }
bool is_byte_ptr(const CType& t) {
  return t.ptr_depth == 1u && !t.array_len && (t.kind == CTYPE_UINT || t.kind == CTYPE_INT) && t.width_bits == 8u;
}
bool is_address(const CType& t) { return is_u64(t) || (t.ptr_depth != 0u && !t.array_len && t.kind != CTYPE_FUNC_PTR); }

class GlobalFolder {
 public:
  GlobalFolder(hex::Arena& arena, CFuncAst& f, const IrInst* insts, uint32_t inst_count, const IrNameTable* names,
               ElfDisplayStrings* strings = nullptr)
      : strings_(strings), b_(&arena), f_(f), insts_(insts), inst_count_(inst_count), names_(names) {}

  void run() {
    for (uint32_t i = 0u; f_.locals && i < f_.local_count; ++i) expr(f_.locals[i].init, 0u);
    stmt(f_.body, 0u);
  }

 private:
  static bool parse(hex::StringView n, const char* prefix, uint32_t len, uint64_t* out) {
    if (n.size() <= len || n.size() > len + 16u) return false;
    for (uint32_t i = 0u; i < len; ++i)
      if (n[i] != prefix[i]) return false;
    uint64_t v = 0u;
    for (size_t i = len; i < n.size(); ++i) {
      const char c = n[i];
      const int d = c >= '0' && c <= '9' ? c - '0' : c >= 'A' && c <= 'F' ? c - 'A' + 10
                  : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
      if (d < 0) return false;
      v = (v << 4u) | static_cast<uint64_t>(d);
    }
    *out = v;
    return true;
  }

  // The address that a global's name stands for. REG-GLOBAL-DISPLAY-NAMED-PAGE:
  // a symbol that starts at the page (`table`) must not name the other data of
  // that page: `(uint64_t)table + 2280` is unk_<page + 2280>.
  bool address(const CExpr* e, uint64_t* out) const {
    if (!e || e->kind != CEXPR_VAR) return false;
    bool found = false;
    for (uint32_t i = 0u; names_ && i < names_->call_count; ++i) {
      const IrCallSymbolEntry& c = names_->calls[i];
      if (hex::StringView(c.name, c.name_len) != e->text) continue;
      if (!is_global(c) || (found && c.target_addr != *out)) return false;
      *out = c.target_addr;
      found = true;
    }
    if (!found && !parse(e->text, "unk_", 4u, out) && !parse(e->text, "g_", 2u, out)) return false;
    return !shadowed(e->text);
  }

  bool shadowed(hex::StringView name) const {
    for (uint32_t i = 0u; i < f_.param_count; ++i)
      if (f_.params[i].name == name) return true;
    for (uint32_t i = 0u; i < f_.local_count; ++i)
      if (f_.locals[i].name == name) return true;
    return false;
  }

  bool is_global(const IrCallSymbolEntry& c) const {
    return c.inst_idx < inst_count_ && insts_[c.inst_idx].op == OP_ADDR_GLOBAL;
  }

  CExpr* global(uint64_t addr, const CExpr* at) {
    for (uint32_t i = 0u; names_ && i < names_->call_count; ++i) {
      const IrCallSymbolEntry& c = names_->calls[i];
      if (c.target_addr == addr && c.name_len != 0u && is_global(c))
        return shadowed(hex::StringView(c.name, c.name_len)) ? nullptr : b_.make_var(hex::StringView(c.name, c.name_len), CType::ptr_to(CType::void_t()), at->source_addr,
                           at->source_block);
    }
    char buf[24] = "unk_";
    uint32_t n = 4u, shift = 60u;
    while (shift != 0u && ((addr >> shift) & 15u) == 0u) shift -= 4u;
    for (;; shift -= 4u) {
      buf[n++] = "0123456789ABCDEF"[(addr >> shift) & 15u];
      if (shift == 0u) break;
    }
    // REG-GLOBAL-DISPLAY-SHADOWED: with a parameter `unk_1008`, the global at
    // 0x1008 has no usable name: keep `(uint64_t)unk_1000 + 8`.
    if (shadowed(hex::StringView(buf, n))) return nullptr;
    return b_.make_var(hex::StringView(buf, n), CType::ptr_to(CType::void_t()), at->source_addr, at->source_block);
  }

  // REG-ELF-DISPLAY-STRINGS (test_ir_global_display_native). Replace
  // only a complete pointer operand. A cast that narrowed the address,
  // a computed offset, an integer comparison or a dereference stays intact.
  hex::StringView literal_at(const CExpr* e) {
    // ADR can materialize the address directly without a cast.
    if (!e || e->type.ptr_depth != 1u) return {};
    // Folding the two ACCESS message assignments adds a second pointer
    // conversion. Follow only full-width address conversions to the global.
    for (unsigned i = 0; i < 4u && e && e->kind == CEXPR_CAST && is_address(e->type); ++i)
      e = e->lhs;
    uint64_t addr = 0;
    if (!e || !e->text.starts_with("unk_") || !address(e, &addr)) return {};
    return strings_->at(addr);
  }

  // A const char* alone does not rule out observing the pointer value.
  // Only fixed, string-consuming slots of verified library calls may lose
  // the address. In particular, a variadic printf %p must keep its value.
  static bool consumes_string(const CExpr* call, uint32_t i) {
    const auto name = call->text;
    if (!call->call_sig || !call->call_sig->param_types || i >= call->call_sig->param_count) return false;
    const auto& t = call->call_sig->param_types[i];
    if (t.ptr_depth != 1u || !t.is_const || t.custom_name != "char") return false;
    return (i == 0u && (name == "puts" || name == "printf" || name == "strlen")) ||
           (i < 2u && (name == "strcmp" || name == "strncmp")) ||
           (i == 1u && (name == "strcpy" || name == "strncpy"));
  }

  // Location hints go inside block comments. Reject comment delimiters
  // and escape C spelling, including newlines in format strings.
  hex::StringView hint(hex::StringView text) {
    if (text.empty() || text.size() > 255u || text.find("*/") != hex::StringView::npos ||
        text.find("/*") != hex::StringView::npos) return {};
    char msg[512];
    size_t n = 0;
    msg[n++] = '"';
    for (size_t i = 0; i < text.size(); ++i) {
      const char c = text[i];
      if (c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t') msg[n++] = '\\';
      msg[n++] = c == '\n' ? 'n' : c == '\r' ? 'r' : c == '\t' ? 't' : c;
    }
    msg[n++] = '"';
    return b_.clone_str({msg, n});
  }

  void pointer_literal(CExpr*& e, bool consume) {
    if (!e || (e->type.kind != CTYPE_VOID && !is_byte_ptr(e->type))) return;
    const auto text = literal_at(e);
    if (text.empty()) return;
    if (consume) {
      auto* lit = b_.make_const_str(text, e->source_addr, e->source_block);
      if (lit && !lit->text.empty()) e = lit;
    } else {
      const auto note = hint(text);
      if (note.empty()) return;
      // Keep the address, including its original conversions. Clone the
      // outer cast so a shared address can still have unrelated uses.
      auto* cast = b_.make_cast(e->type, e, e->source_addr, e->source_block);
      if (!cast) return;
      if (e->kind == CEXPR_CAST) *cast = *e;
      cast->text = note;
      e = cast;
    }
  }

  void display_strings(CExpr* e) {
    if (e->kind == CEXPR_CALL && !e->text.empty() && e->args) {
      // A missing prototype cannot turn a byte-counted copy into a
      // C-string operation. Keep its operands even when the bytes print.
      if (e->text.starts_with("__hex_") || e->text == "memcpy" || e->text == "memmove" || e->text == "memcmp") return;
      for (uint32_t i = 0; i < e->arg_count; ++i) {
        const bool consume = consumes_string(e, i);
        CExpr*& arg = e->args[i];
        if (arg && arg->kind == CEXPR_TERNARY && arg->lhs) {
          // A conditional select can feed puts directly. Preserve the
          // condition and keep a shared select unchanged at its other uses.
          CExpr* yes = arg->rhs;
          CExpr* no = arg->third;
          pointer_literal(yes, consume);
          pointer_literal(no, consume);
          if (yes != arg->rhs && no != arg->third) {
            auto* select = b_.make_ternary(arg->lhs, yes, no, arg->type, arg->source_addr, arg->source_block);
            if (select) arg = select;
          }
        } else {
          pointer_literal(arg, consume);
        }
      }
    }
    // A load of the first eight bytes of "attack at dawn" still reads
    // exactly eight bytes. Show the source at that address as a hint only.
    if (e->kind == CEXPR_DEREF && e->text.empty() && is_u64(e->type)) {
      const auto text = literal_at(e->lhs);
      if (text.size() >= 8u) e->text = hint(text);
    }
  }

  void expr(CExpr* e, uint32_t depth) {
    if (!e || depth > kMaxDepth || ++nodes_ > kMaxNodes) return;
    expr(e->lhs, depth + 1u);
    expr(e->rhs, depth + 1u);
    expr(e->third, depth + 1u);
    for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) expr(e->args[i], depth + 1u);

    if (strings_) return display_strings(e);

    if (e->kind == CEXPR_BINARY && e->op == CBIN_ADD && e->lhs && e->rhs) {
      const bool swap = e->lhs->kind == CEXPR_CONST_INT;
      const CExpr* base = swap ? e->rhs : e->lhs;
      const CExpr* k = swap ? e->lhs : e->rhs;
      uint64_t page = 0u;
      // REG-GLOBAL-DISPLAY-SCALE: the C text must add bytes, so the base is
      // `(uint64_t)page` or `(uint8_t*)page`. A `uint32_t*` base scales the
      // constant and a negative one is a bias (Swift string objects use
      // `address - 32`), not a location: both keep the expression.
      if (base->kind != CEXPR_CAST || k->kind != CEXPR_CONST_INT || k->type.ptr_depth != 0u ||
          k->int_val > 0x7fffffffULL || (!is_u64(base->type) && !is_byte_ptr(base->type)) ||
          !address(base->lhs, &page) || page > UINT64_MAX - k->int_val) return;
      CExpr* var = global(page + k->int_val, base);
      if (!var) return;
      e->kind = CEXPR_CAST;
      e->op = 0u;
      e->flags = base->flags;
      e->type = base->type;
      e->lhs = var;
      e->rhs = nullptr;
      return;
    }
    // (T)(U)unk_X is (T)unk_X when T and U are 64-bit addresses: the inner
    // conversion keeps every bit.
    if (e->kind == CEXPR_CAST && is_address(e->type) && e->lhs && e->lhs->kind == CEXPR_CAST &&
        is_address(e->lhs->type)) {
      uint64_t ignored = 0u;
      if (address(e->lhs->lhs, &ignored)) e->lhs = e->lhs->lhs;
    }
  }

  void stmt(CStmt* s, uint32_t depth) {
    if (!s || depth > kMaxDepth || ++nodes_ > kMaxNodes) return;
    expr(s->cond, 0u);
    expr(s->expr, 0u);
    expr(s->rhs, 0u);
    if (strings_ && s->kind == CSTMT_ASSIGN && s->assign_op == CASSIGN_EQ &&
        s->expr && s->expr->kind == CEXPR_VAR && s->expr->type.ptr_depth == 1u)
      pointer_literal(s->rhs, false);
    for (uint32_t i = 0u; s->kind == CSTMT_BLOCK && s->stmts && i < s->stmt_count; ++i) stmt(s->stmts[i], depth + 1u);
    stmt(s->body, depth + 1u);
    stmt(s->else_body, depth + 1u);
    for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) stmt(s->cases[i].body, depth + 1u);
  }

  ElfDisplayStrings* strings_;
  CAstBuilder b_;
  CFuncAst& f_;
  const IrInst* insts_;
  uint32_t inst_count_;
  const IrNameTable* names_;
  uint32_t nodes_ = 0u;
};

}  // namespace

void fold_global_addresses(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                           const IrNameTable* names) {
  if (func) GlobalFolder(arena, *func, insts, inst_count, names).run();
}

void display_elf_strings(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                         const IrNameTable* names, hex::Span<const uint8_t> display_elf) {
  ElfDisplayStrings strings(display_elf);
  if (func && strings.valid()) GlobalFolder(arena, *func, insts, inst_count, names, &strings).run();
}

}  // namespace hex::decompiler::ir
