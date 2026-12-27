#ifndef HEX_IDA_STRUCTURE_COMMON_HPP
#define HEX_IDA_STRUCTURE_COMMON_HPP

#include <stdint.h>
#include "hex_ida_structure.hpp"
#include "decompiler/ida_condition.hpp"
#include "hex_ida_passes.hpp"
#include "decomp_arena.hpp"

namespace hex_struct {

using namespace hex_decomp;

// ----------------------------------------------------------------------------
// Work record (lives in VOLATILE_A arena during structuring)
// ----------------------------------------------------------------------------
struct WorkRec {
  int32_t  orig_idx = -1;
  int32_t  lits_idx = -1;
  Str      code = {nullptr, 0u};
  Str      cmt = {nullptr, 0u};
  uint8_t  indent = 0u;
  uint8_t  kind = HEX_STRUCT_KIND_PRESERVE;
  uint8_t  blank = 0u;
  uint8_t  removed = 0u;
  uint8_t  has_lits = 0u;
  uint8_t  synthetic = 0u;
  uint8_t  passthrough = 0u;
  uint8_t  code_modified = 0u;
  uint8_t  clear_cmt = 0u;
  uint8_t  drop_blk_cmt = 0u;
  uint8_t  synth_prop = 0u;
  uint8_t  pad = 0u;
};

static inline WorkRec make_in_work_rec(const HexStructInRec& in, uint32_t idx, Str text_buf) {
  WorkRec w;
  w.orig_idx = static_cast<int32_t>(idx);
  w.has_lits = (in.flags & HEX_STRUCT_IN_HAS_LITS) ? 1u : 0u;
  w.lits_idx = w.has_lits ? static_cast<int32_t>(idx) : -1;
  w.code = in.code_len ? text_buf.slice(in.code_off, in.code_off + in.code_len) : Str{nullptr, 0u};
  w.cmt = in.cmt_len ? text_buf.slice(in.cmt_off, in.cmt_off + in.cmt_len) : Str{nullptr, 0u};
  w.indent = in.indent;
  w.kind = static_cast<uint8_t>((in.flags >> 4) & 3u);
  w.blank = (in.flags & HEX_STRUCT_IN_BLANK) ? 1u : 0u;
  w.removed = (in.flags & HEX_STRUCT_IN_REMOVED) ? 1u : 0u;
  w.synthetic = (in.flags & HEX_STRUCT_IN_SYNTHETIC) ? 1u : 0u;
  return w;
}

static inline WorkRec clone_rec_indent(const WorkRec& src, uint8_t new_indent) {
  WorkRec w = src;
  w.indent = new_indent;
  w.passthrough = 0u;
  return w;
}

static inline WorkRec clone_rec_code(const WorkRec& src, Str new_code) {
  WorkRec w = src;
  w.code = new_code;
  w.code_modified = 1u;
  w.passthrough = 0u;
  return w;
}

static inline WorkRec make_synth_rec(int32_t anchor_orig_idx, uint8_t indent, Str code,
                                     int32_t lits_idx, uint8_t kind, bool synth_prop,
                                     bool clear_cmt = true, bool drop_blk_cmt = false,
                                     Str cmt = {nullptr, 0u}) {
  WorkRec w;
  w.orig_idx = anchor_orig_idx;
  w.lits_idx = lits_idx;
  w.has_lits = (lits_idx >= 0) ? 1u : 0u;
  w.code = code;
  w.cmt = cmt;
  w.indent = indent;
  w.kind = kind;
  w.synthetic = 1u;
  w.code_modified = 1u;
  w.synth_prop = synth_prop ? 1u : 0u;
  w.clear_cmt = clear_cmt ? 1u : 0u;
  w.drop_blk_cmt = drop_blk_cmt ? 1u : 0u;
  return w;
}

// ----------------------------------------------------------------------------
// Ident stats cache (used by structureLoops passes)
// ----------------------------------------------------------------------------
struct IdentEntry {
  Str      name;
  uint32_t count;
  uint8_t  addr_taken;
  uint8_t  bits; // 0 = unknown, 32 or 64
  uint16_t param_info = 0u; // ABI-independent integer type from the signature only
};

struct IdentStats {
  AVec<IdentEntry> entries;
  bool valid = false;

  int32_t find(Str name) const {
    for (uint32_t i = 0u; i < entries.len; ++i) {
      if (entries[i].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  }
  uint32_t count_of(Str name) const {
    int32_t idx = find(name);
    return idx >= 0 ? entries[static_cast<uint32_t>(idx)].count : 0u;
  }
  bool is_addr_taken(Str name) const {
    int32_t idx = find(name);
    return idx >= 0 && entries[static_cast<uint32_t>(idx)].addr_taken != 0u;
  }
  uint8_t bits_of(Str name) const {
    int32_t idx = find(name);
    return idx >= 0 ? entries[static_cast<uint32_t>(idx)].bits : 0u;
  }
};

struct NegCacheEntry {
  Str key;
  Str val;
};

// ----------------------------------------------------------------------------
// Shared Context (VOLATILE_A arena)
// ----------------------------------------------------------------------------
struct StructCtx {
  VolatileArena arena;
  const HexStructFuncArgs* args = nullptr;
  Str text_buf = {nullptr, 0u};
  AVec<Str> float_names;
  Str float_blob = {nullptr, 0u}; // NUL-separated float names for hex_struct_negate_cond
  AVec<NegCacheEntry> neg_cache;
  IdentStats ident_stats;
  bool is_void = false;
  bool skip_flatten_else = false;
  bool use_simplify_neg = false;
  uint8_t min_ind = 0u;

  bool init_base(const HexStructFuncArgs* a);
  void collect_float_names(const WorkRec* recs, uint32_t count);
  bool is_float_name(Str name) const;
  Str negate(Str cond);
  const IdentStats& get_ident_stats(const WorkRec* recs, uint32_t count);
  void invalidate_ident_stats() { ident_stats.valid = false; }
};

// ----------------------------------------------------------------------------
// Core character / string / expression / statement helpers
// ----------------------------------------------------------------------------
int32_t match_paren(Str s, uint32_t open_pos);
Str strip_outer_parens(Str s);
bool parse_i64_lit(Str s, int64_t* out);

bool could_be_float_expr(const StructCtx& ctx, Str expr);
bool find_top_cmp(Str expr, HexStructTopCmp* out);
Str if_head(Str code);
bool is_return_stmt(Str code);
bool has_side_effect_cond(Str cond);
bool has_call_side_effect(Str cond);
bool is_verbose_o0_expr(Str s);
bool is_pure_comparison(const StructCtx& ctx, Str cond);
uint32_t match_cast_strip_at(Str s, uint32_t i);
bool is_label_code(Str code);
bool is_simple_decl_code(Str code);
bool is_jump_code(Str code);
bool is_callee_restore(Str code);
bool is_void_cast_stmt(Str code);
bool is_braceless_ctrl(Str code);
bool is_loop_open(Str code);
bool is_while_one(Str code);
bool is_break_stmt(Str code);
bool is_continue_stmt(Str code);
bool has_break_or_cont(Str code);
bool match_goto_stmt(Str code, Str* out_label);
bool is_disallowed_sm_stmt(Str code);
bool is_group_open(Str code);
bool is_group_close(Str code);

bool parse_simple_ret_expr(Str code, Str* out_expr);
bool parse_simple_assign_expr(Str code, Str* out_lhs, Str* out_rhs);
bool is_short_pure_return_expr(Str expr);
bool is_short_pure_ternary_val(Str expr, bool allow_o0_cast);
bool has_cond_ternary_disallow(Str cond);

bool can_fold_return_ternary(Str cond, Str a, Str b, uint32_t lits_len);
Str format_return_ternary(StructCtx& ctx, Str cond, Str a, Str b);
bool can_fold_assign_ternary(Str lhs, Str cond, Str x, Str y, uint32_t lits_len);
Str format_assign_ternary(StructCtx& ctx, Str lhs, Str cond, Str x, Str y);

int32_t find_block_close(const WorkRec* rs, uint32_t len, uint32_t open_idx);
bool has_loop_level_continue(const WorkRec* rs, uint32_t start, uint32_t end);
bool has_loop_level_break(const WorkRec* rs, uint32_t start, uint32_t end);
bool is_preceded_by_braceless_parent(const WorkRec* rs, uint32_t idx);

struct IfJumpMatch {
  Str      cond;
  Str      target; // for match_if_goto
  uint32_t end_idx = 0u;
  int32_t  lits_idx = -1;
};
bool match_if_break(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfJumpMatch* out);
bool match_if_goto(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfJumpMatch* out);

struct IfReturnBlockMatch {
  Str      cond;
  uint32_t end_idx = 0u;
  uint32_t stmt_start = 0u;
  uint32_t stmt_end = 0u;
};
bool match_if_return_block(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfReturnBlockMatch* out);

struct SimpleStep {
  Str var_name;
  Str expr;
};
bool parse_simple_step(Str code, SimpleStep* out);

struct SimpleInit {
  Str var_name;
  Str rhs;
  Str expr;
};
bool parse_simple_init(Str code, SimpleInit* out);
bool is_pure_scalar_assign(const SimpleInit& si);

// Identifier extraction helpers
bool expr_has_ident(Str expr, Str name);
void collect_idents(VolatileArena& arena, Str expr, AVec<Str>& out);
bool is_single_ident(Str s);
bool is_o0_scratch_reg(Str s);
bool is_o0_local_slot_name(Str s);
bool parse_o0_ret_reg(Str code, Str* out_cast, Str* out_reg);
bool parse_o0_cast_prefix(Str expr, Str* out_cast, Str* out_inner);
Str format_cast_return(VolatileArena& arena, Str cast, Str expr);

// Cast / constant / do-while guard helpers
Str strip_cast_and_parens(Str expr);
struct BigConst {
  int64_t  val = 0;
  uint64_t mag = 0ULL;
  bool     neg = false;
  bool     unsigned_suffix = false;
  bool     valid = false;
  bool     overflow_i64 = false;
  bool     overflow_u64 = false;
  Str      norm = {nullptr, 0u};
};
// #10201 r5063521973 (test_part3_c7_native.cpp). Magnitudes that survive
// assignment form [0, 2^w-1] for unsigned and [0, 2^(w-1)-1 + negative]
// for signed. Even bool preserves 0 and 1 arithmetically. The caller must
// still establish a known, nonvolatile integer type before adding a read.
constexpr uint64_t do_init_limit(uint32_t info, bool negative) {
  const uint32_t width = info & 0xffu;
  const bool is_signed = (info & HEX_IDA_INT_SIGNED) != 0u;
  if (width == 0u) return negative ? 0u : 1u;
  if (negative && !is_signed) return 0u;
  const uint32_t value_bits = width - (is_signed ? 1u : 0u);
  if (value_bits >= 64u) return UINT64_MAX;
  return (1ULL << value_bits) - (negative ? 0u : 1u);
}
uint32_t do_integer_info(Str type);
// #10201 (test_part3_c7_native): preserve the entire source interval for
// i = n. A signed destination needs an extra bit for unsigned inputs.
constexpr bool do_assignment_preserves_range(uint32_t dst, uint32_t src) {
  if (!dst || !src) return false;
  const bool dst_signed = (dst & HEX_IDA_INT_SIGNED) != 0u;
  const bool src_signed = (src & HEX_IDA_INT_SIGNED) != 0u;
  return (!src_signed || dst_signed) && (dst & 0xffu) - dst_signed >= (src & 0xffu) - src_signed;
}
BigConst parse_const_big(Str expr);
bool eval_safe_int_cmp(const BigConst& a, uint8_t op_code, const BigConst& b);
bool do_cond_statically_true(const StructCtx& ctx, Str var_name, const BigConst& init_val, Str cond);
void split_top_logical_and(VolatileArena& arena, Str expr, AVec<Str>& out);

enum class GuardProofKind : uint8_t { None = 0, DirectTrue = 1, BoundVar = 2, InitVar = 3 };
struct GuardProof {
  GuardProofKind kind = GuardProofKind::None;
  Str bound_var = {nullptr, 0u};
};
GuardProof guard_proves_do_cond(const StructCtx& ctx, Str live_guard, Str var_name,
                                const BigConst& init_val, Str init_rhs, Str cond, uint32_t depth = 0u);

uint8_t type_bits(Str t);
Str simplify_step_expr(VolatileArena& arena, Str var_name, Str expr, const IdentStats& stats);

// O0 ARM64 flag / liveness / slot helpers
Str negate_o0_flag_cond(VolatileArena& arena, Str cond);
Str o0_paren(VolatileArena& arena, Str s);

struct O0FlagSub {
  Str width_type; // "uint32_t" or "uint64_t"
  Str a;
  Str b;
  Str nzcv_expr;
  Str dest; // optional
};
bool parse_o0_flag_sub(Str code, O0FlagSub* out);

struct O0FlagTst {
  Str width_type;
  Str a;
  Str nzcv_expr;
  Str dest; // optional
};
bool parse_o0_flag_tst(Str code, O0FlagTst* out);

struct DecodedO0Cond {
  Str cond;
  Str dest;
};
bool decode_o0_flag_sub_cond(VolatileArena& arena, Str flag_code, Str if_cond, DecodedO0Cond* out);

struct RegSubEntry {
  Str reg;
  Str expr;
};
Str subst_regs_in_expr(VolatileArena& arena, Str expr, const RegSubEntry* map, uint32_t map_len);
bool is_reg_dead_from(const WorkRec* rs, uint32_t len, uint32_t start_idx, uint8_t target_ind,
                      Str reg_name, uint8_t min_body_ind, uint32_t depth = 0u, int32_t loop_close = -1);
bool is_epilogue_restore_before_return(const WorkRec* rs, uint32_t end_lim, uint32_t idx);
bool is_base_modified_in_range(const WorkRec* rs, uint32_t len, uint32_t start, uint32_t end, Str base);

struct O0SlotAssign {
  Str  slot;
  Str  rhs;
  Str  expr;
  Str  base;
  Str  slot_type;
  int64_t offset = 0;
  bool has_offset = false;
  bool is_stack = false;
};
bool parse_o0_slot_assign(Str code, O0SlotAssign* out);

struct O0LoadHead {
  uint32_t    if_idx = 0u;
  RegSubEntry reg_map[4];
  uint32_t    reg_map_len = 0u;
  Str         written_regs[4];
  uint32_t    written_len = 0u;
  Str         stack_bases[6];
  uint32_t    stack_bases_len = 0u;
  bool        has_flag_prod = false;
  uint32_t    flag_prod_idx = 0u;
  Str         flag_prod_code = {nullptr, 0u};
};
bool parse_o0_load_head(VolatileArena& arena, const WorkRec* rs, uint32_t start, uint32_t limit,
                        uint8_t ind, O0LoadHead* out);

// Output writer (packs WorkRec array into HexStructFuncArgs out_recs / out_code_buf)
int32_t write_out_recs(HexStructFuncArgs* args, const WorkRec* recs, uint32_t count);

// Passes in ida_structure_loops_a.cpp (Passes 1-12)
bool pass_strip_trailing_continue(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_strip_trailing_void_return(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_clean_empty_branches(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_factor_common_if_else_tail(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_canonicalize_if_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_merge_nested_if(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_simplify_while_one(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_while_to_for(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_do_while_to_for(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_collapse_o0_return_epilogue(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_fold_return_ternary(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_fold_assign_ternary(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);

// Passes in ida_structure_loops_b.cpp (Passes 13-20)
bool pass_push_return_into_closed_if_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_invert_early_exit(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_flatten_early_return_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_structure_if_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_structure_backedge_while_one(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_merge_consecutive_if_jump(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_inline_return_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_move_single_ref_return_block(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);
bool pass_remove_unused_labels(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out);

} // namespace hex_struct

#endif // HEX_IDA_STRUCTURE_COMMON_HPP
