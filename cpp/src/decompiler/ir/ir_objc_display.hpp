#pragma once

#include "decompiler/ir/c_ast.hpp"
#include "decompiler/ir/ir_naming.hpp"

namespace hex::decompiler::ir {

// REG-OBJC-VOID-IMP: -[RootViewController viewDidLoad] (v16@0:8)
// returned the incidental X0 of a super call and advertised an unused X2.
// Project only the verified two-register declaration. Work on the final
// display AST so a folded call or load can never disappear with its return.
// Regressions: test_arm64_objc_emit_native and global-data-display.test.mjs.
inline void display_objc_void_method(CFuncAst& f, CAstBuilder& builder, const IrNameTable& names,
                                     const UserDecompileContext* ctx) {
  using hex::StringView;
  if (f.name.empty() || names.func_renamed_by_user || names.func_named_by_til || names.user_rename_count ||
      names.til_name_count || names.collision_count || f.param_count > 8u ||
      f.resume_sites || f.arm64_frame_bytes || f.arm64_guard_frame_bytes ||
      f.arm64_bridge_overrides || f.arm64_frame_steps || f.arm64_capture_x8 ||
      (ctx && (ctx->has_ret_type() || ctx->var_type_count || ctx->has_cxx_this_class() ||
               ctx->objc_c_syntax))) return;

  auto arg = [](StringView name) {
    return name.size() == 2u && name[0] == 'a' && name[1] >= '1' && name[1] <= '8'
        ? unsigned(name[1] - '1') : 8u;
  };
  auto reserved = [](StringView name) {
    return name == "self" || name == "_cmd" || name == "id" || name == "SEL";
  };
  if (reserved(f.name)) return;
  bool present[8]{};
  for (uint32_t i = 0; i < f.param_count; ++i) {
    const unsigned r = arg(f.params[i].name);
    if (r >= 8u || present[r]) return;
    present[r] = true;
  }

  // Bound the work and collect all edits before changing anything. A real
  // read of X2, a write to a parameter or opaque Objective-C message text
  // defeats the projection. The normal display remains intact in each case.
  CExpr* uses[128];
  uint32_t n = 0, budget = 65536;
  auto visit = [&](auto&& walk, CExpr* e, unsigned depth, bool target = false) -> bool {
    if (!e) return true;
    if (depth > 64u || !budget) return false;
    --budget;
    // ir_frame_display.cpp represents the quoted register list of
    // __hex_save_entry_registers as a variable, e.g. "x20 x19 x29 x30".
    if (e->kind == CEXPR_VAR && e->text.size() >= 2u && e->text[0] == '"' &&
        e->text.find('"', 1u) == e->text.size() - 1u) return true;
    // REG-VOID-SUPER-SELREF: the checked lowerer emitted this literal
    // message with no variable uses. Never infer that from a name/string.
    if (!target && e->kind == CEXPR_VAR && (e->flags & kCExprFlagNullarySuper)) return true;
    if (e->kind == CEXPR_VAR || e->kind == CEXPR_CALL) {
      if (reserved(e->text)) return false;
      for (size_t i = 0; i < e->text.size(); ++i) {
        const char c = e->text[i];
        if (!(c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9'))) return false;
      }
      const unsigned r = arg(e->text);
      if (r < 8u) {
        if (target || r > 1u || !present[r] || e->kind != CEXPR_VAR || n >= 128u) return false;
        uses[n++] = e;
      }
    }
    const bool lvalue = e->kind == CEXPR_ADDR_OF || e->kind == CEXPR_ASSIGN ||
                        (e->kind == CEXPR_UNARY && e->op >= CUN_PRE_INC);
    if (!walk(walk, e->lhs, depth + 1u, lvalue) || !walk(walk, e->rhs, depth + 1u) ||
        !walk(walk, e->third, depth + 1u)) return false;
    for (uint32_t i = 0; i < e->arg_count; ++i)
      if (!walk(walk, e->args[i], depth + 1u)) return false;
    return true;
  };
  for (uint32_t i = 0; i < f.local_count; ++i) {
    if (reserved(f.locals[i].name) || arg(f.locals[i].name) < 8u ||
        !visit(visit, f.locals[i].init, 0u)) return;
  }
  // Only a straight-line body can replace the last return by evaluation
  // followed by fallthrough. Preserve every embedded operation and its PC.
  auto* body = f.body;
  if (!body || body->kind != CSTMT_BLOCK || !body->stmts) return;
  CStmt* ret = nullptr;
  for (uint32_t i = 0; i < body->stmt_count; ++i) {
    CStmt* s = body->stmts[i];
    if (!s) return;
    if (s->kind == CSTMT_RETURN && i + 1u == body->stmt_count) ret = s;
    else if (s->kind != CSTMT_ASSIGN && s->kind != CSTMT_EXPR && s->kind != CSTMT_COMMENT) return;
    if (!visit(visit, s->expr, 0u, s->kind == CSTMT_ASSIGN) || !visit(visit, s->rhs, 0u)) return;
  }

  // Reserve the full edit up front, including casts for both GP inputs.
  auto* params = builder.alloc_zero<CDecl>(2u);
  auto* vars = n ? builder.alloc_zero<CExpr>(n) : nullptr;
  if (!params || (n && !vars)) return;
  params[0] = builder.make_decl("self", CType::custom("id", 64u), nullptr, {}, 0, 0, true);
  params[1] = builder.make_decl("_cmd", CType::custom("SEL", 64u), nullptr, {}, 0, 0, true);
  if (builder.oom()) return;
  if (ret && ret->expr) {
    bool local = false;
    if (ret->expr->kind == CEXPR_VAR) {
      for (uint32_t i = 0; i < f.local_count; ++i)
        if (f.locals[i].name == ret->expr->text) local = true;
    }
    if (local || ret->expr->kind == CEXPR_CONST_INT) ret->expr = nullptr;
    else ret->kind = CSTMT_EXPR;
  }
  for (uint32_t i = 0; i < n; ++i) {
    CExpr* e = uses[i];
    if (e->kind != CEXPR_VAR) continue;  // already updated through another edge
    const auto& param = params[arg(e->text)];
    // X0 + ivar_offset is byte arithmetic. Preserve the original machine
    // type at each use instead of subscripting an Objective-C object.
    vars[i] = *e;
    vars[i].text = param.name;
    vars[i].type = param.type;
    e->kind = CEXPR_CAST;
    e->flags = kCExprFlagKeepCast;
    e->text = {};
    e->lhs = &vars[i];
  }
  f.params = params;
  f.param_count = 2u;
  f.ret_type = CType::void_t();
}

}  // namespace hex::decompiler::ir
