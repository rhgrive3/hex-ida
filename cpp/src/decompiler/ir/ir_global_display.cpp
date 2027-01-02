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

  // REG-ELF-BSS-OBJECT: rebase only a complete, single-object use set.
  // In particular a bare page escape, e.g. he-008-O3's return unk_0,
  // cannot be accounted for by any constant displacement on another path.
  void linked_storage(ElfDisplayStrings& image) {
    if (!image.valid()) return;
    LinkedUses uses{};
    linked_ = &uses;
    run();
    linked_ = nullptr;
    if (uses.failed || !uses.count) return;
    const uint32_t size = image.nobits_object(uses.addr, uses.width);
    if (!size) return;
    // REG-ELF-BSS-SEPARATE-SLOT (test_ir_global_display_native,
    // ir-v2-elf-relocation.test.mjs): he-022 loads a pointer at 0x1ffe8
    // and indexes a local array at 0x20020. Keep the pointer slot intact
    // for relocation validation. Its page must not touch the array, even
    // when a large object extends beyond the first page.
    if (uses.slot && uses.slot / 4096u >= uses.addr / 4096u &&
        uses.slot / 4096u <= (uses.addr + size - 1u) / 4096u) return;
    for (unsigned i = 0; i < uses.count; ++i) {
      auto& item = uses.items[i];
      item.var = global(uses.addr, item.add->lhs);
      uint64_t shown = 0;
      if (!item.var || !parse(item.var->text, "unk_", 4u, &shown) || shown != uses.addr) return;
    }
    for (unsigned i = 0; i < uses.count; ++i) {
      auto& item = uses.items[i];
      if (item.add->kind == CEXPR_BINARY) replace_add(item.add, item.add->lhs, item.var);
    }
  }

 private:
  struct LinkedUses {
    struct Item { CExpr* add; CExpr* var; } items[64];
    uint64_t addr = 0, slot = 0;
    unsigned count = 0, width = 1;
    bool failed = false;
  };
  LinkedUses* linked_ = nullptr;

  // Shared with the production matcher exercised by cast-expr-simplify-proof.py.
  bool add_address(const CExpr* base, const CExpr* k, uint64_t& addr) const {
    uint64_t page = 0u;
    // REG-GLOBAL-DISPLAY-SCALE: the C text must add bytes, so the base is
    // `(uint64_t)page` or `(uint8_t*)page`. A `uint32_t*` base scales the
    // constant and a negative one is a bias (Swift string objects use
    // `address - 32`), not a location: both keep the expression.
    if (base->kind != CEXPR_CAST || k->kind != CEXPR_CONST_INT || k->type.ptr_depth != 0u ||
        k->int_val > 0x7fffffffULL || (!is_u64(base->type) && !is_byte_ptr(base->type)) ||
        !address(base->lhs, &page) || page > UINT64_MAX - k->int_val) return false;
    addr = page + k->int_val;
    return true;
  }

  static void replace_add(CExpr* e, const CExpr* base, CExpr* var) {
    e->kind = CEXPR_CAST;
    e->op = 0u;
    e->flags = base->flags;
    e->type = base->type;
    e->lhs = var;
    e->rhs = nullptr;
  }

  // The live binding points to the actual VA, never a finite snapshot.
  // Preserve a runtime scaled index (including its extension) verbatim.
  // The object proves the base and the access width, not an index bound.
  bool linked_use(CExpr* ptr, unsigned width, uint32_t depth, bool slot = false) {
    if (!ptr || ptr->kind != CEXPR_CAST || ptr->type.ptr_depth != (slot ? 2u : 1u) ||
        linked_->count == 64u) return false;
    CExpr* add = ptr->lhs;
    if (!add || add->kind != CEXPR_BINARY || add->op != CBIN_ADD || !add->rhs) return false;
    CExpr* scale = nullptr;
    if (add->rhs->kind != CEXPR_CONST_INT) {
      scale = add->rhs;
      if (!width || !is_u64(add->type) || scale->kind != CEXPR_BINARY || scale->op != CBIN_SHL ||
          !is_u64(scale->type) || !scale->rhs || scale->rhs->kind != CEXPR_CONST_INT ||
          scale->rhs->int_val > 3u || (1u << scale->rhs->int_val) != width) return false;
      add = add->lhs;
      for (unsigned i = 0; i < 3u && add && add->kind == CEXPR_CAST && is_address(add->type); ++i)
        add = add->lhs;
    }
    if (!add || add->kind != CEXPR_BINARY || add->op != CBIN_ADD || !add->lhs || !add->rhs) return false;
    const auto* base = add->lhs;
    const auto* k = add->rhs;
    uint64_t addr = 0;
    if (!add_address(base, k, addr) || !base->lhs->text.starts_with("unk_") ||
        !is_u64(k->type) || !k->int_val || k->int_val >= 4096u ||
        (addr & 4095u) != k->int_val) return false;
    // Only a fixed, aligned pointer access can belong to a separate
    // slot. Never consume a bare page or a second address on that page.
    if (slot) {
      if (scale || addr % 8u || (linked_->slot && linked_->slot != addr)) return false;
      linked_->slot = addr;
      return true;
    }
    if (linked_->count && addr != linked_->addr) return false;
    linked_->addr = addr;
    if (width > linked_->width) linked_->width = width;
    linked_->items[linked_->count++] = {add, nullptr};
    expr(scale, depth + 1u);
    return true;
  }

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
      if (linked_ && (c.from_user_ctx || c.from_til)) return false;
      *out = c.target_addr;
      found = true;
    }
    if (linked_ && !found) return false;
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
    if (!e) return;
    if (depth > kMaxDepth || ++nodes_ > kMaxNodes) {
      if (linked_) linked_->failed = true;
      return;
    }
    if (linked_) {
      if (linked_->failed) return;
      if (e->kind == CEXPR_VAR && e->text.starts_with("unk_")) linked_->failed = true;
      if (e->kind == CEXPR_DEREF && e->type.ptr_depth == 1u &&
          linked_use(e->lhs, 8u, depth, true)) return;
      if (e->kind == CEXPR_DEREF && !e->type.ptr_depth &&
          (e->type.kind == CTYPE_UINT || e->type.kind == CTYPE_INT || e->type.kind == CTYPE_FLOAT)) {
        const unsigned bits = e->type.width_bits;
        if ((bits == 8u || bits == 16u || bits == 32u || bits == 64u) &&
            linked_use(e->lhs, bits / 8u, depth)) return;
      }
    }
    expr(e->lhs, depth + 1u);
    expr(e->rhs, depth + 1u);
    expr(e->third, depth + 1u);
    for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) expr(e->args[i], depth + 1u);

    if (linked_) return;
    if (strings_) return display_strings(e);

    if (e->kind == CEXPR_BINARY && e->op == CBIN_ADD && e->lhs && e->rhs) {
      const bool swap = e->lhs->kind == CEXPR_CONST_INT;
      const CExpr* base = swap ? e->rhs : e->lhs;
      const CExpr* k = swap ? e->lhs : e->rhs;
      uint64_t addr = 0;
      if (!add_address(base, k, addr)) return;
      CExpr* var = global(addr, base);
      if (!var) return;
      replace_add(e, base, var);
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
    if (!s) return;
    if (depth > kMaxDepth || ++nodes_ > kMaxNodes) {
      if (linked_) linked_->failed = true;
      return;
    }
    expr(s->cond, 0u);
    if (!linked_ || s->kind != CSTMT_RETURN || !linked_use(s->expr, 0u, 0u)) expr(s->expr, 0u);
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

// REG-ELF-BSS-OBJECT: a dynamic loader can write an address absent from
// the section tables. Require the ordinary AArch64 RELA ranges to map
// to exactly the records we checked, and reject packed or partial tables.
bool ElfDisplayStrings::checked_dynamic_relas(uint64_t dynamic) {
  const uint64_t off = get(dynamic + 8u), size = get(dynamic + 32u);
  if (!size || !fits(off, size) || size % 16u || size > 65536u || size > get(dynamic + 40u)) return false;
  const auto mapped = [&](uint64_t addr, uint64_t n, uint64_t& offset) {
    if (!n || n > UINT64_MAX - addr) return false;
    bool found = false;
    for (uint64_t i = 0; i < pc_; ++i) {
      const uint64_t p = ph_ + 56u * i;
      if (get(p, 4) != 1u) continue;
      const uint64_t va = get(p + 16u), mem = get(p + 40u), bytes = get(p + 32u);
      const uint64_t start = get(p + 8u), align = get(p + 48u);
      if (mem > UINT64_MAX - va || bytes > mem || !fits(start, bytes) ||
          (align > 1u && ((align & (align - 1u)) || va % align != start % align))) return false;
      if (!overlaps(va, mem, addr, addr + n)) continue;
      if (found || addr < va || addr + n - va > bytes) return false;
      offset = start + (addr - va);
      found = true;
    }
    return found;
  };
  // PR #10308 (PR10308-BSS-DYNAMIC): an unrelated DT_NULL at p_offset
  // cannot stand in for the loader's PT_DYNAMIC at p_vaddr. Prove both
  // the dynamic table and each referenced relocation range from the LOADs.
  uint64_t dynamic_offset = 0;
  if (!mapped(get(dynamic + 16u), size, dynamic_offset) || dynamic_offset != off) return false;
  uint64_t tags[24]{};
  uint32_t seen_tags = 0u;
  bool ended = false;
  for (uint64_t at = off; at < off + size; at += 16u) {
    const uint64_t tag = get(at);
    if (!tag) { ended = true; break; }
    if (tag == 17u || tag == 18u || tag == 19u || (tag >= 35u && tag <= 37u) ||
        (tag >= 0x6000000fu && tag <= 0x60000012u) || tag == 0x6fffe000u ||
        // PR10308-BSS-PACKED: the AArch64 AUTH_RELR table is not inspected.
        (tag >= 0x70000011u && tag <= 0x70000013u)) return false;
    if (tag == 2u || tag == 7u || tag == 8u || tag == 9u || tag == 20u || tag == 23u) {
      // PR10308-BSS-DYNAMIC: presence is independent of value. A zero
      // first DT_RELA or DT_RELASZ followed by a second definition is
      // just as ambiguous as the reverse ordering.
      const uint32_t bit = 1u << tag;
      if (seen_tags & bit) return false;
      seen_tags |= bit;
      tags[tag] = get(at + 8u);
    }
  }
  const auto covered = [&](uint64_t addr, uint64_t n) {
    if (!addr && !n) return true;
    if (!addr || !n || n > UINT64_MAX - addr) return false;
    uint64_t file_offset = 0;
    if (!mapped(addr, n, file_offset)) return false;
    for (uint64_t i = 1; i < sc_; ++i) {
      const uint64_t s = sh_ + 64u * i;
      if (get(s + 4u, 4) == 4u && get(s + 16u) == addr && get(s + 24u) == file_offset &&
          get(s + 32u) == n) return true;
    }
    return false;
  };
  return ended && (!tags[7] || tags[9] == 24u) && (!tags[23] || tags[20] == 7u) &&
         covered(tags[7], tags[8]) && covered(tags[23], tags[2]);
}

// REG-ELF-BSS-OBJECT (test_ir_global_display_native, wasm-ir-v2-unk-globals):
// he-022-O2 addresses 0x20060 via the 0x20000 PLT page. A page is neither
// an object nor a bound. Require one complete sized local STT_OBJECT in
// the zero-fill tail of one writable mapping, with no alias or relocation.
uint32_t ElfDisplayStrings::nobits_object(uint64_t lo, uint32_t width) {
  if (!valid_ || ranges_ || !lo || !width || lo % width) return 0;
  uint64_t hi = 0, section = 0;
  for (unsigned pass = 0; pass < 2; ++pass) {
    for (uint64_t i = 1; i < sc_; ++i) {
      const uint64_t s = sh_ + 64u * i;
      const uint32_t kind = static_cast<uint32_t>(get(s + 4u, 4));
      const uint64_t off = get(s + 24u), size = get(s + 32u);
      if (kind == 19u || kind == 0x60000001u || kind == 0x60000002u ||
          kind == 0x70000004u) return 0;  // Packed, including SHT_AARCH64_AUTH_RELR.
      const uint64_t stride = record_size(kind);
      if (!stride || !size) continue;
      if (!fits(off, size) || get(s + 56u) != stride || size % stride ||
          size / stride > remaining_) return 0;
      remaining_ -= size / stride;
      if (kind == 4u || kind == 9u) {
        if (pass) {
          uint64_t span[] = {lo, hi - lo};
          if (!filter_table(kind, file_.data() + off, size, span, 1u) || !span[1]) return 0;
        }
        continue;
      }
      for (uint64_t p = off; p < off + size; p += stride) {
        const uint64_t info = get(p + 4u, 1), index = get(p + 6u, 2);
        if (!index) continue;
        const uint64_t addr = get(p + 8u), n = get(p + 16u);
        if ((info & 15u) != 1u) {
          // REG-ELF-LOCAL-BSS: a public STT_NOTYPE alias can also expose
          // storage. Local mapping symbols and section markers are benign.
          if (pass && (info >> 4u) && overlaps(addr, n ? n : 1u, lo, hi)) return 0;
          continue;
        }
        if (pass) {
          if (overlaps(addr, n ? n : 1u, lo, hi) && (addr != lo || n != hi - lo)) return 0;
        } else if (addr == lo) {
          if (hi || kind != 2u || info != 1u || index >= sc_ || n < width ||
              n > 65536u || n > UINT64_MAX - lo) return 0;
          const uint64_t link = get(s + 40u, 4), name = get(p, 4);
          if (!link || link >= sc_ || !name) return 0;
          const uint64_t str = sh_ + 64u * link, start = get(str + 24u), bytes = get(str + 32u);
          if (get(str + 4u, 4) != 3u || !fits(start, bytes) || name >= bytes ||
              !get(start + name, 1) || get(start + bytes - 1u, 1)) return 0;
          hi = lo + n;
          section = sh_ + 64u * index;
        }
      }
    }
    if (!hi) return 0;
  }
  for (uint64_t i = 1; i < sc_; ++i) {
    const uint64_t s = sh_ + 64u * i, flags = get(s + 8u);
    const uint64_t base = get(s + 16u), size = get(s + 32u);
    if (s == section) {
      if (get(s + 4u, 4) != 8u || flags != 3u || size > UINT64_MAX - base ||
          lo < base || hi - base > size) return 0;
    } else if ((flags & 2u) && overlaps(base, size, lo, hi)) return 0;
  }
  bool mapped = false, dynamic = false;
  for (uint64_t i = 0; i < pc_; ++i) {
    const uint64_t p = ph_ + i * 56u, type = get(p, 4);
    const uint64_t va = get(p + 16u), memsz = get(p + 40u);
    if (type == 2u) {
      if (dynamic || !checked_dynamic_relas(p)) return 0;
      dynamic = true;
    }
    if (!overlaps(va, memsz, lo, hi)) continue;
    if (type == 7u || type == 0x6474e552u) return 0; // TLS template or GNU_RELRO
    if (type != 1u) continue;
    const uint64_t off = get(p + 8u), filesz = get(p + 32u), align = get(p + 48u);
    if (mapped || get(p + 4u, 4) != 6u || !fits(off, filesz) || va > lo ||
        memsz > UINT64_MAX - va || lo - va < filesz || hi - va > memsz ||
        (align > 1u && ((align & (align - 1u)) || va % align != off % align))) return 0;
    mapped = true;
  }
  return mapped ? static_cast<uint32_t>(hi - lo) : 0;
}

void resolve_linked_storage(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                            const IrNameTable* names, hex::Span<const uint8_t> image) {
  for (uint32_t i = 0; func && names && i < names->call_count; ++i) {
    const auto& c = names->calls[i];
    if (c.inst_idx >= inst_count || insts[c.inst_idx].op != OP_ADDR_GLOBAL) continue;
    ElfDisplayStrings elf(image);
    GlobalFolder(arena, *func, insts, inst_count, names).linked_storage(elf);
    break;
  }
}

void display_elf_strings(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                         const IrNameTable* names, hex::Span<const uint8_t> display_elf) {
  ElfDisplayStrings strings(display_elf);
  if (func && strings.valid()) GlobalFolder(arena, *func, insts, inst_count, names, &strings).run();
}

}  // namespace hex::decompiler::ir
