#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/c_ast.hpp"
#include "decompiler/ir/ir_core.hpp"

namespace hex::decompiler::ir {

struct StructurerSwitchTarget {
  int64_t value = 0;
  int32_t target_block = -1;
};

struct StructurerBlock {
  uint32_t id = 0u;
  uint64_t addr = 0ULL;
  uint64_t term_addr = 0ULL;

  CStmt* const* stmts = nullptr;
  uint32_t stmt_count = 0u;

  TermOp term_op = TERM_NONE;
  CExpr* cond = nullptr;       // branch condition or switch selector
  CExpr* ret_expr = nullptr;   // optional return expression for TERM_RET
  int32_t succ_true = -1;      // TERM_BR target or TERM_COND_* true target
  int32_t succ_false = -1;     // TERM_COND_* false target

  const StructurerSwitchTarget* switch_targets = nullptr;
  uint32_t switch_target_count = 0u;
  int32_t switch_default = -1;
};

struct StructurerCfg {
  const StructurerBlock* blocks = nullptr;
  uint32_t block_count = 0u;
  uint32_t entry_block = 0u;
};

struct StructurerOptions {
  uint32_t max_work_steps = 65536u;
  uint32_t max_recursion_depth = 64u;
  bool enable_for_recovery = true;
  bool enable_switch_recovery = true;
  bool compact_display = false;
};

enum StructurerDegradeReason : uint8_t {
  STRUCT_DEGRADE_NONE = 0,
  STRUCT_DEGRADE_IRREDUCIBLE_CFG = 1,
  STRUCT_DEGRADE_WORK_BUDGET = 2,
  STRUCT_DEGRADE_RECURSION_DEPTH = 3,
  STRUCT_DEGRADE_ARENA_OOM = 4,
  STRUCT_DEGRADE_REGION_BOUNDARY = 5,
  STRUCT_DEGRADE_UNHANDLED_TERMINATOR = 6,
};

struct StructurerResult {
  CStmt* root_block = nullptr;
  bool ok = false;
  bool degraded_to_goto = false;
  StructurerDegradeReason degrade_reason = STRUCT_DEGRADE_NONE;
  uint32_t work_steps_used = 0u;
  uint32_t max_depth_reached = 0u;

  uint32_t num_if = 0u;
  uint32_t num_while = 0u;
  uint32_t num_do_while = 0u;
  uint32_t num_for = 0u;
  uint32_t num_switch = 0u;
  uint32_t num_break = 0u;
  uint32_t num_continue = 0u;
  uint32_t num_goto = 0u;
};

// CFG region-based structurer (if/else, while, do-while, for, switch, break/continue).
// A scoped fallback preserves single-entry natural loops (within the
// structurer's loop/depth bounds) and emits explicit transfers for residual
// edges when full region recovery cannot complete.
StructurerResult structure_cfg(CAstBuilder& builder,
                               const StructurerCfg& cfg,
                               const StructurerOptions& opts = {});

}  // namespace hex::decompiler::ir
