// Independent diagnostic-only reference for the pre-structuring CFG.
// This file is compiled INSTEAD OF ir_structurer.cpp in a disposable
// worktree. It is never linked into the product or the canonical quality
// runner. No dominance, folding, loop recovery, layout or tail duplication.
#include "decompiler/ir/ir_structurer.hpp"

namespace hex::decompiler::ir {
namespace {
hex::StringView ref_label(CAstBuilder& b, uint32_t id) {
  char text[24] = {'L','_'};
  char digits[12];
  uint32_t n = 0u, pos = 2u;
  do { digits[n++] = static_cast<char>('0' + id % 10u); id /= 10u; } while (id);
  while (n) text[pos++] = digits[--n];
  return b.clone_str(hex::StringView(text, pos));
}
bool ends_in_return(const CStmt* s, uint32_t depth = 0u) {
  if (!s || depth >= 256u) return false;
  if (s->kind == CSTMT_RETURN) return true;
  return s->kind == CSTMT_BLOCK && s->stmt_count && s->stmts &&
      ends_in_return(s->stmts[s->stmt_count - 1u], depth + 1u);
}
}  // namespace

StructurerResult structure_cfg(CAstBuilder& b, const StructurerCfg& cfg,
                               const StructurerOptions&) {
  StructurerResult fail{};
  if (!b.arena() || b.oom() || !cfg.blocks || !cfg.block_count ||
      cfg.entry_block >= cfg.block_count) return fail;
  auto& arena = *b.arena();
  hex::Vec<uint32_t> queue(&arena);
  hex::Vec<CStmt*> out(&arena);
  uint8_t* seen = hex::arena_alloc_zeroed<uint8_t>(arena, cfg.block_count);
  if (!seen) return fail;
  auto add = [&](int32_t dst) {
    if (dst < 0 || static_cast<uint32_t>(dst) >= cfg.block_count) return false;
    if (seen[dst]) return true;
    seen[dst] = 1u;
    return queue.push_back(static_cast<uint32_t>(dst));
  };
  if (!add(static_cast<int32_t>(cfg.entry_block))) return fail;
  bool needs_exit = false;
  for (size_t i = 0; i < queue.size(); ++i) {
    const uint32_t index = queue[i];
    const auto& blk = cfg.blocks[index];
    const uint64_t pc = blk.term_addr ? blk.term_addr : blk.addr;
    CStmt* label = b.make_label(ref_label(b, index), blk.addr, blk.id);
    if (!label || !out.push_back(label)) return fail;
    if (blk.stmt_count && !blk.stmts) return fail;
    for (uint32_t k = 0; k < blk.stmt_count; ++k) {
      if (blk.stmts[k] && !out.push_back(blk.stmts[k])) return fail;
    }
    const CStmt* last = blk.stmt_count ? blk.stmts[blk.stmt_count - 1u] : nullptr;
    auto transfer = [&](int32_t dst) -> CStmt* {
      if (!add(dst)) return nullptr;
      return b.make_goto(ref_label(b, static_cast<uint32_t>(dst)), pc, blk.id);
    };
    switch (blk.term_op) {
      case TERM_BR: {
        CStmt* jump = transfer(blk.succ_true);
        if (!jump || !out.push_back(jump)) return fail;
        break;
      }
      case TERM_COND_FLAG:
      case TERM_COND_ZERO:
      case TERM_COND_BIT: {
        if (!blk.cond) return fail;
        CStmt* t = transfer(blk.succ_true);
        CStmt* f = transfer(blk.succ_false);
        if (!t || !f) return fail;
        CStmt* branch = b.make_if(blk.cond, t, f, pc, blk.id);
        if (!branch || !out.push_back(branch)) return fail;
        break;
      }
      case TERM_SWITCH: {
        // #10024: emit a single selector evaluation and explicit transfers,
        // including the default and multiple labels sharing a destination.
        // The diagnostic reference must not drop reachable switch arms.
        if (!blk.cond || (blk.switch_target_count && !blk.switch_targets)) return fail;
        hex::Vec<CSwitchCase> cases(&arena);
        for (uint32_t k = 0; k < blk.switch_target_count; ++k) {
          const auto& target = blk.switch_targets[k];
          CSwitchCase c{};
          c.values = b.alloc_zero<int64_t>(1u);
          if (!c.values) return fail;
          c.values[0] = target.value;
          c.value_count = 1u;
          c.body = transfer(target.target_block);
          c.source_addr = pc;
          c.source_block = blk.id;
          if (!c.body || !cases.push_back(c)) return fail;
        }
        CSwitchCase fallback{};
        fallback.is_default = 1u;
        // A default of -1 means the predecessor already checked the range.
        // Never accidentally fall through to the next laid-out CFG label.
        if (blk.switch_default == -1) {
          CExpr* trap = b.make_call("__builtin_trap", nullptr, 0u, CType::void_t(), pc, blk.id);
          if (!trap) return fail;
          fallback.body = b.make_expr_stmt(trap, pc, blk.id);
        } else {
          fallback.body = transfer(blk.switch_default);
        }
        fallback.source_addr = pc;
        fallback.source_block = blk.id;
        if (!fallback.body || !cases.push_back(fallback)) return fail;
        CStmt* sw = b.make_switch(blk.cond, cases.data(),
                                  static_cast<uint32_t>(cases.size()), pc, blk.id);
        if (!sw || !out.push_back(sw)) return fail;
        break;
      }
      case TERM_RET:
        if (!ends_in_return(last)) {
          CStmt* ret = b.make_return(blk.ret_expr, pc, blk.id);
          if (!ret || !out.push_back(ret)) return fail;
        }
        break;
      case TERM_TAILCALL:
        // The backend must supply an explicit return, including void
        // call-then-return. Never assume an arbitrary call is noreturn.
        if (!ends_in_return(last)) return fail;
        break;
      case TERM_TRAP:
        if (!(last && last->kind == CSTMT_EXPR && last->expr &&
              last->expr->kind == CEXPR_CALL && last->expr->text == "__builtin_trap")) {
          CExpr* trap = b.make_call("__builtin_trap", nullptr, 0u, CType::void_t(), pc, blk.id);
          CStmt* stmt = b.make_expr_stmt(trap, pc, blk.id);
          if (!trap || !stmt || !out.push_back(stmt)) return fail;
        }
        break;
      case TERM_NONE: {
        CStmt* end = b.make_goto("L_cfg_end", pc, blk.id);
        if (!end || !out.push_back(end)) return fail;
        needs_exit = true;
        break;
      }
      default:
        // No unsupported terminator can be silently certified.
        return fail;
    }
  }
  if (needs_exit) {
    CStmt* label = b.make_label("L_cfg_end");
    if (!label || !out.push_back(label)) return fail;
  }
  StructurerResult result{};
  result.root_block = b.make_block(out.data(), static_cast<uint32_t>(out.size()),
                                   cfg.blocks[cfg.entry_block].addr, cfg.entry_block);
  result.ok = result.root_block && !b.oom();
  return result;
}
}  // namespace hex::decompiler::ir
